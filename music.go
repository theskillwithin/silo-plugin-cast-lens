package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"sync"
	"time"

	pluginv1 "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginproto/silo/plugin/v1"
)

// Music identification. The browser records a few seconds of what is playing
// and posts it here; the plugin passes it to AudD (https://audd.io), which
// names the song. It goes through the plugin so the administrator's API
// token stays on the server, and it is off until the administrator turns it
// on, because the recording leaves the network.

const (
	auddEndpoint = "https://api.audd.io/"
	// A recording is ten seconds of compressed audio, well under this.
	maxSampleBytes = 1536 << 10
	// The host gives a plugin ten seconds to answer a request.
	identifyTimeout = 8 * time.Second
	// One user asking again sooner than this is a double click.
	identifyCooldown = 3 * time.Second
)

type music struct {
	endpoint string
	client   *http.Client
	now      func() time.Time

	mu      sync.Mutex
	enabled bool
	token   string
	last    map[string]time.Time // user id -> when they last asked
}

func newMusic() *music {
	return &music{
		endpoint: auddEndpoint,
		client:   &http.Client{},
		now:      time.Now,
		last:     map[string]time.Time{},
	}
}

// configure reads the administrator's settings (the "music" entry declared in
// the manifest). Absent settings leave identification off.
func (m *music) configure(_ context.Context, entries []*pluginv1.ConfigEntry) error {
	enabled, token := false, ""
	for _, entry := range entries {
		if entry.GetKey() != "music" {
			continue
		}
		fields := entry.GetValue().GetFields()
		enabled = fields["enabled"].GetBoolValue()
		token = strings.TrimSpace(fields["audd_api_token"].GetStringValue())
	}
	m.mu.Lock()
	m.enabled, m.token = enabled, token
	m.mu.Unlock()
	return nil
}

func (m *music) settings() (enabled bool, token string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.enabled, m.token
}

// allow reports whether this user may ask now, and notes that they did.
func (m *music) allow(user string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	if last, ok := m.last[user]; ok && now.Sub(last) < identifyCooldown {
		return false
	}
	m.last[user] = now
	return true
}

// song is what the browser is told about a match.
type song struct {
	Title       string `json:"title"`
	Artist      string `json:"artist"`
	Album       string `json:"album,omitempty"`
	ReleaseDate string `json:"release_date,omitempty"`
	Link        string `json:"link,omitempty"`
}

// identifyResult is the answer to POST /identify. Status is "match", "none"
// (nothing recognised), "off" (not turned on) or "error".
type identifyResult struct {
	Status  string `json:"status"`
	Song    *song  `json:"song,omitempty"`
	Message string `json:"message,omitempty"`
}

var errNoMatch = errors.New("no match")

// identify sends a recording to AudD and returns the song it names.
func (m *music) identify(ctx context.Context, contentType string, sample []byte) (*song, error) {
	_, token := m.settings()

	var form bytes.Buffer
	writer := multipart.NewWriter(&form)
	if token != "" {
		if err := writer.WriteField("api_token", token); err != nil {
			return nil, err
		}
	}
	name := "sample.webm"
	if strings.Contains(contentType, "mp4") {
		name = "sample.m4a"
	} else if strings.Contains(contentType, "ogg") {
		name = "sample.ogg"
	}
	part, err := writer.CreateFormFile("file", name)
	if err != nil {
		return nil, err
	}
	if _, err := part.Write(sample); err != nil {
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, identifyTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.endpoint, &form)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	resp, err := m.client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errors.New("the music service took too long to answer")
		}
		return nil, errors.New("the music service could not be reached")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, errors.New("the music service's answer could not be read")
	}

	var answer struct {
		Status string `json:"status"`
		Result *struct {
			Title       string `json:"title"`
			Artist      string `json:"artist"`
			Album       string `json:"album"`
			ReleaseDate string `json:"release_date"`
			SongLink    string `json:"song_link"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"error_code"`
			Message string `json:"error_message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return nil, fmt.Errorf("the music service answered with HTTP %d", resp.StatusCode)
	}
	if answer.Status != "success" {
		// 901: AudD answers only so many requests that carry no token.
		if answer.Error != nil && answer.Error.Code == 901 {
			return nil, errors.New("AudD's allowance for use without an account is used up. An administrator can add an AudD API token in the Cast Lens plugin's settings.")
		}
		if answer.Error != nil && answer.Error.Message != "" {
			return nil, fmt.Errorf("the music service refused the request: %s", answer.Error.Message)
		}
		return nil, errors.New("the music service refused the request")
	}
	if answer.Result == nil || answer.Result.Title == "" {
		return nil, errNoMatch
	}
	return &song{
		Title:       answer.Result.Title,
		Artist:      answer.Result.Artist,
		Album:       answer.Result.Album,
		ReleaseDate: answer.Result.ReleaseDate,
		Link:        answer.Result.SongLink,
	}, nil
}

// handleStatus answers GET /music: whether identification is turned on, so
// the browser does not record anything when it is not.
func (m *music) handleStatus() *pluginv1.HandleHTTPResponse {
	enabled, _ := m.settings()
	return jsonResponse(http.StatusOK, map[string]bool{"enabled": enabled})
}

// handleIdentify answers POST /identify, whose body is the recording.
func (m *music) handleIdentify(ctx context.Context, req *pluginv1.HandleHTTPRequest) *pluginv1.HandleHTTPResponse {
	if enabled, _ := m.settings(); !enabled {
		return jsonResponse(http.StatusOK, identifyResult{Status: "off"})
	}
	contentType := header(req, "Content-Type")
	if !strings.HasPrefix(contentType, "audio/") && !strings.HasPrefix(contentType, "video/") {
		return jsonResponse(http.StatusUnsupportedMediaType, identifyResult{Status: "error", Message: "send a recording"})
	}
	sample := req.GetBody()
	if len(sample) == 0 || len(sample) > maxSampleBytes {
		return jsonResponse(http.StatusRequestEntityTooLarge, identifyResult{Status: "error", Message: "the recording is empty or too long"})
	}
	if !m.allow(header(req, "X-Silo-User-Id")) {
		return jsonResponse(http.StatusTooManyRequests, identifyResult{Status: "error", Message: "wait a moment before asking again"})
	}
	found, err := m.identify(ctx, contentType, sample)
	switch {
	case errors.Is(err, errNoMatch):
		return jsonResponse(http.StatusOK, identifyResult{Status: "none"})
	case err != nil:
		return jsonResponse(http.StatusOK, identifyResult{Status: "error", Message: err.Error()})
	}
	return jsonResponse(http.StatusOK, identifyResult{Status: "match", Song: found})
}

// header returns a request header whatever case the host sent its name in.
func header(req *pluginv1.HandleHTTPRequest, name string) string {
	for key, value := range req.GetHeaders() {
		if strings.EqualFold(key, name) {
			return value
		}
	}
	return ""
}

func jsonResponse(status int, value any) *pluginv1.HandleHTTPResponse {
	body, err := json.Marshal(value)
	if err != nil {
		return text(http.StatusInternalServerError, "could not encode the answer")
	}
	return &pluginv1.HandleHTTPResponse{
		StatusCode: int32(status),
		Headers: map[string]string{
			"Content-Type":  "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
		Body: body,
	}
}
