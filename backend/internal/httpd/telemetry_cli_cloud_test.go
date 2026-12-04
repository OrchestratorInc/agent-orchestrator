package httpd

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
)

func TestCLICloudRouteKeepsOnlyClosedValues(t *testing.T) {
	sink := &captureSink{}
	r := chi.NewRouter()
	mountTelemetry(r, config.Config{DataDir: t.TempDir()}, sink)

	body := `{"event":"ao.cli.cloud_command","distinctId":"user_01ABC","orgId":"11111111-1111-4111-8111-111111111111",` +
		`"properties":{"command":"cloud session create","outcome":"ok","duration_ms":1250,"auth_kind":"cli_token",` +
		`"client_context":"ci","org_kind":"team","client_version":"0.16.0","os":"linux","arch":"arm64",` +
		`"error_code":"has spaces and text","prompt":"secret prompt","outcome_extra":"x"}}`
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "http://127.0.0.1/internal/telemetry/cli-cloud", strings.NewReader(body)))
	if rec.Code != http.StatusAccepted || len(sink.events) != 1 {
		t.Fatalf("status = %d, events = %#v", rec.Code, sink.events)
	}
	ev := sink.events[0]
	if ev.Name != "ao.cli.cloud_command" || ev.Source != "cli" || ev.DistinctID != "user_01ABC" || ev.Groups["organization"] != "11111111-1111-4111-8111-111111111111" {
		t.Fatalf("event = %#v", ev)
	}
	if ev.Payload["command"] != "cloud session create" || ev.Payload["duration_ms"] != int64(1250) || ev.Payload["client_context"] != "ci" {
		t.Fatalf("payload = %#v", ev.Payload)
	}
	for _, dropped := range []string{"prompt", "outcome_extra", "error_code"} {
		if _, ok := ev.Payload[dropped]; ok {
			t.Fatalf("payload kept %q: %#v", dropped, ev.Payload)
		}
	}
}

func TestCLICloudRouteRefusesOtherEventsAndIdentities(t *testing.T) {
	sink := &captureSink{}
	r := chi.NewRouter()
	mountTelemetry(r, config.Config{DataDir: t.TempDir()}, sink)

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "http://127.0.0.1/internal/telemetry/cli-cloud", strings.NewReader(`{"event":"ao.sessions.spawned","properties":{}}`)))
	if rec.Code != http.StatusBadRequest || len(sink.events) != 0 {
		t.Fatalf("another event: status = %d, events = %d", rec.Code, len(sink.events))
	}
	// An email or free text is never taken as the distinct id or the org.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "http://127.0.0.1/internal/telemetry/cli-cloud", strings.NewReader(`{"event":"ao.cli.login","distinctId":"me@example.com","orgId":"acme","properties":{"method":"device","outcome":"ok"}}`)))
	if rec.Code != http.StatusAccepted || len(sink.events) != 1 || sink.events[0].DistinctID != "" || sink.events[0].Groups != nil {
		t.Fatalf("status = %d, events = %#v", rec.Code, sink.events)
	}
	// Remote callers are refused.
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/internal/telemetry/cli-cloud", strings.NewReader(`{"event":"ao.cli.login","properties":{}}`))
	req.Host = "evil.example"
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("remote caller: status = %d, want 403", rec.Code)
	}
}
