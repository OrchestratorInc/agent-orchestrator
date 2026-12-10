package anthropicnative

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type Permissions struct {
	emit    func(context.Context, ports.ChatEvent) error
	mu      sync.Mutex
	pending map[string]pendingDecision
}

type pendingDecision struct {
	ctx    context.Context
	answer chan bool
}

func NewPermissions(emit func(context.Context, ports.ChatEvent) error) *Permissions {
	return &Permissions{emit: emit, pending: make(map[string]pendingDecision)}
}

func (p *Permissions) Start(calls *Calls, turnID string, call ToolCall, run func(context.Context, ToolCall) (string, error)) (Result, error) {
	if calls == nil || run == nil || strings.TrimSpace(turnID) == "" || strings.TrimSpace(call.ID) == "" || strings.TrimSpace(call.Name) == "" {
		return Result{}, errors.New("invalid permission request")
	}
	call.Input = bytes.Clone(bytes.TrimSpace(call.Input))
	if len(call.Input) == 0 || call.Input[0] != '{' || !json.Valid(call.Input) {
		return Result{}, errors.New("invalid tool input")
	}
	return calls.Start(call.ID, func(ctx context.Context) error {
		return p.authorize(ctx, turnID, call)
	}, func(ctx context.Context) (string, error) {
		return run(ctx, call)
	})
}

func (p *Permissions) authorize(ctx context.Context, turnID string, call ToolCall) error {
	if p == nil || p.emit == nil {
		return errors.New("tool approval is unavailable")
	}
	wait, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	id := rand.Text()
	answer := make(chan bool, 1)
	p.mu.Lock()
	p.pending[id] = pendingDecision{ctx: wait, answer: answer}
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.pending, id)
		p.mu.Unlock()
	}()
	ev := ports.ChatEvent{
		Kind: ports.ChatEventApprovalRequested, ProviderTurnID: turnID, ProviderItemID: id, RequestID: id,
		ActivityKind: domain.ActivityKindApproval, ActivityStatus: domain.ActivityStatusPending,
		Summary: fmt.Sprintf("Run %q with %s?", call.Name, call.Input),
		Decisions: []ports.ChatDecisionOption{
			{ID: string(ports.ChatDecisionAllowOnce), Kind: ports.ChatDecisionAllowOnce, Label: "Allow once"},
			{ID: string(ports.ChatDecisionRejectOnce), Kind: ports.ChatDecisionRejectOnce, Label: "Deny"},
		},
	}
	if err := p.emit(wait, ev); err != nil {
		return err
	}
	select {
	case allow := <-answer:
		if err := wait.Err(); err != nil {
			return err
		}
		if !allow {
			return errors.New("tool permission denied")
		}
		return nil
	case <-wait.Done():
		if ctx.Err() == nil {
			_ = p.emit(ctx, ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: id, ProviderItemID: id, ProviderTurnID: turnID, Detail: []byte(`{"resolvedBy":"timeout"}`)})
		}
		return wait.Err()
	}
}

func (p *Permissions) ResolveRequest(ctx context.Context, requestID string, decision ports.ChatDecision) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p == nil {
		return ports.ErrChatRequestNotPending
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	request, ok := p.pending[requestID]
	if !ok || request.ctx.Err() != nil {
		return ports.ErrChatRequestNotPending
	}
	allow := decision.ID == string(ports.ChatDecisionAllowOnce)
	if (!allow && decision.ID != string(ports.ChatDecisionRejectOnce)) || len(decision.Raw) != 0 {
		return ports.ErrChatDecisionNotOffered
	}
	delete(p.pending, requestID)
	request.answer <- allow
	return nil
}
