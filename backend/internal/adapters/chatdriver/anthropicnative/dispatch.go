package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

type ToolCall struct {
	ID    string          `json:"id"`
	Name  string          `json:"name"`
	Input json.RawMessage `json:"input"`
}

const maxWait = 60 * time.Second
const waitDefinition = `{"type":"wait_20261101","name":"wait","max_wait_seconds":60}`

func (c *Calls) Answer(ctx context.Context, blocks []json.RawMessage, dispatch func(ToolCall) (Result, error)) ([]Result, error) {
	var calls []ToolCall
	ids := map[string]bool{}
	waits := map[string]time.Duration{}
	for _, raw := range blocks {
		var b struct {
			Type string `json:"type"`
			ToolCall
		}
		if err := json.Unmarshal(raw, &b); err != nil {
			return nil, err
		}
		if b.Type != "tool_use" {
			continue
		}
		if b.ID == "" || b.Name == "" || ids[b.ID] || len(b.Input) == 0 || b.Input[0] != '{' {
			return nil, errors.New("invalid tool call")
		}
		ids[b.ID] = true
		if b.Name == "wait" {
			var input struct {
				Timeout *int64 `json:"timeout_seconds"`
			}
			if err := json.Unmarshal(b.Input, &input); err != nil {
				return nil, errors.New("invalid wait input")
			}
			limit := maxWait
			if input.Timeout != nil {
				if *input.Timeout < 0 {
					return nil, errors.New("negative wait timeout")
				}
				limit = time.Duration(min(*input.Timeout, int64(maxWait/time.Second))) * time.Second
			}
			waits[b.ID] = limit
		}
		calls = append(calls, b.ToolCall)
	}
	c.mu.Lock()
	for id := range ids {
		if c.seen[id] {
			c.mu.Unlock()
			return nil, errors.New("duplicate tool call")
		}
	}
	c.mu.Unlock()
	var results []Result
	for _, call := range calls {
		if call.Name == "wait" {
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		r, err := dispatch(call)
		if err != nil {
			return nil, err
		}
		results = append(results, r)
	}
	for _, call := range calls {
		limit, ok := waits[call.ID]
		if !ok {
			continue
		}
		if len(calls) > 1 {
			limit = 0
		}
		r, err := c.Wait(ctx, call.ID, limit)
		if err != nil {
			return nil, err
		}
		results = append(results, r...)
	}
	return results, nil
}
