package apierr

import (
	"errors"
	"fmt"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func testID(t *testing.T, s string) errid.ID {
	t.Helper()
	id, ok := errid.Parse(s)
	if !ok {
		t.Fatalf("Parse(%q) failed", s)
	}
	return id
}

func TestKeepIDCarriesTheOriginalID(t *testing.T) {
	id := testID(t, "1418000121")
	original := fmt.Errorf("spawn s1: %w", errid.New(id, "branch exists"))
	mapped := Conflict("WORKSPACE_CREATE_FAILED", original.Error(), map[string]any{"k": "v"})

	kept := KeepID(mapped, original)
	if got, ok := errid.Of(kept); !ok || got != id {
		t.Fatalf("Of(kept) = %q, %v; want %q", got, ok, id)
	}
	var apiErr *Error
	if !errors.As(kept, &apiErr) || apiErr.Code != "WORKSPACE_CREATE_FAILED" || apiErr.Kind != KindConflict ||
		apiErr.Message != mapped.Message || apiErr.Details["k"] != "v" || apiErr.Cause != nil {
		t.Fatalf("kept = %#v, want the mapped error with only the ID added", apiErr)
	}
	if kept.Error() != mapped.Error() {
		t.Fatalf("text changed: %q, want %q", kept.Error(), mapped.Error())
	}
	if mapped.OriginID != "" {
		t.Fatal("KeepID changed the mapped error in place")
	}
}

func TestKeepIDLeavesOtherErrorsAlone(t *testing.T) {
	id, other := testID(t, "1418000121"), testID(t, "1108000300")
	withID := errid.New(id, "x")
	plain := errors.New("plain")
	mapped := Internal("X", "x")
	alreadyKept := &Error{Code: "X", Message: "x", OriginID: other}
	causeHasID := InternalCause("X", "x", errid.New(other, "inner"))
	var nilErr *Error

	for name, tc := range map[string]struct {
		mapped, original error
	}{
		"original has no id":    {mapped, plain},
		"mapped is not an api":  {plain, withID},
		"mapped wraps an api":   {fmt.Errorf("wrap: %w", mapped), withID},
		"mapped already has id": {alreadyKept, withID},
		"mapped cause has id":   {causeHasID, withID},
		"nil mapped":            {nil, withID},
		"typed nil mapped":      {nilErr, withID},
	} {
		if got := KeepID(tc.mapped, tc.original); got != tc.mapped { //nolint:errorlint // identity is the point: the same value must come back
			t.Errorf("%s: KeepID returned a different error: %v", name, got)
		}
	}
	if got, _ := errid.Of(KeepID(alreadyKept, withID)); got != other {
		t.Errorf("an ID already kept was replaced: %q", got)
	}
	if nilErr.ErrorID() != "" {
		t.Error("nil Error must carry no ID")
	}
}
