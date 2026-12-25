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

	t.Run("active silent past threshold is flagged in whole minutes", func(t *testing.T) {
		stalled, silentMs := deriveTurnStall(base, domain.ConversationLiveness{}, false, now.Add(40*time.Second))
		if !stalled || silentMs != (15*time.Minute).Milliseconds() {
			t.Fatalf("got (%v, %d), want (true, %d)", stalled, silentMs, (15 * time.Minute).Milliseconds())
		}
	})

	t.Run("active silent under threshold stays working", func(t *testing.T) {
		rec := base
		rec.Activity.LastActivityAt = now.Add(-9 * time.Minute)
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("running Chat tool keeps worker working", func(t *testing.T) {
		stalled, silentMs := deriveTurnStall(base, domain.ConversationLiveness{
			LastLifeAt:     activeSince,
			HasRunningTool: true,
		}, false, now)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("running terminal tool or AO subagent keeps worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, true, now)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("only agents with a live run can be flagged", func(t *testing.T) {
		for _, c := range []struct {
			harness        domain.AgentHarness
			chat, terminal bool
		}{
			{domain.HarnessClaudeCode, true, true},
			{domain.HarnessCodex, false, false},
			{domain.HarnessOpenCode, false, false},
			{domain.HarnessGoose, false, false},
		} {
			rec := base
			rec.Harness = c.harness
			for mode, want := range map[domain.SessionMode]bool{domain.SessionModeChat: c.chat, domain.SessionModeTUI: c.terminal} {
				rec.Mode = mode
				if stalled, _ := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now); stalled != want {
					t.Errorf("silent %s worker in %s: stalled = %v, want %v", c.harness, mode, stalled, want)
				}
			}
		}
	})

	t.Run("recent conversation write keeps worker working", func(t *testing.T) {
		stalled, silentMs := deriveTurnStall(base, domain.ConversationLiveness{LastLifeAt: recent}, false, now)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("recent hook fact keeps worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		rec.Metadata.ClaudeActivityFacts = `{"parentAt":` + strconv.FormatInt(recent.UnixNano(), 10) + `}`
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("running child subagent keeps worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		rec.Metadata.RuntimeLaunchID = "launch-1"
		rec.Metadata.AgentSessionID = "native-1"
		rec.Metadata.ClaudeActivityFacts = `{"launchId":"launch-1","nativeSessionId":"native-1","parentAt":` + strconv.FormatInt(activeSince.UnixNano(), 10) + `,"children":{"child-1":{"running":true,"at":` + strconv.FormatInt(activeSince.UnixNano(), 10) + `}}}`
		stalled, silentMs := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now)
		if stalled || silentMs != 0 {
			t.Fatalf("got (%v, %d), want (false, 0)", stalled, silentMs)
		}
	})

	t.Run("stale TUI child facts are ignored in Chat mode or mismatched launch", func(t *testing.T) {
		chatRec := base
		chatRec.Mode = domain.SessionModeChat
		chatRec.Metadata.ClaudeActivityFacts = `{"launchId":"launch-1","parentAt":` + strconv.FormatInt(activeSince.UnixNano(), 10) + `,"children":{"child-1":{"running":true,"at":` + strconv.FormatInt(activeSince.UnixNano(), 10) + `}}}`
		if stalled, _ := deriveTurnStall(chatRec, domain.ConversationLiveness{}, false, now); !stalled {
			t.Fatal("stale TUI child blob suppressed quiet detection in Chat mode")
		}
		tuiRec := base
		tuiRec.Mode = domain.SessionModeTUI
		tuiRec.Metadata.RuntimeLaunchID = "launch-2"
		tuiRec.Metadata.ClaudeActivityFacts = chatRec.Metadata.ClaudeActivityFacts
		if stalled, _ := deriveTurnStall(tuiRec, domain.ConversationLiveness{}, false, now); !stalled {
			t.Fatal("stale child blob from previous launch suppressed quiet detection")
		}
	})

	t.Run("recent terminal hook and prompt timestamps keep worker working", func(t *testing.T) {
		rec := base
		rec.Mode = domain.SessionModeTUI
		rec.Metadata.NativeIdentityObservedAt = recent
		if stalled, _ := deriveTurnStall(rec, domain.ConversationLiveness{}, false, now); stalled {
			t.Fatal("recent NativeIdentityObservedAt flagged as stalled")
		}
		rec2 := base
		rec2.Metadata.LatestUserPromptAt = recent
		if stalled, _ := deriveTurnStall(rec2, domain.ConversationLiveness{}, false, now); stalled {
			t.Fatal("recent LatestUserPromptAt flagged as stalled")
		}
	})

	t.Run("idle and terminated sessions are never flagged", func(t *testing.T) {
		idle := base
		idle.Activity.State = domain.ActivityIdle
		if stalled, _ := deriveTurnStall(idle, domain.ConversationLiveness{}, false, now); stalled {
			t.Fatal("idle session flagged as stalled")
		}
		term := base
		term.IsTerminated = true
		if stalled, _ := deriveTurnStall(term, domain.ConversationLiveness{}, false, now); stalled {
			t.Fatal("terminated session flagged as stalled")
		}
	})
}
