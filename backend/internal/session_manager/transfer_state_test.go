package sessionmanager

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/nativetransfer"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentruntime"
)

// moveStore records moves like the SQLite store.
type moveStore struct {
	*fakeStore
	moves     map[domain.SessionID]domain.SessionMovedTo
	cancelErr error
}

func (s *moveStore) RecordPendingTransfer(_ context.Context, id domain.SessionID, dest domain.SessionMovedTo, _ time.Time) error {
	if at, ok := s.moves[id]; !ok || at.Pending() {
		s.moves[id] = dest
	}
	return nil
}

func (s *moveStore) CancelPendingTransfer(_ context.Context, id domain.SessionID, transferID string) (bool, error) {
	if s.cancelErr != nil {
		return false, s.cancelErr
	}
	at, ok := s.moves[id]
	if !ok || !at.Pending() || at.TransferID != transferID {
		return false, nil
	}
	delete(s.moves, id)
	return true, nil
}

func (s *moveStore) FinishPendingTransfer(_ context.Context, id domain.SessionID, moved domain.SessionMovedTo, _ time.Time) (bool, error) {
	at, ok := s.moves[id]
	if at == moved {
		return true, nil
	}
	if !ok || !at.Pending() || at.TransferID != moved.TransferID {
		return false, nil
	}
	s.moves[id] = moved
	return true, nil
}

func (s *moveStore) SessionMovedTo(_ context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error) {
	at, ok := s.moves[id]
	return at, ok, nil
}

type moveWorkspace struct {
	*fakeWorkspace
	bundle     func(path string) error
	head       string
	released   []string
	apply      func(ports.WorkspaceInfo)
	check      func()
	checkedOut string
}

func (w *moveWorkspace) ApplyPreserved(_ context.Context, ws ports.WorkspaceInfo, _ string) error {
	if w.apply != nil {
		w.apply(ws)
	}
	return nil
}

func (w *moveWorkspace) CheckTransfer(_ context.Context, info ports.WorkspaceInfo) (string, error) {
	if w.check != nil {
		w.check()
	}
	if w.checkedOut != "" {
		return w.checkedOut, nil
	}
	return info.Branch, nil
}
func (w *moveWorkspace) BundleTransfer(_ context.Context, _ ports.WorkspaceInfo, _, _, bundlePath string) (string, bool, bool, error) {
	return strings.Repeat("a", 40), true, true, w.bundle(bundlePath)
}
func (w *moveWorkspace) FetchTransfer(context.Context, string, string, string, string, string) error {
	return nil
}
func (w *moveWorkspace) AlignTransferBranch(context.Context, string, string, string) error {
	return nil
}
func (w *moveWorkspace) RevParse(context.Context, string, string) (string, error) { return w.head, nil }
func (w *moveWorkspace) ReleaseTransferBranch(_ context.Context, info ports.WorkspaceInfo, departure string) error {
	w.released = append(w.released, info.Branch)
	return nil
}
func (w *moveWorkspace) RestoreTransferIndex(context.Context, ports.WorkspaceInfo, string) error {
	return nil
}

func newMoveManager(t *testing.T) (*Manager, *moveStore, *moveWorkspace, *fakeRuntime) {
	t.Helper()
	m, st, rt, ws := newManager()
	store := &moveStore{fakeStore: st, moves: map[domain.SessionID]domain.SessionMovedTo{}}
	workspace := &moveWorkspace{fakeWorkspace: ws, bundle: writeBundle}
	m.store, m.workspace, m.dataDir = store, workspace, t.TempDir()
	m.agents = singleAgent{agent: transcriptAgent{dir: t.TempDir()}}
	st.sessions["mer-1"] = pastStartupGate(domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-1", Branch: "ao/mer-1", RuntimeHandleID: "pane-mer-1", RuntimeLaunchID: "launch-1"},
	})
	rt.aliveByHandle = map[string]bool{"pane-mer-1": true}
	return m, store, workspace, rt
}

func writeBundle(path string) error { return os.WriteFile(path, []byte("bundle"), 0o600) }

// transferLeft reports whether a move left its folder behind.
func transferLeft(t *testing.T, m *Manager, transferID string) bool {
	t.Helper()
	dir, err := m.transferDir(transferID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = os.Stat(dir)
	return err == nil
}

var toB = domain.SessionTransferDestination{HostID: "h_b", Label: "MacBook B", ProjectID: "web"}

func TestPrepareTransferReservesTheSessionBeforeItStops(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	resumed, switched := errors.New("not tried"), errors.New("not tried")
	ws.bundle = func(path string) error {
		_, resumed = m.ResumeAgentWithMode(ctx, "mer-1")
		rec := store.sessions["mer-1"]
		_, switched = m.relaunchSession(ctx, "switch", rec, domain.ProjectRecord{ID: "mer"}, workspaceInfo(rec), nil)
		return writeBundle(path)
	}
	transfer, err := m.PrepareTransfer(ctx, "mer-1", "trfirst00", toB, false)
	if err != nil || transfer.PreservedRef != "refs/ao/preserved/trfirst00" || !transfer.Bundle || transfer.Archive == nil {
		t.Fatalf("prepare = %+v, %v", transfer, err)
	}
	if !errors.Is(resumed, ErrTransferPending) || !errors.Is(switched, ErrTransferPending) {
		t.Fatalf("during prepare: resume = %v, switch = %v; want ErrTransferPending", resumed, switched)
	}
	if want := (domain.SessionMovedTo{TransferID: "trfirst00", HostID: "h_b", Label: "MacBook B", ProjectID: "web"}); store.moves["mer-1"] != want {
		t.Fatalf("pending = %+v, want %+v", store.moves["mer-1"], want)
	}
	if again, err := m.PrepareTransfer(ctx, "mer-1", "trsecond0", toB, false); err != nil || again.TransferID != "trfirst00" {
		t.Fatalf("second prepare = %q, %v; want the unfinished move", again.TransferID, err)
	}
	m.removeSourceTransfer(transfer.TransferID)
	if again, err := m.PrepareTransfer(ctx, "mer-1", "trexpired", toB, false); err != nil || again.TransferID != transfer.TransferID {
		t.Fatalf("expired preparation: %q, %v", again.TransferID, err)
	}
	before := store.sessions["mer-1"]
	if err := m.SwitchTUIProvider(ctx, "mer-1", domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex}); !errors.Is(err, ErrTransferPending) {
		t.Fatalf("switch agent = %v, want ErrTransferPending", err)
	}
	if !reflect.DeepEqual(store.sessions["mer-1"], before) {
		t.Fatalf("a refused switch changed the session: %+v", store.sessions["mer-1"])
	}
	other := toB
	other.ProjectID = "web-2"
	if _, err := m.PrepareTransfer(ctx, transfer.Source.SessionID, "trthird00", other, false); !errors.Is(err, ErrTransferDestinationConflict) || !errors.Is(err, ErrTransferPending) {
		t.Fatalf("prepare to another project = %v, want a pending destination conflict", err)
	}
}

func TestPrepareTransferRechecksActivityBeforeStopping(t *testing.T) {
	m, store, ws, rt := newMoveManager(t)
	ws.check = func() {
		rec := store.sessions["mer-1"]
		rec.Activity.State = domain.ActivityActive
		store.sessions[rec.ID] = rec
	}
	if _, err := m.PrepareTransfer(ctx, "mer-1", "tractive1", toB, false); !errors.Is(err, ErrTransferAgentBusy) || len(rt.destroyedIDs) > 0 || len(store.moves) > 0 {
		t.Fatalf("active turn: %v, stopped %v, moves %v", err, rt.destroyedIDs, store.moves)
	}
	rec := store.sessions["mer-1"]
	rec.Activity.State = domain.ActivityIdle
	store.sessions[rec.ID] = rec
	store.cancelErr = errors.New("write failed")
	if _, err := m.PrepareTransfer(ctx, rec.ID, "tractive1", toB, false); !errors.Is(err, ErrTransferPending) || errors.Is(err, ErrTransferAgentBusy) || len(rt.destroyedIDs) != 0 || !store.moves[rec.ID].Pending() {
		t.Fatalf("cleanup failed: %v, stopped %v, moves %v", err, rt.destroyedIDs, store.moves)
	}
	store.cancelErr = nil
	if err := m.CancelTransfer(ctx, rec.ID, "tractive1"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.PrepareTransfer(ctx, "mer-1", "tractive2", toB, true); err != nil {
		t.Fatal(err)
	}
}

func TestPrepareTransferFailureReleasesTheSession(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	ws.bundle = func(path string) error {
		if err := writeBundle(path); err != nil {
			return err
		}
		return ports.ErrTransferLFS
	}
	if _, err := m.PrepareTransfer(ctx, "mer-1", "trfirst00", toB, false); !errors.Is(err, ports.ErrTransferLFS) {
		t.Fatalf("prepare = %v", err)
	}
	if len(store.moves) != 0 || transferLeft(t, m, "trfirst00") {
		t.Fatalf("after a refused bundle: pending %v; want none and no files", store.moves)
	}
}

func TestPrepareTransferWithoutAConversationCarriesTheWork(t *testing.T) {
	m, _, _, _ := newMoveManager(t)
	m.agents = fakeAgents{}
	transfer, err := m.PrepareTransfer(ctx, "mer-1", "trfirst00", toB, false)
	if err != nil || transfer.Native != nil || !transfer.Bundle || transfer.Archive == nil {
		t.Fatalf("prepare = %+v, %v; want the bundle alone", transfer, err)
	}
}

// A Codex session carries its rollout, in the form a move to Orchestrator
// Cloud does, which receive places for Codex to resume.
func TestPrepareTransferCarriesACodexConversation(t *testing.T) {
	const codexID = "019a9b1e-1c0a-7c41-9f3e-5d7a2b8c4e61"
	m, store, _, _ := newMoveManager(t)
	home := t.TempDir()
	m.agents = singleAgent{agent: transcriptAgent{dir: home}}
	rec := store.sessions["mer-1"]
	rec.Harness, rec.Metadata.AgentSessionID = domain.HarnessCodex, codexID
	store.sessions["mer-1"] = rec
	rollout := filepath.Join(home, "sessions", "2026", "12", "07", "rollout-2026-12-07T10-00-00-"+codexID+".jsonl")
	if err := os.MkdirAll(filepath.Dir(rollout), 0o700); err != nil {
		t.Fatal(err)
	}
	line := `{"timestamp":"2026-12-07T10:00:00.000Z","type":"session_meta","payload":{"id":"` + codexID + `","timestamp":"2026-12-07T10:00:00.000Z","cwd":"/ws/mer-1"}}` + "\n"
	if err := os.WriteFile(rollout, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}

	transfer, err := m.PrepareTransfer(ctx, "mer-1", "trcodex00", toB, false)
	if err != nil || transfer.Native == nil || transfer.Native.NativeID != codexID {
		t.Fatalf("prepare = %+v, %v; want the Codex conversation", transfer, err)
	}
	path, err := m.TransferArchivePath("mer-1", "trcodex00")
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	var got []byte
	for r := tar.NewReader(f); ; {
		hdr, err := r.Next()
		if err != nil {
			break
		}
		if hdr.Name == transferConversationName {
			got, _ = io.ReadAll(r)
		}
	}
	if strings.Contains(string(got), "/ws/mer-1") || !strings.Contains(string(got), codexID) {
		t.Fatalf("carried rollout = %q; want it with the working folder replaced", got)
	}

	dest, dst, ws, _ := newMoveManager(t)
	agent := &recordingAgent{}
	dest.agents = singleAgent{agent: nativeConfigAgent{recordingAgent: agent, dir: t.TempDir()}}
	origin := "https://github.com/o/r"
	dst.projects["web"] = domain.ProjectRecord{ID: "web", Path: "/repo/web", RepoOriginURL: origin}
	ws.path, ws.head = t.TempDir(), transfer.HeadSHA
	transfer.RepoKey, transfer.Mode = domain.TransferRepoKey(origin), domain.SessionModeChat
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	if err := dest.StoreTransferArchive(transfer.TransferID, f); err != nil {
		t.Fatal(err)
	}
	const note = "This session just moved to another computer."
	received, err := dest.ReceiveTransfer(ctx, "web", transfer, note)
	if err != nil {
		t.Fatal(err)
	}
	if received.Metadata.AgentSessionID != codexID {
		t.Fatalf("received conversation %q, want %q", received.Metadata.AgentSessionID, codexID)
	}
	if agent.lastRestore.Prompt != "" || received.Metadata.LatestUserPrompt != "" || !received.Metadata.LatestUserPromptAt.IsZero() {
		t.Fatal("the move note became a checkpoint before Codex replayed its history")
	}
	transitions := newTransitionStore()
	transitions.fakeStore = dst.fakeStore
	dest.store = transitions
	switchChat := ReceiveEffect{Key: "chat", Apply: func(bool) string {
		transitions.transitions["switch"] = domain.SessionInterfaceTransition{
			ID: "switch", SessionID: received.ID, Phase: domain.SessionInterfaceTransitionRequested,
		}
		return ""
	}}
	transitions.activeErr = errors.New("queue unavailable")
	resumed, warnings, err := dest.ConfirmReceive(ctx, transfer, received, []ReceiveEffect{switchChat})
	if err != nil || !resumed || len(warnings) != 1 || !strings.Contains(warnings[0], "queue unavailable") {
		t.Fatalf("failed queue: resumed %v, warnings %v, err %v", resumed, warnings, err)
	}
	transitions.activeErr = nil
	for range 2 {
		resumed, warnings, err := dest.ConfirmReceive(ctx, transfer, received, []ReceiveEffect{switchChat})
		if err != nil || !resumed || len(warnings) != 0 {
			t.Fatalf("confirm receive: resumed %v, warnings %v, err %v", resumed, warnings, err)
		}
	}
	pending, err := transitions.ListPendingSessionInterfaceTransitionMessages(ctx, "switch")
	if err != nil || len(pending) != 1 || pending[0].Message != note || pending[0].AuthoredByUser {
		t.Fatalf("queued move note: %+v, err %v", pending, err)
	}
}

func TestCancelReceivePreventsLateLaunch(t *testing.T) {
	m, _, _, _ := newMoveManager(t)
	if err := m.CancelReceive(ctx, "trfirst00"); err != nil {
		t.Fatal(err)
	}
	_, err := m.ReceiveTransfer(ctx, "web", domain.SessionTransfer{TransferID: "trfirst00", HeadSHA: strings.Repeat("a", 40)}, "")
	if !errors.Is(err, ErrTransferUnsupported) || !strings.Contains(err.Error(), "cancelled") {
		t.Fatalf("late receive: %v", err)
	}
}

func TestCommitAfterKeepItHereLeavesTheSessionRunning(t *testing.T) {
	m, store, ws, rt := newMoveManager(t)
	if _, err := m.PrepareTransfer(ctx, "mer-1", "trfirst00", toB, false); err != nil {
		t.Fatal(err)
	}
	if err := m.CancelTransfer(ctx, "mer-1", "trfirst00"); err != nil {
		t.Fatal(err)
	}
	if transferLeft(t, m, "trfirst00") {
		t.Fatal("cancel left the transfer's files")
	}
	stopped := rt.destroyed
	done := toB
	done.SessionID = "web-9"
	if _, err := m.CommitTransfer(ctx, "mer-1", "trfirst00", done); !errors.Is(err, ErrTransferNotPending) {
		t.Fatalf("late commit = %v, want ErrTransferNotPending", err)
	}
	if store.sessions["mer-1"].IsTerminated || rt.destroyed != stopped || len(store.moves) != 0 {
		t.Fatalf("a late commit ended the session: %+v, moves %v", store.sessions["mer-1"], store.moves)
	}

	if _, err := m.PrepareTransfer(ctx, "mer-1", "trsecond0", toB, false); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if moved, err := m.CommitTransfer(ctx, "mer-1", "trsecond0", done); err != nil || moved.SessionID != "web-9" || moved.ProjectID != "web" {
			t.Fatalf("commit = %+v, %v", moved, err)
		}
	}
	if !store.sessions["mer-1"].IsTerminated {
		t.Fatal("commit left the session running")
	}
	// The worktree folder is gone, but the commit the branch left at is still recorded.
	if len(ws.released) == 0 {
		t.Fatal("commit did not release the branch")
	}
}

func TestReceivedSessionAcknowledgesOnlyAFinishedReceive(t *testing.T) {
	m, store, _, rt := newMoveManager(t)
	transfer := domain.SessionTransfer{TransferID: "trfirst00", Branch: "feat/x", HeadSHA: strings.Repeat("a", 40)}
	add := func(id domain.SessionID, requestID string, committed bool) {
		rec := store.sessions["mer-1"]
		rec.ID, rec.ClientRequestID, rec.ClientRequestHash, rec.ClientRequestCommitted = id, requestID, transferRequestHash(transfer), committed
		rec.Metadata.RuntimeHandleID = "pane-" + string(id)
		store.sessions[id] = rec
	}

	if rec, requestID, err := m.receivedSession(ctx, transfer); err != nil || rec.ID != "" || requestID != "transfer-trfirst00" {
		t.Fatalf("first receive = %q %q %v", rec.ID, requestID, err)
	}

	// The daemon stopped after the session started and before it was acknowledged.
	add("mer-2", "transfer-trfirst00", false)
	rec, requestID, err := m.receivedSession(ctx, transfer)
	if err != nil || rec.ID != "" || requestID != "transfer-trfirst00-2" {
		t.Fatalf("after a cut off receive = %q %q %v; want a new attempt", rec.ID, requestID, err)
	}
	if !store.sessions["mer-2"].IsTerminated || !slices.Contains(rt.destroyedIDs, "pane-mer-2") {
		t.Fatalf("the unfinished session still runs: %+v", store.sessions["mer-2"])
	}

	add("mer-3", "transfer-trfirst00-2", true)
	if rec, _, err := m.receivedSession(ctx, transfer); err != nil || rec.ID != "mer-3" {
		t.Fatalf("after a finished receive = %q %v, want mer-3", rec.ID, err)
	}

	other := transfer
	other.HeadSHA = strings.Repeat("b", 40)
	if _, _, err := m.receivedSession(ctx, other); !errors.Is(err, ErrClientRequestConflict) {
		t.Fatalf("another move with this id = %v, want ErrClientRequestConflict", err)
	}

	ended := store.sessions["mer-3"]
	ended.IsTerminated = true
	store.sessions[ended.ID] = ended
	if _, _, err := m.receivedSession(ctx, transfer); !errors.Is(err, ErrTransferUnconfirmed) {
		t.Fatalf("ended destination: %v", err)
	}

	rt.aliveByHandle[ended.Metadata.RuntimeHandleID] = true
	if err := m.CancelReceive(ctx, transfer.TransferID); !errors.Is(err, ErrTransferUnconfirmed) {
		t.Fatalf("runtime still alive: %v", err)
	}
	rt.aliveByHandle[ended.Metadata.RuntimeHandleID] = false
	if err := m.CancelReceive(ctx, transfer.TransferID); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ReceiveTransfer(ctx, "web", transfer, ""); !errors.Is(err, ErrTransferUnsupported) {
		t.Fatalf("cancelled receipt reopened: %v", err)
	}

	rt.destroyErr = errors.New("still running")
	transfer.TransferID = "trfourth0"
	add("mer-4", "transfer-trfourth0", false)
	if _, _, err := m.receivedSession(ctx, transfer); !errors.Is(err, ErrTransferUnconfirmed) {
		t.Fatalf("an unfinished session that will not end = %v, want ErrTransferUnconfirmed", err)
	}
}

func TestLockTransferWaitsItsTurn(t *testing.T) {
	m := &Manager{}
	unlock, err := m.lockTransfer(ctx, "a")
	if err != nil {
		t.Fatal(err)
	}
	waiting, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := m.lockTransfer(waiting, "a"); !errors.Is(err, context.Canceled) {
		t.Fatalf("a cancelled waiter = %v", err)
	}
	if other, err := m.lockTransfer(ctx, "b"); err != nil {
		t.Fatal(err)
	} else {
		other()
	}
	got := make(chan error, 1)
	go func() {
		next, err := m.lockTransfer(ctx, "a")
		if err == nil {
			next()
		}
		got <- err
	}()
	unlock()
	if err := <-got; err != nil {
		t.Fatal(err)
	}
}

func TestReceiveTransferWithoutAConversationStartsFromTheNote(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	ws.head = strings.Repeat("a", 40)
	agent := &recordingAgent{}
	m.agents = singleAgent{agent: agent}
	origin := "https://github.com/o/r"
	store.projects["web"] = domain.ProjectRecord{ID: "web", Path: "/repo/web", RepoOriginURL: origin}
	rec, err := m.ReceiveTransfer(ctx, "web", domain.SessionTransfer{
		TransferID: "trrecv001", RepoKey: domain.RepositoryKey(origin), Branch: "feat/x", HeadSHA: strings.Repeat("a", 40),
		Harness: domain.HarnessCodex, HandoffNote: "NOTE",
	}, "resume where you stopped")
	if err != nil {
		t.Fatal(err)
	}
	if err := m.CancelReceive(ctx, "trrecv001"); !errors.Is(err, ErrTransferUnconfirmed) {
		t.Fatalf("cancel after receive: %v", err)
	}
	if rec.Harness != domain.HarnessCodex || agent.lastLaunch.Prompt != "NOTE" {
		t.Fatalf("received %s with prompt %q; want codex with the handoff note", rec.Harness, agent.lastLaunch.Prompt)
	}
}

func TestReceiveTransferRecordsTheWorktreeBeforeApplyingTheWork(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	m.agents = singleAgent{agent: &recordingAgent{}}
	origin := "https://github.com/o/r"
	store.projects["web"] = domain.ProjectRecord{ID: "web", Path: "/repo/web", RepoOriginURL: origin}
	ws.head = strings.Repeat("a", 40)
	recorded := ""
	ws.apply = func(info ports.WorkspaceInfo) {
		recorded = store.sessions[info.SessionID].Metadata.WorkspacePath
	}
	if _, err := m.ReceiveTransfer(ctx, "web", domain.SessionTransfer{
		TransferID: "trrecv001", RepoKey: domain.RepositoryKey(origin), Branch: "feat/x", HeadSHA: ws.head,
		PreservedRef: "refs/ao/preserved/trrecv001", Harness: domain.HarnessClaudeCode, HandoffNote: "NOTE",
	}, ""); err != nil {
		t.Fatal(err)
	}
	if recorded == "" {
		t.Fatal("the moved work went into a worktree the session row does not record")
	}
}

func TestTransferCleanupRetriesFailedPreRemoveBeforeRemoval(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	rec := slices.Collect(maps.Values(store.sessions))[0]
	rec.Metadata.WorkspacePath = filepath.Join(m.dataDir, "worktrees", "source")
	if err := os.MkdirAll(rec.Metadata.WorkspacePath, 0o700); err != nil {
		t.Fatal(err)
	}
	store.sessions[rec.ID] = rec
	project := store.projects[string(rec.ProjectID)]
	project.Path = t.TempDir()
	project.Config.PreRemove = []string{"exit 7"}
	store.projects[string(rec.ProjectID)] = project

	const transferID = "trcleanup"
	if _, err := m.PrepareTransfer(ctx, rec.ID, transferID, toB, false); err != nil {
		t.Fatal(err)
	}
	done := toB
	done.SessionID = "2"
	if _, err := m.CommitTransfer(ctx, rec.ID, transferID, done); !errors.Is(err, ErrCleanupScript) || !store.sessions[rec.ID].IsTerminated {
		t.Fatalf("expected cleanup failure after termination, got %v", err)
	}

	retryTransferCleanupAndWait(t, m)
	destroy := "ForceDestroy:" + string(rec.ID)
	dir, err := m.transferDir(transferID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "cleanup.json")); err != nil || slices.Contains(ws.calls, destroy) {
		t.Fatalf("failed cleanup: marker error %v, forced removal %v", err, slices.Contains(ws.calls, destroy))
	}

	project.Config.PreRemove = []string{"echo ready > ready"}
	store.projects[string(rec.ProjectID)] = project
	retryTransferCleanupAndWait(t, m)
	if _, err := os.Stat(filepath.Join(rec.Metadata.WorkspacePath, "ready")); err != nil || !slices.Contains(ws.calls, destroy) || transferLeft(t, m, transferID) {
		t.Fatalf("cleanup did not finish after repair: %v, %v", err, ws.calls)
	}
}

type timedRemovalWorkspace struct {
	*fakeWorkspace
}

func (w timedRemovalWorkspace) StashUncommitted(ctx context.Context, info ports.WorkspaceInfo) (string, error) {
	if _, ok := ctx.Deadline(); !ok {
		return "", errors.New("stash has no deadline")
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return w.fakeWorkspace.StashUncommitted(ctx, info)
}

func (w timedRemovalWorkspace) ForceDestroy(ctx context.Context, info ports.WorkspaceInfo) error {
	if _, ok := ctx.Deadline(); !ok {
		return errors.New("removal has no deadline")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return w.fakeWorkspace.ForceDestroy(ctx, info)
}

func TestTransferCleanupRefreshesDeadlineAfterPreRemove(t *testing.T) {
	m, _, ws, rec := newCleanupFixture(t, "echo ready > ready")
	m.workspace = timedRemovalWorkspace{ws}
	rec.IsTerminated = true
	expired, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancel()
	if err := m.archiveMovedWorktree(expired, rec, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(rec.Metadata.WorkspacePath, "ready")); err != nil {
		t.Fatal(err)
	}
	if ws.stashCalls != 1 || !slices.Contains(ws.calls, "ForceDestroy:"+string(rec.ID)) {
		t.Fatalf("cleanup incomplete: %v", ws.calls)
	}
}

// An ended source's Cleanup steps have no time limit. A stuck step must not
// keep startup recovery, and so every other session, waiting.
func TestTransferCleanupReplayDoesNotHoldUpStartupRecovery(t *testing.T) {
	m, store, ws, rt := newMoveManager(t)
	rec := store.sessions["mer-1"]
	rec.Metadata.WorkspacePath = filepath.Join(m.dataDir, "worktrees", "source")
	if err := os.MkdirAll(rec.Metadata.WorkspacePath, 0o700); err != nil {
		t.Fatal(err)
	}
	store.sessions[rec.ID] = rec
	other := pastStartupGate(domain.SessionRecord{
		ID: "mer-2", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-2", Branch: "ao/mer-2", RuntimeHandleID: "tmux-mer-2", RuntimeLaunchID: "launch-2"},
	})
	store.sessions[other.ID] = other
	rt.aliveByHandle[other.Metadata.RuntimeHandleID] = true
	project := store.projects[string(rec.ProjectID)]
	project.Path = t.TempDir()
	project.Config.PreRemove = []string{"exit 7"}
	store.projects[string(rec.ProjectID)] = project

	const transferID = "trstartup"
	if _, err := m.PrepareTransfer(ctx, rec.ID, transferID, toB, false); err != nil {
		t.Fatal(err)
	}
	done := toB
	done.SessionID = "2"
	if _, err := m.CommitTransfer(ctx, rec.ID, transferID, done); !errors.Is(err, ErrCleanupScript) {
		t.Fatalf("expected cleanup failure after termination, got %v", err)
	}
	dir, err := m.transferDir(transferID)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "cleanup.json")

	project.Config.PreRemove = []string{waitingCleanupCommand()}
	store.projects[string(rec.ProjectID)] = project
	release := filepath.Join(rec.Metadata.WorkspacePath, "cleanup-release")
	var replays []func()
	m.runBackground = func(work func()) { replays = append(replays, work) }
	finished := make(chan error, 1)
	go func() { finished <- m.ReconcileBackground(ctx) }()
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		_ = os.WriteFile(release, nil, 0o600)
		<-finished
		t.Fatal("startup recovery waited for the moved session's cleanup steps")
	}
	destroy := "ForceDestroy:" + string(rec.ID)
	if got := m.SessionStatusReadiness(store.sessions[other.ID]); got != "ready" || len(replays) != 1 || slices.Contains(ws.calls, destroy) {
		t.Fatalf("after startup recovery: other session %s, %d background replays, calls %v", got, len(replays), ws.calls)
	}

	go replays[0]()
	waitForCleanupStart(t, rec.Metadata.WorkspacePath)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("marker removed while the cleanup step was running: %v", err)
	}
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := m.WaitBackgroundWorkers(waitCtx); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(ws.calls, destroy) || transferLeft(t, m, transferID) {
		t.Fatalf("cleanup did not finish after the step returned: %v", ws.calls)
	}
}

// retryTransferCleanupAndWait replays startup cleanup, including the part it
// hands to the background for an ended source session.
func retryTransferCleanupAndWait(t *testing.T, m *Manager) {
	t.Helper()
	m.retryTransferCleanup(ctx)
	if err := m.WaitBackgroundWorkers(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestTransferCleanupWaitsForShellAndRetriesOnStartup(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	rec := store.sessions["mer-1"]
	rec.Metadata.WorkspacePath = t.TempDir()
	store.sessions[rec.ID] = rec
	if _, err := m.PrepareTransfer(ctx, rec.ID, "trblocked", toB, false); err != nil {
		t.Fatal(err)
	}
	closer := &fakeShellTerminalCloser{err: errors.New("shell still running")}
	m.SetShellTerminalCloser(closer)
	done := toB
	done.SessionID = "web-9"
	if _, err := m.CommitTransfer(ctx, rec.ID, "trblocked", done); err == nil || len(ws.released) != 0 || slices.Contains(ws.calls, "ForceDestroy:mer-1") {
		t.Fatalf("cleanup with a live shell: %v, %v", err, ws.calls)
	}
	closer.err = nil
	retryTransferCleanupAndWait(t, m)
	if len(ws.released) != 1 || transferLeft(t, m, "trblocked") || !slices.Contains(ws.calls, "ForceDestroy:mer-1") {
		t.Fatalf("cleanup retry: %v, released %v", ws.calls, ws.released)
	}
}

// A committed move removes this computer's copy of a conversation the
// destination resumed, and keeps it when the destination started from the
// note. A folder Kill kept for its uncommitted work is saved in git, then removed.
func TestCommitTransferRemovesWhatMovedAway(t *testing.T) {
	for _, resumed := range []bool{false, true} {
		m, store, ws, _ := newMoveManager(t)
		configDir, folder := t.TempDir(), t.TempDir()
		m.agents = singleAgent{agent: transcriptAgent{dir: configDir}}
		rec := store.sessions["mer-1"]
		rec.Metadata.WorkspacePath = folder
		store.sessions["mer-1"] = rec
		name, err := nativetransfer.ClaudeProjectDirName(folder)
		if err != nil {
			t.Fatal(err)
		}
		transcript := filepath.Join(configDir, "projects", name, agentruntime.ClaudeSessionID("mer-1")+".jsonl")
		side := strings.TrimSuffix(transcript, ".jsonl")
		if err := os.MkdirAll(filepath.Join(side, "subagents"), 0o700); err != nil {
			t.Fatal(err)
		}
		line, err := json.Marshal(map[string]string{"cwd": folder})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(transcript, line, 0o600); err != nil {
			t.Fatal(err)
		}
		if transfer, err := m.PrepareTransfer(ctx, "mer-1", "trmoved00", toB, false); err != nil || transfer.Native == nil {
			t.Fatalf("missing native export: %v", err)
		}
		done := toB
		done.SessionID, done.Resumed = "web-9", resumed
		if _, err := m.CommitTransfer(ctx, "mer-1", "trmoved00", done); err != nil {
			t.Fatal(err)
		}
		_, statErr := os.Stat(transcript)
		_, sideErr := os.Stat(side)
		if gone := os.IsNotExist(statErr) && os.IsNotExist(sideErr); gone != resumed {
			t.Fatalf("resumed=%v: transcript gone=%v (%v, %v)", resumed, gone, statErr, sideErr)
		}
		if !slices.Contains(ws.calls, "ForceDestroy:mer-1") {
			t.Fatalf("resumed=%v: the kept folder was not removed: %v", resumed, ws.calls)
		}
	}
}

func TestPrepareTransferCarriesTheCheckedOutBranch(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	m.agents = fakeAgents{}
	ws.checkedOut = "main"
	if _, err := m.PrepareTransfer(ctx, "mer-1", "trdefault", toB, false); !errors.Is(err, ErrTransferDefaultBranch) {
		t.Fatalf("prepare on the default branch = %v, want ErrTransferDefaultBranch", err)
	}
	ws.checkedOut = "ao/mer-1/fix-login"
	tr, err := m.PrepareTransfer(ctx, "mer-1", "trtopic00", toB, false)
	if err != nil || tr.Branch != "ao/mer-1/fix-login" {
		t.Fatalf("prepare = branch %q, %v; want the checked-out branch", tr.Branch, err)
	}
	done := toB
	done.SessionID = "web-3"
	if _, err := m.CommitTransfer(ctx, "mer-1", "trtopic00", done); err != nil {
		t.Fatal(err)
	}
	if got := store.sessions["mer-1"].Metadata.Branch; got != "ao/mer-1/fix-login" || !slices.Equal(ws.released, []string{"ao/mer-1/fix-login"}) {
		t.Fatalf("source branch %q, released %v; want the moved branch", got, ws.released)
	}
}

// An orchestrator moves without its branch: it starts on the destination's own
// orchestrator branch, and only when that project has no live orchestrator.
func TestOrchestratorMovesWithoutItsBranch(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	ws.head = strings.Repeat("b", 40)
	rec := store.sessions["mer-1"]
	rec.Kind = domain.KindOrchestrator
	store.sessions["mer-1"] = rec
	ws.checkedOut = "main"
	tr, err := m.PrepareTransfer(ctx, "mer-1", "trorch001", toB, false)
	if err != nil {
		t.Fatal(err)
	}
	if tr.Kind != domain.KindOrchestrator || tr.Branch != "" || tr.Bundle || tr.PreservedRef != "" || tr.HeadSHA != ws.head {
		t.Fatalf("orchestrator transfer = kind %q branch %q bundle %v preserved %q head %q", tr.Kind, tr.Branch, tr.Bundle, tr.PreservedRef, tr.HeadSHA)
	}
	done := toB
	done.SessionID = "web-2"
	if _, err := m.CommitTransfer(ctx, "mer-1", "trorch001", done); err != nil {
		t.Fatal(err)
	}
	if ws.destroyed != 0 || slices.Contains(ws.calls, "ForceDestroy:mer-1") || len(ws.released) > 0 {
		t.Fatalf("destroyed %d, calls %v, released %v", ws.destroyed, ws.calls, ws.released)
	}

	dest, destStore, _, _ := newMoveManager(t)
	dest.agents = singleAgent{agent: &recordingAgent{}}
	chat := &recordingLauncher{}
	dest.chat = chat
	origin := "https://github.com/o/r"
	destStore.projects["web"] = domain.ProjectRecord{ID: "web", Path: "/repo/web", RepoOriginURL: origin}
	destStore.sessions["web-1"] = domain.SessionRecord{ID: "web-1", ProjectID: "web", Kind: domain.KindOrchestrator}
	arriving := domain.SessionTransfer{TransferID: "trorch002", RepoKey: domain.TransferRepoKey(origin),
		HeadSHA: ws.head, Harness: domain.HarnessCodex, Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat, HandoffNote: "NOTE"}
	withRef := arriving
	withRef.PreservedRef = "refs/ao/preserved/web-7"
	if _, err := dest.ReceiveTransfer(ctx, "web", withRef, "resume"); !errors.Is(err, ErrTransferUnsupported) {
		t.Fatalf("orchestrator with git work err = %v, want ErrTransferUnsupported", err)
	}
	if _, err := dest.ReceiveTransfer(ctx, "web", arriving, "resume"); !errors.Is(err, ErrTransferOrchestratorExists) {
		t.Fatalf("second orchestrator err = %v, want ErrTransferOrchestratorExists", err)
	}
	old := destStore.sessions["web-1"]
	old.IsTerminated = true
	destStore.sessions["web-1"] = old
	got, err := dest.ReceiveTransfer(ctx, "web", arriving, "resume")
	if err != nil {
		t.Fatal(err)
	}
	if got.Kind != domain.KindOrchestrator {
		t.Fatalf("received kind %q; want an orchestrator", got.Kind)
	}
	// No conversation came, so Chat starts from the handoff note.
	if !slices.Contains(chat.turns, "NOTE") {
		t.Fatalf("chat turns = %q; want the handoff note", chat.turns)
	}
}

func TestTransferTranscriptCleanupIsBoundToExport(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "abc.jsonl")
	other := filepath.Join(t.TempDir(), "abc.jsonl")
	for _, p := range []string{path, other} {
		if err := os.WriteFile(p, []byte(`{"type":"user","sessionId":"abc","timestamp":"2026-01-01T10:00:00Z","message":{"content":"resume here"}}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if !hasTransferPrompt(path, "abc", "resume here", time.Time{}) || hasTransferPrompt(path, "abc", "resume here", time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)) {
		t.Fatal("must confirm only new resume turns")
	}
	if err := recordExportedTranscript(filepath.Join(dir, "archive"), nativetransfer.Manifest{SourceProjectDir: dir, NativeID: "abc"}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := removeMovedConversation(dir); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("export still present: %v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatal(err)
	}
}

func TestTransferReplayKeepsConfirmedReceipt(t *testing.T) {
	m, _, _, _ := newMoveManager(t)
	move := domain.SessionTransfer{TransferID: "trreceipt", Native: &domain.SessionTransferNative{NativeID: "abc"}}
	path := m.receiptPath(move.TransferID)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(path, receiveReceipt{Prompt: "initial note"}); err != nil {
		t.Fatal(err)
	}
	rec := domain.SessionRecord{ID: "web-1", Harness: domain.HarnessCodex}
	rec.Metadata.AgentSessionID = "abc"
	attempt, cancel := context.WithCancel(ctx)
	defer cancel()
	var calls []string
	effects := []ReceiveEffect{
		{Key: "chat", Apply: func(bool) string {
			calls = append(calls, "chat")
			return "terminal"
		}},
		{Key: "pr:1", Apply: func(first bool) string {
			if first {
				cancel()
				return "interrupted"
			}
			calls = append(calls, "claim without takeover")
			return ""
		}},
	}
	if _, _, err := m.ConfirmReceive(attempt, move, rec, effects); !errors.Is(err, context.Canceled) {
		t.Fatalf("interrupted claim: %v", err)
	}
	rec.Metadata.AgentSessionID = ""
	for range 2 {
		resumed, warnings, err := m.ConfirmReceive(ctx, move, rec, effects)
		if err != nil || !resumed || !slices.Equal(warnings, []string{"terminal"}) {
			t.Fatalf("resumed %v warnings %v err %v", resumed, warnings, err)
		}
	}
	if !slices.Equal(calls, []string{"chat", "claim without takeover"}) {
		t.Fatalf("effects: %v", calls)
	}
}

type receivedChatLauncher struct {
	recordingLauncher
	stopErr error
}

func (c *receivedChatLauncher) StopChat(context.Context, domain.SessionID) error { return c.stopErr }

func TestCancelReceiveRequiresChatShutdown(t *testing.T) {
	m, store, _, _ := newMoveManager(t)
	rec := store.sessions["mer-1"]
	rec.Mode, rec.ClientRequestID, rec.ClientRequestCommitted = domain.SessionModeChat, "transfer-trfirst00", true
	rec.Metadata.RuntimeHandleID = ""
	chat := &receivedChatLauncher{stopErr: errors.New("provider still running")}
	m.chat = chat
	if err := m.stopSessionController(ctx, rec); !errors.Is(err, chat.stopErr) {
		t.Fatalf("kill lost provider error: %v", err)
	}
	rec.IsTerminated = true
	store.sessions[rec.ID] = rec
	if err := m.CancelReceive(ctx, "trfirst00"); !errors.Is(err, ErrTransferUnconfirmed) {
		t.Fatalf("cancel after failed stop: %v", err)
	}
	chat.stopErr, chat.live = nil, true
	if err := m.CancelReceive(ctx, "trfirst00"); !errors.Is(err, ErrTransferUnconfirmed) {
		t.Fatalf("cancel with live provider: %v", err)
	}
	chat.live = false
	if err := m.CancelReceive(ctx, "trfirst00"); err != nil {
		t.Fatal(err)
	}
}

func TestTransferCarriesARenamedRepositoryUnderBothNames(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	rename := []domain.RepositoryRename{{Host: "github.com", OldName: "untrivial-ai/agent-orchestrator", Name: "orchestratorinc/agent-orchestrator"}}
	store.renames = rename
	store.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: "/repo/mer", RepoOriginURL: "https://github.com/Untrivial-ai/agent-orchestrator.git"}
	sent, err := m.PrepareTransfer(ctx, "mer-1", "trrename1", toB, false)
	if err != nil || sent.RepoKey != "github.com/untrivial-ai/agent-orchestrator" || sent.CurrentRepoKey != "github.com/orchestratorinc/agent-orchestrator" {
		t.Fatalf("prepare keys = %q, %q, %v; want the old and the current name", sent.RepoKey, sent.CurrentRepoKey, err)
	}

	m.agents = singleAgent{agent: &recordingAgent{}}
	ws.head = strings.Repeat("a", 40)
	for i, tc := range []struct {
		origin  string
		renames []domain.RepositoryRename
		keys    [2]string
		want    error
	}{
		{"git@github.com:Untrivial-ai/agent-orchestrator.git", nil, [2]string{sent.RepoKey, sent.CurrentRepoKey}, nil},
		{"https://github.com/OrchestratorInc/agent-orchestrator", nil, [2]string{sent.RepoKey, sent.CurrentRepoKey}, nil},
		{"git@github.com:Untrivial-ai/agent-orchestrator.git", rename, [2]string{"github.com/orchestratorinc/agent-orchestrator"}, nil},
		{"https://github.com/OrchestratorInc/agent-orchestrator", rename, [2]string{"github.com/untrivial-ai/agent-orchestrator"}, nil},
		{"https://github.com/acme/web.git", rename, [2]string{sent.RepoKey, sent.CurrentRepoKey}, ErrTransferRepoMismatch},
	} {
		id := "web" + string(rune('a'+i))
		store.renames = tc.renames
		store.projects[id] = domain.ProjectRecord{ID: id, Path: "/repo/" + id, RepoOriginURL: tc.origin}
		_, err := m.ReceiveTransfer(ctx, domain.ProjectID(id), domain.SessionTransfer{
			TransferID: "trrecv00" + string(rune('a'+i)), RepoKey: tc.keys[0], CurrentRepoKey: tc.keys[1], Branch: "feat/x", HeadSHA: ws.head,
			Harness: domain.HarnessCodex, HandoffNote: "NOTE",
		}, "")
		if !errors.Is(err, tc.want) {
			t.Fatalf("case %d: receive into %s = %v, want %v", i, tc.origin, err, tc.want)
		}
	}
}

type movedChat struct {
	*recordingLauncher
	midTurn   bool
	queue     []domain.SessionTransferMessage
	cancelErr error
	noteErr   error
	noted     []string
}

func (c *movedChat) ChatMidTurn(context.Context, domain.SessionID) (bool, error) {
	return c.midTurn, nil
}

func (c *movedChat) HasChatMessage(_ context.Context, _ domain.SessionID, clientMessageID string) (bool, error) {
	return slices.Contains(c.relayIDs, clientMessageID), nil
}

func (c *movedChat) NoteUnsentForMove(_ context.Context, _ domain.SessionID, _ string, message domain.SessionTransferMessage) error {
	if c.noteErr != nil {
		return c.noteErr
	}
	c.noted = append(c.noted, message.Text)
	return nil
}

func (c *movedChat) HoldChatForMove(_ context.Context, _ domain.SessionID, stopTurn bool, keep func([]domain.SessionTransferMessage) error) error {
	if c.midTurn && !stopTurn {
		return ErrTransferAgentBusy
	}
	if err := keep(c.queue); err != nil {
		return err
	}
	if c.cancelErr != nil {
		return c.cancelErr
	}
	c.queue = nil
	return nil
}

func TestPrepareTransferKeepsAChatsQuestionAndQueue(t *testing.T) {
	m, store, ws, _ := newMoveManager(t)
	rec := store.sessions["mer-1"]
	rec.Mode = domain.SessionModeChat
	rec.Activity.State = domain.ActivityWaitingInput
	rec.Metadata.ProviderConversationID = "provider-1"
	store.sessions[rec.ID] = rec
	chat := &movedChat{recordingLauncher: &recordingLauncher{}, midTurn: true, queue: []domain.SessionTransferMessage{{Text: "first", AuthoredByUser: true}, {Text: "elsewhere", ForAgent: "other-agent"}, {Text: "second", ForAgent: rec.Harness}}}
	m.chat = chat

	if _, err := m.PrepareTransfer(ctx, rec.ID, "trquestion", toB, false); !errors.Is(err, ErrTransferAgentBusy) || len(chat.stopped) != 0 || len(store.moves) != 0 {
		t.Fatalf("an open question: %v, stopped %v, moves %v", err, chat.stopped, store.moves)
	}

	chat.cancelErr = errors.New("database is locked")
	if _, err := m.PrepareTransfer(ctx, rec.ID, "trlocked00", toB, true); !errors.Is(err, chat.cancelErr) {
		t.Fatalf("failed cancel: %v", err)
	}
	if queue, err := m.readMovedQueue(rec.ID); err != nil || len(queue.Messages) != 0 {
		t.Fatalf("saved %+v, %v; the chat still holds these messages", queue, err)
	}
	chat.cancelErr = nil

	ws.bundle = func(string) error { return ports.ErrTransferLFS }
	if _, err := m.PrepareTransfer(ctx, rec.ID, "trrefused0", toB, true); !errors.Is(err, ports.ErrTransferLFS) || len(chat.stopped) != 1 {
		t.Fatalf("refused bundle: %v, stopped %v", err, chat.stopped)
	}
	ws.bundle = writeBundle
	transfer, err := m.PrepareTransfer(ctx, rec.ID, "trcarried0", toB, true)
	if err != nil || len(transfer.QueuedMessages) != 2 || transfer.QueuedMessages[0].Text != "first" || !transfer.QueuedMessages[0].AuthoredByUser {
		t.Fatalf("carried %+v, %v", transfer.QueuedMessages, err)
	}
	if len(transfer.OtherAgentMessages) != 1 || transfer.OtherAgentMessages[0].Text != "elsewhere" {
		t.Fatalf("for another agent %+v; want it reported, not queued", transfer.OtherAgentMessages)
	}
	if err := m.CancelTransfer(ctx, rec.ID, transfer.TransferID); err != nil {
		t.Fatal(err)
	}
	if err := m.WaitBackgroundWorkers(ctx); err != nil || len(chat.relayed) != 0 {
		t.Fatalf("returned %q to a stopped agent, %v", chat.relayed, err)
	}
	rec = store.sessions[rec.ID]
	rec.Activity.State = domain.ActivityIdle
	store.sessions[rec.ID] = rec
	chat.turnErr = errors.New("chat is starting")
	if err := m.returnMovedQueueOnce(ctx, rec.ID); !errors.Is(err, chat.turnErr) {
		t.Fatalf("failed return: %v", err)
	}
	chat.turnErr, chat.relayed, chat.relayIDs = nil, nil, nil
	m.returnMovedQueue(rec.ID)
	m.returnMovedQueue(rec.ID)
	if err := m.WaitBackgroundWorkers(ctx); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(chat.relayed, []string{"first", "second"}) || chat.relayIDs[0] == chat.relayIDs[1] {
		t.Fatalf("returned %q with ids %q; want each once", chat.relayed, chat.relayIDs)
	}
	if !slices.Equal(chat.noted, []string{"elsewhere"}) {
		t.Fatalf("noted %q; want the other agent's message reported once", chat.noted)
	}

	stale := movedQueue{Key: "earlier", Messages: []domain.SessionTransferMessage{{Text: "first"}}}
	if err := m.writeMovedQueue(rec.ID, stale); err != nil {
		t.Fatal(err)
	}
	chat.relayIDs = []string{stale.returnKey()}
	chat.queue = []domain.SessionTransferMessage{{Text: "first"}}
	if _, err := m.holdChatForMove(ctx, rec, "tragain000", true); err != nil {
		t.Fatal(err)
	}
	if queue, err := m.readMovedQueue(rec.ID); err != nil || len(queue.Messages) != 1 {
		t.Fatalf("saved %+v, %v; want a message the chat already took back kept once", queue.Messages, err)
	}
}

func TestReturnedMessageIsTypedIntoATerminalOnce(t *testing.T) {
	m, store, _, _ := newMoveManager(t)
	messenger := &fakeMessenger{}
	m.messenger = sessionguard.New(store, messenger, nil)
	chat := &movedChat{recordingLauncher: &recordingLauncher{}}
	m.chat = chat
	queued := func() movedQueue {
		return movedQueue{Key: "back", Messages: []domain.SessionTransferMessage{{Text: "carry on", AuthoredByUser: true}}}
	}
	saved := func() []domain.SessionTransferMessage {
		t.Helper()
		queue, err := m.readMovedQueue("mer-1")
		if err != nil {
			t.Fatal(err)
		}
		return queue.Messages
	}
	if err := m.writeMovedQueue("mer-1", queued()); err != nil {
		t.Fatal(err)
	}
	messenger.err = errors.New("pane is gone")
	if err := m.returnMovedQueueOnce(ctx, "mer-1"); !errors.Is(err, messenger.err) || len(saved()) != 1 || saved()[0].Unsure {
		t.Fatalf("refused send: %v, saved %+v; want it kept to try again", err, saved())
	}
	messenger.err, messenger.msgs = ErrDeliveryUnconfirmed, nil
	messenger.onSend = func(domain.SessionID, string) {
		if len(saved()) != 1 || !saved()[0].Unsure {
			t.Errorf("saved %+v while typing; want the message on record", saved())
		}
	}
	if err := m.returnMovedQueueOnce(ctx, "mer-1"); !errors.Is(err, ErrDeliveryUnconfirmed) {
		t.Fatalf("unconfirmed send: %v", err)
	}
	if err := m.returnMovedQueueOnce(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(messenger.msgs) != 1 || !slices.Equal(chat.noted, []string{"carry on"}) || len(saved()) != 0 {
		t.Fatalf("typed %q, noted %q, saved %+v; want it typed once, then reported", messenger.msgs, chat.noted, saved())
	}

	store.moves["mer-1"] = domain.SessionMovedTo{TransferID: "trdone0000", HostID: toB.HostID, SessionID: "web-9"}
	left := queued()
	left.Messages = append(left.Messages, domain.SessionTransferMessage{Text: "elsewhere", ForAgent: "other-agent"})
	if err := m.writeMovedQueue("mer-1", left); err != nil {
		t.Fatal(err)
	}
	if err := m.returnMovedQueueOnce(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(messenger.msgs) != 1 || !slices.Equal(chat.noted, []string{"carry on", "elsewhere"}) || len(saved()) != 0 {
		t.Fatalf("after the move typed %q, noted %q, saved %+v", messenger.msgs, chat.noted, saved())
	}
}

func TestCommitTransferRetriesTheNoteForAnotherAgent(t *testing.T) {
	m, store, _, _ := newMoveManager(t)
	rec := store.sessions["mer-1"]
	rec.Mode = domain.SessionModeChat
	rec.Metadata.ProviderConversationID = "provider-1"
	store.sessions[rec.ID] = rec
	waits := movedQueueRetries
	movedQueueRetries = []time.Duration{time.Hour}
	t.Cleanup(func() { movedQueueRetries = waits })
	stop, cancel := context.WithCancel(ctx)
	defer cancel()
	m.backgroundContext = stop
	chat := &movedChat{recordingLauncher: &recordingLauncher{}, noteErr: errors.New("database is locked"), queue: []domain.SessionTransferMessage{{Text: "mine"}, {Text: "elsewhere", ForAgent: "other-agent"}}}
	m.chat = chat
	if _, err := m.PrepareTransfer(ctx, rec.ID, "trnoted000", toB, true); err != nil {
		t.Fatal(err)
	}
	done := toB
	done.SessionID = "web-9"
	if _, err := m.CommitTransfer(ctx, rec.ID, "trnoted000", done); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := m.WaitBackgroundWorkers(ctx); err != nil {
		t.Fatal(err)
	}
	if queue, err := m.readMovedQueue(rec.ID); err != nil || len(queue.Messages) != 1 || queue.Messages[0].Text != "elsewhere" {
		t.Fatalf("saved %+v, %v; want only the message whose note failed", queue.Messages, err)
	}
	chat.noteErr = nil
	if err := m.returnMovedQueueOnce(ctx, rec.ID); err != nil {
		t.Fatal(err)
	}
	if queue, err := m.readMovedQueue(rec.ID); err != nil || len(queue.Messages) != 0 || !slices.Equal(chat.noted, []string{"elsewhere"}) || len(chat.relayed) != 0 {
		t.Fatalf("saved %+v, %v, noted %q, sent %q", queue.Messages, err, chat.noted, chat.relayed)
	}
	if _, err := m.readMovedQueue("../../secrets"); !errors.Is(err, ErrTransferUnsupported) {
		t.Fatalf("a session id that is a path = %v", err)
	}
}
