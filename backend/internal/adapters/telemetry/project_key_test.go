package telemetry

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The renderer test reads the same file (frontend/src/renderer/lib/telemetry.test.ts),
// so both implementations agree on every case.
func TestProjectKeyMatchesTheSharedFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/telemetry/project-key.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			ProjectID string  `json:"projectId"`
			Expected  *string `json:"expected"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("fixture has no cases")
	}
	for _, c := range fixture.Cases {
		want := ""
		if c.Expected != nil {
			want = *c.Expected
		}
		if got := projectKey(c.ProjectID); got != want {
			t.Errorf("projectKey(%q) = %q, want %q", c.ProjectID, got, want)
		}
		if want != "" && (len(want) != projectKeyLength || len(want) != len(sha256String("session"))) {
			t.Errorf("fixture key %q is not the session_id_hash length", want)
		}
	}
}

func TestEventsWithAProjectHashAlsoCarryProjectKey(t *testing.T) {
	ident, err := NewIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sink := &PostHogSink{ident: ident}
	projectID := domain.ProjectID("my-app")
	sessionID := domain.SessionID("ao-1")
	props := sink.properties(ports.TelemetryEvent{
		Name:      "ao.sessions.spawned",
		ProjectID: &projectID,
		SessionID: &sessionID,
		// A payload can never set the key: it is stamped from the project.
		Payload: map[string]any{"project_key": "forged", "kind": "worker"},
	})
	if props["project_key"] != "4c9a75cca717efb68c856f26ba8250737f44e6980d33193c94fa0b8e9cd7618c" {
		t.Fatalf("project_key = %#v, want the fixture key for my-app", props["project_key"])
	}
	if props["project_id_hash"] == nil || props["project_id_hash"] == props["project_key"] {
		t.Fatalf("project_id_hash must stay installation salted beside project_key: %#v", props)
	}

	standalone := domain.ProjectID("")
	props = sink.properties(ports.TelemetryEvent{Name: "ao.sessions.spawned", ProjectID: &standalone, SessionID: &sessionID})
	if _, ok := props["project_key"]; ok {
		t.Fatalf("a standalone session carried project_key: %#v", props["project_key"])
	}
	props = sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started"})
	if _, ok := props["project_key"]; ok {
		t.Fatal("an event without a project carried project_key")
	}
}
