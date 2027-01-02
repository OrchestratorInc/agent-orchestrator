package lifecycle

import (
	"reflect"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestMarkChatReconnectedPreservesActivityAndRecency(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityActive, domain.ActivityIdle, domain.ActivityBlocked, domain.ActivityWaitingInput} {
		t.Run(string(state), func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("reconnect")
			rec.Mode = domain.SessionModeChat
			rec.Activity = domain.Activity{State: state, LastActivityAt: time.Unix(100, 0)}
			rec.FirstSignalAt = time.Unix(90, 0)
			rec.Metadata.ProviderConversationID = "live-provider"
			rec.Metadata.ControllerGeneration = "claimed-generation"
			st.sessions[rec.ID] = rec
			if err := m.MarkChatReconnected(ctx, rec.ID, rec.Metadata); err != nil {
				t.Fatal(err)
			}
			got := st.sessions[rec.ID]
			if got.Activity != rec.Activity || !got.UpdatedAt.Equal(rec.UpdatedAt) || !got.FirstSignalAt.Equal(rec.FirstSignalAt) {
				t.Fatalf("reconnect changed activity/recency: before=%+v after=%+v", rec, got)
			}
		})
	}
}

func TestMarkChatReconnectedRejectsChangedOwnership(t *testing.T) {
	for _, change := range []string{"terminated", "provider", "generation", "mode"} {
		t.Run(change, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("reconnect")
			rec.Mode = domain.SessionModeChat
			rec.Metadata.ProviderConversationID = "provider"
			rec.Metadata.ControllerGeneration = "generation"
			metadata := rec.Metadata
			switch change {
			case "terminated":
				rec.IsTerminated = true
			case "provider":
				rec.Metadata.ProviderConversationID = "replacement"
			case "generation":
				rec.Metadata.ControllerGeneration = "replacement"
			case "mode":
				rec.Mode = domain.SessionModeTUI
			}
			st.sessions[rec.ID] = rec
			if err := m.MarkChatReconnected(ctx, rec.ID, metadata); err == nil {
				t.Fatal("reconnected a different owner")
			}
			if !reflect.DeepEqual(st.sessions[rec.ID], rec) {
				t.Fatal("rejected reconnect mutated the session")
			}
		})
	}
}

func TestColdChatSpawnStillResetsActivity(t *testing.T) {
	m, st, _ := newManager()
	rec := working("cold-resume")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.ProviderConversationID = "same-native-history"
	st.sessions[rec.ID] = rec
	if err := m.MarkSpawned(ctx, rec.ID, rec.Metadata); err != nil {
		t.Fatal(err)
	}
	if st.sessions[rec.ID].Activity.State != domain.ActivityIdle {
		t.Fatal("cold spawn inherited activity from a dead process")
	}
}

func TestApplyActivitySignalPreserveUpdatedAtKeepsRecency(t *testing.T) {
	m, st, _ := newManager()
	before := time.Date(2026, 8, 2, 11, 0, 0, 0, time.UTC)
	now := before.Add(10 * time.Minute)
	m.clock = func() time.Time { return now }
	rec := working("quit-stop")
	rec.Mode = domain.SessionModeChat
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: before}
	rec.UpdatedAt = before
	rec.Metadata.ControllerGeneration = "gen-1"
	st.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid:                true,
		State:                domain.ActivityExited,
		Timestamp:            now,
		Event:                "chat.controller.stopped",
		ControllerGeneration: "gen-1",
		PreserveUpdatedAt:    true,
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions[rec.ID]
	if got.Activity.State != domain.ActivityExited {
		t.Fatalf("activity state = %q, want %q", got.Activity.State, domain.ActivityExited)
	}
	if !got.UpdatedAt.Equal(before) {
		t.Fatalf("UpdatedAt = %v, want preserved %v", got.UpdatedAt, before)
	}
}

func TestMarkSpawnedResumingExitedPreservesUpdatedAt(t *testing.T) {
	m, st, _ := newManager()
	before := time.Date(2026, 8, 2, 11, 0, 0, 0, time.UTC)
	now := before.Add(10 * time.Minute)
	m.clock = func() time.Time { return now }

	exited := working("exited-resume")
	exited.Mode = domain.SessionModeChat
	exited.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: before}
	exited.UpdatedAt = before
	st.sessions[exited.ID] = exited
	if err := m.MarkSpawned(ctx, exited.ID, domain.SessionMetadata{ControllerGeneration: "gen-2"}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[exited.ID]; got.Activity.State != domain.ActivityIdle || !got.UpdatedAt.Equal(before) {
		t.Fatalf("resuming exited session: state=%q updatedAt=%v, want idle and %v", got.Activity.State, got.UpdatedAt, before)
	}

	hibernated := working("hibernated-wake")
	hibernated.Mode = domain.SessionModeChat
	hibernated.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: before}
	hibernated.Metadata.ProviderConversationID = "native-conv-1"
	hibernated.UpdatedAt = before
	st.sessions[hibernated.ID] = hibernated
	if err := m.MarkSpawned(ctx, hibernated.ID, domain.SessionMetadata{ControllerGeneration: "gen-3"}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[hibernated.ID]; got.Activity.State != domain.ActivityIdle || !got.UpdatedAt.Equal(before) {
		t.Fatalf("waking hibernated session: state=%q updatedAt=%v, want idle and %v", got.Activity.State, got.UpdatedAt, before)
	}

	terminated := working("terminated-restore")
	terminated.IsTerminated = true
	terminated.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: before}
	terminated.UpdatedAt = before
	st.sessions[terminated.ID] = terminated
	if err := m.MarkSpawned(ctx, terminated.ID, domain.SessionMetadata{RuntimeHandleID: "h-2"}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[terminated.ID]; !got.UpdatedAt.Equal(now) {
		t.Fatalf("restoring terminated session: updatedAt=%v, want %v", got.UpdatedAt, now)
	}
}

func TestInitialResumeSignalsPreserveUpdatedAt(t *testing.T) {
	before := time.Date(2026, 8, 2, 11, 0, 0, 0, time.UTC)
	now := before.Add(15 * time.Minute)

	t.Run("initial chat.provider.idle on resumed idle chat preserves updated_at", func(t *testing.T) {
		m, st, _ := newManager()
		m.clock = func() time.Time { return now }

		rec := working("resumed-chat")
		rec.Mode = domain.SessionModeChat
		rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
		rec.FirstSignalAt = time.Time{} // cleared by MarkSpawned on resume
		rec.Metadata.ControllerGeneration = "gen-2"
		rec.UpdatedAt = before
		st.sessions[rec.ID] = rec

		if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
			Valid:                true,
			State:                domain.ActivityIdle,
			Timestamp:            now,
			Event:                "chat.provider.idle",
			ControllerGeneration: "gen-2",
		}); err != nil {
			t.Fatal(err)
		}
		got := st.sessions[rec.ID]
		if got.FirstSignalAt.IsZero() {
			t.Fatal("expected FirstSignalAt to be recorded")
		}
		if !got.UpdatedAt.Equal(before) {
			t.Fatalf("UpdatedAt = %v, want preserved %v", got.UpdatedAt, before)
		}
	})

	t.Run("chat.provider.idle ending active background work still bumps updated_at", func(t *testing.T) {
		m, st, _ := newManager()
		m.clock = func() time.Time { return now }

		rec := working("bg-work-chat")
		rec.Mode = domain.SessionModeChat
		rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: before}
		rec.Metadata.ControllerGeneration = "gen-2"
		rec.UpdatedAt = before
		st.sessions[rec.ID] = rec

		if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
			Valid:                true,
			State:                domain.ActivityIdle,
			Timestamp:            now,
			Event:                "chat.provider.idle",
			ControllerGeneration: "gen-2",
		}); err != nil {
			t.Fatal(err)
		}
		if got := st.sessions[rec.ID]; !got.UpdatedAt.Equal(now) {
			t.Fatalf("UpdatedAt = %v, want bumped %v", got.UpdatedAt, now)
		}
	})

	t.Run("session-start and liveness-probe preserve updated_at", func(t *testing.T) {
		m, st, _ := newManager()
		m.clock = func() time.Time { return now }

		rec := working("resumed-tui")
		rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
		rec.FirstSignalAt = time.Time{}
		rec.Metadata.RuntimeLaunchID = "launch-2"
		rec.UpdatedAt = before
		st.sessions[rec.ID] = rec

		// Metadata-only SessionStart hook
		if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
			Valid:          false,
			Event:          "session-start",
			LaunchID:       "launch-2",
			AgentSessionID: "native-1",
			Timestamp:      now,
		}); err != nil {
			t.Fatal(err)
		}
		if got := st.sessions[rec.ID]; !got.UpdatedAt.Equal(before) || got.Metadata.AgentSessionID != "native-1" {
			t.Fatalf("metadata-only session-start: agentSessionID=%q updatedAt=%v, want native-1 and %v",
				got.Metadata.AgentSessionID, got.UpdatedAt, before)
		}

		// Idle SessionStart hook
		if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
			Valid:     true,
			State:     domain.ActivityIdle,
			Event:     "session-start",
			LaunchID:  "launch-2",
			Timestamp: now,
		}); err != nil {
			t.Fatal(err)
		}
		if got := st.sessions[rec.ID]; !got.UpdatedAt.Equal(before) {
			t.Fatalf("idle session-start: updatedAt=%v, want preserved %v", got.UpdatedAt, before)
		}

		// liveness-probe reconciling exited -> idle
		cur := st.sessions[rec.ID]
		cur.Activity.State = domain.ActivityExited
		st.sessions[rec.ID] = cur
		if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
			Valid:     true,
			State:     domain.ActivityIdle,
			Event:     "liveness-probe",
			LaunchID:  "launch-2",
			Timestamp: now,
		}); err != nil {
			t.Fatal(err)
		}
		if got := st.sessions[rec.ID]; got.Activity.State != domain.ActivityIdle || !got.UpdatedAt.Equal(before) {
			t.Fatalf("liveness-probe: state=%q updatedAt=%v, want idle and %v", got.Activity.State, got.UpdatedAt, before)
		}
	})
}

func TestUnlessExitedSignalNeverReplacesAChatStop(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityActive, domain.ActivityIdle} {
		t.Run(string(state), func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("stopped-chat")
			rec.Mode = domain.SessionModeChat
			rec.Metadata.ControllerGeneration = "generation"
			rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Unix(100, 0)}
			st.sessions[rec.ID] = rec
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: state, Timestamp: time.Unix(200, 0), Event: "chat.turn.dispatched",
				ControllerGeneration: "generation", UnlessExited: true,
			}); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityExited {
				t.Fatalf("activity = %s, want the stop kept", got)
			}

			rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Unix(100, 0)}
			st.sessions[rec.ID] = rec
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: domain.ActivityActive, Timestamp: time.Unix(200, 0), Event: "chat.turn.dispatched",
				ControllerGeneration: "generation", UnlessExited: true,
			}); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityActive {
				t.Fatalf("activity = %s, want a live chat to take the signal", got)
			}
		})
	}
}
