package main

import (
	"strings"
	"testing"

	pluginv1 "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginproto/silo/plugin/v1"
	publicmanifest "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginsdk/manifest"
	"google.golang.org/protobuf/types/known/structpb"
)

func featureEntry(t *testing.T, settings map[string]any) []*pluginv1.ConfigEntry {
	t.Helper()
	value, err := structpb.NewStruct(settings)
	if err != nil {
		t.Fatal(err)
	}
	return []*pluginv1.ConfigEntry{{Key: "features", Value: value}}
}

func TestFeaturesAreOnUntilSwitchedOff(t *testing.T) {
	f := &features{}
	if got := string(f.script(false)); got != `{"actors":true,"boost":true,"clips":true,"dialogue":true,"music":false}` {
		t.Fatalf("before any settings: %s", got)
	}

	// A switch that was never saved, or saved as nothing, stays on.
	f.configure(featureEntry(t, map[string]any{"actors": false, "clips": false, "dialogue": nil, "unknown": false}))
	if got := string(f.script(true)); got != `{"actors":false,"boost":true,"clips":false,"dialogue":true,"music":true}` {
		t.Fatalf("after switching two off: %s", got)
	}

	// Settings arrive whole each time: what is no longer off is on again.
	f.configure(featureEntry(t, map[string]any{"actors": true, "boost": false}))
	if got := string(f.script(false)); got != `{"actors":true,"boost":false,"clips":true,"dialogue":true,"music":false}` {
		t.Fatalf("after the second save: %s", got)
	}
	f.configure(nil)
	if got := string(f.script(false)); !strings.Contains(got, `"boost":true`) {
		t.Fatalf("after the settings were cleared: %s", got)
	}
}

func TestLauncherPageCarriesTheSwitches(t *testing.T) {
	songs, switches := newMusic(), &features{}
	switches.configure(featureEntry(t, map[string]any{"boost": false}))
	resp, err := routes{shell: shellPage(), music: songs, features: switches}.Handle(t.Context(), &pluginv1.HandleHTTPRequest{Method: "GET", Path: "/app"})
	if err != nil {
		t.Fatal(err)
	}
	body := string(resp.GetBody())
	if !strings.Contains(body, `const features = {"actors":true,"boost":false,"clips":true,"dialogue":true,"music":false};`) {
		t.Fatalf("launcher page does not state the switches")
	}
	if strings.Contains(body, "__FEATURES__") {
		t.Fatalf("launcher page still has its blank")
	}
}

// Every switch the plugin reads has a control in the settings form that
// starts on, and the form offers no switch the plugin ignores.
func TestManifestDeclaresTheSwitches(t *testing.T) {
	m, err := publicmanifest.Load(manifestJSON)
	if err != nil {
		t.Fatalf("manifest: %v", err)
	}
	declared := map[string]bool{}
	for _, entry := range m.GetGlobalConfigSchema() {
		if entry.GetKey() != "features" {
			continue
		}
		for _, field := range entry.GetAdminForm().GetFields() {
			declared[field.GetKey()] = true
			if !field.GetDefaultValue().GetBoolValue() {
				t.Fatalf("switch %s does not start on", field.GetKey())
			}
		}
	}
	if len(declared) != len(featureKeys) {
		t.Fatalf("form has %d switches, plugin reads %d", len(declared), len(featureKeys))
	}
	for _, key := range featureKeys {
		if !declared[key] {
			t.Fatalf("no switch for %s", key)
		}
	}
}
