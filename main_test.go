package main

import (
	"context"
	"regexp"
	"strings"
	"testing"

	pluginv1 "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginproto/silo/plugin/v1"
	publicmanifest "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginsdk/manifest"
)

func handle(t *testing.T, method, path string) *pluginv1.HandleHTTPResponse {
	t.Helper()
	resp, err := routes{shell: shellPage(), music: newMusic(), features: &features{}}.Handle(context.Background(), &pluginv1.HandleHTTPRequest{Method: method, Path: path})
	if err != nil {
		t.Fatalf("Handle(%s %s): %v", method, path, err)
	}
	return resp
}

func TestAppServesLauncherWithVersionedScripts(t *testing.T) {
	resp := handle(t, "GET", "/app")
	if resp.GetStatusCode() != 200 || !strings.HasPrefix(resp.GetHeaders()["Content-Type"], "text/html") {
		t.Fatalf("got %d %q", resp.GetStatusCode(), resp.GetHeaders()["Content-Type"])
	}
	body := string(resp.GetBody())
	// The launcher loads both scripts, at addresses that change with the version.
	for _, want := range []string{`"castlens.js"`, `"extras.js"`} {
		if !strings.Contains(body, want) {
			t.Fatalf("launcher page lacks %s", want)
		}
	}
	if !regexp.MustCompile(`"\?v=\d+\.\d+\.\d+"`).MatchString(body) {
		t.Fatalf("launcher page does not put the version in its script addresses")
	}
}

func TestLensRedirectsToApp(t *testing.T) {
	resp := handle(t, "GET", "/lens")
	if resp.GetStatusCode() != 302 || resp.GetHeaders()["Location"] != "app" {
		t.Fatalf("got %d Location=%q", resp.GetStatusCode(), resp.GetHeaders()["Location"])
	}
}

func TestOtherRequestsAreRefused(t *testing.T) {
	if got := handle(t, "GET", "/nope").GetStatusCode(); got != 404 {
		t.Fatalf("unknown path: got %d", got)
	}
	if got := handle(t, "POST", "/app").GetStatusCode(); got != 405 {
		t.Fatalf("POST: got %d", got)
	}
}

// Every handled path must be declared in the manifest, or the host never
// routes it here; the launcher link must not be public, or the host refuses
// the plugin.
func TestManifestDeclaresRoutes(t *testing.T) {
	m, err := publicmanifest.Load(manifestJSON)
	if err != nil {
		t.Fatalf("manifest: %v", err)
	}
	access := map[string]string{}
	for _, route := range m.GetHttpRoutes() {
		access[route.GetPath()] = route.GetAccess()
		if route.GetNavigable() && route.GetAccess() == "public" {
			t.Fatalf("navigable route %s is public", route.GetPath())
		}
	}
	for path, want := range map[string]string{"/lens": "authenticated", "/app": "public", "/assets/*": "public", "/music": "authenticated", "/identify": "authenticated"} {
		if access[path] != want {
			t.Fatalf("route %s: access %q, want %q", path, access[path], want)
		}
	}
}
