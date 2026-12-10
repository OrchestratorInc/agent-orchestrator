package anthropicnative

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

type Result struct {
	Type      string `json:"type"`
	ToolUseID string `json:"tool_use_id"`
	Content   string `json:"content"`
	Status    string `json:"status,omitempty"`
	IsError   bool   `json:"is_error,omitempty"`
}

type Calls struct {
	ctx      context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	seen     map[string]bool
	ready    chan Result
	pending  int
	input    <-chan func() string
	userText string
	save     func([]Message) error
}

func NewCalls(parent context.Context) *Calls {
	ctx, cancel := context.WithCancel(parent)
	return &Calls{ctx: ctx, cancel: cancel, seen: make(map[string]bool), ready: make(chan Result)}
}

func (c *Calls) Close() { c.cancel() }

func (c *Calls) Start(id string, authorize func(context.Context) error, run func(context.Context) (string, error)) (Result, error) {
	if id == "" || authorize == nil || run == nil {
		return Result{}, errors.New("invalid tool call")
	}
	c.mu.Lock()
	if c.seen[id] {
		c.mu.Unlock()
		return Result{}, errors.New("duplicate tool call")
	}
	c.seen[id] = true
	c.mu.Unlock()
	if err := c.ctx.Err(); err != nil {
		return Result{}, err
	}
	r := Result{Type: "tool_result", ToolUseID: id}
	if err := authorize(c.ctx); err != nil {
		r.Content = "Permission denied"
		r.IsError = true
		return r, nil
	}
	if err := c.ctx.Err(); err != nil {
		return Result{}, err
	}
	c.mu.Lock()
	c.pending++
	c.mu.Unlock()
	go func(final Result) {
		content, err := run(c.ctx)
		final.Content = content
		if err != nil {
			final.IsError = true
			final.Content = "Tool execution failed"
		}
		select {
		case c.ready <- final:
		case <-c.ctx.Done():
		}
	}(r)
	r.Status = "running"
	r.Content = "Tool is still running."
	return r, nil
}

func (c *Calls) Next(ctx context.Context) (Result, error) {
	return c.next(ctx, nil)
}

func (c *Calls) next(ctx context.Context, input <-chan func() string) (Result, error) {
	for {
		select {
		case collect, ok := <-input:
			if !ok {
				input = nil
				c.input = nil
				continue
			}
			text := collect()
			if text == "" {
				continue
			}
			c.userText = text
			return Result{}, nil
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-c.ctx.Done():
			return Result{}, c.ctx.Err()
		case r := <-c.ready:
			if err := c.ctx.Err(); err != nil {
				return Result{}, err
			}
			c.mu.Lock()
			c.pending--
			c.mu.Unlock()
			return r, nil
		}
	}
}

func (c *Calls) Wait(ctx context.Context, id string, limit time.Duration) ([]Result, error) {
	if id == "" || limit < 0 {
		return nil, errors.New("invalid wait")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := c.ctx.Err(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	if c.seen[id] {
		c.mu.Unlock()
		return nil, errors.New("duplicate tool call")
	}
	c.seen[id] = true
	pending := c.pending
	c.mu.Unlock()
	reply := Result{Type: "tool_result", ToolUseID: id, Content: "No call is running."}
	if pending == 0 {
		return []Result{reply}, nil
	}
	if limit == 0 {
		reply.Content = "No news. The wait ended after 0 seconds."
		return []Result{reply}, nil
	}
	timeout, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	result, err := c.next(timeout, c.input)
	if err == nil {
		if c.userText != "" {
			reply.Content = "The user sent a message. Answer it now."
			return []Result{reply}, nil
		}
		reply.Content = "A result arrived."
		return []Result{reply, result}, nil
	}
	if ctx.Err() != nil || c.ctx.Err() != nil || !errors.Is(err, context.DeadlineExceeded) {
		return nil, err
	}
	reply.Content = fmt.Sprintf("No news. The wait ended after %d seconds.", limit/time.Second)
	return []Result{reply}, nil
}
