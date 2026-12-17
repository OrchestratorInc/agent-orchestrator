package chat_test

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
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

// A snapshot that runs out of its budget means git can't keep up, and every send
// waits that budget before it reaches the agent (#9795: one send waited 44 s under
// load). The next turns are sent without trying again until a cooldown passes.
func TestTurnSnapshotsPauseAfterOneRunsOutOfTime(t *testing.T) {
	chatsvc.EnableForkSnapshots(true)
	t.Cleanup(func() { chatsvc.EnableForkSnapshots(false) })
	t.Cleanup(chatsvc.SetFileSnapshotBudget(50 * time.Millisecond))
	var mu sync.Mutex
	calls := 0
	t.Cleanup(chatsvc.SetFileSnapshotCapture(func(ctx context.Context, _ string, _ ...string) error {
		mu.Lock()
		calls++
		first := calls == 1
		mu.Unlock()
		if first {
			<-ctx.Done() // git too slow: the budget runs out
			return ctx.Err()
		}
		return nil
	}))
	captures := func() int {
		mu.Lock()
		defer mu.Unlock()
		return calls
	}
	workspace := gitWorkspace(t)
	h := newGitHarnessFor(t, nil, workspace, domain.HarnessClaudeCode)

	finishEarlierTurn(t, h, "first", "provider-turn-1")
	if got := captures(); got != 1 {
		t.Fatalf("snapshot attempts after the first turn = %d, want 1", got)
	}
	finishEarlierTurn(t, h, "second", "provider-turn-2")
	if got := captures(); got != 1 {
		t.Fatalf("snapshot attempts during the cooldown = %d, want the second turn sent without one", got)
	}
	h.advance(chatsvc.FileSnapshotCooldown + time.Second)
	finishEarlierTurn(t, h, "third", "provider-turn-3")
	if got := captures(); got != 2 {
		t.Fatalf("snapshot attempts after the cooldown = %d, want snapshots resumed", got)
	}
}

// A snapshot that works keeps every turn snapshotted: the pause is only for one
// that ran out of time.
func TestTurnSnapshotsKeepRunningWhileTheyFinishInTime(t *testing.T) {
	chatsvc.EnableForkSnapshots(true)
	t.Cleanup(func() { chatsvc.EnableForkSnapshots(false) })
	var mu sync.Mutex
	calls := 0
	t.Cleanup(chatsvc.SetFileSnapshotCapture(func(context.Context, string, ...string) error {
		mu.Lock()
		defer mu.Unlock()
		calls++
		return errors.New("some other snapshot failure")
	}))
	workspace := gitWorkspace(t)
	h := newGitHarnessFor(t, nil, workspace, domain.HarnessClaudeCode)
	finishEarlierTurn(t, h, "first", "provider-turn-1")
	finishEarlierTurn(t, h, "second", "provider-turn-2")
	mu.Lock()
	defer mu.Unlock()
	if calls != 2 {
		t.Fatalf("snapshot attempts = %d, want one per turn when none ran out of time", calls)
	}
}

// A slow dispatch is logged at its exit, so a preparation error and the work after
// the agent accepts the prompt count toward the total; a stage never reached is
// left out rather than reported as zero (#9795).
func TestSlowDispatchAttrsCoverTheWholeDispatch(t *testing.T) {
	start := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	at := func(d time.Duration) time.Time { return start.Add(d) }
	attrs := func(kv []any) map[string]any {
		m := map[string]any{}
		for i := 0; i+1 < len(kv); i += 2 {
			m[kv[i].(string)] = kv[i+1]
		}
		return m
	}
	if got := chatsvc.SlowDispatchAttrs(start, start, at(time.Second), at(2*time.Second), at(3*time.Second), at(4*time.Second), nil); got != nil {
		t.Fatalf("a 4 s dispatch logged %v, want nothing under the threshold", got)
	}
	// Failed while preparing, 6 s in: never reached the snapshots or the agent.
	prep := attrs(chatsvc.SlowDispatchAttrs(start, start, time.Time{}, time.Time{}, time.Time{}, at(6*time.Second), nil))
	if prep["total_ms"] != int64(6000) || prep["reached_provider"] != false || prep["prepare_ms"] != nil || prep["provider_send_ms"] != nil {
		t.Fatalf("preparation failure attrs = %v", prep)
	}
	// The agent took the prompt at 2 s, then binding its turn took until 7 s.
	full := attrs(chatsvc.SlowDispatchAttrs(start, start, at(500*time.Millisecond), at(time.Second), at(2*time.Second), at(7*time.Second), errors.New("x")))
	if full["total_ms"] != int64(7000) || full["accept_ms"] != int64(0) || full["provider_send_ms"] != int64(1000) || full["after_send_ms"] != int64(5000) || full["send_failed"] != true {
		t.Fatalf("full dispatch attrs = %v", full)
	}
	// The service held the send 4 s before its 2 s dispatch began: the total counts
	// from when the service took it.
	held := attrs(chatsvc.SlowDispatchAttrs(start, at(4*time.Second), at(4100*time.Millisecond), at(4200*time.Millisecond), at(5*time.Second), at(6*time.Second), nil))
	if held["total_ms"] != int64(6000) || held["accept_ms"] != int64(4000) || held["prepare_ms"] != int64(100) {
		t.Fatalf("held send attrs = %v", held)
	}
}

// lockedBuffer collects log output written from the controller's goroutines.
type lockedBuffer struct {
	mu  sync.Mutex
	buf strings.Builder
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// A send held before its dispatch (here recording the message, in #9795 a session
// read or a SQLite write under load) is the slow part the user waited for, so the
// slow-dispatch warning counts it as its own step.
func TestSlowDispatchCountsTheTimeBeforeDispatch(t *testing.T) {
	var logs lockedBuffer
	h, probe := newProbeHarnessWithLog(t, slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn})))
	probe.afterAppend = func() { time.Sleep(6 * time.Second) }
	if _, err := h.svc.Send(context.Background(), testSession, ports.ChatUserMessage{
		Text: "hello", ClientMessageID: "slow-before-dispatch", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	var slow []string
	for _, line := range strings.Split(logs.String(), "\n") {
		if strings.Contains(line, "chat dispatch slow") {
			slow = append(slow, line)
		}
	}
	if len(slow) != 1 {
		t.Fatalf("slow-dispatch lines = %d, want 1:\n%s", len(slow), logs.String())
	}
	accept := regexp.MustCompile(`accept_ms=(\d+)`).FindStringSubmatch(slow[0])
	if accept == nil {
		t.Fatalf("slow-dispatch line has no accept_ms: %s", slow[0])
	}
	if ms, _ := strconv.Atoi(accept[1]); ms < 6000 {
		t.Fatalf("accept_ms = %d, want the 6 s the send was held before dispatch: %s", ms, slow[0])
	}
}
