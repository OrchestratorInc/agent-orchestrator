package review

import (
	"strings"
	"testing"

	"github.com/getsentry/sentry-go"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/procmem"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		_, err := extendTree(nil, map[int]procmem.Identity{5: {PPID: procmem.UnknownPPID}})
		return err
	}()
	st := sentry.ExtractStacktrace(err)
	if st == nil || len(st.Frames) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	if got := st.Frames[len(st.Frames)-1].Function; !strings.HasSuffix(got, "extendTree") {
		t.Fatalf("innermost frame = %q, want extendTree", got)
	}
}
