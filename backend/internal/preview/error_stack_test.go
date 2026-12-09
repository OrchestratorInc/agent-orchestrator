package preview

import (
	"errors"
	"net/url"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := previewHost(url.URL{Scheme: "http", Host: "localhost"}, "x", "")
	errorstest.RequireOriginStack(t, err, "preview")
	errorstest.RequireStackless(t, ErrPreviewHostUnsupported)
	if !errors.Is(err, ErrPreviewHostUnsupported) {
		t.Fatalf("lost the sentinel: %v", err)
	}
}
