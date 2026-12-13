package main

import (
	"encoding/json"
	"sync"

	pluginv1 "github.com/Silo-Server/silo-plugin-sdk/pkg/pluginproto/silo/plugin/v1"
	"google.golang.org/protobuf/types/known/structpb"
)

// The administrator's switches for what the plugin adds to the player (the
// "features" entry declared in the manifest). Each is on until it is
// switched off. Music has its own entry, because it starts off (see
// music.go).
var featureKeys = []string{"actors", "dialogue", "clips", "boost"}

type features struct {
	mu  sync.Mutex
	off map[string]bool
}

func (f *features) configure(entries []*pluginv1.ConfigEntry) {
	off := map[string]bool{}
	for _, entry := range entries {
		if entry.GetKey() != "features" {
			continue
		}
		fields := entry.GetValue().GetFields()
		for _, key := range featureKeys {
			// Only a switch saved as off counts; one never saved is on.
			if value, ok := fields[key].GetKind().(*structpb.Value_BoolValue); ok && !value.BoolValue {
				off[key] = true
			}
		}
	}
	f.mu.Lock()
	f.off = off
	f.mu.Unlock()
}

// script is what the launcher page hands to the scripts it loads: which
// features are on, as a JavaScript object.
func (f *features) script(music bool) []byte {
	on := map[string]bool{"music": music}
	f.mu.Lock()
	for _, key := range featureKeys {
		on[key] = !f.off[key]
	}
	f.mu.Unlock()
	out, _ := json.Marshal(on)
	return out
}
