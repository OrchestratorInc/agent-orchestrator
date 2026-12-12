package devimport

import (
	"context"
	"errors"
	"io"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

type failingStore struct{}

func (failingStore) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{}, false, io.EOF
}
func (failingStore) ListProjects(context.Context) ([]domain.ProjectRecord, error) { return nil, io.EOF }
func (failingStore) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return nil, io.EOF
}
func (failingStore) ImportWorkspaceProject(context.Context, domain.ProjectRecord, []domain.WorkspaceRepoRecord) error {
	return io.EOF
}

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := Run(context.Background(), failingStore{}, failingStore{}, Options{})
	errorstest.RequireOriginStack(t, err, "devimport")
	if !errors.Is(err, io.EOF) {
		t.Fatalf("lost the store cause: %v", err)
	}
}
