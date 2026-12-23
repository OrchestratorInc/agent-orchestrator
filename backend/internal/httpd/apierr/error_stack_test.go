package apierr_test

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

var errSentinel = apierr.Conflict("SENTINEL", "sentinel", nil)

func TestConstructorsRecordTheCallerStack(t *testing.T) {
	cause := errors.New("disk full")
	for name, err := range map[string]*apierr.Error{
		"New":             apierr.New(apierr.KindConflict, "C", "m", nil),
		"Invalid":         apierr.Invalid("C", "m", nil),
		"NotFound":        apierr.NotFound("C", "m"),
		"Conflict":        apierr.Conflict("C", "m", nil),
		"Forbidden":       apierr.Forbidden("C", "m"),
		"TooManyRequests": apierr.TooManyRequests("C", "m"),
		"NotImplemented":  apierr.NotImplemented("C", "m"),
		"Unavailable":     apierr.Unavailable("C", "m"),
		"Internal":        apierr.Internal("C", "m"),
		"InternalCause":   apierr.InternalCause("C", "m", cause),
	} {
		t.Run(name, func(t *testing.T) {
			errorstest.RequireOriginStack(t, err, "httpd/apierr_test")
		})
	}
}

func TestInternalCauseKeepsTheCause(t *testing.T) {
	cause := errors.New("disk full")
	err := apierr.InternalCause("C", "m", cause)
	if !errors.Is(err, cause) {
		t.Fatal("cause lost")
	}
	if err.Error() != "m" {
		t.Fatalf("message = %q", err.Error())
	}
}

func TestPackageSentinelsStayStackless(t *testing.T) {
	errorstest.RequireStackless(t, errSentinel)
}
