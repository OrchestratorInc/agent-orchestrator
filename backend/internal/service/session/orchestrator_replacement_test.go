package session

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func TestVerifyOrchestratorReplacementInSharedCheckout(t *testing.T) {
	s := &Service{dataDir: t.TempDir()}
	project := domain.ProjectRecord{ID: "repro", Path: t.TempDir()}
	checkout, err := filepath.EvalSymlinks(project.Path)
	if err != nil {
		t.Fatal(err)
	}
	sess := domain.Session{SessionRecord: domain.SessionRecord{
		ID: "repro-4", ProjectID: "repro", Kind: domain.KindOrchestrator,
		Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{WorkspacePath: checkout, WorkspaceRepoPath: checkout, Branch: "work/manual"},
	}}
	if err := s.verifyOrchestratorReplacement(project, sess); err != nil {
		t.Fatal(err)
	}
	sess.Metadata.Branch = "orchestrator/repro-orchestrator"
	sess.Metadata.WorkspacePath = t.TempDir()
	sess.Metadata.WorkspaceRepoPath = sess.Metadata.WorkspacePath
	if err := s.verifyOrchestratorReplacement(project, sess); err == nil {
		t.Fatal("accepted another checkout under the expected branch name")
	}
}

// When another worktree holds the orchestrator branch, the spawn moves to
// <branch>-N. Replacement must accept that branch instead of failing a
// running orchestrator with a 500.
func TestVerifyOrchestratorReplacementBranch(t *testing.T) {
	s := &Service{dataDir: t.TempDir()}
	project := domain.ProjectRecord{ID: "repro"}
	session := func(branch string) domain.Session {
		var sess domain.Session
		sess.ID = "repro-4"
		sess.Kind = domain.KindOrchestrator
		sess.Metadata.Branch = branch
		return sess
	}

	// New sessions get orchestrator/; ao/ from before the rename is still accepted.
	for _, branch := range []string{"", "orchestrator/repro-orchestrator", "orchestrator/repro-orchestrator-2", "orchestrator/repro-orchestrator-13", "ao/repro-orchestrator", "ao/repro-orchestrator-2", "ao/repro-orchestrator-13"} {
		if err := s.verifyOrchestratorReplacement(project, session(branch)); err != nil {
			t.Errorf("branch %q: unexpected error: %v", branch, err)
		}
	}

	for _, branch := range []string{"ao/repro-orchestrator-", "ao/repro-orchestrator-x", "ao/repro-orchestrator2", "ao/other-orchestrator", "orchestrator/repro-orchestrator-", "orchestrator/other-orchestrator", "other/repro-orchestrator", "main"} {
		err := s.verifyOrchestratorReplacement(project, session(branch))
		var apiErr *apierr.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "ORCHESTRATOR_REPLACEMENT_UNVERIFIED" {
			t.Errorf("branch %q: got %v, want ORCHESTRATOR_REPLACEMENT_UNVERIFIED", branch, err)
		}
	}
}
