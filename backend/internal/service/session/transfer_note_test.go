package session

import (
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

func TestTransferResumeNoteNamesTheOrchestrator(t *testing.T) {
	transfer := domain.SessionTransfer{Source: domain.SessionTransferSource{Label: "MacBook A"}, Branch: "feat/x"}
	if note := transferResumeNote(transfer, "web-1"); !strings.Contains(note, "You now report to the orchestrator web-1 on this computer; the one on MacBook A cannot be reached from here.") {
		t.Fatalf("note with an orchestrator:\n%s", note)
	}
	if note := transferResumeNote(transfer, ""); !strings.Contains(note, "This project has no orchestrator on this computer, and the one on MacBook A cannot be reached from here.") {
		t.Fatalf("note without an orchestrator:\n%s", note)
	}
}

// Artifacts do not move between computers, so the agent and the user are told.
func TestReceiveTransferSaysTheArtifactsStayed(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{ID: "mer-9", ProjectID: "mer", Kind: domain.KindWorker}
	st.sessions[rec.ID] = rec
	fc := &receivingCommander{chatMoveCommander: &chatMoveCommander{fakeCommander: &fakeCommander{}}, received: rec}
	transfer := domain.SessionTransfer{Source: domain.SessionTransferSource{Label: "MacBook A"}, Branch: "feat/x", Artifacts: &domain.ArtifactTotals{Files: 3, Bytes: 30}}
	_, _, warnings, err := NewWithDeps(Deps{Manager: fc, Store: st}).ReceiveTransfer(context.Background(), "mer", transfer)
	if err != nil || !slices.Contains(warnings, "Its artifact files (3) stayed on MacBook A. Open them there from the archived session.") {
		t.Fatalf("receive = %v, warnings %q", err, warnings)
	}
	orchestrator := transfer
	orchestrator.Kind = domain.KindOrchestrator
	for _, note := range []string{transferResumeNote(transfer, ""), transferResumeNote(orchestrator, ""), minimalTransferNote(rec, transfer)} {
		if !strings.Contains(note, "Its artifact files (3) stayed on MacBook A and cannot be opened here.") {
			t.Fatalf("note does not say the artifacts stayed:\n%s", note)
		}
	}
}

func TestTransferResumeNoteForAnOrchestrator(t *testing.T) {
	transfer := domain.SessionTransfer{Source: domain.SessionTransferSource{Label: "MacBook A"}, Branch: "orchestrator/web-orchestrator", Kind: domain.KindOrchestrator}
	note := transferResumeNote(transfer, "")
	if !strings.Contains(note, "This orchestrator just moved to another computer from MacBook A") || strings.Contains(note, "orchestrator/web-orchestrator") {
		t.Fatalf("orchestrator note:\n%s", note)
	}
}

// receivingCommander receives a moved session the way the session manager
// does and records interface switches.
type receivingCommander struct {
	*chatMoveCommander
	received domain.SessionRecord
}

func (c *receivingCommander) PrepareTransfer(context.Context, domain.SessionID, string, domain.SessionTransferDestination, bool) (domain.SessionTransfer, error) {
	return domain.SessionTransfer{}, nil
}
func (c *receivingCommander) CancelTransfer(context.Context, domain.SessionID, string) error {
	return nil
}
func (c *receivingCommander) TransferArchivePath(domain.SessionID, string) (string, error) {
	return "", nil
}
func (c *receivingCommander) StoreTransferArchive(string, io.Reader) error { return nil }
func (c *receivingCommander) ReceiveTransfer(context.Context, domain.ProjectID, domain.SessionTransfer, string) (domain.SessionRecord, error) {
	return c.received, nil
}
func (c *receivingCommander) CommitTransfer(context.Context, domain.SessionID, string, domain.SessionTransferDestination) (domain.SessionMovedTo, error) {
	return domain.SessionMovedTo{}, nil
}
func (c *receivingCommander) SessionMovedTo(context.Context, domain.SessionID) (domain.SessionMovedTo, bool, error) {
	return domain.SessionMovedTo{}, false, nil
}
func (c *receivingCommander) ProjectOrchestrator(context.Context, domain.ProjectID) (domain.SessionID, bool, error) {
	return "", false, nil
}

// A Chat session whose conversation came along resumes in the terminal, then
// goes back to Chat; when it cannot, it stays in the terminal and says so.
func TestReceiveTransferCannotConfirmSessionAfterReadFailure(t *testing.T) {
	fc := &receivingCommander{chatMoveCommander: &chatMoveCommander{fakeCommander: &fakeCommander{}}, received: domain.SessionRecord{ID: "mer-9"}}
	_, _, _, err := NewWithDeps(Deps{Manager: fc, Store: newFakeStore()}).ReceiveTransfer(context.Background(), "mer", domain.SessionTransfer{})
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "TRANSFER_UNCONFIRMED" {
		t.Fatalf("missing session after receive: %v", err)
	}
}

func TestReceiveTransferReturnsAChatSessionToChat(t *testing.T) {
	attempts, wait := moveChatSwitchAttempts, moveChatSwitchWait
	moveChatSwitchAttempts, moveChatSwitchWait = 1, time.Millisecond
	t.Cleanup(func() { moveChatSwitchAttempts, moveChatSwitchWait = attempts, wait })
	for _, switchErr := range []error{nil, errors.New("chat is not available here")} {
		st := newFakeStore()
		rec := domain.SessionRecord{ID: "mer-9", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI}
		rec.Metadata.AgentSessionID = "n-1"
		st.sessions[rec.ID] = rec
		fc := &receivingCommander{chatMoveCommander: &chatMoveCommander{switchErr: switchErr, fakeCommander: &fakeCommander{}}, received: rec}
		transfer := domain.SessionTransfer{Mode: domain.SessionModeChat, Native: &domain.SessionTransferNative{NativeID: "n-1"}}
		_, resumed, warnings, err := NewWithDeps(Deps{Manager: fc, Store: st}).ReceiveTransfer(context.Background(), "mer", transfer)
		if err != nil || !resumed {
			t.Fatalf("receive = %v, resumed %v", err, resumed)
		}
		if !slices.Equal(fc.switches, []domain.SessionMode{domain.SessionModeChat}) || fc.switchedID != "mer-9" {
			t.Fatalf("switches %q on %q, want chat on mer-9", fc.switches, fc.switchedID)
		}
		if got := slices.Contains(warnings, movedChatInTerminal); got != (switchErr != nil) {
			t.Fatalf("switch err %v: warnings %q", switchErr, warnings)
		}
	}
}

func TestOrchestratorReceiveWaitsForAnOrchestratorStart(t *testing.T) {
	st := newFakeStore()
	rec := domain.SessionRecord{ID: "mer-orchestrator", ProjectID: "mer", Kind: domain.KindOrchestrator}
	st.sessions[rec.ID] = rec
	svc := NewWithDeps(Deps{Manager: &receivingCommander{chatMoveCommander: &chatMoveCommander{fakeCommander: &fakeCommander{}}, received: rec}, Store: st})
	unlock := svc.lockOrchestratorProject("mer")
	done := make(chan error, 1)
	go func() {
		_, _, _, err := svc.ReceiveTransfer(context.Background(), "mer", domain.SessionTransfer{Kind: domain.KindOrchestrator})
		done <- err
	}()
	select {
	case <-done:
		t.Fatal("an orchestrator arrived while an orchestrator start held the project")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func (*receivingCommander) CancelReceive(context.Context, string) error { return nil }

func (*receivingCommander) ConfirmReceive(_ context.Context, t domain.SessionTransfer, rec domain.SessionRecord, effects []sessionmanager.ReceiveEffect) (bool, []string, error) {
	var warnings []string
	for _, effect := range effects {
		if warning := effect.Apply(true); warning != "" {
			warnings = append(warnings, warning)
		}
	}
	return t.Native != nil && t.Native.NativeID == rec.Metadata.AgentSessionID, warnings, nil
}

// linkedMoves is a project whose workers report to web-1 on MacBook A.
type linkedMoves struct{}

var parentOnA, endedOnA = &domain.SessionRef{Place: "h_a", SessionID: "web-1"}, &domain.SessionRef{Place: "h_a", SessionID: "web-0"}

func (linkedMoves) ParentForMove(context.Context, domain.SessionID) (*domain.SessionRef, error) {
	return parentOnA, nil
}

func (linkedMoves) ParentInCloud(_ context.Context, _ domain.ProjectID, cloudSession string) (*domain.SessionRef, error) {
	parents := map[string]*domain.SessionRef{"s1": parentOnA, "s0": endedOnA}
	if parent := parents[cloudSession]; parent != nil {
		return parent, nil
	}
	return nil, errors.New("disk full")
}

func (linkedMoves) OrchestratorOf(_ context.Context, _ domain.ProjectID, parent *domain.SessionRef) (*domain.RemoteSession, error) {
	if parent == nil || parent == endedOnA {
		return nil, nil
	}
	return &domain.RemoteSession{SessionCard: domain.SessionCard{ID: parent.SessionID, Place: parent.Place}, PlaceName: "MacBook A"}, nil
}

func (linkedMoves) OrchestratorNow(_ context.Context, _ domain.ProjectID, move domain.SessionMove) (*domain.SessionRef, error) {
	return &domain.SessionRef{Place: domain.PlaceCloud, SessionID: move.SessionID}, nil
}

func (linkedMoves) StartedElsewhere(context.Context, domain.ProjectID, domain.SessionRef) error {
	return nil
}

// promptCommander keeps what a moved session is told.
type promptCommander struct {
	*receivingCommander
	prompt, note string
	parent       *domain.SessionRef
}

func (c *promptCommander) ReceiveTransfer(ctx context.Context, project domain.ProjectID, t domain.SessionTransfer, prompt string) (domain.SessionRecord, error) {
	c.prompt, c.note, c.parent = prompt, t.HandoffNote, t.Parent
	return c.receivingCommander.ReceiveTransfer(ctx, project, t, prompt)
}

func TestAMoveKeepsWhoTheWorkerReportsTo(t *testing.T) {
	ctx, st := context.Background(), newFakeStore()
	rec := domain.SessionRecord{ID: "mer-9", ProjectID: "mer", Kind: domain.KindWorker}
	st.sessions[rec.ID] = rec
	fc := &promptCommander{receivingCommander: &receivingCommander{chatMoveCommander: &chatMoveCommander{fakeCommander: &fakeCommander{}}, received: rec}}
	svc := NewWithDeps(Deps{Manager: fc, Store: st})
	if sent, err := svc.PrepareTransfer(ctx, rec.ID, "tr", "MacBook A", domain.SessionTransferDestination{}, false); err != nil || sent.Parent != nil {
		t.Fatalf("a project with no link sends parent %+v, %v", sent.Parent, err)
	}
	svc.SetMoveParents(linkedMoves{})
	sent, err := svc.PrepareTransfer(ctx, rec.ID, "tr", "MacBook A", domain.SessionTransferDestination{}, false)
	if err != nil || sent.Parent != parentOnA {
		t.Fatalf("sent parent %+v, %v", sent.Parent, err)
	}
	const still, now = "You still report to the orchestrator web-1, which runs on MacBook A; `ao report` and `ao send` reach it from here.", "and the one on MacBook A cannot be reached from here."
	for _, tt := range []struct {
		name      string
		parent    *domain.SessionRef
		kind      domain.SessionKind
		says, not string
		note      string
	}{
		{"linked", parentOnA, domain.KindWorker, still, now, "NOTE\n\n" + still},
		{"linked, but nothing runs there", endedOnA, domain.KindWorker, now, still, "NOTE"},
		{"from an app that sends no parent", nil, domain.KindWorker, now, still, "NOTE"},
		{"the orchestrator itself", parentOnA, domain.KindOrchestrator, "This orchestrator just moved", still, "NOTE"},
	} {
		transfer := domain.SessionTransfer{Source: domain.SessionTransferSource{Label: "MacBook A"}, Kind: tt.kind, Branch: "feat/x", Parent: tt.parent, HandoffNote: "NOTE"}
		if _, _, _, err := svc.ReceiveTransfer(ctx, "mer", transfer); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(fc.prompt, tt.says) || strings.Contains(fc.prompt, tt.not) || fc.parent != tt.parent || fc.note != tt.note {
			t.Errorf("%s: received with parent %+v, told:\n%s\nor, on a new conversation:\n%s", tt.name, fc.parent, fc.prompt, fc.note)
		}
	}
}

func TestAMoveFromCloudKeepsWhoTheWorkerReportsTo(t *testing.T) {
	const still = "You still report to the orchestrator web-1, which runs on MacBook A; `ao report` and `ao send` reach it from here."
	for from, want := range map[domain.SessionID]*domain.SessionRef{"s1": parentOnA, "s0": endedOnA, "unread": nil} {
		clone, tip := pushedBranch(t)
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: clone, RepoOriginURL: "https://github.com/acme/app"}
		var spawned ports.SpawnConfig
		fc := &fakeCommander{spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
			spawned = cfg
			return domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
		}}
		svc := NewWithDeps(Deps{Manager: fc, Store: moveStore{fakeStore: st}})
		svc.SetMoveParents(linkedMoves{})
		manifest := importManifest(tip)
		manifest.SourceSessionID, manifest.StartedByUser = from, from == "unread"
		if _, err := svc.ImportMove(context.Background(), MoveImportInput{ProjectID: "mer", MoveID: "m-1", Manifest: manifest, HandoffNote: "NOTE"}); err != nil {
			t.Fatal(err)
		}
		if spawned.ReportsTo != want || strings.HasSuffix(spawned.Prompt, "\n\n"+still) != (want == parentOnA) || !strings.HasPrefix(spawned.Prompt, "NOTE") {
			t.Errorf("from %s: reports to %+v, told:\n%s", from, spawned.ReportsTo, spawned.Prompt)
		}
		if spawned.StartedByUser != (from == "unread") {
			t.Errorf("from %s: the user's own: %v", from, spawned.StartedByUser)
		}
	}
}
