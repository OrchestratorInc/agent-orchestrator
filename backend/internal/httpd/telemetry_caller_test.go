package httpd

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func telemetryCallerRouter(t *testing.T) (http.Handler, *captureSink, string) {
	t.Helper()
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, err := access.NewGrant(access.LevelRead, nil, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	_, secret, err := registry.Create("outside", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	sink := &captureSink{}
	r := NewRouterWithControl(config.Config{DataDir: t.TempDir(), Telemetry: config.TelemetryConfig{Events: true}}, discardLogger(), nil, APIDeps{Telemetry: sink, Access: registry}, ControlDeps{})
	return r, sink, secret
}

func postTelemetry(t *testing.T, r http.Handler, host, path, body string, headers map[string]string) int {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "http://"+host+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec.Code
}

func eventsNamed(events []ports.TelemetryEvent, name string) []ports.TelemetryEvent {
	var out []ports.TelemetryEvent
	for _, ev := range events {
		if ev.Name == name {
			out = append(out, ev)
		}
	}
	return out
}

func TestTelemetryCountsTokenAndSessionCallersAsAgents(t *testing.T) {
	r, sink, secret := telemetryCallerRouter(t)
	for _, tc := range []struct {
		name          string
		headers       map[string]string
		actor, caller string
	}{
		{"a terminal with no token", nil, "user", "none"},
		{"an agent token", map[string]string{"Authorization": "Bearer " + secret}, "agent", "token"},
		{"an Orchestrator session", map[string]string{caller.Header: "ao-1"}, "agent", "session"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sink.events = nil
			if code := postTelemetry(t, r, "127.0.0.1:3001", "/internal/telemetry/cli-invoked", `{"command":"start","commandPath":"ao task start","actorType":"user"}`, tc.headers); code != http.StatusAccepted {
				t.Fatalf("cli-invoked status = %d, want 202", code)
			}
			invoked := eventsNamed(sink.events, "ao.cli.invoked")
			if len(invoked) != 1 || invoked[0].Payload["actor_type"] != tc.actor || invoked[0].Payload["caller"] != tc.caller {
				t.Fatalf("ao.cli.invoked = %+v, want actor_type %s and caller %s", invoked, tc.actor, tc.caller)
			}
			if active := len(eventsNamed(sink.events, "ao.cli.active")); (active == 1) != (tc.actor == "user") {
				t.Fatalf("ao.cli.active events = %d; only a person counts as an active CLI user", active)
			}

			if code := postTelemetry(t, r, "127.0.0.1:3001", "/internal/telemetry/mcp-tool-called", `{"tool":"session_spawn","outcome":"ok"}`, tc.headers); code != http.StatusAccepted {
				t.Fatalf("mcp-tool-called status = %d, want 202", code)
			}
			called := eventsNamed(sink.events, "ao.mcp_tools.called")
			if len(called) != 1 {
				t.Fatalf("ao.mcp_tools.called events = %d, want 1", len(called))
			}
			want := map[string]any{"tool": "session_spawn", "outcome": "ok", "actor_type": tc.actor, "caller": tc.caller}
			for key, value := range want {
				if called[0].Payload[key] != value {
					t.Fatalf("ao.mcp_tools.called %s = %#v, want %#v (payload %+v)", key, called[0].Payload[key], value, called[0].Payload)
				}
			}
			if len(called[0].Payload) != len(want) {
				t.Fatalf("ao.mcp_tools.called payload = %+v, want only %v", called[0].Payload, want)
			}
		})
	}
}

func TestMCPToolCalledRouteCapsAndClosesItsValues(t *testing.T) {
	r, sink, _ := telemetryCallerRouter(t)
	post := func(body string) int {
		return postTelemetry(t, r, "127.0.0.1:3001", "/internal/telemetry/mcp-tool-called", body, nil)
	}

	for range 3 {
		if code := post(`{"tool":"session_read","outcome":"ok"}`); code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202", code)
		}
	}
	if code := post(`{"tool":"session_read","outcome":"error"}`); code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", code)
	}
	if got := len(eventsNamed(sink.events, "ao.mcp_tools.called")); got != 2 {
		t.Fatalf("events = %d, want 2: one per tool, outcome and caller each UTC day", got)
	}

	for _, c := range []struct{ sent, want string }{{"Drop Table; --", "other"}, {"customer_acme", "other"}, {"click", "click"}} {
		if code := post(`{"tool":"` + c.sent + `","outcome":"error"}`); code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202", code)
		}
		if last := sink.events[len(sink.events)-1]; last.Payload["tool"] != c.want {
			t.Fatalf("tool %q = %#v, want %q", c.sent, last.Payload["tool"], c.want)
		}
	}

	for _, body := range []string{`{"tool":"session_read","outcome":"maybe"}`, `{"tool":"session_read"}`, `{"tool":"session_read","outcome":"ok","args":{}}`, `{"tool":"` + strings.Repeat("x", 2048) + `","outcome":"ok"}`} {
		if code := post(body); code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400", body, code)
		}
	}
	if code := postTelemetry(t, r, "evil.example", "/internal/telemetry/mcp-tool-called", `{"tool":"session_read","outcome":"ok"}`, nil); code != http.StatusForbidden {
		t.Fatalf("non-loopback status = %d, want 403", code)
	}
}

func TestTelemetryRoutesRecordNothingWithEventsOff(t *testing.T) {
	sink := &captureSink{}
	dataDir := t.TempDir()
	r := NewRouterWithControl(config.Config{DataDir: dataDir}, discardLogger(), nil, APIDeps{Telemetry: sink}, ControlDeps{})
	session := map[string]string{caller.Header: "ao-1"}
	for path, body := range map[string]string{
		"/internal/telemetry/cli-invoked":     `{"command":"whoami","commandPath":"ao whoami","actorType":"user"}`,
		"/internal/telemetry/mcp-tool-called": `{"tool":"session_read","outcome":"ok"}`,
	} {
		if code := postTelemetry(t, r, "127.0.0.1:3001", path, body, session); code != http.StatusAccepted {
			t.Fatalf("%s status = %d, want 202", path, code)
		}
	}
	if len(sink.events) != 0 {
		t.Fatalf("events = %+v, want none", sink.events)
	}
	if _, err := os.Stat(filepath.Join(dataDir, cliTelemetryStateFile)); !os.IsNotExist(err) {
		t.Fatalf("daily reservation file exists (err=%v), want none with events off", err)
	}
}
