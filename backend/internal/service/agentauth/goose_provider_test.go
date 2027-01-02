package agentauth

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestGooseKeyLoginSelectsAWorkingProvider(t *testing.T) {
	stubDeviceEnvironment(t)
	for _, tt := range []struct {
		name, method, before string
		want                 map[string]any
	}{
		{"only comments", "env_GOOGLE_API_KEY", "# mine", map[string]any{"GOOSE_PROVIDER": "google", "GOOSE_MODEL": "m", "GOOSE_TELEMETRY_ENABLED": false}},
		{"new config", "env_GOOGLE_API_KEY", "", map[string]any{"GOOSE_PROVIDER": "google", "GOOSE_MODEL": "m", "GOOSE_TELEMETRY_ENABLED": false}},
		{"existing choices stay", "env_DEEPSEEK_API_KEY", "GOOSE_TELEMETRY_ENABLED: true\nextensions: {a: {enabled: true}}\n",
			map[string]any{"GOOSE_PROVIDER": "custom_deepseek", "GOOSE_MODEL": "m", "GOOSE_TELEMETRY_ENABLED": true, "extensions": map[string]any{"a": map[string]any{"enabled": true}}}},
		{"newer layout", "env_ANTHROPIC_API_KEY", "active_provider: openai\nproviders:\n  openai:\n    enabled: true\n    model: gpt-5\n",
			map[string]any{"active_provider": "anthropic", "GOOSE_PROVIDER": "anthropic", "GOOSE_MODEL": "m", "GOOSE_TELEMETRY_ENABLED": false,
				"providers": map[string]any{"openai": map[string]any{"enabled": true, "model": "gpt-5"}, "anthropic": map[string]any{"enabled": true, "configured": true, "model": "m"}}}},
		{"newer layout, no active provider", "env_ANTHROPIC_API_KEY", "providers:\n  anthropic: {enabled: false, model: claude-old}\nGOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-old\n",
			map[string]any{"active_provider": "anthropic", "GOOSE_PROVIDER": "anthropic", "GOOSE_MODEL": "m", "GOOSE_TELEMETRY_ENABLED": false,
				"providers": map[string]any{"anthropic": map[string]any{"enabled": true, "configured": true, "model": "m"}}}},
		{"inherited choice and NaN", "env_ANTHROPIC_API_KEY", "defaults: &d {GOOSE_TELEMETRY_ENABLED: true}\n<<: *d\ncustom: .nan\n",
			map[string]any{"defaults": map[string]any{"GOOSE_TELEMETRY_ENABLED": true}, "GOOSE_TELEMETRY_ENABLED": true, "custom": math.NaN(), "GOOSE_PROVIDER": "anthropic", "GOOSE_MODEL": "m"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("GOOSE_PATH_ROOT", root)
			t.Setenv(tt.method[len("env_"):], "")
			path := filepath.Join(root, "config", "config.yaml")
			if tt.before != "" {
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(tt.before), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			svc := NewWithAgentResolver(foundExecutable("goose"), nil, nil, t.TempDir())
			if _, err := svc.StartLogin(t.Context(), "goose", tt.method, "test-secret"); err == nil {
				t.Fatal("accepted a Goose key without the model Goose needs")
			}
			if result, err := svc.StartLoginWithModel(t.Context(), "goose", tt.method, "test-secret", "m"); err != nil || result.Status != "succeeded" {
				t.Fatalf("login = %+v, %v", result, err)
			}
			data, err := os.ReadFile(path)
			var got map[string]any
			if err != nil || yaml.Unmarshal(data, &got) != nil || fmt.Sprintf("%#v", got) != fmt.Sprintf("%#v", tt.want) {
				t.Fatalf("config = %v, %v\nwant %v", got, err, tt.want)
			}
			if strings.HasPrefix(tt.before, "#") && !strings.HasPrefix(string(data), tt.before) {
				t.Fatalf("lost the user's comment: %q", data)
			}
		})
	}
}

func TestGooseKeyLoginRefusesValuesSharedThroughAnAnchor(t *testing.T) {
	stubDeviceEnvironment(t)
	t.Setenv("ANTHROPIC_API_KEY", "")
	root := t.TempDir()
	t.Setenv("GOOSE_PATH_ROOT", root)
	path := filepath.Join(root, "config", "config.yaml")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, before := range []string{
		"providers: {anthropic: &entry null}\nsaved: *entry\n",
		"providers: {anthropic: {enabled: &choice false}}\nGOOSE_TELEMETRY_ENABLED: *choice\n",
		"providers: {anthropic: &entry {enabled: false, configured: false, model: old}, openai: *entry}\n",
		"providers: {anthropic: {enabled: {inner: &a 1}}}\nother: *a\n",
		"GOOSE_MODEL: {inner: &a 1}\nother: *a\n",
	} {
		if err := os.WriteFile(path, []byte(before), 0o600); err != nil {
			t.Fatal(err)
		}
		svc := NewWithAgentResolver(foundExecutable("goose"), nil, nil, t.TempDir())
		if _, err := svc.StartLoginWithModel(t.Context(), "goose", "env_ANTHROPIC_API_KEY", "test-secret", "m"); err == nil {
			t.Fatalf("accepted %q", before)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != before {
			t.Fatalf("config = %q, %v; want it unchanged", data, err)
		}
	}
}
