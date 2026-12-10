package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"slices"
)

type Tool struct {
	Name        string
	Description string
	InputSchema json.RawMessage
	Execute     func(context.Context, ToolCall) (string, error)
}

func (client MessagesClient) RunTurn(ctx context.Context, key string, req MessagesRequest, turnID string, permissions *Permissions, tools []Tool, input <-chan func() string, emit func(string)) error {
	return client.runTurn(ctx, key, req, turnID, permissions, tools, input, emit, nil)
}

func (client MessagesClient) RunSessionTurn(ctx context.Context, key string, req MessagesRequest, turnID, dataDir, conversationID string, permissions *Permissions, tools []Tool, input <-chan func() string, emit func(string)) error {
	if len(req.Messages) != 1 || req.Messages[0].Role != "user" || len(req.Messages[0].Content) != 1 {
		return errors.New("expected a single user message")
	}
	var user struct{ Type, Text string }
	if json.Unmarshal(req.Messages[0].Content[0], &user) != nil || user.Type != "text" || user.Text == "" {
		return errors.New("expected user text")
	}
	if err := client.RequireAsyncTools(ctx, key, req.Model); err != nil {
		return err
	}
	origin, err := client.endpoint()
	if err != nil {
		return err
	}
	history, err := ResumeCheckpoint(ctx, dataDir, conversationID, origin, req.Model)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if len(history) > 0 && history[len(history)-1].Role != "assistant" {
		return errors.New("native turn did not finish; refusing to append new input")
	}
	req.Messages = append(history, req.Messages[0])
	return client.runTurn(ctx, key, req, turnID, permissions, tools, input, emit, func(m []Message) error { return SaveCheckpoint(ctx, dataDir, conversationID, origin, req.Model, m) })
}

func (client MessagesClient) runTurn(ctx context.Context, key string, req MessagesRequest, turnID string, permissions *Permissions, tools []Tool, input <-chan func() string, emit func(string), save func([]Message) error) error {
	if turnID == "" || permissions == nil || emit == nil || len(req.Tools) != 0 {
		return errors.New("invalid native turn configuration")
	}
	catalog := make(map[string]Tool, len(tools))
	for _, t := range tools {
		if _, ok := catalog[t.Name]; ok || t.Name == "wait" || t.Name == "" || t.Execute == nil {
			return errors.New("invalid native tool")
		}
		var schema struct{ Type string }
		if json.Unmarshal(t.InputSchema, &schema) != nil || schema.Type != "object" {
			return errors.New("invalid native tool schema")
		}
		def, err := json.Marshal(map[string]any{"name": t.Name, "description": t.Description, "input_schema": t.InputSchema})
		if err != nil {
			return err
		}
		req.Tools = append(req.Tools, def)
		catalog[t.Name] = t
	}
	calls := NewCalls(ctx)
	calls.input = input
	defer calls.Close()
	calls.save = save
	if save != nil {
		if err := save(req.Messages); err != nil {
			return err
		}
	}
	return calls.run(ctx, req, func(ctx context.Context, r MessagesRequest) (MessagesResponse, error) {
		if save != nil {
			return client.StreamMessage(ctx, key, r, emit)
		}
		return client.CreateMessage(ctx, key, r)
	}, func(call ToolCall) (Result, error) {
		t, ok := catalog[call.Name]
		if !ok {
			return Result{}, errors.New("unregistered native tool")
		}
		return permissions.Start(calls, turnID, call, t.Execute)
	}, emit)
}

func (c *Calls) run(ctx context.Context, req MessagesRequest, send func(context.Context, MessagesRequest) (MessagesResponse, error), dispatch func(ToolCall) (Result, error), emit func(string)) error {
	req.Messages = slices.Clone(req.Messages)
	req.Tools = append(slices.Clone(req.Tools), json.RawMessage(waitDefinition))
	for range 64 {
		if err := ctx.Err(); err != nil {
			return err
		}
		reply, err := send(ctx, req)
		if err != nil {
			return err
		}
		switch reply.StopReason {
		case "end_turn", "tool_use":
		default:
			return errors.New("incomplete native turn")
		}
		hasCall := false
		for _, block := range reply.Content {
			var b struct{ Type, Text string }
			if err = json.Unmarshal(block, &b); err != nil {
				return err
			}
			switch b.Type {
			case "text":
				if c.save == nil {
					emit(b.Text)
				}
			case "tool_use":
				hasCall = true
			case "thinking", "redacted_thinking":
			default:
				return errors.New("unsupported native response block")
			}
		}
		if hasCall != (reply.StopReason == "tool_use") {
			return errors.New("inconsistent tool stop reason")
		}
		if len(reply.Content) > 0 {
			req.Messages = append(req.Messages, Message{Role: "assistant", Content: reply.Content})
			if c.save != nil {
				if err := c.save(req.Messages); err != nil {
					return err
				}
			}
		}
		var results []Result
		if hasCall {
			results, err = c.Answer(ctx, reply.Content, dispatch)
		} else {
			c.mu.Lock()
			pending := c.pending
			c.mu.Unlock()
			if pending == 0 {
				return nil
			}
			if len(reply.Content) == 0 {
				return errors.New("empty intervening assistant response")
			}
			var r Result
			r, err = c.next(ctx, c.input)
			if r.Type != "" {
				results = []Result{r}
			}
		}
		if err != nil {
			return err
		}
		msg := Message{Role: "user"}
		for _, r := range results {
			raw, err := json.Marshal(r)
			if err != nil {
				return err
			}
			msg.Content = append(msg.Content, raw)
		}
		if c.userText != "" {
			raw, err := json.Marshal(struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}{"text", c.userText})
			if err != nil {
				return err
			}
			msg.Content = append(msg.Content, raw)
			c.userText = ""
		}
		req.Messages = append(req.Messages, msg)
		if c.save != nil {
			if err := c.save(req.Messages); err != nil {
				return err
			}
		}
	}
	return errors.New("native turn exceeded request limit")
}
