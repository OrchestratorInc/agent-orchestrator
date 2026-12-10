package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestMessagesTurnThroughGatewayAndApproval(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var steps atomic.Int32
	finish := make(chan struct{})
	receipt := "synthetic-receipt-17"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" || r.Header.Get("x-api-key") != "local-only" {
			t.Error("wrong destination or credential")
			http.Error(w, "bad", 400)
			return
		}
		var req MessagesRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if len(req.Tools) != 2 {
			t.Error("wrong declarations")
			return
		}
		step := steps.Add(1)
		stop := "end_turn"
		var block json.RawMessage
		switch step {
		case 1:
			stop = "tool_use"
			block = json.RawMessage(`{"type":"tool_use","name":"lookup","id":"original","input":{}}`)
		case 2, 3:
			var result Result
			err := json.Unmarshal(req.Messages[len(req.Messages)-1].Content[0], &result)
			if err != nil || result.ToolUseID != "original" || (step == 2 && result.Status != "running") || (step == 3 && (result.Content != receipt || result.Status != "")) {
				t.Errorf("unexpected result: %+v %v", result, err)
				return
			}
			block = json.RawMessage(`{"type":"text","text":"interim"}`)
			if step == 3 {
				block = json.RawMessage(`{"type":"text","text":"final"}`)
			}
		default:
			t.Error("extra request")
			return
		}
		_ = json.NewEncoder(w).Encode(MessagesResponse{Type: "message", Role: "assistant", Content: []json.RawMessage{block}, StopReason: stop})
	}))
	defer server.Close()
	var gate *Permissions
	var asked int
	gate = NewPermissions(func(ctx context.Context, event ports.ChatEvent) error {
		if event.Kind != ports.ChatEventApprovalRequested || event.ProviderTurnID != "turn" {
			return errors.New("unexpected event")
		}
		asked++
		return gate.ResolveRequest(ctx, event.RequestID, ports.ChatDecision{ID: "allow_once"})
	})
	client := MessagesClient{Gateway: server.URL}
	req := MessagesRequest{Model: "cc/claude-opus-5-5(high)", MaxTokens: 1024, Messages: []Message{{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"start"}`)}}}}
	var visible []string
	err := client.RunTurn(ctx, "local-only", req, "turn", gate, []Tool{{Name: "lookup", InputSchema: json.RawMessage(`{"type":"object"}`), Execute: func(ctx context.Context, _ ToolCall) (string, error) {
		select {
		case <-finish:
			return receipt, nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}}}, nil, func(s string) {
		visible = append(visible, s)
		if s == "interim" {
			close(finish)
		}
	})
	if err != nil || asked != 1 || steps.Load() != 3 || len(visible) != 2 || visible[1] != "final" {
		t.Fatalf("approval=%d requests=%d text=%v err=%v", asked, steps.Load(), visible, err)
	}
}

func TestCheckpointFailurePreventsToolDispatch(t *testing.T) {
	calls := NewCalls(t.Context())
	defer calls.Close()
	failure := errors.New("checkpoint write failed")
	calls.save = func(history []Message) error {
		if last := history[len(history)-1]; last.Role != "assistant" || len(last.Content) != 1 {
			t.Fatal("missing tool call in checkpoint")
		}
		return failure
	}
	err := calls.run(t.Context(), MessagesRequest{}, func(context.Context, MessagesRequest) (MessagesResponse, error) {
		return MessagesResponse{StopReason: "tool_use", Content: []json.RawMessage{json.RawMessage(`{"type":"tool_use","id":"job1","name":"lookup","input":{}}`)}}, nil
	}, func(ToolCall) (Result, error) {
		t.Fatal("tool dispatched after checkpoint failure")
		return Result{}, nil
	}, func(string) {})
	if !errors.Is(err, failure) {
		t.Fatalf("expected checkpoint error; got %v", err)
	}
}

func TestSessionTurnResumesStreamedHistory(t *testing.T) {
	dir := t.TempDir()
	step := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			fmt.Fprint(w, `{"data":[{"id":"cc/test","capabilities":{"async_tools":{"supported":true}}}]}`)
			return
		}
		var req MessagesRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		step++
		if len(req.Messages) != 2*step-1 {
			t.Error("history missing on resume")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, startEvent, streamEvent("content_block_start", `,"index":0,"content_block":{"type":"text","text":""}`), streamEvent("content_block_delta", `,"index":0,"delta":{"type":"text_delta","text":"ok"}`), endTool, streamEvent("message_delta", `,"delta":{"stop_reason":"end_turn"}`), stopEvent)
	}))
	defer server.Close()
	client := MessagesClient{Gateway: server.URL}
	for _, id := range []string{"t1", "t2"} {
		text := ""
		req := MessagesRequest{Model: "cc/test", MaxTokens: 64, Messages: []Message{{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"hello"}`)}}}}
		err := client.RunSessionTurn(t.Context(), "fixture", req, id, dir, "conv", NewPermissions(nil), nil, nil, func(delta string) { text += delta })
		if err != nil || text != "ok" {
			t.Fatalf("%q %v", text, err)
		}
	}
}

func TestLoopSendsLateResultAfterEndTurn(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan struct{})
	calls := NewCalls(ctx)
	defer calls.Close()
	input := make(chan func() string, 1)
	calls.input = input
	step := 0
	send := func(ctx context.Context, req MessagesRequest) (MessagesResponse, error) {
		step++
		if len(req.Tools) != 2 || string(req.Tools[1]) != waitDefinition {
			t.Fatal("missing wait tool")
		}
		var raw string
		stop := "end_turn"
		switch step {
		case 1:
			raw = `{"type":"tool_use","name":"job","id":"j","input":{}}`
			stop = "tool_use"
		case 2:
			var r Result
			if json.Unmarshal(req.Messages[2].Content[0], &r) != nil || r.Status != "running" {
				t.Fatal("missing running result")
			}
			raw = `{"type":"text","text":"Working."}`
		case 3:
			if string(req.Messages[4].Content[0]) != `{"type":"text","text":"What is 23+19?"}` {
				t.Fatal("missing user question")
			}
			raw = `{"type":"text","text":"42"}`
		case 4:
			var r Result
			if len(req.Messages) != 7 || json.Unmarshal(req.Messages[6].Content[0], &r) != nil || r.Content != "receipt" || r.ToolUseID != "j" {
				t.Fatal("missing late result")
			}
			raw = `{"type":"text","text":"Done."}`
		default:
			t.Fatal("unexpected request")
		}
		return MessagesResponse{Role: "assistant", StopReason: stop, Content: []json.RawMessage{json.RawMessage(raw)}}, nil
	}
	req := MessagesRequest{Tools: []json.RawMessage{json.RawMessage(`{"name":"job","input_schema":{"type":"object"}}`)}, Messages: []Message{{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"start"}`)}}}}
	err := calls.run(ctx, req, send, func(call ToolCall) (Result, error) {
		return calls.Start(call.ID, func(context.Context) error { return nil }, func(ctx context.Context) (string, error) {
			select {
			case <-done:
				return "receipt", nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		})
	}, func(text string) {
		if text == "Working." {
			input <- func() string { return "What is 23+19?" }
		}
		if text == "42" {
			close(done)
		}
	})
	if err != nil || step != 4 {
		t.Fatalf("step %d: %v", step, err)
	}
}

func TestDispatchValidatesBatchBeforeExecution(t *testing.T) {
	ctx := t.Context()
	jobs := NewCalls(ctx)
	defer jobs.Close()
	count := 0
	dispatch := func(call ToolCall) (Result, error) {
		count++
		return Result{Type: "tool_result", ToolUseID: call.ID, Content: "ok"}, nil
	}
	for _, raw := range []string{`[{"type":"tool_use","name":"job","id":"a","input":{}},{"type":"tool_use","name":"wait","id":"a","input":{}}]`, `[{"type":"tool_use","name":"job","id":"a","input":{}},{"type":"tool_use","name":"wait","id":"b","input":{"timeout_seconds":-1}}]`} {
		var blocks []json.RawMessage
		if err := json.Unmarshal([]byte(raw), &blocks); err != nil {
			t.Fatal(err)
		}
		if _, err := jobs.Answer(ctx, blocks, dispatch); err == nil || count != 0 {
			t.Fatalf("invalid batch accepted: %d, %v", count, err)
		}
	}
	var blocks []json.RawMessage
	if err := json.Unmarshal([]byte(`[{"type":"tool_use","name":"wait","id":"w","input":{}},{"type":"tool_use","name":"job","id":"j","input":{}}]`), &blocks); err != nil {
		t.Fatal(err)
	}
	r, err := jobs.Answer(ctx, blocks, dispatch)
	if err != nil || len(r) != 2 || count != 1 {
		t.Fatalf("mixed wait: %+v %v", r, err)
	}
}

func TestMixedWaitCannotReturnRunningAndFinalTogether(t *testing.T) {
	jobs := NewCalls(t.Context())
	defer jobs.Close()
	var blocks []json.RawMessage
	if err := json.Unmarshal([]byte(`[{"type":"tool_use","id":"one","name":"job","input":{}},{"type":"tool_use","id":"two","name":"wait","input":{}}]`), &blocks); err != nil {
		t.Fatal(err)
	}
	results, err := jobs.Answer(t.Context(), blocks, func(call ToolCall) (Result, error) {
		return jobs.Start(call.ID, func(context.Context) error { return nil }, func(context.Context) (string, error) { return "done", nil })
	})
	if err != nil || len(results) != 2 || results[0].Status != "running" || results[1].ToolUseID != "two" {
		t.Fatalf("mixed response: %+v %v", results, err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	r, err := jobs.Next(ctx)
	if err != nil || r.ToolUseID != "one" || r.Content != "done" {
		t.Fatalf("lost late result: %+v %v", r, err)
	}
}

func TestWaitReportsOutcomeOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	jobs := NewCalls(ctx)
	defer jobs.Close()
	if got, err := jobs.Wait(ctx, "wait-empty", time.Minute); err != nil || len(got) != 1 || got[0].Content != "No call is running." {
		t.Fatalf("empty wait: %+v %v", got, err)
	}
	gate := make(chan struct{})
	_, err := jobs.Start("slow", func(context.Context) error { return nil }, func(ctx context.Context) (string, error) {
		select {
		case <-gate:
			return "receipt", nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := jobs.Wait(ctx, "wait-timeout", time.Millisecond); err != nil || len(got) != 1 || got[0].Status != "" {
		t.Fatalf("timeout: %+v %v", got, err)
	}
	close(gate)
	got, err := jobs.Wait(ctx, "wait-final", time.Second)
	if err != nil || len(got) != 2 || got[0].ToolUseID != "wait-final" || got[1].ToolUseID != "slow" || got[1].Content != "receipt" {
		t.Fatalf("final: %+v %v", got, err)
	}
}

func TestRunningCallCanSettleOnlyOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	jobs := NewCalls(ctx)
	defer jobs.Close()
	finish := make(chan struct{})
	calls := 0
	authorize := func(context.Context) error { calls++; return nil }
	run := func(ctx context.Context) (string, error) {
		select {
		case <-finish:
			return "receipt", nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	pending, err := jobs.Start("job", authorize, run)
	if err != nil || pending.Status != "running" || pending.ToolUseID != "job" {
		t.Fatalf("pending: %+v %v", pending, err)
	}
	if _, err = jobs.Start("job", authorize, run); err == nil || calls != 1 {
		t.Fatal("duplicate accepted")
	}
	if result, err := jobs.Start("denied", func(context.Context) error { return errors.New("denied") }, func(context.Context) (string, error) { panic("unauthorized execution") }); err != nil || !result.IsError {
		t.Fatalf("denial: %+v %v", result, err)
	}
	close(finish)
	final, err := jobs.Next(ctx)
	if err != nil || final.Content != "receipt" || final.ToolUseID != pending.ToolUseID || final.Status != "" {
		t.Fatalf("final: %+v %v", final, err)
	}
	if _, err = jobs.Start("job", authorize, run); err == nil {
		t.Fatal("settled call repeated")
	}
	started := make(chan struct{})
	done := make(chan struct{})
	_, err = jobs.Start("cancel", authorize, func(ctx context.Context) (string, error) {
		close(started)
		<-ctx.Done()
		close(done)
		return "", ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	jobs.Close()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("tool did not cancel")
	}
	if _, err = jobs.Next(ctx); err == nil {
		t.Fatal("delivered after close")
	}
}
