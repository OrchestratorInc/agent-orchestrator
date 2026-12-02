package telemetry

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type projectKeyFixture struct {
	// Cases are the AO Cloud form (unsalted), which the daemon never computes.
	Cases []struct {
		ProjectID string  `json:"projectId"`
		Expected  *string `json:"expected"`
	} `json:"cases"`
	// LocalCases are the local project form, salted with the install ID.
	LocalCases []struct {
		InstallID string  `json:"installId"`
		ProjectID string  `json:"projectId"`
		Expected  *string `json:"expected"`
	} `json:"localCases"`
}

func readProjectKeyFixture(t *testing.T) projectKeyFixture {
	t.Helper()
	raw, err := os.ReadFile("../../../../contracts/telemetry/project-key.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture projectKeyFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

// The renderer test reads the same file (frontend/src/renderer/lib/telemetry.test.ts),
// so both implementations agree on every local case.
func TestProjectKeyMatchesTheSharedFixture(t *testing.T) {
	fixture := readProjectKeyFixture(t)
	if len(fixture.LocalCases) == 0 {
		t.Fatal("fixture has no local cases")
	}
	for _, c := range fixture.LocalCases {
		want := ""
		if c.Expected != nil {
			want = *c.Expected
		}
		if got := projectKey(c.InstallID, c.ProjectID); got != want {
			t.Errorf("projectKey(%q, %q) = %q, want %q", c.InstallID, c.ProjectID, got, want)
		}
		if want != "" && (len(want) != projectKeyLength || len(want) != len(sha256String("session"))) {
			t.Errorf("fixture key %q is not the session_id_hash length", want)
		}
	}
}

// A local project's key is salted: never the unsalted cloud form a dictionary
// of project names would reverse, and different on another install.
func TestLocalProjectKeyIsSaltedPerInstall(t *testing.T) {
	fixture := readProjectKeyFixture(t)
	unsalted := map[string]string{}
	for _, c := range fixture.Cases {
		if c.Expected != nil {
			unsalted[c.ProjectID] = *c.Expected
		}
	}
	a := projectKey("install-a", "my-app")
	if a == "" || a == unsalted["my-app"] || a == sha256String("my-app") {
		t.Fatalf("local project_key %q is the unsalted digest", a)
	}
	if b := projectKey("install-b", "my-app"); b == a {
		t.Fatal("two installs share a local project_key")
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
	want := sha256String(ident.InstallID() + ":my-app")
	if props["project_key"] != want {
		t.Fatalf("project_key = %#v, want the install-salted key %q", props["project_key"], want)
	}
	if props["project_key"] == "4c9a75cca717efb68c856f26ba8250737f44e6980d33193c94fa0b8e9cd7618c" {
		t.Fatal("a local project carried the unsalted cloud form of project_key")
	}
	// project_id_hash stays for continuity; the daemon already salted it the
	// same way, so the two agree here.
	if props["project_id_hash"] != want {
		t.Fatalf("project_id_hash = %#v, want the install-salted hash", props["project_id_hash"])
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
	// Without an install ID there is no salt, so no key.
	props = (&PostHogSink{}).properties(ports.TelemetryEvent{Name: "ao.sessions.spawned", ProjectID: &projectID})
	if _, ok := props["project_key"]; ok {
		t.Fatalf("an event exported without an install ID carried project_key: %#v", props["project_key"])
	}
}
