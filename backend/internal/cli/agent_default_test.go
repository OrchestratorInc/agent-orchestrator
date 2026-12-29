package cli

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestAgentDefaultShowSetAndStandalone(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var bodies []map[string]any
	settings := `{"harnessDefaults":{"codex":{"defaultModel":"gpt-5","defaultEffort":"high"},"aider":{"disabledModels":["x"]}},"standaloneDefault":{"agent":"claude-code","model":"opus"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		if r.Method != http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/settings") {
			var body map[string]any
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &body)
			bodies = append(bodies, body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, settings)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "agent", "default")
	if err != nil {
		t.Fatalf("show: %v %s", err, errOut)
	}
	for _, want := range []string{"claude-code", "opus", "codex", "gpt-5", "high"} {
		if !strings.Contains(out, want) {
			t.Fatalf("show output missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "aider") {
		t.Fatalf("an agent with no default model is listed:\n%s", out)
	}
	if _, errOut, err := executeCLI(t, deps, "agent", "default", "set", "codex", "--model", "gpt-5"); err != nil {
		t.Fatalf("set: %v %s", err, errOut)
	}
	if _, errOut, err := executeCLI(t, deps, "agent", "default", "standalone", "--agent", "codex", "--model", "gpt-5"); err != nil {
		t.Fatalf("standalone: %v %s", err, errOut)
	}
	for _, args := range [][]string{
		{"agent", "default", "standalone"},
		{"agent", "default", "standalone", "--agent", " "},
		{"agent", "default", "standalone", "--clear", "--model", "opus"},
		{"agent", "default", "standalone", "--clear", "--effort", "high"},
		{"agent", "default", "set", "codex"},
		{"agent", "default", "clear"},
	} {
		var usage usageError
		if _, _, err := executeCLI(t, deps, args...); !errors.As(err, &usage) {
			t.Fatalf("%v: error = %v, want a usage error (exit 2)", args, err)
		}
	}
	wantRequests := []string{
		"GET /api/v1/settings",
		"PATCH /api/v1/settings/harness-defaults/codex",
		"PUT /api/v1/settings/standalone-default",
	}
	if !reflect.DeepEqual(requests, wantRequests) {
		t.Fatalf("requests = %#v", requests)
	}
	wantBodies := []map[string]any{
		{"defaultModel": "gpt-5"},
		{"agent": "codex", "model": "gpt-5"},
	}
	if !reflect.DeepEqual(bodies, wantBodies) {
		t.Fatalf("bodies = %#v", bodies)
	}
}

func TestAgentDefaultTakesHost(t *testing.T) {
	root := NewRootCommand(Deps{})
	cmd, _, err := root.Find([]string{"agent", "default", "set"})
	if err != nil || cmd.Flag("host") == nil {
		t.Fatalf("ao agent default set has no --host flag: %v", err)
	}
}
