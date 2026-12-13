// Cast Lens is a Silo plugin that adds to the web player: it names the actors
// on screen when playback is paused, and offers dialogue search, clips, a
// volume boost and music identification while watching.
//
// Silo plugins run on the server and have no hook into the player, so the
// plugin's part is small: it serves a launcher page that hosts the Silo web
// app in a frame and loads the overlay scripts into it. Nearly everything
// happens in the browser (see assets/); the one thing done here is passing a
// recording to the music service (see music.go).
package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"net/http"

	pluginv1 "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginproto/silo/plugin/v1"
	"github.com/Silo-Server/silo-plugin-sdk/pkg/pluginsdk/runtime"
)

//go:embed manifest.json
var manifestJSON []byte

//go:embed web/shell.html
var shellHTML []byte

// version is set at build time with -ldflags "-X main.version=...". Empty
// keeps the version written in manifest.json.
var version string

type routes struct {
	pluginv1.UnimplementedHttpRoutesServer
	shell    []byte
	music    *music
	features *features
}

// shellPage stamps the plugin version into the asset URLs of the launcher
// page, so browsers fetch the new scripts after an update. The page's other
// blank, which features are on, is filled in each time it is served.
func shellPage() []byte {
	v := version
	if v == "" {
		var m struct {
			Version string `json:"version"`
		}
		_ = json.Unmarshal(manifestJSON, &m)
		v = m.Version
	}
	return bytes.ReplaceAll(shellHTML, []byte("__VERSION__"), []byte(v))
}

func (r routes) Handle(ctx context.Context, req *pluginv1.HandleHTTPRequest) (*pluginv1.HandleHTTPResponse, error) {
	if req.GetPath() == "/identify" {
		if req.GetMethod() != http.MethodPost {
			return text(http.StatusMethodNotAllowed, "method not allowed"), nil
		}
		return r.music.handleIdentify(ctx, req), nil
	}
	if req.GetMethod() != http.MethodGet {
		return text(http.StatusMethodNotAllowed, "method not allowed"), nil
	}
	switch req.GetPath() {
	case "/music":
		return r.music.handleStatus(), nil
	case "/lens":
		// The sidebar link lands here, behind a five-minute plugin cookie.
		// Send the browser on to the public copy of the same page so the
		// address it ends up on still works after a reload or as a bookmark.
		// The page holds no data; the Silo app inside it does its own sign-in.
		return &pluginv1.HandleHTTPResponse{
			StatusCode: http.StatusFound,
			Headers:    map[string]string{"Location": "app", "Cache-Control": "no-store"},
		}, nil
	case "/app":
		enabled, _ := r.music.settings()
		return &pluginv1.HandleHTTPResponse{
			StatusCode: http.StatusOK,
			Headers: map[string]string{
				"Content-Type":  "text/html; charset=utf-8",
				"Cache-Control": "no-cache",
			},
			Body: bytes.Replace(r.shell, []byte("__FEATURES__"), r.features.script(enabled), 1),
		}, nil
	}
	return text(http.StatusNotFound, "not found"), nil
}

func text(status int, body string) *pluginv1.HandleHTTPResponse {
	return &pluginv1.HandleHTTPResponse{
		StatusCode: int32(status),
		Headers:    map[string]string{"Content-Type": "text/plain; charset=utf-8"},
		Body:       []byte(body),
	}
}

func main() {
	songs, switches := newMusic(), &features{}
	runtime.ServeManifestWithOptions(manifestJSON, version, runtime.CapabilityServers{
		HttpRoutes: routes{shell: shellPage(), music: songs, features: switches},
	}, runtime.WithConfigure(func(ctx context.Context, entries []*pluginv1.ConfigEntry) error {
		switches.configure(entries)
		return songs.configure(ctx, entries)
	}))
}
