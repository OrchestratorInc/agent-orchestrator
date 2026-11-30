package telemetrymeta

import (
	"errors"
	"fmt"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

func TestFingerprintWithID(t *testing.T) {
	first, _ := errid.Parse("1418000121")
	second, _ := errid.Parse("1418000122")
	parts := []string{"httpd", "http_request", "POST", "/api/v1/sessions", "WORKSPACE_CREATE_FAILED"}
	plain := Fingerprint(parts...)

	if got := FingerprintWithID(errors.New("no id"), parts...); got != plain {
		t.Errorf("an error with no ID changed the fingerprint: %s, want %s", got, plain)
	}
	if got := FingerprintWithID(nil, parts...); got != plain {
		t.Errorf("a nil error changed the fingerprint: %s, want %s", got, plain)
	}
	a := FingerprintWithID(fmt.Errorf("spawn: %w", errid.New(first, "x")), parts...)
	b := FingerprintWithID(errid.New(second, "x"), parts...)
	if a == plain || b == plain || a == b || len(a) != 16 {
		t.Errorf("fingerprints = %s (first ID), %s (second ID), %s (no ID); want three different 16-char digests", a, b, plain)
	}
	if again := FingerprintWithID(errid.New(first, "other text"), parts...); again != a {
		t.Errorf("the same ID gave two fingerprints: %s and %s", a, again)
	}
	if parts[len(parts)-1] != "WORKSPACE_CREATE_FAILED" || len(parts) != 5 {
		t.Errorf("the caller's parts were changed: %v", parts)
	}
}
