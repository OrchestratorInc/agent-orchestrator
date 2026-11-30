package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type mcpAppsServer struct {
	mu       sync.Mutex
	requests []string
}

// all returns the API requests, leaving out the CLI's own telemetry.
func (s *mcpAppsServer) all() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, r := range s.requests {
		if strings.Contains(r, " /api/v1/") {
			out = append(out, r)
		}
	}
	return out
}

func newMCPAppsServer(t *testing.T) (*httptest.Server, *mcpAppsServer) {
	t.Helper()
	log := &mcpAppsServer{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.mu.Lock()
		log.requests = append(log.requests, r.Method+" "+r.URL.Path)
		log.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/mcp/pairing-code":
			_, _ = io.WriteString(w, `{"code":"Ab3dEf9h","expiresAt":"2026-11-28T12:10:00Z"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/mcp/apps":
			_, _ = io.WriteString(w, `{"apps":[{"id":"g_1","name":"Claude Code","access":"full","connectedAt":"2026-11-28T12:00:00Z","lastUsedAt":"2026-11-28T12:05:00Z"},`+
				`{"id":"g_2","name":"MCP Inspector","access":"read","connectedAt":"2026-11-28T12:00:00Z","lastUsedAt":"2026-11-28T12:00:00Z"}]}`)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/mcp/apps/g_1":
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, log
}

func TestMCPPair(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := newMCPAppsServer(t)
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "mcp", "pair")
	if err != nil {
		t.Fatalf("mcp pair: %v\n%s", err, errOut)
	}
	if !strings.Contains(out, "Approval code: Ab3dEf9h") {
		t.Fatalf("output = %s", out)
	}
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "mcp", "pair", "--json")
	var res mcpPairingCodeDTO
	if err != nil || json.Unmarshal([]byte(out), &res) != nil || res.Code != "Ab3dEf9h" {
		t.Fatalf("json = %s %v", out, err)
	}
	if got := log.all(); len(got) != 2 || got[0] != "POST /api/v1/mcp/pairing-code" {
		t.Fatalf("requests = %v", got)
	}
}

func TestMCPAppsList(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := newMCPAppsServer(t)
	writeRunFileFor(t, cfg, srv)
	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "mcp", "apps")
	if err != nil {
		t.Fatalf("mcp apps: %v\n%s", err, errOut)
	}
	for _, want := range []string{"ID", "g_1", "Claude Code", "Full", "g_2", "Read only"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output lacks %q:\n%s", want, out)
		}
	}
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "mcp", "apps", "--json")
	var res mcpAppsDTO
	if err != nil || json.Unmarshal([]byte(out), &res) != nil || len(res.Apps) != 2 {
		t.Fatalf("json = %s %v", out, err)
	}
}

func TestMCPAppsRevoke(t *testing.T) {
	for _, tc := range []struct {
		name      string
		args      []string
		input     string
		wantOut   string
		wantDel   bool
		wantUsage bool
	}{
		{name: "yes flag", args: []string{"g_1", "--yes"}, wantOut: "Revoked Claude Code.", wantDel: true},
		// Without a terminal there is no prompt, so a script must pass --yes.
		{name: "no terminal", args: []string{"g_1"}, input: "y\n", wantOut: "pass --yes"},
		{name: "unknown id", args: []string{"g_9", "--yes"}, wantUsage: true},
		{name: "missing id", args: nil, wantUsage: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, log := newMCPAppsServer(t)
			writeRunFileFor(t, cfg, srv)
			args := append([]string{"mcp", "apps", "revoke"}, tc.args...)
			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, In: strings.NewReader(tc.input)}, args...)
			var usage usageError
			if tc.wantUsage {
				if !errors.As(err, &usage) {
					t.Fatalf("err = %v, want a usage error", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("revoke: %v", err)
			}
			if !strings.Contains(out, tc.wantOut) {
				t.Fatalf("output = %q, want %q", out, tc.wantOut)
			}
			deleted := strings.Contains(strings.Join(log.all(), ","), "DELETE /api/v1/mcp/apps/g_1")
			if deleted != tc.wantDel {
				t.Fatalf("deleted = %v, requests = %v", deleted, log.all())
			}
		})
	}
}

func TestMCPURL(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := newMCPAppsServer(t)
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "mcp", "url")
	if err != nil {
		t.Fatal(err)
	}
	address := fmt.Sprintf("http://localhost:%d/api/v1/mcp", serverPort(t, srv.URL))
	if !strings.HasPrefix(out, address+"\n") || !strings.Contains(out, "claude mcp add --transport http --scope user orchestrator "+address) {
		t.Fatalf("output = %s", out)
	}

	// A run-file left behind by a daemon that has stopped prints no address.
	srv.Close()
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return false }}, "mcp", "url")
	if !errors.Is(err, errDaemonNotRunning) || !strings.Contains(err.Error(), "stale run-file") || strings.Contains(out, "/api/v1/mcp") {
		t.Fatalf("stale run-file: out = %q, err = %v", out, err)
	}

	setConfigEnv(t)
	if _, _, err := executeCLI(t, Deps{}, "mcp", "url"); !errors.Is(err, errDaemonNotRunning) {
		t.Fatalf("without a daemon: %v", err)
	}
}
