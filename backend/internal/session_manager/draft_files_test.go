package sessionmanager

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A file attached to an unsent brief belongs to the brief. It must reach the
// task however the worktrees prepared meanwhile came and went.
func TestDraftFilesReachTheTaskWhateverWorktreeItGets(t *testing.T) {
	for _, test := range []struct {
		name  string
		token func(t *testing.T, m *Manager, project domain.ProjectRecord) domain.TaskPreparationToken
	}{
		{"no worktree prepared", func(*testing.T, *Manager, domain.ProjectRecord) domain.TaskPreparationToken { return "" }},
		{"prepared worktree", func(t *testing.T, m *Manager, project domain.ProjectRecord) domain.TaskPreparationToken {
			token, err := m.PrepareTaskWorkspace(context.Background(), project)
			if err != nil {
				t.Fatal(err)
			}
			return token
		}},
		{"expired worktree", func(t *testing.T, m *Manager, project domain.ProjectRecord) domain.TaskPreparationToken {
			token, err := m.PrepareTaskWorkspace(context.Background(), project)
			if err != nil {
				t.Fatal(err)
			}
			if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
				t.Fatal(err)
			}
			return token
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := context.Background()
			m, st, _ := newChatManager(t, &recordingLauncher{})
			m.runBackground = func(work func()) { work() }
			m.workspace.(*fakeWorkspace).path = t.TempDir()

			refs, err := m.StageAttachments(ctx, attachmentstore.DraftFilesID, []ports.SpawnAttachment{
				{Ext: ".x_foo.vnd-1", Data: []byte("named")}, {Ext: ".png", Data: []byte("from another draft")},
			})
			if err != nil {
				t.Fatal(err)
			}
			rec, _, _, err := m.Spawn(ctx, ports.SpawnConfig{
				ProjectID: "mer", Kind: domain.KindWorker, Prompt: "Match " + refs[0] + ".",
				TaskPreparation: test.token(t, m, st.projects["mer"]),
			})
			if err != nil {
				t.Fatal(err)
			}
			worktree := func(ref string) string { return filepath.Join(rec.Metadata.WorkspacePath, filepath.FromSlash(ref)) }
			if got, err := os.ReadFile(worktree(refs[0])); err != nil || !bytes.Equal(got, []byte("named")) {
				t.Fatalf("the brief's image in the worktree = %q, %v", got, err)
			}
			if _, err := os.Stat(worktree(refs[1])); !os.IsNotExist(err) {
				t.Fatalf("a file the brief does not name came along: %v", err)
			}
		})
	}
}

// A brief left open keeps its files, a removed one is deleted at once, and one
// that is gone is named so the composer can say so.
func TestDraftFilesWaitAsLongAsTheirBriefIsOpened(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newChatManager(t, &recordingLauncher{})
	now := time.Now()
	m.clock = func() time.Time { return now }
	stage := func() string {
		refs, err := m.StageAttachments(ctx, attachmentstore.DraftFilesID, []ports.SpawnAttachment{{Ext: ".png", Data: []byte("x")}})
		if err != nil {
			t.Fatal(err)
		}
		return refs[0]
	}
	open, abandoned, removed := stage(), stage(), stage()
	if missing, err := m.UpdateAttachmentLeases(ctx, attachmentstore.DraftFilesID, []string{removed}, []string{open, removed}); err != nil || !slices.Equal(missing, []string{removed}) {
		t.Fatalf("missing = %v, %v; want the removed file", missing, err)
	}
	for range 3 {
		now = now.Add(attachmentstore.DraftFileTTL * 2 / 3)
		if missing, err := m.UpdateAttachmentLeases(ctx, attachmentstore.DraftFilesID, nil, []string{open}); err != nil || len(missing) != 0 {
			t.Fatalf("missing = %v, %v; want the open brief's file kept", missing, err)
		}
		stage()
	}
	if missing, err := m.UpdateAttachmentLeases(ctx, attachmentstore.DraftFilesID, nil, []string{abandoned}); err != nil || len(missing) != 1 {
		t.Fatalf("missing = %v, %v; want the abandoned file swept", missing, err)
	}
}

// A start that fails before its prepared worktree becomes the task leaves no
// copies behind, and the draft keeps its file for another try.
func TestFailedStartRemovesItsCopiesOfDraftFiles(t *testing.T) {
	ctx := context.Background()
	m, st, _ := newChatManager(t, &recordingLauncher{})
	token, err := m.PrepareTaskWorkspace(ctx, st.projects["mer"])
	if err != nil {
		t.Fatal(err)
	}
	refs, err := m.StageAttachments(ctx, attachmentstore.DraftFilesID, []ports.SpawnAttachment{{Ext: ".png", Data: []byte("x")}})
	if err != nil {
		t.Fatal(err)
	}
	id, name := domain.SessionID(token), filepath.Base(refs[0])
	if took, err := m.takeDraftFiles(ctx, id, refs[0]); err != nil || !took {
		t.Fatalf("takeDraftFiles = %v, %v", took, err)
	}
	if err := m.CancelTaskPreparation(ctx, token); err != nil {
		t.Fatal(err)
	}
	for owner, want := range map[domain.SessionID]bool{id: false, attachmentstore.DraftFilesID: true} {
		if got, err := m.attachments.Exists(ctx, owner, name); err != nil || got != want {
			t.Errorf("file kept for %s = %v, %v; want %v", owner, got, err, want)
		}
	}
}
