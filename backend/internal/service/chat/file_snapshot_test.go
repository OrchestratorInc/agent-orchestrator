package chat_test

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// A rollback with files puts the worktree back to the moment the rolled-back turn
// was sent: the first turn's edits stay, the second turn's go.
func TestRollbackWithFilesRestoresTheWorktreeFromBeforeTheTurn(t *testing.T) {
	recorder := newHistoryRecorder()
	workspace := gitWorkspace(t)
	h := newGitHarness(t, recorder, workspace)
	ctx := context.Background()

	// Each turn settles before its files change, so the next turn is sent, and
	// snapshotted, only after them.
	completeTurn(t, h, "first", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	writeWorkspaceFile(t, workspace, "a.txt", "first turn\n")
	second := completeTurn(t, h, "second", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	writeWorkspaceFile(t, workspace, "a.txt", "second turn\n")
	writeWorkspaceFile(t, workspace, "added.txt", "second turn\n")

	preview, err := h.svc.RollbackPreview(ctx, testSession, second)
	if err != nil {
		t.Fatalf("RollbackPreview: %v", err)
	}
	want := []filesnapshot.Change{
		{Path: "a.txt", Kind: filesnapshot.ChangeReverted},
		{Path: "added.txt", Kind: filesnapshot.ChangeRemoved},
	}
	if preview.Unavailable != "" || !reflect.DeepEqual(preview.Changes, want) {
		t.Fatalf("preview = %+v, want restorable %+v", preview, want)
	}

	discarded, err := h.svc.Rollback(ctx, testSession, second, preview.PlanID)
	if err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if discarded != 1 || !reflect.DeepEqual(recorder.rollbackTargets(), []string{"provider-turn-2"}) {
		t.Fatalf("discarded %d, provider rolled back %v; want 1 and provider-turn-2", discarded, recorder.rollbackTargets())
	}
	if got := readWorkspaceFile(t, workspace, "a.txt"); got != "first turn\n" {
		t.Fatalf("a.txt = %q, want the first turn's edit", got)
	}
	if _, err := os.Stat(filepath.Join(workspace, "added.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("added.txt survived the rollback: %v", err)
	}
	// What the restore overwrote is kept under a ref, not left to gc.
	saved := filesnapshot.BeforeRollbackRef(testSession, second)
	if got := gitOutputIn(t, workspace, "show", saved+":added.txt"); got != "second turn" {
		t.Fatalf("added.txt under %s = %q, want the overwritten contents", saved, got)
	}
}

// Files edited after the preview was shown were never listed, so the rollback is
// refused before anything changes and the user is shown the list again.
func TestRollbackWithFilesRefusesWhenTheFilesChangedSinceThePreview(t *testing.T) {
	recorder := newHistoryRecorder()
	workspace := gitWorkspace(t)
	h := newGitHarness(t, recorder, workspace)
	ctx := context.Background()

	turnID := completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	writeWorkspaceFile(t, workspace, "a.txt", "agent edit\n")
	preview, err := h.svc.RollbackPreview(ctx, testSession, turnID)
	if err != nil || len(preview.Changes) != 1 || preview.PlanID == "" {
		t.Fatalf("RollbackPreview = %+v, %v; want a.txt listed with a plan id", preview, err)
	}
	writeWorkspaceFile(t, workspace, "notes.txt", "written while the dialog was open\n")

	if _, err := h.svc.Rollback(ctx, testSession, turnID, preview.PlanID); !errors.Is(err, chatsvc.ErrFilesChanged) {
		t.Fatalf("Rollback = %v, want ErrFilesChanged", err)
	}
	if targets := recorder.rollbackTargets(); len(targets) != 0 {
		t.Fatalf("provider was asked to roll back %v after the files changed", targets)
	}
	if got := readWorkspaceFile(t, workspace, "notes.txt"); got != "written while the dialog was open\n" {
		t.Fatalf("notes.txt = %q, want it untouched", got)
	}
	if got := readWorkspaceFile(t, workspace, "a.txt"); got != "agent edit\n" {
		t.Fatalf("a.txt = %q, want it untouched", got)
	}
}

// The provider is asked after the files move, so its refusal has to move them back:
// the user is told nothing changed, and nothing did.
func TestRollbackWithFilesPutsFilesBackWhenTheProviderRefuses(t *testing.T) {
	recorder := newHistoryRecorder()
	recorder.rollbackErr = refusedError{msg: "thread is busy"}
	workspace := gitWorkspace(t)
	h := newGitHarness(t, recorder, workspace)
	ctx := context.Background()

	turnID := completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	writeWorkspaceFile(t, workspace, "a.txt", "agent edit\n")
	writeWorkspaceFile(t, workspace, "added.txt", "agent file\n")
	preview, err := h.svc.RollbackPreview(ctx, testSession, turnID)
	if err != nil || len(preview.Changes) != 2 {
		t.Fatalf("RollbackPreview = %+v, %v; want both agent files listed", preview, err)
	}

	_, err = h.svc.Rollback(ctx, testSession, turnID, preview.PlanID)
	if !errors.Is(err, chatsvc.ErrProviderRefused) {
		t.Fatalf("Rollback = %v, want ErrProviderRefused", err)
	}
	if got := readWorkspaceFile(t, workspace, "a.txt"); got != "agent edit\n" {
		t.Fatalf("a.txt = %q after a refused rollback, want the agent's edit back", got)
	}
	if got := readWorkspaceFile(t, workspace, "added.txt"); got != "agent file\n" {
		t.Fatalf("added.txt = %q after a refused rollback, want it back", got)
	}
	if snapshot := h.awaitSnapshot(t, func(store.ConversationSnapshot) bool { return true }); len(snapshot.Messages) != 2 {
		t.Fatalf("messages = %d after a refused rollback, want the turn kept", len(snapshot.Messages))
	}
}

// Without a snapshot the request is refused before the provider is asked, so a
// client that promised files never gets a conversation-only rollback instead.
func TestRollbackWithFilesRefusesWhenFilesCannotBeRestored(t *testing.T) {
	recorder := newHistoryRecorder()
	h := newHarnessWithConversation(t, recorder)
	ctx := context.Background()

	turnID := completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	preview, err := h.svc.RollbackPreview(ctx, testSession, turnID)
	if err != nil || preview.Unavailable == "" || len(preview.Changes) != 0 {
		t.Fatalf("RollbackPreview = %+v, %v; want unavailable with a reason", preview, err)
	}
	if _, err := h.svc.Rollback(ctx, testSession, turnID, "plan-from-another-preview"); !errors.Is(err, chatsvc.ErrFilesNotRestorable) {
		t.Fatalf("Rollback = %v, want ErrFilesNotRestorable", err)
	}
	if targets := recorder.rollbackTargets(); len(targets) != 0 {
		t.Fatalf("provider was asked to roll back %v after files were refused", targets)
	}
	if _, err := h.svc.Rollback(ctx, testSession, turnID, ""); err != nil {
		t.Fatalf("conversation-only Rollback: %v", err)
	}
}

func TestRollbackWithoutFilesLeavesTheWorktreeAlone(t *testing.T) {
	recorder := newHistoryRecorder()
	workspace := gitWorkspace(t)
	h := newGitHarness(t, recorder, workspace)

	turnID := completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	writeWorkspaceFile(t, workspace, "a.txt", "agent edit\n")

	if _, err := h.svc.Rollback(context.Background(), testSession, turnID, ""); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if got := readWorkspaceFile(t, workspace, "a.txt"); got != "agent edit\n" {
		t.Fatalf("a.txt = %q, want a conversation-only rollback to leave it", got)
	}
}

// Agents that cannot roll back never pay for a snapshot.
func TestTurnsAreNotSnapshottedForAnAgentThatCannotRollBack(t *testing.T) {
	workspace := gitWorkspace(t)
	h := newGitHarness(t, nil, workspace)

	turnID := completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	if refs := gitOutputIn(t, workspace, "for-each-ref", "refs/ao/"); refs != "" {
		t.Fatalf("snapshot refs = %q, want none", refs)
	}
	if _, err := h.svc.RollbackPreview(context.Background(), testSession, "not-a-turn"); !errors.Is(err, domain.ErrNoConversationTurn) {
		t.Fatalf("RollbackPreview(unknown turn) = %v, want ErrNoConversationTurn", err)
	}
	if _, err := h.svc.Rollback(context.Background(), testSession, turnID, "plan"); !errors.Is(err, chatsvc.ErrRollbackUnsupported) {
		t.Fatalf("Rollback = %v, want ErrRollbackUnsupported", err)
	}
}

// newGitHarness starts the controller in workspace and records it on the session,
// where the preview reads it.
func newGitHarness(t *testing.T, conv ports.ChatConversation, workspace string) *harness {
	t.Helper()
	return newGitHarnessFor(t, conv, workspace, domain.HarnessCodex)
}

func newGitHarnessFor(t *testing.T, conv ports.ChatConversation, workspace string, agent domain.AgentHarness) *harness {
	t.Helper()
	h := newHarnessInWorkspace(t, conv, func(st *sqlite.Store) chatsvc.Store { return st }, agent, workspace)
	record, found, err := h.st.GetSession(context.Background(), testSession)
	if err != nil || !found {
		t.Fatalf("read seeded session: found=%v, err=%v", found, err)
	}
	record.Metadata.WorkspacePath = workspace
	if err := h.st.UpdateSession(context.Background(), record); err != nil {
		t.Fatalf("record workspace: %v", err)
	}
	return h
}

func gitWorkspace(t *testing.T) string {
	t.Helper()
	workspace := t.TempDir()
	gitOutputIn(t, workspace, "init", "-q", "-b", "main")
	gitOutputIn(t, workspace, "config", "user.email", "test@example.com")
	gitOutputIn(t, workspace, "config", "user.name", "Test")
	writeWorkspaceFile(t, workspace, "a.txt", "base\n")
	gitOutputIn(t, workspace, "add", ".")
	gitOutputIn(t, workspace, "commit", "-q", "-m", "init")
	return workspace
}

func writeWorkspaceFile(t *testing.T, workspace, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(workspace, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readWorkspaceFile(t *testing.T, workspace, name string) string {
	t.Helper()
	content, err := os.ReadFile(filepath.Join(workspace, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func gitOutputIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// With session forks on, a turn of an agent that can fork older turns is
// snapshotted so such a fork can start from that turn's files, even where
// rollback can't use them.
func TestForksSnapshotTurnsForAnAgentThatCannotRollBack(t *testing.T) {
	chatsvc.EnableForkSnapshots(true)
	t.Cleanup(func() { chatsvc.EnableForkSnapshots(false) })
	workspace := gitWorkspace(t)
	h := newGitHarnessFor(t, nil, workspace, domain.HarnessClaudeCode)

	completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	if refs := gitOutputIn(t, workspace, "for-each-ref", "refs/ao/snapshots/"); refs == "" {
		t.Fatal("no snapshot was saved for the turn")
	}
}

// With session forks on, a turn start also keeps the session's artifacts as
// they are, so a fork of an older turn can copy them as they were.
func TestForksKeepArtifactsAtEachTurnStart(t *testing.T) {
	chatsvc.EnableForkSnapshots(true)
	var mu sync.Mutex
	var kept []domain.SessionID
	var keptFor [][]string
	chatsvc.SetTurnArtifactSnapshot(func(_ context.Context, id domain.SessionID, turnIDs []string) {
		mu.Lock()
		defer mu.Unlock()
		kept = append(kept, id)
		keptFor = append(keptFor, turnIDs)
	})
	t.Cleanup(func() {
		chatsvc.EnableForkSnapshots(false)
		chatsvc.SetTurnArtifactSnapshot(nil)
	})
	workspace := gitWorkspace(t)
	h := newGitHarnessFor(t, nil, workspace, domain.HarnessClaudeCode)
	completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	mu.Lock()
	defer mu.Unlock()
	if len(kept) == 0 || kept[0] != testSession {
		t.Fatalf("artifacts kept for %v", kept)
	}
	// Kept under the turn being started, which a fork of the turn before it reads.
	if len(keptFor[0]) == 0 || keptFor[0][0] == "" {
		t.Fatalf("artifacts kept under turns %v, want the turn being started", keptFor[0])
	}
}

// An agent that can fork only its latest turn never forks from an older
// turn's snapshot, so its turns don't wait for one, even with forks on.
func TestForksDontSnapshotAnAgentThatOnlyForksItsLatestTurn(t *testing.T) {
	chatsvc.EnableForkSnapshots(true)
	var mu sync.Mutex
	artifactSnapshots := 0
	chatsvc.SetTurnArtifactSnapshot(func(context.Context, domain.SessionID, []string) {
		mu.Lock()
		defer mu.Unlock()
		artifactSnapshots++
	})
	t.Cleanup(func() {
		chatsvc.EnableForkSnapshots(false)
		chatsvc.SetTurnArtifactSnapshot(nil)
	})
	workspace := gitWorkspace(t)
	h := newGitHarnessFor(t, nil, workspace, domain.HarnessCopilot)
	completeTurn(t, h, "only", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })

	if refs := gitOutputIn(t, workspace, "for-each-ref", "refs/ao/"); refs != "" {
		t.Fatalf("snapshot refs = %q, want none", refs)
	}
	mu.Lock()
	defer mu.Unlock()
	if artifactSnapshots != 0 {
		t.Fatalf("artifacts were kept %d times, want none", artifactSnapshots)
	}
}

// A standalone agent's plain folder keeps its snapshots in a store outside
// it, so rolling a turn back restores its files like a git worktree's, and
// nothing is ever written into the folder but the files themselves.
func TestRollbackWithFilesRestoresAPlainFolder(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(root, "folder")
	if err := os.MkdirAll(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	filesnapshot.SetDetachedStores(func(path string) (string, bool) {
		return filepath.Join(root, "stores", "s.git"), filepath.Clean(path) == workspace
	})
	t.Cleanup(func() { filesnapshot.SetDetachedStores(nil) })
	recorder := newHistoryRecorder()
	h := newGitHarness(t, recorder, workspace)
	ctx := context.Background()

	completeTurn(t, h, "first", "provider-turn-1")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	writeWorkspaceFile(t, workspace, "a.txt", "first turn\n")
	second := completeTurn(t, h, "second", "provider-turn-2")
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 4 })
	writeWorkspaceFile(t, workspace, "a.txt", "second turn\n")
	writeWorkspaceFile(t, workspace, "added.txt", "second turn\n")

	preview, err := h.svc.RollbackPreview(ctx, testSession, second)
	if err != nil {
		t.Fatalf("RollbackPreview: %v", err)
	}
	want := []filesnapshot.Change{
		{Path: "a.txt", Kind: filesnapshot.ChangeReverted},
		{Path: "added.txt", Kind: filesnapshot.ChangeRemoved},
	}
	if preview.Unavailable != "" || !reflect.DeepEqual(preview.Changes, want) {
		t.Fatalf("preview = %+v, want restorable %+v", preview, want)
	}
	if _, err := h.svc.Rollback(ctx, testSession, second, preview.PlanID); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if got := readWorkspaceFile(t, workspace, "a.txt"); got != "first turn\n" {
		t.Fatalf("a.txt = %q, want the first turn's edit", got)
	}
	if _, err := os.Stat(filepath.Join(workspace, "added.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("added.txt survived the rollback: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(workspace, ".git")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("snapshots wrote .git into the plain folder: %v", err)
	}
}

type deferredHistoryRecorder struct {
	*historyRecorder
	started chan string
	onStart func(string)
}

func (d *deferredHistoryRecorder) StartDeferredTurn(providerTurnID string) error {
	if d.onStart != nil {
		d.onStart(providerTurnID)
	}
	if d.started != nil {
		d.started <- providerTurnID
	}
	return nil
}

func (*deferredHistoryRecorder) DiscardDeferredTurn(string) {}

func TestPreparedCleanSnapshotDoesNotBlockDeferredTurnAndRollbackAwaitsRefWrite(t *testing.T) {
	ctx := context.Background()
	workspace := gitWorkspace(t)
	if err := filesnapshot.PrecomputeClean(ctx, workspace); err != nil {
		t.Fatalf("PrecomputeClean: %v", err)
	}
	writeStarted := make(chan struct{})
	releaseWrite := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseWrite) }) }
	restoreHook := chatsvc.SetWriteSnapshotRefs(func(callCtx context.Context, top, snapshot string, refs ...string) error {
		close(writeStarted)
		select {
		case <-releaseWrite:
		case <-callCtx.Done():
			return callCtx.Err()
		}
		return filesnapshot.WriteRefs(callCtx, top, snapshot, refs...)
	})
	t.Cleanup(restoreHook)

	recorder := &deferredHistoryRecorder{
		historyRecorder: newHistoryRecorder(),
		started:         make(chan string, 2),
	}
	h := newGitHarness(t, recorder, workspace)
	t.Cleanup(release)

	turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first"})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	select {
	case providerTurnID := <-recorder.started:
		if providerTurnID == "" {
			t.Fatal("StartDeferredTurn received empty providerTurnID")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StartDeferredTurn blocked waiting on WriteRefs")
	}
	select {
	case <-writeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("WriteRefs was not invoked")
	}

	writeWorkspaceFile(t, workspace, "a.txt", "agent edit\n")
	previewDone := make(chan chatsvc.RollbackPreview, 1)
	previewErr := make(chan error, 1)
	go func() {
		preview, err := h.svc.RollbackPreview(ctx, testSession, turn.ID)
		if err != nil {
			previewErr <- err
			return
		}
		previewDone <- preview
	}()
	select {
	case p := <-previewDone:
		t.Fatalf("RollbackPreview returned before ref write completed: %+v", p)
	case err := <-previewErr:
		t.Fatalf("RollbackPreview failed early: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	release()
	var preview chatsvc.RollbackPreview
	select {
	case err := <-previewErr:
		t.Fatalf("RollbackPreview: %v", err)
	case preview = <-previewDone:
	case <-time.After(3 * time.Second):
		t.Fatal("RollbackPreview did not complete after releasing WriteRefs")
	}
	want := []filesnapshot.Change{{Path: "a.txt", Kind: filesnapshot.ChangeReverted}}
	if preview.Unavailable != "" || !reflect.DeepEqual(preview.Changes, want) {
		t.Fatalf("preview = %+v, want %+v", preview, want)
	}

	recorder.emit(ports.ChatEvent{
		Kind:           ports.ChatEventMessageDelta,
		ProviderTurnID: turn.ProviderTurnID,
		ProviderItemID: "msg-1",
		Delta:          "done",
	})
	recorder.emit(ports.ChatEvent{
		Kind:           ports.ChatEventTurnCompleted,
		ProviderTurnID: turn.ProviderTurnID,
		TurnState:      domain.TurnStateCompleted,
	})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(s.Messages) == 2 })
	awaitTurnSettled(t, h, turn.ID)

	if _, err := h.svc.Rollback(ctx, testSession, turn.ID, preview.PlanID); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if got := readWorkspaceFile(t, workspace, "a.txt"); got != "base\n" {
		t.Fatalf("a.txt after rollback = %q, want base", got)
	}
}

func TestPreparedCleanSnapshotFallsBackWhenDirtyOrInvalidated(t *testing.T) {
	t.Run("index changed", func(t *testing.T) {
		ctx := context.Background()
		workspace := gitWorkspace(t)
		if err := filesnapshot.PrecomputeClean(ctx, workspace); err != nil {
			t.Fatalf("PrecomputeClean: %v", err)
		}
		writeWorkspaceFile(t, workspace, "staged.txt", "before turn 1\n")
		gitOutputIn(t, workspace, "add", "staged.txt")

		var fastCalls atomic.Int32
		restoreHook := chatsvc.SetWriteSnapshotRefs(func(callCtx context.Context, top, snapshot string, refs ...string) error {
			fastCalls.Add(1)
			return filesnapshot.WriteRefs(callCtx, top, snapshot, refs...)
		})
		t.Cleanup(restoreHook)

		recorder := &deferredHistoryRecorder{
			historyRecorder: newHistoryRecorder(),
			started:         make(chan string, 2),
		}
		h := newGitHarness(t, recorder, workspace)
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first"})
		if err != nil {
			t.Fatalf("Send: %v", err)
		}
		<-recorder.started
		if fastCalls.Load() != 0 {
			t.Fatalf("WriteSnapshotRefs called %d times on dirty index, want 0", fastCalls.Load())
		}
		recorder.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
		})

		writeWorkspaceFile(t, workspace, "staged.txt", "agent overwrite\n")
		preview, err := h.svc.RollbackPreview(ctx, testSession, turn.ID)
		if err != nil || preview.Unavailable != "" {
			t.Fatalf("RollbackPreview = %+v, %v", preview, err)
		}
		if _, err := h.svc.Rollback(ctx, testSession, turn.ID, preview.PlanID); err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if got := readWorkspaceFile(t, workspace, "staged.txt"); got != "before turn 1\n" {
			t.Fatalf("staged.txt after rollback = %q, want before turn 1", got)
		}
	})

	t.Run("invalidated by attachments", func(t *testing.T) {
		ctx := context.Background()
		workspace := gitWorkspace(t)
		if err := filesnapshot.PrecomputeClean(ctx, workspace); err != nil {
			t.Fatalf("PrecomputeClean: %v", err)
		}
		writeWorkspaceFile(t, workspace, "untracked.txt", "pre-turn\n")
		filesnapshot.InvalidatePreparedClean(workspace)

		var fastCalls atomic.Int32
		restoreHook := chatsvc.SetWriteSnapshotRefs(func(callCtx context.Context, top, snapshot string, refs ...string) error {
			fastCalls.Add(1)
			return filesnapshot.WriteRefs(callCtx, top, snapshot, refs...)
		})
		t.Cleanup(restoreHook)

		recorder := &deferredHistoryRecorder{
			historyRecorder: newHistoryRecorder(),
			started:         make(chan string, 2),
		}
		h := newGitHarness(t, recorder, workspace)
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first"})
		if err != nil {
			t.Fatalf("Send: %v", err)
		}
		<-recorder.started
		if fastCalls.Load() != 0 {
			t.Fatalf("WriteSnapshotRefs called %d times after invalidation, want 0", fastCalls.Load())
		}
		recorder.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
		})

		writeWorkspaceFile(t, workspace, "untracked.txt", "agent changed\n")
		preview, err := h.svc.RollbackPreview(ctx, testSession, turn.ID)
		if err != nil || preview.Unavailable != "" {
			t.Fatalf("RollbackPreview = %+v, %v", preview, err)
		}
		if _, err := h.svc.Rollback(ctx, testSession, turn.ID, preview.PlanID); err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if got := readWorkspaceFile(t, workspace, "untracked.txt"); got != "pre-turn\n" {
			t.Fatalf("untracked.txt after rollback = %q, want pre-turn", got)
		}
	})

	t.Run("unstaged tracked edit before send", func(t *testing.T) {
		ctx := context.Background()
		workspace := gitWorkspace(t)
		if err := filesnapshot.PrecomputeClean(ctx, workspace); err != nil {
			t.Fatalf("PrecomputeClean: %v", err)
		}
		writeWorkspaceFile(t, workspace, "a.txt", "user edit before send\n")

		var fastCalls atomic.Int32
		restoreHook := chatsvc.SetWriteSnapshotRefs(func(callCtx context.Context, top, snapshot string, refs ...string) error {
			fastCalls.Add(1)
			return filesnapshot.WriteRefs(callCtx, top, snapshot, refs...)
		})
		t.Cleanup(restoreHook)

		recorder := &deferredHistoryRecorder{
			historyRecorder: newHistoryRecorder(),
			started:         make(chan string, 2),
			onStart: func(string) {
				writeWorkspaceFile(t, workspace, "a.txt", "agent overwrite\n")
			},
		}
		h := newGitHarness(t, recorder, workspace)
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first"})
		if err != nil {
			t.Fatalf("Send: %v", err)
		}
		<-recorder.started
		if fastCalls.Load() != 0 {
			t.Fatalf("WriteSnapshotRefs called %d times on unstaged tracked edit, want 0", fastCalls.Load())
		}
		if got := gitOutputIn(t, workspace, "rev-parse", "--verify", filesnapshot.Ref(testSession, turn.ID)); got == "" {
			t.Fatal("snapshot ref missing when StartDeferredTurn unblocked on dirty tracked edit")
		}
		recorder.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
		})

		preview, err := h.svc.RollbackPreview(ctx, testSession, turn.ID)
		if err != nil || preview.Unavailable != "" {
			t.Fatalf("RollbackPreview = %+v, %v", preview, err)
		}
		if _, err := h.svc.Rollback(ctx, testSession, turn.ID, preview.PlanID); err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if got := readWorkspaceFile(t, workspace, "a.txt"); got != "user edit before send\n" {
			t.Fatalf("a.txt after rollback = %q, want user edit before send", got)
		}
	})

	t.Run("untracked file before send without invalidation", func(t *testing.T) {
		ctx := context.Background()
		workspace := gitWorkspace(t)
		if err := filesnapshot.PrecomputeClean(ctx, workspace); err != nil {
			t.Fatalf("PrecomputeClean: %v", err)
		}
		writeWorkspaceFile(t, workspace, "draft.txt", "user draft\n")

		var fastCalls atomic.Int32
		restoreHook := chatsvc.SetWriteSnapshotRefs(func(callCtx context.Context, top, snapshot string, refs ...string) error {
			fastCalls.Add(1)
			return filesnapshot.WriteRefs(callCtx, top, snapshot, refs...)
		})
		t.Cleanup(restoreHook)

		var removeErr error
		recorder := &deferredHistoryRecorder{
			historyRecorder: newHistoryRecorder(),
			started:         make(chan string, 2),
			onStart: func(string) {
				removeErr = os.Remove(filepath.Join(workspace, "draft.txt"))
			},
		}
		h := newGitHarness(t, recorder, workspace)
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first"})
		if err != nil {
			t.Fatalf("Send: %v", err)
		}
		<-recorder.started
		if removeErr != nil {
			t.Fatalf("remove draft.txt: %v", removeErr)
		}
		if fastCalls.Load() != 0 {
			t.Fatalf("WriteSnapshotRefs called %d times with untracked file, want 0", fastCalls.Load())
		}
		if got := gitOutputIn(t, workspace, "rev-parse", "--verify", filesnapshot.Ref(testSession, turn.ID)); got == "" {
			t.Fatal("snapshot ref missing when StartDeferredTurn unblocked on untracked file")
		}
		recorder.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
		})

		preview, err := h.svc.RollbackPreview(ctx, testSession, turn.ID)
		if err != nil || preview.Unavailable != "" {
			t.Fatalf("RollbackPreview = %+v, %v", preview, err)
		}
		if _, err := h.svc.Rollback(ctx, testSession, turn.ID, preview.PlanID); err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if got := readWorkspaceFile(t, workspace, "draft.txt"); got != "user draft\n" {
			t.Fatalf("draft.txt after rollback = %q, want user draft", got)
		}
	})

	t.Run("pruned prepared commit before send", func(t *testing.T) {
		ctx := context.Background()
		workspace := gitWorkspace(t)
		if err := filesnapshot.PrecomputeClean(ctx, workspace); err != nil {
			t.Fatalf("PrecomputeClean: %v", err)
		}
		gitOutputIn(t, workspace, "prune", "--expire=now")

		var fastCalls atomic.Int32
		restoreHook := chatsvc.SetWriteSnapshotRefs(func(callCtx context.Context, top, snapshot string, refs ...string) error {
			fastCalls.Add(1)
			return filesnapshot.WriteRefs(callCtx, top, snapshot, refs...)
		})
		t.Cleanup(restoreHook)

		recorder := &deferredHistoryRecorder{
			historyRecorder: newHistoryRecorder(),
			started:         make(chan string, 2),
			onStart: func(string) {
				writeWorkspaceFile(t, workspace, "a.txt", "agent overwrite\n")
			},
		}
		h := newGitHarness(t, recorder, workspace)
		turn, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "first"})
		if err != nil {
			t.Fatalf("Send: %v", err)
		}
		<-recorder.started
		if fastCalls.Load() != 0 {
			t.Fatalf("WriteSnapshotRefs called %d times after pruned prepared commit, want 0", fastCalls.Load())
		}
		if got := gitOutputIn(t, workspace, "rev-parse", "--verify", filesnapshot.Ref(testSession, turn.ID)); got == "" {
			t.Fatal("snapshot ref missing when StartDeferredTurn unblocked after pruned prepared commit")
		}
		recorder.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID, TurnState: domain.TurnStateCompleted})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
		})

		preview, err := h.svc.RollbackPreview(ctx, testSession, turn.ID)
		if err != nil || preview.Unavailable != "" {
			t.Fatalf("RollbackPreview = %+v, %v", preview, err)
		}
		if _, err := h.svc.Rollback(ctx, testSession, turn.ID, preview.PlanID); err != nil {
			t.Fatalf("Rollback: %v", err)
		}
		if got := readWorkspaceFile(t, workspace, "a.txt"); got != "base\n" {
			t.Fatalf("a.txt after rollback = %q, want base", got)
		}
	})
}
