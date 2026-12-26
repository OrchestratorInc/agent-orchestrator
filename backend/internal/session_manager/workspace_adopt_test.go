package sessionmanager

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func adoptSource(t *testing.T, st *fakeStore) string {
	t.Helper()
	dir := t.TempDir()
	st.sessions["mer-0"] = domain.SessionRecord{
		ID: "mer-0", ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		Mode:     domain.SessionModeChat,
		Metadata: domain.SessionMetadata{WorkspacePath: dir, Branch: "feature/source", DiffBaseSHA: "abc"},
	}
	return dir
}

func adoptConfig() ports.SpawnConfig {
	return ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat, Prompt: "handoff note",
		AdoptWorkspace: &ports.SpawnAdoptWorkspace{SourceSessionID: "mer-0"},
	}
}

func TestAdoptStartsTheNewSessionInTheSourceWorktree(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(launcher)
	ws := &fakeWorkspace{}
	m.workspace = ws
	dir := adoptSource(t, st)

	rec, _, _, err := m.Spawn(context.Background(), adoptConfig())
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if ws.createCount != 0 {
		t.Fatalf("a new worktree was made: %d", ws.createCount)
	}
	if rec.Metadata.WorkspacePath != dir || rec.Metadata.Branch != "feature/source" {
		t.Fatalf("new session works in %q on %q, want %q on feature/source", rec.Metadata.WorkspacePath, rec.Metadata.Branch, dir)
	}
	if len(launcher.started) != 1 || launcher.started[0].WorkspacePath != dir {
		t.Fatalf("started = %+v", launcher.started)
	}
	if rec.ID == "mer-0" {
		t.Fatal("the new session reused the id of the source")
	}
}

func TestAdoptRefusesWhatCannotBeShared(t *testing.T) {
	cases := map[string]func(*fakeStore, string){
		"missing source": func(st *fakeStore, _ string) { delete(st.sessions, "mer-0") },
		"other project": func(st *fakeStore, _ string) {
			rec := st.sessions["mer-0"]
			rec.ProjectID = "other"
			st.sessions["mer-0"] = rec
		},
		"no branch": func(st *fakeStore, _ string) {
			rec := st.sessions["mer-0"]
			rec.Metadata.Branch = ""
			st.sessions["mer-0"] = rec
		},
		"worktree gone": func(_ *fakeStore, dir string) { _ = os.RemoveAll(dir) },
		"multi repo": func(st *fakeStore, _ string) {
			rec := st.sessions["mer-0"]
			rec.Metadata.WorkspaceRepoPath = "/repo"
			st.sessions["mer-0"] = rec
		},
	}
	for name, edit := range cases {
		t.Run(name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(launcher)
			ws := &fakeWorkspace{}
			m.workspace = ws
			dir := adoptSource(t, st)
			edit(st, dir)
			_, _, _, err := m.Spawn(context.Background(), adoptConfig())
			if !errors.Is(err, ErrAdoptWorkspaceUnavailable) {
				t.Fatalf("err = %v, want ErrAdoptWorkspaceUnavailable", err)
			}
			if ws.createCount != 0 || len(launcher.started) != 0 {
				t.Fatalf("created=%d started=%d", ws.createCount, len(launcher.started))
			}
		})
	}
}

// A failed start must never remove a worktree the new session did not make,
// even when the source session is stopped and so does not hold it any more.
func TestAdoptFailedStartKeepsTheSourceWorktree(t *testing.T) {
	launcher := &recordingLauncher{startErr: errors.New("agent did not start")}
	m, st, _ := newChatManager(launcher)
	ws := &fakeWorkspace{}
	m.workspace = ws
	dir := adoptSource(t, st)
	src := st.sessions["mer-0"]
	src.IsTerminated = true
	st.sessions["mer-0"] = src

	if _, _, _, err := m.Spawn(context.Background(), adoptConfig()); err == nil {
		t.Fatal("want an error")
	}
	if ws.destroyed != 0 {
		t.Fatalf("the source worktree was destroyed %d times", ws.destroyed)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("the source worktree is gone: %v", err)
	}
}
