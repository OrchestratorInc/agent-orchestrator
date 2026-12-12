package browser

import (
	"context"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestAppHighlightGoesToDesktopRuntimeAndValidates(t *testing.T) {
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	runtime := &fakeRuntime{}
	service := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:              "s1",
		RequestedOutput: domain.RequestedOutputOnboarding,
		Metadata:        domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, runtime, authority)

	if _, action, err := service.Execute(context.Background(), "s1", token, "app-highlight", map[string]interface{}{"target": "add-project", "note": "Click here"}); err != nil || action != "app-highlight" || runtime.action != "app-highlight" {
		t.Fatalf("app-highlight action=%q runtime=%q err=%v", action, runtime.action, err)
	}
	for name, args := range map[string]map[string]interface{}{
		"unknown target": {"target": "#sidebar button"},
		"missing target": {},
		"long note":      {"target": "board", "note": strings.Repeat("x", AppHighlightNoteMax+1)},
		"non-text note":  {"target": "board", "note": 3},
	} {
		runtime.action = ""
		if _, _, err := service.Execute(context.Background(), "s1", token, "app-highlight", args); apiErrorCode(err) != "INVALID_ARGUMENT" || runtime.action != "" {
			t.Fatalf("%s: err=%v runtime=%q", name, err, runtime.action)
		}
	}

	runtime.action = ""
	ordinary := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:       "s1",
		Metadata: domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, runtime, authority)
	if _, _, err := ordinary.Execute(context.Background(), "s1", token, "app-highlight", map[string]interface{}{"target": "board"}); apiErrorCode(err) != "APP_HIGHLIGHT_FORBIDDEN" || runtime.action != "" {
		t.Fatalf("ordinary session: err=%v runtime=%q", err, runtime.action)
	}
}
