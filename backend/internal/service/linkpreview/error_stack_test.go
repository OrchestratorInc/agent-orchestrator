package linkpreview

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

type failingTransport struct{ err error }

func (f failingTransport) RoundTrip(*http.Request) (*http.Response, error) { return nil, f.err }

func TestErrorCarriesOriginStack(t *testing.T) {
	boom := errors.New("connection refused")
	page, _ := url.Parse("https://example.com/")
	_, _, err := New(&http.Client{Transport: failingTransport{boom}}).fetch(context.Background(), page)
	errorstest.RequireOriginStack(t, err, "service/linkpreview")
	errorstest.RequireStackless(t, ErrFetchFailed)
	if !errors.Is(err, ErrFetchFailed) || !errors.Is(err, boom) {
		t.Fatalf("lost a cause: %v", err)
	}
}
