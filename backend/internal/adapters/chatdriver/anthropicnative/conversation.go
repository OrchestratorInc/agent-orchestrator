package anthropicnative

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	_ ports.ChatConversation        = (*conversation)(nil)
	_ ports.ChatDeferredTurnStarter = (*conversation)(nil)
)

type conversation struct {
	client      MessagesClient
	key         string
	dataDir     string
	id          string
	request     MessagesRequest
	tools       []Tool
	caps        ports.ChatCapabilities
	permissions *Permissions
	events      chan ports.ChatEvent
	mu          sync.Mutex
	closed      bool
	turn        *nativeTurn
	workers     sync.WaitGroup
	release     func() error
}

type nativeTurn struct {
	input     chan func() string
	ctx       context.Context
	withdrawn chan struct{}
	stops     int
	id        string
	request   MessagesRequest
	cancel    context.CancelFunc
}

func newConversation(client MessagesClient, key, dataDir, conversationID string, req MessagesRequest, tools []Tool, caps ports.ChatCapabilities) *conversation {
	c := &conversation{
		client: client, key: key, dataDir: dataDir, id: conversationID, request: req,
		tools: slices.Clone(tools), caps: maps.Clone(caps), events: make(chan ports.ChatEvent, 256),
	}
	c.permissions = NewPermissions(c.emit)
	return c
}

func (c *conversation) ProviderConversationID() string       { return c.id }
func (c *conversation) Capabilities() ports.ChatCapabilities { return maps.Clone(c.caps) }
func (c *conversation) Events() <-chan ports.ChatEvent       { return c.events }

func (c *conversation) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	if err := ctx.Err(); err != nil {
		return ports.ChatTurnRef{}, err
	}
	if msg.Settings.Model != "" && msg.Settings.Model != c.request.Model {
		return ports.ChatTurnRef{}, fmt.Errorf("%w: this native conversation is bound to %q", ports.ErrChatConfigOptionInvalid, c.request.Model)
	}
	if msg.Settings.Approval != "" && msg.Settings.Approval != ports.PermissionModeDefault {
		return ports.ChatTurnRef{}, ports.ErrChatPermissionModeUnsupported
	}
	if msg.Settings.Effort != "" || msg.Settings.Fast || msg.Settings.Plan {
		return ports.ChatTurnRef{}, ports.ErrChatCapabilityUnavailable
	}
	if len(msg.Content) != 0 || strings.TrimSpace(msg.Text) == "" {
		return ports.ChatTurnRef{}, errors.New("native chat requires a text-only message")
	}
	block, err := json.Marshal(map[string]string{"type": "text", "text": msg.Text})
	if err != nil {
		return ports.ChatTurnRef{}, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ports.ChatTurnRef{}, errors.New("native conversation is closed")
	}
	if c.turn != nil {
		return ports.ChatTurnRef{}, errors.New("native conversation already has a turn")
	}
	req := c.request
	req.Messages = []Message{{Role: "user", Content: []json.RawMessage{block}}}
	c.turn = &nativeTurn{id: rand.Text(), request: req, input: make(chan func() string), withdrawn: make(chan struct{})}
	return ports.ChatTurnRef{ProviderTurnID: c.turn.id}, nil
}

func (c *conversation) DiscardDeferredTurn(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turn != nil && c.turn.id == id && c.turn.cancel == nil {
		c.turn = nil
	}
}

func (c *conversation) StartDeferredTurn(id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	turn := c.turn
	if c.closed || turn == nil || turn.id != id || turn.cancel != nil {
		return errors.New("native turn is not prepared")
	}
	ctx, cancel := context.WithCancel(context.Background())
	turn.ctx, turn.cancel = ctx, cancel
	c.workers.Go(func() { c.run(ctx, turn) })
	return nil
}

func (c *conversation) run(ctx context.Context, turn *nativeTurn) {
	defer turn.cancel()
	if err := c.emit(context.Background(), ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn.id}); err != nil {
		return
	}
	item := turn.id + ":assistant"
	var text strings.Builder
	err := c.client.RunSessionTurn(ctx, c.key, turn.request, turn.id, c.dataDir, c.id, c.permissions, c.tools, turn.input, func(delta string) {
		if delta != "" && c.emit(ctx, ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: turn.id, ProviderItemID: item, Delta: delta}) == nil {
			text.WriteString(delta)
		}
	})
	c.mu.Lock()
	defer c.mu.Unlock()
	c.turn = nil
	terminal := ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.id, TurnState: domain.TurnStateCompleted}
	switch {
	case ctx.Err() != nil:
		terminal.TurnState = domain.TurnStateInterrupted
	case err != nil:
		terminal.TurnState, terminal.Err = domain.TurnStateFailed, err
	case text.Len() != 0:
		_ = c.emitLocked(ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turn.id, ProviderItemID: item, Text: text.String()})
	}
	_ = c.emitLocked(terminal)
}

func (c *conversation) Steer(ctx context.Context, id string, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	if err := ctx.Err(); err != nil {
		return ports.ChatTurnRef{}, err
	}
	if strings.TrimSpace(msg.Text) == "" || len(msg.Content) != 0 || len(msg.Excerpts) != 0 {
		return ports.ChatTurnRef{}, ports.ErrChatSteerContentUnsupported
	}
	c.mu.Lock()
	turn := c.turn
	if turn == nil || turn.id != id || turn.ctx == nil || turn.ctx.Err() != nil {
		c.mu.Unlock()
		return ports.ChatTurnRef{}, ports.ErrChatNoSteerableTurn
	}
	withdrawn := turn.withdrawn
	c.mu.Unlock()
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	collected := make(chan error, 1)
	collect := func() string {
		c.mu.Lock()
		defer c.mu.Unlock()
		switch {
		case c.turn != turn || turn.ctx.Err() != nil:
			collected <- ports.ErrChatNoSteerableTurn
		case turn.stops != 0 || turn.withdrawn != withdrawn:
			collected <- ports.ErrChatTurnNotSteerable
		case wait.Err() != nil:
			collected <- errors.Join(ports.ErrChatTurnNotSteerable, wait.Err())
		default:
			collected <- nil
			return msg.Text
		}
		return ""
	}
	select {
	case turn.input <- collect:
		if err := <-collected; err != nil {
			return ports.ChatTurnRef{}, err
		}
		return ports.ChatTurnRef{ProviderTurnID: id}, nil
	case <-turn.ctx.Done():
		return ports.ChatTurnRef{}, ports.ErrChatNoSteerableTurn
	case <-withdrawn:
		return ports.ChatTurnRef{}, ports.ErrChatTurnNotSteerable
	case <-wait.Done():
		return ports.ChatTurnRef{}, errors.Join(ports.ErrChatTurnNotSteerable, wait.Err())
	}
}

func (c *conversation) WithdrawPendingSteers() func() {
	return c.withdrawSteers("")
}

func (c *conversation) WithdrawPendingSteersFor(id string) func() {
	if id == "" {
		return nil
	}
	return c.withdrawSteers(id)
}

func (c *conversation) withdrawSteers(id string) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	turn := c.turn
	if turn == nil || turn.ctx == nil || (id != "" && turn.id != id) {
		return nil
	}
	if turn.stops == 0 {
		close(turn.withdrawn)
	}
	turn.stops++
	return sync.OnceFunc(func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		turn.stops--
		if turn.stops == 0 {
			turn.withdrawn = make(chan struct{})
		}
	})
}

func (c *conversation) Interrupt(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.turn == nil || c.turn.cancel == nil || (id != "" && c.turn.id != id) {
		return ports.ErrChatNoActiveTurn
	}
	c.turn.cancel()
	return nil
}

func (c *conversation) ResolveRequest(ctx context.Context, id string, decision ports.ChatDecision) error {
	return c.permissions.ResolveRequest(ctx, id, decision)
}

func (c *conversation) emit(ctx context.Context, event ports.ChatEvent) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	return c.emitLocked(event)
}

func (c *conversation) emitLocked(event ports.ChatEvent) error {
	if c.closed {
		return errors.New("native conversation is closed")
	}
	event.ProviderConversationID = c.id
	select {
	case c.events <- event:
		return nil
	default:
		c.closeLocked()
		if c.release != nil {
			go func() { _ = c.Close() }()
		}
		return errors.New("native event consumer fell behind")
	}
}

func (c *conversation) closeLocked() {
	if !c.closed {
		c.closed = true
		if c.turn != nil && c.turn.cancel != nil {
			c.turn.cancel()
		}
		c.turn = nil
		close(c.events)
	}
}

func (c *conversation) Close() error {
	c.mu.Lock()
	c.closeLocked()
	c.mu.Unlock()
	c.workers.Wait()
	if c.release != nil {
		return c.release()
	}
	return nil
}
