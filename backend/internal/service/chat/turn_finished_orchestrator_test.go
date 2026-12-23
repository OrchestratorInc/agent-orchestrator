package chat

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type repliedStore struct {
	Store
	start domain.TurnStart
}

func (s repliedStore) TurnStart(context.Context, string, string) (domain.TurnStart, bool, error) {
	return s.start, true, nil
}

type oneSession struct{ rec domain.SessionRecord }

func (s oneSession) GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error) {
	return s.rec, true, nil
}

func TestV2OrchestratorReplyNeverNotifies(t *testing.T) {
	for v2, want := range map[bool]int{true: 0, false: 1} {
		sent := 0
		svc := &Service{
			store:          repliedStore{start: domain.TurnStart{TurnID: "turn-1", Origin: domain.MessageOriginHuman, AuthoredByUser: true, Reply: "Both work. Use Postgres?"}},
			log:            slog.New(slog.DiscardHandler),
			sessions:       oneSession{domain.SessionRecord{ID: "o-1", ProjectID: "storefront", Kind: domain.KindOrchestrator}},
			repliesNotify:  func(context.Context) bool { return true },
			v2Orchestrator: func(context.Context, domain.SessionRecord) bool { return v2 },
			notify: func(context.Context, ports.NotificationIntent) error {
				sent++
				return nil
			},
		}
		svc.notifyTurnFinished(t.Context(), "o-1", "conv-1", "p-1", time.Now())
		if sent != want {
			t.Errorf("v2 %v: sent %d, want %d", v2, sent, want)
		}
	}
}
