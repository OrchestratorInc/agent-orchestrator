package session

import (
	"errors"
	"fmt"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// A made-up ID: no real one exists yet.
func mappingTestID(t *testing.T) errid.ID {
	t.Helper()
	id, ok := errid.Parse("1418000121")
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}
	return id
}

// The mappers build a fresh API error from the original's text, so the
// original's chain is gone. The ID must be carried across.
func TestMappersKeepTheErrorID(t *testing.T) {
	id := mappingTestID(t)
	place := errid.New(id, "fatal: a branch named 'x' already exists")
	alreadyMapped := apierr.Conflict("AUTO_SPAWN_PAUSED", "paused", nil)

	for name, tc := range map[string]struct {
		mapped   error
		wantCode string
	}{
		"spawn stage sentinel": {
			toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrWorkspaceCreate, place)),
			"WORKSPACE_CREATE_FAILED",
		},
		"runtime stage sentinel": {
			toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrRuntimeCreate, place)),
			"RUNTIME_CREATE_FAILED",
		},
		"inner sentinel through toAPIError": {
			toSpawnAPIError(fmt.Errorf("spawn s1: %w", errid.Wrap(id, ports.ErrWorkspaceBranchNotFetched))),
			"",
		},
		"already mapped inside the chain": {
			toSpawnAPIError(fmt.Errorf("gate: %w", errors.Join(alreadyMapped, place))),
			"AUTO_SPAWN_PAUSED",
		},
		"toAPIError": {
			toAPIError(errid.Wrap(id, sessionmanager.ErrNotFound)),
			"SESSION_NOT_FOUND",
		},
		"unrecognized passes through": {
			toAPIError(fmt.Errorf("storage: %w", place)),
			"",
		},
	} {
		if got, ok := errid.Of(tc.mapped); !ok || got != id {
			t.Errorf("%s: Of(mapped) = %q, %v; want %q", name, got, ok, id)
		}
		if tc.wantCode == "" {
			continue
		}
		var apiErr *apierr.Error
		if !errors.As(tc.mapped, &apiErr) || apiErr.Code != tc.wantCode {
			t.Errorf("%s: mapped = %v, want code %s", name, tc.mapped, tc.wantCode)
		}
	}
	if alreadyMapped.OriginID != "" {
		t.Error("an already-mapped error was changed in place")
	}
}

// An error with no ID maps exactly as before: the same error, no ID.
func TestMappersAddNoIDWhenThereIsNone(t *testing.T) {
	raw := fmt.Errorf("spawn s1: %w: boom", sessionmanager.ErrRuntimeCreate)
	mapped := toSpawnAPIError(raw)
	if id, ok := errid.Of(mapped); ok {
		t.Fatalf("an ID appeared: %q", id)
	}
	already := apierr.Conflict("AUTO_SPAWN_PAUSED", "paused", nil)
	if got := toSpawnAPIError(fmt.Errorf("gate: %w", already)); got != error(already) { //nolint:errorlint // identity: an already-mapped error comes back as it is
		t.Fatalf("an already-mapped error with no ID was replaced: %v", got)
	}
}

// KeepID sets a field, not Cause, so error_type and the old name are what they
// were before the ID existed.
func TestKeptIDLeavesErrorTypeAndCodeAlone(t *testing.T) {
	id := mappingTestID(t)
	withoutID := toSpawnAPIError(fmt.Errorf("spawn s1: %w: boom", sessionmanager.ErrWorkspaceCreate))
	withID := toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrWorkspaceCreate, errid.New(id, "boom")))

	if got, want := telemetrymeta.ErrorType(withID), telemetrymeta.ErrorType(withoutID); got != want || got != "api_error" {
		t.Fatalf("error_type = %q with an ID, %q without; want api_error for both", got, want)
	}
	kindWith, codeWith := telemetrymeta.ErrorKindAndCode(withID)
	kindWithout, codeWithout := telemetrymeta.ErrorKindAndCode(withoutID)
	if kindWith != kindWithout || codeWith != codeWithout {
		t.Fatalf("kind and code = %s %s with an ID, %s %s without", kindWith, codeWith, kindWithout, codeWithout)
	}
	if withID.Error() != withoutID.Error() {
		t.Fatalf("message = %q with an ID, %q without", withID.Error(), withoutID.Error())
	}
	var apiErr *apierr.Error
	if !errors.As(withID, &apiErr) || apiErr.Cause != nil {
		t.Fatalf("the kept ID set a cause: %#v", apiErr)
	}
}

// The ID survives redaction and then the mapper: the two layers on the spawn
// path that drop the error chain.
func TestErrorIDSurvivesRedactionAndMapping(t *testing.T) {
	id := mappingTestID(t)
	env := map[string]string{"API_KEY": "sk-very-secret"}
	place := errid.New(id, "agent rejected key sk-very-secret")
	redacted := agentlaunch.RedactError(place, env)
	mapped := toSpawnAPIError(fmt.Errorf("spawn s1: %w: %w", sessionmanager.ErrRuntimeCreate, redacted))

	if got, ok := errid.Of(mapped); !ok || got != id {
		t.Fatalf("Of(mapped) = %q, %v; want %q", got, ok, id)
	}
	if got := mapped.Error(); got != "spawn s1: runtime: agent rejected key [REDACTED]" {
		t.Fatalf("mapped text = %q", got)
	}
}
