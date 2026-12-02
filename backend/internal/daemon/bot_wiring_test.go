package daemon

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	botsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/bot"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

type recordingBotSessions struct {
	sent       []string
	restoreErr error
	restored   []domain.SessionID
}

func (r *recordingBotSessions) Spawn(context.Context, ports.SpawnConfig) (domain.Session, int, int, error) {
	return domain.Session{}, 0, 0, nil
}

func (r *recordingBotSessions) Send(_ context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error {
	if attachment != nil {
		return errors.New("unexpected attachment")
	}
	r.sent = append(r.sent, string(id)+":"+message)
	return nil
}

func (r *recordingBotSessions) Kill(context.Context, domain.SessionID) (bool, error) {
	return true, nil
}

func (r *recordingBotSessions) Restore(_ context.Context, id domain.SessionID) (sessionsvc.RestoreOutcome, error) {
	r.restored = append(r.restored, id)
	return sessionsvc.RestoreOutcome{}, r.restoreErr
}

func TestBotSessionsRestoreReportsOnlyTheError(t *testing.T) {
	failure := errors.New("restore failed")
	sessions := &recordingBotSessions{restoreErr: failure}
	if err := (botSessions{svc: sessions}).Restore(t.Context(), "home"); !errors.Is(err, failure) {
		t.Fatalf("Restore error = %v, want %v", err, failure)
	}
	sessions.restoreErr = nil
	if err := (botSessions{svc: sessions}).Restore(t.Context(), "home"); err != nil {
		t.Fatalf("Restore error = %v, want nil", err)
	}
	if len(sessions.restored) != 2 {
		t.Fatalf("restored = %v, want two calls", sessions.restored)
	}
}

func TestBotReportSenderSendsPlainMessage(t *testing.T) {
	sessions := &recordingBotSessions{}
	if err := (botReportSender{svc: sessions}).Send(t.Context(), "home", "Reports since your previous turn"); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if len(sessions.sent) != 1 || sessions.sent[0] != "home:Reports since your previous turn" {
		t.Fatalf("sent = %v", sessions.sent)
	}
}

func TestWireBotsNeedsBotFolders(t *testing.T) {
	if _, _, _, err := wireBots(t.Context(), nil, &recordingBotSessions{}, struct{}{}, nil); err == nil {
		t.Fatal("wireBots accepted a session manager without bot folder support")
	}
}

// Without context marks a bot's settings changes would stay pending forever,
// so wiring refuses a session manager that has folders but no marks.
func TestWireBotsNeedsBotContextMarks(t *testing.T) {
	foldersOnly := struct{ botsvc.Folders }{}
	_, _, _, err := wireBots(t.Context(), nil, &recordingBotSessions{}, foldersOnly, nil)
	if err == nil || !strings.Contains(err.Error(), "bot context marks") {
		t.Fatalf("err = %v, want a refusal naming bot context marks", err)
	}
}
