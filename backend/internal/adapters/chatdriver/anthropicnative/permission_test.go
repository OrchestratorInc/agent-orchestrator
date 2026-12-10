package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestPermissionBindsDecisionToSingleToolCall(t *testing.T) {
	for _, choice := range []string{"allow_once", "reject_once", "cancel"} {
		t.Run(choice, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			calls := NewCalls(ctx)
			defer calls.Close()
			events := make(chan ports.ChatEvent, 2)
			gate := NewPermissions(func(ctx context.Context, ev ports.ChatEvent) error {
				select {
				case events <- ev:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			})
			input := json.RawMessage(`{"target":"a"}`)
			result := make(chan Result, 1)
			errs := make(chan error, 1)
			ran := make(chan string, 1)
			go func() {
				r, err := gate.Start(calls, "turn", ToolCall{ID: "tool", Name: "lookup", Input: input}, func(_ context.Context, call ToolCall) (string, error) { ran <- string(call.Input); return "ok", nil })
				result <- r
				errs <- err
			}()
			var ev ports.ChatEvent
			select {
			case ev = <-events:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if ev.Kind != ports.ChatEventApprovalRequested || ev.Summary != `Run "lookup" with {"target":"a"}?` || ev.ProviderTurnID != "turn" || ev.RequestID == "" || len(ev.Decisions) != 2 || ev.Decisions[0].Kind != ports.ChatDecisionAllowOnce || ev.Decisions[1].Kind != ports.ChatDecisionRejectOnce {
				t.Fatalf("wrong approval: %+v", ev)
			}
			if err := gate.ResolveRequest(ctx, "other", ports.ChatDecision{ID: "allow_once"}); !errors.Is(err, ports.ErrChatRequestNotPending) {
				t.Fatalf("other request: %v", err)
			}
			if err := gate.ResolveRequest(ctx, ev.RequestID, ports.ChatDecision{ID: "allow_always"}); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
				t.Fatalf("unoffered: %v", err)
			}
			select {
			case <-ran:
				t.Fatal("executed before authorization")
			default:
			}
			copy(input, `{"target":"b"}`)
			if choice == "cancel" {
				calls.Close()
			} else if err := gate.ResolveRequest(ctx, ev.RequestID, ports.ChatDecision{ID: choice}); err != nil {
				t.Fatal(err)
			}
			var r Result
			select {
			case r = <-result:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			err := <-errs
			if err := gate.ResolveRequest(ctx, ev.RequestID, ports.ChatDecision{ID: "allow_once"}); !errors.Is(err, ports.ErrChatRequestNotPending) {
				t.Fatalf("replay: %v", err)
			}
			if choice == "allow_once" {
				if err != nil || r.Status != "running" {
					t.Fatalf("allow: %+v %v", r, err)
				}
				final, err := calls.Next(ctx)
				if err != nil || final.Content != "ok" || <-ran != `{"target":"a"}` {
					t.Fatalf("approved payload changed: %+v %v", final, err)
				}
				return
			}
			if err == nil && !r.IsError {
				t.Fatalf("denial: %+v", r)
			}
			select {
			case <-ran:
				t.Fatal("ran without approval")
			default:
			}
		})
	}
}

func TestPermissionFailsClosedWhenPromptCannotBeDelivered(t *testing.T) {
	calls := NewCalls(t.Context())
	defer calls.Close()
	for i, gate := range []*Permissions{nil, NewPermissions(nil), NewPermissions(func(context.Context, ports.ChatEvent) error { return errors.New("disconnected") })} {
		r, err := gate.Start(calls, "turn", ToolCall{ID: []string{"nil", "no-emit", "failed"}[i], Name: "lookup", Input: json.RawMessage(`{}`)}, func(context.Context, ToolCall) (string, error) { panic("ran without prompt") })
		if err == nil && !r.IsError {
			t.Fatal("missing approval accepted")
		}
	}
}
