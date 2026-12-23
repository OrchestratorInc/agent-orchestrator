package lifecycle

import (
	"context"
	"strings"
	"testing"

	"github.com/getsentry/sentry-go"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		err := New(newFakeStore(), nil).ApplyActivitySignal(context.Background(), "missing", ports.ActivitySignal{Valid: true, State: domain.ActivityActive})
		if !errors.Is(err, ports.ErrSessionNotFound) {
			t.Fatalf("lost sentinel identity: %v", err)
		}
		return err
	}()
	st := sentry.ExtractStacktrace(err)
	if st == nil || len(st.Frames) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	if got := st.Frames[len(st.Frames)-1].Function; !strings.HasSuffix(got, "(*Manager).ApplyActivitySignal") {
		t.Fatalf("innermost frame = %q, want (*Manager).ApplyActivitySignal", got)
	}
}
