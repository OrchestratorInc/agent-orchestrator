package cdc

import (
	"context"
	"errors"
	"io"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

type failingSource struct{}

func (failingSource) EventsAfter(context.Context, int64, int) ([]Event, error) { return nil, io.EOF }
func (failingSource) LatestSeq(context.Context) (int64, error)                 { return 0, io.EOF }

func TestErrorCarriesOriginStack(t *testing.T) {
	err := (&Poller{src: failingSource{}}).SeekToHead(context.Background())
	errorstest.RequireOriginStack(t, err, "cdc")
	if !errors.Is(err, io.EOF) {
		t.Fatalf("lost the source cause: %v", err)
	}
}
