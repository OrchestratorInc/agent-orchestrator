package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func nextNativeEvent(t *testing.T, c ports.ChatConversation, turn string, kind ports.ChatEventKind) ports.ChatEvent {
	t.Helper()
	select {
	case ev, open := <-c.Events():
		if !open || ev.Kind != kind || ev.ProviderTurnID != turn || ev.ProviderConversationID != c.ProviderConversationID() {
			t.Fatalf("expected %s for %s; received %+v", kind, turn, ev)
		}
		return ev
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", kind)
		return ports.ChatEvent{}
	}
}

func TestNativeSteerDuringProviderRoundTrip(t *testing.T) {
	for _, outcome := range []string{"collect", "stop", "expiry", "end_turn"} {
		t.Run(outcome, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				inFlight, release := make(chan struct{}), make(chan struct{})
				delivered := make(chan MessagesRequest, 1)
				tool := Tool{Name: "lookup", InputSchema: json.RawMessage(`{"type":"object"}`), Execute: func(ctx context.Context, _ ToolCall) (string, error) {
					<-ctx.Done()
					return "", ctx.Err()
				}}
				client := MessagesClient{Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
					body := `{"id":"m","capabilities":{"async_tools":{"supported":true}}}`
					if r.Method == http.MethodPost {
						var req MessagesRequest
						if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
							return nil, err
						}
						if outcome == "collect" {
							switch len(req.Messages) {
							case 1:
								body = startEvent + toolStart + endTool + stopReasonEvent + stopEvent
								return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
							case 3:
								var result Result
								if json.Unmarshal(req.Messages[2].Content[0], &result) != nil || result.Status != "running" {
									return nil, errors.New("expected running tool result")
								}
							default:
								delivered <- req
								<-r.Context().Done()
								return nil, r.Context().Err()
							}
						}
						close(inFlight)
						select {
						case <-release:
						case <-r.Context().Done():
							return nil, r.Context().Err()
						}
						body = startEvent + streamEvent("content_block_start", `,"index":0,"content_block":{"type":"text","text":"done"}`) + endTool + streamEvent("message_delta", `,"delta":{"stop_reason":"end_turn"}`) + stopEvent
					}
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
				})}
				if runtime.GOOS == "windows" {
					t.Skip("native checkpoints require private directory permissions")
				}
				c := newConversation(client, "fixture", t.TempDir(), "test", MessagesRequest{Model: "m", MaxTokens: 32}, []Tool{tool}, nil)
				defer c.Close()
				ref, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "hello"})
				if err != nil {
					t.Fatal(err)
				}
				id := ref.ProviderTurnID
				if err := c.StartDeferredTurn(id); err != nil {
					t.Fatal(err)
				}
				if outcome == "collect" {
					nextNativeEvent(t, c, id, ports.ChatEventTurnStarted)
					ev := nextNativeEvent(t, c, id, ports.ChatEventApprovalRequested)
					if err := c.ResolveRequest(t.Context(), ev.RequestID, ports.ChatDecision{ID: string(ports.ChatDecisionAllowOnce)}); err != nil {
						t.Fatal(err)
					}
				}
				<-inFlight
				msg := ports.ChatUserMessage{Text: "23+19"}
				if _, err := c.Steer(t.Context(), "old", msg); !errors.Is(err, ports.ErrChatNoSteerableTurn) {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(t.Context(), time.Second)
				defer cancel()
				result := make(chan error, 1)
				go func() { _, err := c.Steer(ctx, id, msg); result <- err }()
				synctest.Wait()
				select {
				case err := <-result:
					t.Fatalf("steer returned during provider round trip: %v", err)
				default:
				}
				switch outcome {
				case "end_turn":
					close(release)
					if err := <-result; !errors.Is(err, ports.ErrChatNoSteerableTurn) {
						t.Fatal(err)
					}
				case "stop":
					w := any(c).(ports.ChatTurnSteerWithdrawer)
					if w.WithdrawPendingSteersFor("old") != nil {
						t.Fatal("withdrew from another turn")
					}
					restore := w.WithdrawPendingSteersFor(id)
					if err := <-result; !errors.Is(err, ports.ErrChatTurnNotSteerable) {
						t.Fatal(err)
					}
					if _, err := c.Steer(ctx, id, msg); !errors.Is(err, ports.ErrChatTurnNotSteerable) {
						t.Fatal(err)
					}
					restore()
					if err := c.Interrupt(ctx, id); err != nil {
						t.Fatal(err)
					}
				case "expiry":
					if err := <-result; !errors.Is(err, context.DeadlineExceeded) {
						t.Fatal(err)
					}
				case "collect":
					close(release)
					if err := <-result; err != nil {
						t.Fatal(err)
					}
					req := <-delivered
					if len(req.Messages) != 5 || string(req.Messages[4].Content[0]) != `{"type":"text","text":"23+19"}` {
						t.Fatalf("missing steer in next Messages request: %+v", req.Messages)
					}
				}
			})
		})
	}
}

func TestNativeConversationApprovalBeforeExecution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("native checkpoints require private directory permissions")
	}
	ran := make(chan struct{}, 1)
	tool := Tool{Name: "lookup", InputSchema: json.RawMessage(`{"type":"object"}`), Execute: func(context.Context, ToolCall) (string, error) {
		ran <- struct{}{}
		return "done", nil
	}}
	client := MessagesClient{Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
		body := `{"id":"model","capabilities":{"async_tools":{"supported":true}}}`
		if r.Method == http.MethodPost {
			var req MessagesRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			if len(req.Messages) == 1 {
				body = startEvent + toolStart + endTool + stopReasonEvent + stopEvent
			} else {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	c := newConversation(client, "fixture", t.TempDir(), "conversation", MessagesRequest{Model: "model", MaxTokens: 100}, []Tool{tool}, nil)
	t.Cleanup(func() { _ = c.Close() })
	ref, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "lookup"})
	if err != nil {
		t.Fatal(err)
	}
	id := ref.ProviderTurnID
	if err := c.StartDeferredTurn(id); err != nil {
		t.Fatal(err)
	}
	nextNativeEvent(t, c, id, ports.ChatEventTurnStarted)
	approval := nextNativeEvent(t, c, id, ports.ChatEventApprovalRequested)
	if err := c.ResolveRequest(t.Context(), approval.RequestID, ports.ChatDecision{ID: "allow_always"}); !errors.Is(err, ports.ErrChatDecisionNotOffered) {
		t.Fatalf("unexpected approval decision: %v", err)
	}
	select {
	case <-ran:
		t.Fatal("tool ran before approval")
	default:
	}
	allow := ports.ChatDecision{ID: string(ports.ChatDecisionAllowOnce)}
	if err := c.ResolveRequest(t.Context(), approval.RequestID, allow); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ran:
	case <-time.After(3 * time.Second):
		t.Fatal("approved tool did not start")
	}
	if err := c.ResolveRequest(t.Context(), approval.RequestID, allow); !errors.Is(err, ports.ErrChatRequestNotPending) {
		t.Fatalf("reused approval: %v", err)
	}
}

func TestNativeConversationDeferredHistoryAndInterrupt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("native checkpoints require private directory permissions")
	}
	requests := make(chan MessagesRequest, 3)
	client := MessagesClient{Transport: messagesRoundTrip(func(r *http.Request) (*http.Response, error) {
		body := `{"id":"model","capabilities":{"async_tools":{"supported":true}}}`
		if r.Method == http.MethodPost {
			var req struct {
				MessagesRequest
				Stream bool
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			requests <- req.MessagesRequest
			if len(req.Messages) == 5 {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			if !req.Stream {
				return nil, errors.New("expected a streaming request")
			}
			body = startEvent + streamEvent("content_block_start", `,"index":0,"content_block":{"type":"text","text":"answer"}`) + endTool + streamEvent("message_delta", `,"delta":{"stop_reason":"end_turn"}`) + stopEvent
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	c := newConversation(client, "fixture", t.TempDir(), "conversation", MessagesRequest{Model: "model", MaxTokens: 100}, nil, nil)
	t.Cleanup(func() { _ = c.Close() })
	if _, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "test", Settings: ports.ChatTurnSettings{Model: "other"}}); !errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		t.Fatalf("model switch: %v", err)
	}
	ref, err := c.SendTurn(t.Context(), ports.ChatUserMessage{Text: "discard me"})
	if err != nil {
		t.Fatal(err)
	}
	c.DiscardDeferredTurn(ref.ProviderTurnID)
	if c.StartDeferredTurn(ref.ProviderTurnID) == nil {
		t.Fatal("started a discarded turn")
	}
	for i, prompt := range []string{"first", "second", "third"} {
		dispatch, cancel := context.WithCancel(t.Context())
		ref, err := c.SendTurn(dispatch, ports.ChatUserMessage{Text: prompt})
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		id := ref.ProviderTurnID
		select {
		case ev := <-c.Events():
			t.Fatalf("event before binding: %+v", ev)
		default:
		}
		if err := c.StartDeferredTurn(id); err != nil {
			t.Fatal(err)
		}
		nextNativeEvent(t, c, id, ports.ChatEventTurnStarted)
		select {
		case req := <-requests:
			if len(req.Messages) != 2*i+1 || !strings.Contains(string(req.Messages[2*i].Content[0]), prompt) {
				t.Fatalf("wrong provider history: %+v", req.Messages)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no Messages request")
		}
		if i == 2 {
			if err := c.Interrupt(t.Context(), "stale"); !errors.Is(err, ports.ErrChatNoActiveTurn) {
				t.Fatalf("stale interrupt: %v", err)
			}
			if err := c.Interrupt(t.Context(), id); err != nil {
				t.Fatal(err)
			}
			if ev := nextNativeEvent(t, c, id, ports.ChatEventTurnCompleted); ev.TurnState != domain.TurnStateInterrupted {
				t.Fatalf("interrupt settled as %+v", ev)
			}
			continue
		}
		delta := nextNativeEvent(t, c, id, ports.ChatEventMessageDelta)
		settled := nextNativeEvent(t, c, id, ports.ChatEventMessageCompleted)
		if delta.Delta != "answer" || settled.Text != delta.Delta || settled.ProviderItemID == "" || delta.ProviderItemID != settled.ProviderItemID {
			t.Fatalf("message projection: %+v -> %+v", delta, settled)
		}
		if ev := nextNativeEvent(t, c, id, ports.ChatEventTurnCompleted); ev.TurnState != domain.TurnStateCompleted {
			t.Fatalf("turn settlement: %+v", ev)
		}
	}
}
