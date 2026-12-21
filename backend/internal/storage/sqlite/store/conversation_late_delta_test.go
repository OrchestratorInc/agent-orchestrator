package store_test

import (
	"context"
	"slices"
	"sort"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestAssistantDeltaKeepsTerminalTurnSettled(t *testing.T) {
	for _, state := range []domain.TurnState{
		domain.TurnStateCompleted, domain.TurnStateRecovered, domain.TurnStateInterrupted,
		domain.TurnStateFailed,
	} {
		t.Run(string(state), func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			const providerTurn = "provider-turn"
			if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn", providerTurn, histClock); err != nil {
				t.Fatal(err)
			}
			if err := s.AppendAssistantDelta(ctx, conversation, "existing", providerTurn, "before", "message", histClock); err != nil {
				t.Fatal(err)
			}
			if err := s.SettleTurn(ctx, conversation, providerTurn, state, "", histClock.Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			for _, item := range []string{"existing", "first-seen-after-stop"} {
				if err := s.AppendAssistantDelta(ctx, conversation, item, providerTurn, " late", item+"-message", histClock.Add(2*time.Second)); err != nil {
					t.Fatal(err)
				}
			}
			snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
			if err != nil {
				t.Fatal(err)
			}
			if len(snapshot.Messages) != 2 || len(snapshot.Turns) != 1 || snapshot.Turns[0].State != state {
				t.Fatalf("late output changed the turn or message count: %+v", snapshot)
			}
			for _, message := range snapshot.Messages {
				want := " late"
				if message.ProviderItemID == "existing" {
					want = "before late"
				}
				if message.Text != want || message.Streaming || message.TurnID != "turn" {
					t.Errorf("late message = %+v, want text %q on settled turn", message, want)
				}
			}
		})
	}
}

func TestAssistantDeltaStillStreamsActiveAndUnboundTurns(t *testing.T) {
	for _, providerTurn := range []string{"running", "unknown", ""} {
		t.Run("turn="+providerTurn, func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn", "running", histClock); err != nil {
				t.Fatal(err)
			}
			for _, delta := range []string{"first", " second"} {
				if err := s.AppendAssistantDelta(ctx, conversation, "item", providerTurn, delta, "message", histClock); err != nil {
					t.Fatal(err)
				}
			}
			snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
			if err != nil {
				t.Fatal(err)
			}
			if len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "first second" || !snapshot.Messages[0].Streaming {
				t.Fatalf("active or unbound output stopped streaming: %+v", snapshot.Messages)
			}
		})
	}
}

func TestStepReplyLandsAboveSteersItNeverSaw(t *testing.T) {
	type op struct{ kind, id, turn string }
	cases := []struct {
		name  string
		ops   []op
		want  []string
		moved []string
	}{
		{
			name:  "steer while the step thinks",
			ops:   []op{{kind: "reasoning", id: "step-1"}, {kind: "steer", id: "A"}, {kind: "delta", id: "step-1"}, {kind: "delta", id: "step-1"}},
			want:  []string{"reasoning step-1", "reply step-1", "steer A"},
			moved: []string{"A"},
		},
		{
			name:  "reply settled without deltas",
			ops:   []op{{kind: "reasoning", id: "step-1"}, {kind: "steer", id: "A"}, {kind: "settle", id: "step-1"}},
			want:  []string{"reasoning step-1", "reply step-1", "steer A"},
			moved: []string{"A"},
		},
		{
			name:  "two steers keep their order",
			ops:   []op{{kind: "reasoning", id: "step-1"}, {kind: "steer", id: "A"}, {kind: "steer", id: "B"}, {kind: "delta", id: "step-1"}},
			want:  []string{"reasoning step-1", "reply step-1", "steer A", "steer B"},
			moved: []string{"A", "B"},
		},
		{
			name: "steer before the step began",
			ops:  []op{{kind: "steer", id: "A"}, {kind: "reasoning", id: "step-1"}, {kind: "delta", id: "step-1"}},
			want: []string{"steer A", "reasoning step-1", "reply step-1"},
		},
		{
			name: "reply of the step after the steer",
			ops:  []op{{kind: "reasoning", id: "step-1"}, {kind: "steer", id: "A"}, {kind: "reasoning", id: "step-3"}, {kind: "delta", id: "step-3"}},
			want: []string{"reasoning step-1", "steer A", "reasoning step-3", "reply step-3"},
		},
		{
			name:  "only the steer before the step moves",
			ops:   []op{{kind: "steer", id: "A"}, {kind: "reasoning", id: "step-1"}, {kind: "steer", id: "B"}, {kind: "delta", id: "step-1"}},
			want:  []string{"steer A", "reasoning step-1", "reply step-1", "steer B"},
			moved: []string{"B"},
		},
		{
			name: "steer of a later turn",
			ops:  []op{{kind: "reasoning", id: "step-1"}, {kind: "next turn"}, {kind: "steer", id: "A"}, {kind: "delta", id: "step-1", turn: "provider-1"}},
			want: []string{"reasoning step-1", "steer A", "reply step-1"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, session, conversation := conversationFixture(t)
			ctx := context.Background()
			turn := "provider-1"
			if err := s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn-1", turn, histClock); err != nil {
				t.Fatal(err)
			}
			recorded := map[string]int64{}
			for i, o := range tc.ops {
				at := histClock.Add(time.Duration(i+1) * time.Second)
				target := turn
				if o.turn != "" {
					target = o.turn
				}
				var err error
				switch o.kind {
				case "reasoning":
					err = s.UpsertActivity(ctx, conversation, target, domain.ConversationActivity{
						ID: "reasoning-" + o.id, Kind: domain.ActivityKindReasoning, Status: domain.ActivityStatusRunning,
						Summary: "Reasoning", ProviderItemID: o.id,
					}, at)
				case "steer":
					err = s.UpsertActivity(ctx, conversation, target, domain.ConversationActivity{
						ID: "steer-" + o.id, Kind: domain.ActivityKindSystem, Status: domain.ActivityStatusCompleted,
						Summary: o.id, Detail: []byte(`{"event":"steer","text":"` + o.id + `"}`), ProviderItemID: "steer:" + o.id,
					}, at)
				case "delta":
					err = s.AppendAssistantDelta(ctx, conversation, o.id, target, "text ", "reply-"+o.id, at)
				case "settle":
					err = s.SettleAssistantMessage(ctx, conversation, o.id, target, "text", "reply-"+o.id, at)
				case "next turn":
					if err = s.SettleTurn(ctx, conversation, turn, domain.TurnStateCompleted, "", at); err == nil {
						turn = "provider-2"
						err = s.AdoptProviderTurn(ctx, conversation, session, "gen-1", "turn-2", turn, at)
					}
				}
				if err != nil {
					t.Fatalf("%s %s: %v", o.kind, o.id, err)
				}
				if o.kind == "steer" {
					snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
					if err != nil {
						t.Fatal(err)
					}
					for _, activity := range snapshot.Activities {
						if activity.ID == "steer-"+o.id {
							recorded[o.id] = activity.Revision
						}
					}
				}
			}

			snapshot, err := s.LoadConversationSnapshot(ctx, conversation)
			if err != nil {
				t.Fatal(err)
			}
			type row struct {
				sequence int64
				label    string
			}
			var rows []row
			for _, message := range snapshot.Messages {
				if message.Role == domain.MessageRoleAssistant {
					rows = append(rows, row{message.Sequence, "reply " + message.ProviderItemID})
				}
			}
			for _, activity := range snapshot.Activities {
				label := "reasoning " + activity.ProviderItemID
				if activity.Kind == domain.ActivityKindSystem {
					label = "steer " + activity.Summary
					want := recorded[activity.Summary]
					if slices.Contains(tc.moved, activity.Summary) {
						want++
					}
					if activity.Revision != want {
						t.Errorf("steer %s revision = %d, want %d", activity.Summary, activity.Revision, want)
					}
				}
				rows = append(rows, row{activity.Sequence, label})
			}
			sort.Slice(rows, func(i, j int) bool { return rows[i].sequence < rows[j].sequence })
			var got []string
			for _, r := range rows {
				got = append(got, r.label)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("timeline = %q, want %q", got, tc.want)
			}
		})
	}
}
