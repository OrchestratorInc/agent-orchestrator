package session

import (
	"strconv"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestDeriveTurnStall(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	activeSince := now.Add(-15 * time.Minute)
	recent := now.Add(-3 * time.Minute)

	base := domain.SessionRecord{
		ID:       "demo-1",
		Harness:  domain.HarnessClaudeCode,
		Mode:     domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: activeSince},
	}

	t.Run("active silent past threshold is flagged", func(t *testing.T) {
		stalled, silentMs := deriveTurnStall(base, domain.ConversationLiveness{}, false, now, DefaultTurnStallAfter)
		if !stalled || silentMs != (15*time.Minute).Milliseconds() {
			t.Fatalf("got (%v, %d), want (true, %d)", stalled, silentMs, (15 * time.Minute).Milliseconds())
		}
	})

	t.Run("active silent under threshold stays working", func(t *testing.T) {
		rec := base
		rec.Activity.LastActivityAt = now.Add(-9 * time.Minute)
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now, DefaultTurnStallAfter)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("running Chat tool keeps worker working", func(t *testing.T) {
		stalled, silentMs := deriveTurnStall(base, domain.ConversationLiveness{
			LastLifeAt:     activeSince,
			HasRunningTool: true,
		}, false, now, DefaultTurnStallAfter)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("running terminal tool keeps worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, true, now, DefaultTurnStallAfter)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("recent conversation write keeps worker working", func(t *testing.T) {
		stalled, silentMs := deriveTurnStall(base, domain.ConversationLiveness{LastLifeAt: recent}, false, now, DefaultTurnStallAfter)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("recent hook fact keeps worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		rec.Metadata.ClaudeActivityFacts = `{"parentAt":` + strconv.FormatInt(recent.UnixNano(), 10) + `}`
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now, DefaultTurnStallAfter)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("running child subagent keeps worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		rec.Metadata.ClaudeActivityFacts = `{"parentAt":` + strconv.FormatInt(activeSince.UnixNano(), 10) + `,"children":{"child-1":{"running":true,"at":` + strconv.FormatInt(activeSince.UnixNano(), 10) + `}}}`
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now, DefaultTurnStallAfter)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("idle and terminated sessions are never flagged", func(t *testing.T) {
		idle := base
		idle.Activity.State = domain.ActivityIdle
		if stalled, _ := deriveTurnStall(idle, domain.ConversationLiveness{}, false, now, DefaultTurnStallAfter); stalled {
			t.Fatal("idle session flagged as stalled")
		}
		term := base
		term.IsTerminated = true
		if stalled, _ := deriveTurnStall(term, domain.ConversationLiveness{}, false, now, DefaultTurnStallAfter); stalled {
			t.Fatal("terminated session flagged as stalled")
		}
	})
}
