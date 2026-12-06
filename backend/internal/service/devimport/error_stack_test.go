package devimport

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	boom := errors.New("source store is locked")
	m := New(Deps{TargetDataDir: t.TempDir(), OpenSource: func(context.Context, string) (SourceStore, error) { return nil, boom }})
	_, err := m.RunProjects(context.Background(), RunInput{SourceDataDir: t.TempDir()})
	errorstest.RequireOriginStack(t, err, "service/devimport")
	if !errors.Is(err, boom) {
		t.Fatalf("lost the source store cause: %v", err)
	}
}
