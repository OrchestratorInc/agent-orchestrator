package controllers

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Agent lists read the model and the effort from the session view.
func TestSessionViewShowsModelAndEffort(t *testing.T) {
	r := httptest.NewRequest("GET", "/api/v1/sessions/mer-1", nil)
	view := sessionView(r, domain.Session{SessionRecord: domain.SessionRecord{
		ID:       "mer-1",
		Metadata: domain.SessionMetadata{Model: "opus", Effort: "high"},
	}})
	if view.Model != "opus" || view.Effort != "high" {
		t.Fatalf("view model and effort = %q, %q; want opus, high", view.Model, view.Effort)
	}
	body, err := json.Marshal(view)
	if err != nil || !strings.Contains(string(body), `"model":"opus"`) || !strings.Contains(string(body), `"effort":"high"`) {
		t.Fatalf("view JSON = %s, %v; want model and effort", body, err)
	}

	// An empty effort means the provider default and is left out.
	view = sessionView(r, domain.Session{SessionRecord: domain.SessionRecord{ID: "mer-2", Metadata: domain.SessionMetadata{Model: "opus"}}})
	if body, _ := json.Marshal(view); strings.Contains(string(body), `"effort"`) {
		t.Fatalf("view JSON = %s; want no effort field", body)
	}
}
