package envelope

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func TestErrorBodyCarriesTheErrorID(t *testing.T) {
	id, ok := errid.Parse("1418000121") // made up: no real ID exists yet
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}
	mapped := apierr.KeepID(apierr.Conflict("WORKSPACE_CREATE_FAILED", "could not create the worktree", nil), errid.New(id, "x"))

	for name, err := range map[string]error{
		"kept on a mapped error": mapped,
		"wrapped above it":       fmt.Errorf("spawn: %w", mapped),
		"on an unmapped error":   fmt.Errorf("storage: %w", errid.New(id, "disk")),
	} {
		rec := httptest.NewRecorder()
		WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), err)
		var body APIError
		if decodeErr := json.Unmarshal(rec.Body.Bytes(), &body); decodeErr != nil {
			t.Fatal(decodeErr)
		}
		if body.ErrorID != "1418000121" || !strings.Contains(rec.Body.String(), `"errorId":"1418000121"`) {
			t.Errorf("%s: body = %s, want errorId 1418000121", name, rec.Body.String())
		}
		if stream := StreamError(httptest.NewRequest(http.MethodGet, "/api/v1/events", nil), err); stream.ErrorID != "1418000121" {
			t.Errorf("%s: stream error = %+v, want errorId 1418000121", name, stream)
		}
	}

	// No ID: the field is absent, and the body is what it was before.
	rec := httptest.NewRecorder()
	WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), apierr.Conflict("WORKSPACE_CREATE_FAILED", "could not create the worktree", nil))
	if got, want := strings.TrimSpace(rec.Body.String()), `{"error":"conflict","code":"WORKSPACE_CREATE_FAILED","message":"could not create the worktree"}`; got != want {
		t.Errorf("body without an ID = %s, want %s", got, want)
	}
	rec = httptest.NewRecorder()
	WriteError(rec, httptest.NewRequest(http.MethodPost, "/api/v1/sessions", nil), errors.New("boom"))
	if strings.Contains(rec.Body.String(), "errorId") {
		t.Errorf("an errorId appeared on a plain 500: %s", rec.Body.String())
	}
}
