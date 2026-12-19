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

func TestOrchestratorReplyNotifiesOnlyWhenItAsks(t *testing.T) {
	user := domain.TurnStart{TurnID: "turn-1", Origin: domain.MessageOriginHuman, AuthoredByUser: true}
	if !user.UserSent() {
		t.Fatal("the turn must be the user's own")
	}
	asks, answers, woken := user, user, user
	asks.Reply, answers.Reply = "Both work. Use Postgres?", "Renamed it."
	woken.Reply, woken.SenderSessionID, woken.AuthoredByUser = "Use Postgres?", "worker-1", false
	for name, tc := range map[string]struct {
		start          domain.TurnStart
		muted, replies bool
		want           int
	}{
		"asks the user":                 {start: asks, want: 1},
		"asks, with the replies switch": {start: asks, replies: true, want: 1},
		"asks while muted":              {start: asks, muted: true, replies: true},
		"just answers":                  {start: answers, replies: true},
		"a turn the user did not start": {start: woken, replies: true},
	} {
		var sent []ports.NotificationIntent
		svc := &Service{
			store: repliedStore{start: tc.start}, log: slog.New(slog.DiscardHandler),
			sessions:      oneSession{domain.SessionRecord{ID: "o-1", ProjectID: "storefront", Kind: domain.KindOrchestrator}},
			repliesNotify: func(context.Context) bool { return tc.replies },
			orchestratorReply: func(context.Context, domain.SessionRecord) (string, bool, bool) {
				return "Storefront", tc.muted, true
			},
			notify: func(_ context.Context, in ports.NotificationIntent) error {
				sent = append(sent, in)
				return nil
			},
		}
		svc.notifyTurnFinished(t.Context(), "o-1", "conv-1", "p-1", time.Now())
		if len(sent) != tc.want {
			t.Errorf("%s: sent %+v, want %d", name, sent, tc.want)
			continue
		}
		if tc.want == 1 && (sent[0].Type != domain.NotificationOrchestratorMessage || sent[0].Title != "Storefront needs your input" || sent[0].Body != "Both work. Use Postgres?") {
			t.Errorf("%s: notification = %+v", name, sent[0])
		}
	}
}
