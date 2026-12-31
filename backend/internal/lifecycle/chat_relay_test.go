package lifecycle

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// relayStore reports the Chat turn each review relay became.
type relayStore struct {
	*fakeStore
	turns   map[string]domain.TurnState
	started map[string]bool
}

func (r relayStore) ReviewNoticeChatDelivery(_ context.Context, _ domain.SessionID, clientMessageID string) (domain.TurnState, string, bool, bool, error) {
	state, ok := r.turns[clientMessageID]
	return state, "", r.started[clientMessageID], ok, nil
}

// chatRelayFixture is a Chat session's bot thread AO relayed long ago, whose
// relay the observer has not settled: the turn it became is state. idSuffix is
// ".watch" for a relay a PR watch joined.
func chatRelayFixture(t *testing.T, idSuffix string, state domain.TurnState, started bool) *sweepFixture {
	t.Helper()
	f := idleWithDeliveredThread(t)
	rec := f.st.sessions["mer-1"]
	rec.Mode = domain.SessionModeChat
	f.st.sessions["mer-1"] = rec
	observed := prCommentObservations(f.st.comments["pr1"])
	key, sig := commentNudgeKey("pr1", observed[0]), reviewCommentsSignature(observed)
	raw, err := json.Marshal(domain.NudgeLog{Attempts: map[string]int{key: 1}, SentAt: map[string]time.Time{key: f.now.Add(-48 * time.Hour)}})
	if err != nil {
		t.Fatal(err)
	}
	f.st.signatures["pr1"] = string(raw)
	id := reviewFeedbackClientID(key, sig, 0) + idSuffix
	f.m.store = relayStore{fakeStore: f.st, turns: map[string]domain.TurnState{id: state}, started: map[string]bool{id: started}}
	return f
}

// A person cancelled the relayed thread before the agent took it: the sweep
// does not send it again, then or later.
func TestSweepPRFollowUpsHonorsACancelledChatRelay(t *testing.T) {
	for _, idSuffix := range []string{"", ".watch"} {
		f := chatRelayFixture(t, idSuffix, domain.TurnStateCancelled, false)
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
		f.sweep(t)
		if len(f.msg.msgs) != 0 {
			t.Fatalf("id suffix %q: msgs = %v, want the cancelled thread left alone", idSuffix, f.msg.msgs)
		}
	}
}

// A relay still queued is not followed up yet; one the agent took counts as
// raised, so it is reminded about, not sent again as new work.
func TestSweepPRFollowUpsSettlesAChatRelayBeforeFollowingItUp(t *testing.T) {
	for _, idSuffix := range []string{"", ".watch"} {
		queued := chatRelayFixture(t, idSuffix, domain.TurnStateQueued, false)
		queued.sweep(t)
		if len(queued.msg.msgs) != 0 {
			t.Fatalf("id suffix %q: msgs = %v, want nothing while the relay waits", idSuffix, queued.msg.msgs)
		}
		taken := chatRelayFixture(t, idSuffix, domain.TurnStateCompleted, true)
		taken.sweep(t)
		if len(taken.msg.msgs) != 1 || !strings.Contains(taken.msg.msgs[0], "(reminder 1 of 3)") {
			t.Fatalf("id suffix %q: msgs = %v, want one counted reminder", idSuffix, taken.msg.msgs)
		}
	}
}
