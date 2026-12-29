package acp

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	_ ports.ChatTurnWorkStopper = (*conversation)(nil)
	_ ports.ChatUnfinishedStop  = (*conversation)(nil)
)

// stopWorkWait bounds how long a stopped turn stays busy while its session reopens.
const stopWorkWait = 15 * time.Second

// StopTurn interrupts the turn and, for an agent whose session/cancel leaves
// subagents working, ends them before the turn settles. See Config.ReopenOnStop.
func (c *conversation) StopTurn(ctx context.Context, providerTurnID string) error {
	c.mu.Lock()
	caps := c.handshake.AgentCapabilities.SessionCapabilities
	stopWork := c.reopenOnStop && caps.Close != nil && caps.Resume != nil
	c.mu.Unlock()
	return c.interruptTurn(ctx, providerTurnID, stopWork)
}

// stopsWork reports whether attempt was a delivered Stop of turnID that must
// also end the turn's subagents.
func (c *conversation) stopsWork(attempt *interruptAttempt, turnID string) bool {
	if attempt == nil || attempt.turnID != turnID {
		return false
	}
	<-attempt.done
	c.mu.Lock()
	defer c.mu.Unlock()
	return attempt.stopWork && attempt.err == nil
}

// endTurnWork reopens the session, which ends the subagents it owns and keeps
// its history. It reports false when the session could not be put back as it
// was; the caller must then end the provider, which ends them too, and the
// conversation continues in a new process.
func (c *conversation) endTurnWork(turnID string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), stopWorkWait)
	defer cancel()
	release, err := c.holdOptions(ctx)
	if err == nil {
		defer release()
		err = c.reopenAsItWas(ctx)
	}
	c.mu.Lock()
	sessionID := c.sessionID
	if err == nil {
		c.stopEndedWork = true
	} else {
		c.sessionLost = true
	}
	c.mu.Unlock()
	if err != nil {
		c.log.Warn("chat: ACP session could not be reopened after Stop; replacing the provider",
			"providerSession", sessionID, "turn", turnID, "error", err)
		return false
	}
	clearCtx, clearCancel := context.WithTimeout(context.Background(), handshakeTimeout)
	defer clearCancel()
	c.keepStop(clearCtx)
	return true
}

var errProviderEnded = errors.New("the agent was stopped and has not started again")

// endedProviderWait outlasts the chat service's 30 s endpoint refresh, which replaces the provider.
const endedProviderWait = 45 * time.Second

// endProvider returns only once the provider is known to be stopped, or could not be.
func (c *conversation) endProvider() error {
	c.providerEnded.Store(true)
	c.mu.Lock()
	c.sessionLost = true
	c.mu.Unlock()
	// If the shutdown fails, the host still tells the next controller.
	keepCtx, cancel := context.WithTimeout(context.Background(), handshakeTimeout)
	c.keepStop(keepCtx)
	cancel()
	// Before the connection goes: losing it withdraws the open requests.
	c.closeOpenRequests(nil)
	if c.proc.terminate != nil {
		return c.proc.terminate()
	}
	return c.proc.stop()
}

// endedByStop reports a live provider that a Stop ended but could not confirm stopped.
func endedByStop(live *persistenthost.ACPState) bool {
	var kept rememberedClientState
	return live != nil && json.Unmarshal(live.ClientState, &kept) == nil && kept.ProviderEnded
}

// closeOpenRequests closes what the ended work still asked; an open request blocks a provider restart.
// A Stop that is no longer current leaves the next turn's requests open; nil always closes.
func (c *conversation) closeOpenRequests(stop *interruptAttempt) {
	c.closeRequestsMu.Lock()
	defer c.closeRequestsMu.Unlock()
	c.mu.Lock()
	if stop != nil && c.interrupt != stop {
		c.mu.Unlock()
		return
	}
	c.requestRound++
	approvals, inputs := c.pending, c.pendingInputs
	c.pending, c.pendingInputs = make(map[string]*parkedPermission), make(map[string]*parkedInput)
	c.mu.Unlock()
	for id, request := range approvals {
		<-request.ready
		c.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: id})
		select {
		case request.result <- "":
		default:
		}
	}
	for id, request := range inputs {
		<-request.ready
		c.emit(ports.ChatEvent{Kind: ports.ChatEventInputResolved, RequestID: id})
		select {
		case request.result <- ports.ChatInputResponse{Action: ports.ChatInputActionCancel}:
		default:
		}
	}
}

// withdrawn reports whether a Stop has begun since a request of that round was opened.
func (c *conversation) withdrawn(round int) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.withdrawnLocked(round)
}

func (c *conversation) withdrawnLocked(round int) bool {
	return c.stopping || round != c.requestRound
}

// answerPermission refuses instead once a Stop has begun, even for a decision made just before it.
func (c *conversation) answerPermission(request *parkedPermission, selected string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.withdrawnLocked(request.round) {
		selected = ""
	}
	request.result <- selected
}

func (c *conversation) answerInput(request *parkedInput, response ports.ChatInputResponse) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.withdrawnLocked(request.round) {
		response = ports.ChatInputResponse{Action: ports.ChatInputActionCancel}
	}
	request.result <- response
}

// settlePermission reports the decision and passes it on, both withdrawn if a
// Stop came first. It returns whether the agent was given the decision.
func (c *conversation) settlePermission(request *parkedPermission, command persistentInteractionCommand) bool {
	event := persistentInteractionEvent(command)
	selected := command.Decision.ID
	withdrawn := c.withdrawn(request.round)
	if withdrawn {
		event.Detail, selected = nil, ""
	}
	c.emit(event)
	c.answerPermission(request, selected)
	return !withdrawn
}

func (c *conversation) settleInput(request *parkedInput, command persistentInteractionCommand) bool {
	withdrawn := c.withdrawn(request.round)
	if withdrawn {
		command.Input = &ports.ChatInputResponse{Action: ports.ChatInputActionCancel}
	}
	c.emit(persistentInteractionEvent(command))
	c.answerInput(request, *command.Input)
	return !withdrawn
}

func (c *conversation) closeEndedProvider(turnID string) {
	select {
	case <-c.closing:
		return
	case <-time.After(endedProviderWait):
	}
	if err := c.stopLostProvider(); err != nil {
		c.log.Error("chat: failed to stop ACP provider after Stop", "turn", turnID, "error", err)
	}
}

func (c *conversation) reopenAsItWas(ctx context.Context) error {
	c.mu.Lock()
	sessionID := c.sessionID
	before := cloneConfigOptions(c.configOptions)
	stale, mode := c.optionsStale, c.nativeMode
	c.mu.Unlock()
	if stale {
		// Reopening on stale options could bring back another model or a looser
		// permission mode without anyone seeing it.
		return errors.New("the session's current options are unknown since the daemon restarted")
	}
	if c.suppressSessionModes && mode == "" {
		return errors.New("the session's permission mode is unknown")
	}
	c.mu.Lock()
	c.nativeMode = "" // only the reopened session may confirm it
	c.mu.Unlock()
	resp, err := c.reopenSession(ctx, sessionID)
	if err != nil {
		return err
	}
	c.noteNativeMode(resp.ConfigOptions, resp.Modes)
	if err := c.restoreConfigOptions(ctx, sessionID, before, resp.ConfigOptions); err != nil {
		return err
	}
	c.mu.Lock()
	reopened := c.nativeMode
	c.mu.Unlock()
	if c.suppressSessionModes && reopened != mode {
		return errors.Errorf("the resumed session's permission mode is %q, not %q", reopened, mode)
	}
	return nil
}

// holdOptions keeps option changes and the reopening of a stopped session
// apart, so neither overwrites the other.
func (c *conversation) holdOptions(ctx context.Context) (func(), error) {
	if c.optionGate == nil {
		return func() {}, nil
	}
	select {
	case c.optionGate <- struct{}{}:
		return func() { <-c.optionGate }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// forgetStop drops a finished Stop once nothing of its turn can be replayed.
func (c *conversation) forgetStop(ctx context.Context) {
	c.mu.Lock()
	finished := c.stopEndedWork
	if finished {
		c.stoppedTurn, c.stopEndedWork = "", false
	}
	c.mu.Unlock()
	if finished {
		c.keepStop(ctx)
	}
}

// keepStop has the persistent host keep whether a Stop is unfinished.
func (c *conversation) keepStop(ctx context.Context) {
	if !c.keepsStop {
		return
	}
	c.keepStopMu.Lock()
	defer c.keepStopMu.Unlock()
	c.mu.Lock()
	params := map[string]any{"sessionId": c.sessionID, "state": c.rememberedAnnouncedLocked()}
	c.mu.Unlock()
	if err := c.conn.NotifyExtension(ctx, persistenthost.ACPClientStateMethod, params); err != nil {
		c.log.Warn("chat: ACP host did not keep the Stop's state", "error", err)
	}
}

// UnfinishedStop returns the turn whose Stop the live host, or the one this
// conversation replaced, remembers, and whether the turn's work has ended.
func (c *conversation) UnfinishedStop() (turnID string, workEnded bool) {
	if c.replacedStop != "" {
		return c.replacedStop, true
	}
	var kept rememberedClientState
	if !c.reopenOnStop || c.liveState == nil || json.Unmarshal(c.liveState.ClientState, &kept) != nil {
		return "", false
	}
	return kept.StoppingTurn, kept.StopEndedWork
}

// resumeStop takes over a Stop an earlier daemon did not finish. It runs before
// the reader gate opens, so the turn's result cannot settle ahead of it.
func (c *conversation) resumeStop(ctx context.Context, turnID string) {
	stopped, workEnded := c.UnfinishedStop()
	if turnID == "" || stopped != turnID {
		return
	}
	done := make(chan struct{})
	close(done)
	c.mu.Lock()
	c.stopping, c.stoppedTurn, c.stopEndedWork = true, turnID, workEnded
	c.interrupt = &interruptAttempt{turnID: turnID, done: done, stopWork: !workEnded}
	sessionID := c.sessionID
	c.mu.Unlock()
	if !c.liveState.ActivePrompt {
		return
	}
	// The earlier daemon may have died before its cancel; the host drops a repeat.
	if err := c.conn.Cancel(ctx, acpsdk.CancelNotification{SessionId: acpsdk.SessionId(sessionID)}); err != nil {
		c.log.Warn("chat: could not repeat an unfinished Stop", "turn", turnID, "error", err)
	}
}

// restoreConfigOptions puts back the choices picked since launch. An agent can
// answer with other values, or reset one option with another, so the final state is checked.
func (c *conversation) restoreConfigOptions(
	ctx context.Context,
	sessionID string,
	before []ports.ChatConfigOption,
	resumed []acpsdk.SessionConfigOption,
) error {
	if len(resumed) > 0 {
		c.replaceConfigOptions(resumed)
	} else if len(before) > 0 {
		return errors.New("the resumed session did not state its options")
	}
	order := map[string]int{"provider": -2, "model": -1}
	slices.SortStableFunc(before, func(a, b ports.ChatConfigOption) int { return order[a.ID] - order[b.ID] })
	for _, option := range before {
		current := c.configOptionCurrent(option.ID)
		if current == "" || option.Current.Select == "" || current == option.Current.Select {
			continue
		}
		if err := c.setSessionOption(ctx, sessionID, SessionOption{ID: option.ID, Value: option.Current.Select}); err != nil {
			return errors.Errorf("restore session options: %w", err)
		}
	}
	c.mu.Lock()
	after := cloneConfigOptions(c.configOptions)
	c.mu.Unlock()
	for _, option := range before {
		if !slices.ContainsFunc(after, func(now ports.ChatConfigOption) bool {
			return now.ID == option.ID && reflect.DeepEqual(now.Current, option.Current)
		}) {
			return errors.Errorf("the resumed session did not keep its %s", option.ID)
		}
	}
	return nil
}
