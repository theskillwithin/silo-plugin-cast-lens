package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	pluginv1 "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginproto/silo/plugin/v1"
	"google.golang.org/protobuf/types/known/structpb"
)

// fakeAudD stands in for the music service: it records what it was sent and
// answers with the given body.
type fakeAudD struct {
	answer   string
	requests int
	token    string
	fileName string
	fileSize int
}

func (f *fakeAudD) serve(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.requests++
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			t.Errorf("music service got a body it could not parse: %v", err)
		}
		f.token = r.FormValue("api_token")
		if file, head, err := r.FormFile("file"); err == nil {
			data, _ := io.ReadAll(file)
			f.fileName, f.fileSize = head.Filename, len(data)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, f.answer)
	}))
	t.Cleanup(server.Close)
	return server
}

func musicWith(t *testing.T, fake *fakeAudD, settings map[string]any) *music {
	t.Helper()
	m := newMusic()
	m.endpoint = fake.serve(t).URL
	if settings != nil {
		value, err := structpb.NewStruct(settings)
		if err != nil {
			t.Fatal(err)
		}
		if err := m.configure(context.Background(), []*pluginv1.ConfigEntry{{Key: "music", Value: value}}); err != nil {
			t.Fatal(err)
		}
	}
	return m
}

func identify(t *testing.T, m *music, user string, body []byte) (int32, identifyResult) {
	t.Helper()
	resp := m.handleIdentify(context.Background(), &pluginv1.HandleHTTPRequest{
		Method:  http.MethodPost,
		Path:    "/identify",
		Headers: map[string]string{"content-type": "audio/webm;codecs=opus", "x-silo-user-id": user},
		Body:    body,
	})
	var result identifyResult
	if err := json.Unmarshal(resp.GetBody(), &result); err != nil {
		t.Fatalf("answer is not JSON: %s", resp.GetBody())
	}
	return resp.GetStatusCode(), result
}

const auddMatch = `{"status":"success","result":{"artist":"Henry Mancini","title":"Charade","album":"Charade","release_date":"1963-12-05","song_link":"https://lis.tn/Charade"}}`

func TestMusicIsOffUntilTurnedOn(t *testing.T) {
	fake := &fakeAudD{answer: auddMatch}
	for name, settings := range map[string]map[string]any{
		"no settings":    nil,
		"switched off":   {"enabled": false, "audd_api_token": "secret"},
		"only the token": {"audd_api_token": "secret"},
	} {
		m := musicWith(t, fake, settings)
		if _, result := identify(t, m, "1", []byte("audio")); result.Status != "off" {
			t.Errorf("%s: status %q, want off", name, result.Status)
		}
		var status struct{ Enabled bool }
		_ = json.Unmarshal(m.handleStatus().GetBody(), &status)
		if status.Enabled {
			t.Errorf("%s: reported as enabled", name)
		}
	}
	if fake.requests != 0 {
		t.Fatalf("a recording was sent to the music service %d times while off", fake.requests)
	}
}

func TestIdentifyReturnsTheSong(t *testing.T) {
	fake := &fakeAudD{answer: auddMatch}
	m := musicWith(t, fake, map[string]any{"enabled": true, "audd_api_token": " secret "})
	status, result := identify(t, m, "1", []byte("0123456789"))
	if status != 200 || result.Status != "match" || result.Song == nil {
		t.Fatalf("got %d %+v", status, result)
	}
	want := song{Title: "Charade", Artist: "Henry Mancini", Album: "Charade", ReleaseDate: "1963-12-05", Link: "https://lis.tn/Charade"}
	if *result.Song != want {
		t.Fatalf("song %+v, want %+v", *result.Song, want)
	}
	if fake.token != "secret" || fake.fileName != "sample.webm" || fake.fileSize != 10 {
		t.Fatalf("music service got token %q, file %q of %d bytes", fake.token, fake.fileName, fake.fileSize)
	}
}

func TestIdentifyWithoutATokenSendsNone(t *testing.T) {
	fake := &fakeAudD{answer: auddMatch}
	m := musicWith(t, fake, map[string]any{"enabled": true})
	if _, result := identify(t, m, "1", []byte("audio")); result.Status != "match" {
		t.Fatalf("status %q", result.Status)
	}
	if fake.token != "" {
		t.Fatalf("sent token %q", fake.token)
	}
}

func TestIdentifyReportsNoMatchAndErrors(t *testing.T) {
	for answer, want := range map[string]string{
		`{"status":"success","result":null}`:                                            "none",
		`{"status":"error","error":{"error_code":300,"error_message":"bad recording"}}`: "error",
		`<html>bad gateway</html>`:                                                      "error",
	} {
		m := musicWith(t, &fakeAudD{answer: answer}, map[string]any{"enabled": true})
		_, result := identify(t, m, "1", []byte("audio"))
		if result.Status != want {
			t.Errorf("answer %s: status %q, want %q", answer, result.Status, want)
		}
		if want == "error" && result.Message == "" {
			t.Errorf("answer %s: no message", answer)
		}
	}
	m := musicWith(t, &fakeAudD{answer: `{"status":"error","error":{"error_code":300,"error_message":"bad recording"}}`}, map[string]any{"enabled": true})
	if _, result := identify(t, m, "1", []byte("audio")); !strings.Contains(result.Message, "bad recording") {
		t.Errorf("message %q does not carry the service's reason", result.Message)
	}
	// What AudD answers once its allowance for requests without a token is used up.
	m = musicWith(t, &fakeAudD{answer: `{"status":"error","error":{"error_code":901,"error_message":"Recognition failed: authorization failed: no api_token passed and the limit was reached."}}`}, map[string]any{"enabled": true})
	if _, result := identify(t, m, "1", []byte("audio")); result.Status != "error" || !strings.Contains(result.Message, "API token in the Cast Lens plugin's settings") {
		t.Errorf("used-up allowance: %q %q does not point at the token setting", result.Status, result.Message)
	}
}

func TestIdentifyRefusesBadRecordings(t *testing.T) {
	fake := &fakeAudD{answer: auddMatch}
	m := musicWith(t, fake, map[string]any{"enabled": true})
	if status, _ := identify(t, m, "1", nil); status != http.StatusRequestEntityTooLarge {
		t.Errorf("empty recording: HTTP %d", status)
	}
	if status, _ := identify(t, m, "1", make([]byte, maxSampleBytes+1)); status != http.StatusRequestEntityTooLarge {
		t.Errorf("oversized recording: HTTP %d", status)
	}
	resp := m.handleIdentify(context.Background(), &pluginv1.HandleHTTPRequest{
		Headers: map[string]string{"Content-Type": "application/json"},
		Body:    []byte(`{}`),
	})
	if resp.GetStatusCode() != http.StatusUnsupportedMediaType {
		t.Errorf("JSON body: HTTP %d", resp.GetStatusCode())
	}
	if fake.requests != 0 {
		t.Fatalf("refused recordings reached the music service %d times", fake.requests)
	}
}

func TestIdentifyHoldsBackRepeatsPerUser(t *testing.T) {
	fake := &fakeAudD{answer: auddMatch}
	m := musicWith(t, fake, map[string]any{"enabled": true})
	clock := time.Unix(1_800_000_000, 0)
	m.now = func() time.Time { return clock }

	if status, _ := identify(t, m, "1", []byte("audio")); status != 200 {
		t.Fatalf("first request: HTTP %d", status)
	}
	if status, _ := identify(t, m, "1", []byte("audio")); status != http.StatusTooManyRequests {
		t.Fatalf("immediate repeat: HTTP %d", status)
	}
	if status, _ := identify(t, m, "2", []byte("audio")); status != 200 {
		t.Fatalf("another user: HTTP %d", status)
	}
	clock = clock.Add(identifyCooldown)
	if status, _ := identify(t, m, "1", []byte("audio")); status != 200 {
		t.Fatalf("after the wait: HTTP %d", status)
	}
	if fake.requests != 3 {
		t.Fatalf("music service saw %d requests, want 3", fake.requests)
	}
}

func TestIdentifyGivesUpOnASlowService(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer server.Close()
	defer close(release)
	m := newMusic()
	m.endpoint = server.URL
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := m.identify(ctx, "audio/webm", []byte("audio")); err == nil || !strings.Contains(err.Error(), "too long") {
		t.Fatalf("err = %v, want a timeout message", err)
	}
}

func TestMusicRoutes(t *testing.T) {
	r := routes{shell: shellPage(), music: newMusic()}
	resp, err := r.Handle(context.Background(), &pluginv1.HandleHTTPRequest{Method: "GET", Path: "/music"})
	if err != nil || resp.GetStatusCode() != 200 || string(resp.GetBody()) != `{"enabled":false}` {
		t.Fatalf("GET /music: %v %d %s", err, resp.GetStatusCode(), resp.GetBody())
	}
	resp, _ = r.Handle(context.Background(), &pluginv1.HandleHTTPRequest{Method: "GET", Path: "/identify"})
	if resp.GetStatusCode() != http.StatusMethodNotAllowed {
		t.Fatalf("GET /identify: HTTP %d", resp.GetStatusCode())
	}
	resp, _ = r.Handle(context.Background(), &pluginv1.HandleHTTPRequest{Method: "POST", Path: "/identify", Headers: map[string]string{"Content-Type": "audio/webm"}, Body: []byte("x")})
	var result identifyResult
	_ = json.Unmarshal(resp.GetBody(), &result)
	if result.Status != "off" {
		t.Fatalf("POST /identify while off: %s", resp.GetBody())
	}
}
