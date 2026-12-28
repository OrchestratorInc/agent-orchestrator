package reviewgateway

import (
	"strings"
	"testing"

	"github.com/getsentry/sentry-go"
)

// TestConvertedErrorCarriesCreationStack checks a production error built in
// this package records the function that created it.
func TestConvertedErrorCarriesCreationStack(t *testing.T) {
	err := func() error {
		_, err := PrepareHostTrustedEnvironment("", "reviewer")
		return err
	}()
	st := sentry.ExtractStacktrace(err)
	if st == nil || len(st.Frames) == 0 {
		t.Fatalf("error %v has no creation stack", err)
	}
	if got := st.Frames[len(st.Frames)-1].Function; !strings.HasSuffix(got, "PrepareHostTrustedEnvironment") {
		t.Fatalf("innermost frame = %q, want PrepareHostTrustedEnvironment", got)
	}
}
