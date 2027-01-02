package chat

import (
	"context"
	"fmt"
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

func (s repliedStore) UserSteeredTurn(context.Context, string) (bool, error) { return false, nil }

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

func TestV2OrchestratorReplyReachesItsHookWithRepliesNotifyingOff(t *testing.T) {
	for _, v2 := range []bool{true, false} {
		var heard []string
		svc := &Service{
			store:          repliedStore{start: domain.TurnStart{TurnID: "turn-1", Origin: domain.MessageOriginAutomation, Reply: "[digest] #12688 passed review."}},
			log:            slog.New(slog.DiscardHandler),
			sessions:       oneSession{domain.SessionRecord{ID: "o-1", ProjectID: "storefront", Kind: domain.KindOrchestrator}},
			v2Orchestrator: func(context.Context, domain.SessionRecord) bool { return v2 },
			orchestratorReply: func(_ context.Context, rec domain.SessionRecord, turnID, reply string, byUser bool) {
				heard = append(heard, fmt.Sprintf("%s %s %s %v", rec.ID, turnID, reply, byUser))
			},
		}
		svc.notifyTurnFinished(t.Context(), "o-1", "conv-1", "p-1", time.Now())
		if v2 && (len(heard) != 1 || heard[0] != "o-1 turn-1 [digest] #12688 passed review. false") {
			t.Errorf("v2: heard %q, want the turn's reply", heard)
		}
		if !v2 && len(heard) != 0 {
			t.Errorf("v1: heard %q, want nothing", heard)
		}
	}
}
