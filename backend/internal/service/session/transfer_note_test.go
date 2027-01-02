package session

import (
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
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
func (c *receivingCommander) MidTurnForMove(context.Context, domain.SessionID) (bool, error) {
	return false, nil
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

// A spawn waiting behind another orchestrator start must still end at its
// deadline, or it holds an automation launch slot and blocks shutdown.
func TestOrchestratorSpawnStopsWaitingAtItsDeadline(t *testing.T) {
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: newFakeStore()})
	defer svc.lockOrchestratorProject("mer")()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, _, _, err := svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator})
		done <- err
	}()
	select {
	case err := <-done:
		var apiError *apierr.Error
		if !errors.As(err, &apiError) || apiError.Code != "SPAWN_TIMEOUT" {
			t.Fatalf("Spawn = %v, want SPAWN_TIMEOUT", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Spawn still waits for the project after its deadline")
	}
}

// Admit must be asked after the wait for the project, not before it.
func TestOrchestratorSpawnAsksAdmitOnceItHoldsTheProject(t *testing.T) {
	spawns := 0
	svc := NewWithDeps(Deps{Manager: &fakeCommander{spawnHook: func(context.Context) { spawns++ }}, Store: newFakeStore()})
	unlock := svc.lockOrchestratorProject("mer")
	refused := errors.New("paused")
	asked, done := make(chan struct{}), make(chan error, 1)
	go func() {
		_, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, Admit: func(context.Context) error {
			close(asked)
			return refused
		}})
		done <- err
	}()
	select {
	case <-asked:
		t.Fatal("Admit was asked while another start held the project")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	if err := <-done; !errors.Is(err, refused) || spawns != 0 {
		t.Fatalf("Spawn = %v after %d starts, want the refusal and none", err, spawns)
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
