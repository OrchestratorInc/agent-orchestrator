package notify

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestNeedsInputShowsItsQuestion(t *testing.T) {
	for name, tc := range map[string]struct {
		muted, ok   bool
		silent      bool
		title, body string
	}{
		"V2 orchestrator":       {ok: true, title: "Storefront needs your input", body: "Both work. Use Postgres?"},
		"muted V2 orchestrator": {ok: true, muted: true, title: "Storefront needs your input", body: "Both work. Use Postgres?"},
		"any other session":     {title: "checkout needs your input", body: "Both work. Use Postgres?"},
		"no question known":     {silent: true, title: "checkout needs your input", body: "Your agent is waiting on you to continue."},
	} {
		t.Run(name, func(t *testing.T) {
			st := &fakeStore{}
			m := New(Deps{Store: st})
			var bots []domain.NotificationRecord
			m.OnRepeatedQuestion(func(rec domain.NotificationRecord) { bots = append(bots, rec) })
			m.SetOrchestratorWaiting(func(context.Context, domain.SessionID, domain.SessionID) (string, domain.PendingInteraction, bool, bool) {
				if tc.silent {
					return "", domain.PendingInteraction{}, false, false
				}
				return "Storefront", domain.PendingInteraction{Kind: domain.ActivityKindUserInput, Summary: "Both work. **Use Postgres?**"}, tc.muted, tc.ok
			})
			err := m.Notify(t.Context(), Intent{Type: domain.NotificationNeedsInput, SessionID: "s-1", ProjectID: "p-1", SessionDisplayName: "checkout"})
			if err != nil {
				t.Fatal(err)
			}
			got, other := st.rows, bots
			if tc.muted {
				got, other = bots, st.rows
			}
			if len(got) != 1 || len(other) != 0 || got[0].Title != tc.title || got[0].Body != tc.body {
				t.Fatalf("stored %+v bots %+v", st.rows, bots)
			}
		})
	}
}
