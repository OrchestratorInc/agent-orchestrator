package codexappserver

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	codexagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexreader"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/commanddetail"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/localshell"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorpolicy"
)

// eventBuffer bounds the normalized event stream. Deltas are dropped when a
// consumer falls this far behind; lifecycle events are not.
const eventBuffer = 512

// approvalWait bounds how long the provider is left blocked on an unanswered
// approval. Codex holds its turn until the client replies, so an approval nobody
// resolves would hang the session indefinitely. On expiry AO refuses rather than
// deciding on the user's behalf. Questions have no such bound (see inputDeadline).
const approvalWait = 30 * time.Minute

// errConversationClosed reports a decision arriving after the controller ended.
var errConversationClosed = errors.New("conversation closed")

// approvalMethods are the server->client requests that represent a decision the
// user must make. Anything else the provider asks is refused: answering a request
// AO does not model risks consenting to something on the user's behalf.
var approvalMethods = map[string]domain.ActivityKind{
	codexproto.MethodItemCommandExecutionRequestApproval: domain.ActivityKindCommand,
	codexproto.MethodItemFileChangeRequestApproval:       domain.ActivityKindFileChange,
	codexproto.MethodItemPermissionsRequestApproval:      domain.ActivityKindApproval,
}

// conversation is one live Codex thread. It is the only writer to that thread.
type conversation struct {
	backgroundObserved backgroundtasks.Tracker
	// backgroundOutput keeps recent command output by exec item, since the
	// app-server streams it but has no way to read it back.
	backgroundOutput backgroundtasks.OutputBuffer
	conn             *conn
	proc             *process
	host             *HostOptions
	log              *slog.Logger

	shared            bool
	workspace         string
	shellEnv          map[string]string
	browserCapability string
	threadID          string
	historyParentID   string
	// goals is the thread's goal as Codex last reported it.
	goals goalState
	// launchIndexes are the launches read back from each parent thread after a
	// reattach, shared by every child recovering its chain. See launchNaming.
	launchIndexMu   sync.Mutex
	launchIndexes   map[string]*launchIndex
	providerScopeID string
	// codexHome is the CODEX_HOME the app-server runs under, naming the Codex
	// account its refusals belong to. Empty is the computer's own.
	codexHome string
	// asyncCompaction turns on async_compaction for the thread.
	asyncCompaction bool
	readOnly        bool
	disableNetwork  bool
	writableRoots   []string
	// noFileEdits marks an Orchestrator V2 orchestrator: it runs in the read-only
	// sandbox, and AO answers each command and patch (localshell.Policy).
	// writableDir is its artifacts folder.
	noFileEdits bool
	writableDir string
	// turnMode is the approval mode the latest turn asked for, if any.
	turnMode ports.PermissionMode
	// launchMode is the permission mode the thread started or resumed with;
	// a turn without its own approval setting runs under it.
	launchMode ports.PermissionMode
	events     chan ports.ChatEvent
	// Effective defaults returned when Codex opened or resumed this thread.
	threadModel, threadEffort string
	// Guarded by sendMu: whether the last turn put the thread on the fast tier
	// or in plan mode, and each model's fast tier id as last listed.
	fastTier, planMode bool
	// A reconnected thread may be on any tier and in either collaboration mode.
	tierUnknown, planUnknown bool
	fastTiers                map[string]string

	mu             sync.Mutex
	pending        map[string]*parkedRequest
	pendingInputs  map[string]*parkedInput
	asyncQuestions map[string]*asyncQuestion
	activeChildren map[string]bool
	closed         bool
	// backgroundStopping holds the terminals AO asked the app-server to
	// terminate, so their completion reads as stopped, not failed.
	backgroundStopping map[string]bool
	// Command starts are observational; only the native inventory confirms background work.
	backgroundCommands map[string]backgroundCommand
	// A surviving host reconnect needs launch evidence without transcript replay.
	backgroundHistoryPending bool
	backgroundHistoryRetryAt time.Time
	backgroundLaunchesRead   bool
	terminalsUnsupported     atomic.Bool
	// backgroundRuns maps a terminal's process ID to the exec item its output
	// streams on, oldest first in backgroundRunOrder.
	backgroundRuns     map[string]string
	backgroundRunOrder []string
	// backgroundStarted holds the exec items whose start this controller saw,
	// oldest first in backgroundStartOrder, so a terminal started before it
	// attached (a daemon restart) can read as missing its earlier output. The
	// value says whether it printed, so output evicted since reads as missing.
	backgroundStarted    map[string]backgroundStart
	backgroundStartOrder []string

	// sendMu serializes turn dispatch so only one operation mutates the provider
	// conversation at a time.
	sendMu sync.Mutex

	// activeTurn is the most recent provider turn id, used when a caller asks to
	// interrupt without naming one.
	activeTurn               string
	turnContext              context.Context
	lastCompletedTurn        string
	reloadAfterTurn          bool
	staleAOMCP               bool
	reconnectedBusy          bool
	reconnectedActiveThreads map[string]struct{}

	// contextTokens is the conversation's latest position in the model's context,
	// and contextWindow the size of that context. Both come from the provider's
	// token-usage reports; zero means it has not reported one yet.
	contextTokens int64
	contextWindow int64
	// contextAtTurnStart is contextTokens as it stood when the current provider turn
	// began. It is the "before" half of a compaction reclaim: a compaction runs as
	// its own provider turn, so the figure captured at that turn's start is the
	// context position the compaction is about to shrink.
	contextAtTurnStart int64
	// compactedTurn and compactedItem are the last compaction reported settled,
	// so a provider build that emits both the notification and the item reports
	// one compaction once.
	compactedTurn string
	compactedItem string
	// compactingItem is the compaction item under way, and compactingFrom the
	// context position it started from: the "before" of a compaction the agent
	// runs inside a longer turn.
	compactingItem string
	compactingFrom int64
	// endedTurn, endedItem and endedFrom are the compaction its turn ended
	// before it settled, so the deprecated notification arriving after the turn
	// settles that row instead of adding a second.
	endedTurn string
	endedItem string
	endedFrom int64

	started      atomic.Bool
	pumpDone     chan struct{}
	eventsMu     sync.RWMutex
	eventsClosed bool
	closeOnce    sync.Once
	deliveryDone chan struct{}
	closeErr     error
}

var _ ports.ChatConversation = (*conversation)(nil)
var _ ports.ChatProviderHibernator = (*conversation)(nil)
var _ ports.ChatEndpointRefresher = (*conversation)(nil)

// Asserted here so a refactor cannot silently drop model listing: the service
// feature-detects this interface, and a missed method would just mean "no models"
// with nothing to notice.
var _ ports.ChatModelLister = (*conversation)(nil)

// Same reasoning for the quota read: a dropped method would silently become "this
// account has no limits to report", which is the wrong answer to show a user
// whose turns are about to start failing.
var _ ports.ChatUsageReporter = (*conversation)(nil)

// Same reason, for compaction. Losing this method does not break a build; it just
// makes the control disappear and long conversations start failing again.
var _ ports.ChatCompactor = (*conversation)(nil)

// Same reason, for the MCP reload: a dropped method makes the affordance vanish and
// leaves a session with a dead tool server no way back.
var _ ports.ChatMCPReloader = (*conversation)(nil)

func newConversation(proc *process, log *slog.Logger, providerScopeID string) *conversation {
	c := &conversation{
		proc:            proc,
		host:            proc.host,
		log:             log,
		events:          make(chan ports.ChatEvent, eventBuffer),
		pending:         make(map[string]*parkedRequest),
		deliveryDone:    make(chan struct{}),
		pumpDone:        make(chan struct{}),
		providerScopeID: providerScopeID,
	}
	c.backgroundOutput.MaxDeltas = codexMaxOutputDeltas
	options := connectionOptions{NextRequestID: proc.nextRequestID}
	if proc.host != nil {
		options.FilterFrame = proc.host.FilterFrame
		options.MaxFrameBytes = proc.host.MaxFrameBytes
	}
	c.conn = newConnWithOptions(proc.stdin, proc.stdout, log, c.handleServerRequest, options)
	return c
}

// start records the opened thread and begins translating notifications. It is
// called once, after the thread is open, so no event is emitted for a
// conversation the caller does not yet have a handle to.
func (c *conversation) start(threadID, model, effort string) {
	c.mu.Lock()
	c.threadID = threadID
	c.threadModel = model
	c.threadEffort = effort
	c.mu.Unlock()
	c.started.Store(true)
	go c.pump()
}

// ForgetEffort stops a Plan mode change from sending effort again as the
// thread's own, once Orchestrator cleared it as no longer offered.
func (c *conversation) ForgetEffort(effort string) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.threadEffort == effort {
		c.threadEffort = ""
	}
}

// ProviderConversationID is the Codex thread id AO persists for resume.
func (c *conversation) ProviderConversationID() string { return c.threadID }

// PreservesProviderOnClose tells the daemon controller that Close only detaches
// from a host; it must not project provider death or fail in-flight work.
func (c *conversation) PreservesProviderOnClose() bool { return c.proc.terminate != nil }

// ReconnectedLive distinguishes attachment to the same initialized process from
// native-history resume in a replacement process.
func (c *conversation) ReconnectedLive() bool { return c.proc.reconnected }

func (c *conversation) NeedsEndpointRefresh() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.staleAOMCP
}

// Capabilities reports what this conversation can do.
func (c *conversation) Capabilities() ports.ChatCapabilities { return capabilities() }

// Events is the normalized stream. It closes when the conversation ends.
func (c *conversation) Events() <-chan ports.ChatEvent { return c.events }

// pump translates provider notifications into neutral events until the
// connection ends, then reports why and closes the stream.
func (c *conversation) pump() {
	defer close(c.pumpDone)
	defer func() {
		c.eventsMu.Lock()
		defer c.eventsMu.Unlock()
		c.eventsClosed = true
		close(c.events)
	}()
	retries := make(map[string]ports.ChatEvent)
	citations := newCitationFormatter()
	subagents := codexreader.NewRouter(c.scopedID)
	subagents.LinkAllEvents = c.host != nil
	// After a live reattach, a thread no launch names may be a child whose launch
	// went out before the detach. Its launch chain is read back off the pump, once
	// per thread, while the router holds its events.
	recoveries := make(chan codexreader.Recovery)
	recoveryTried := map[string]bool{}
	notifs := c.conn.notifs()
	next := func() (notification, bool) {
		for {
			select {
			case found := <-recoveries:
				subagents.Recovered(found)
				c.emitRouted(subagents, subagents.Release())
			case n, ok := <-notifs:
				return n, ok
			}
		}
	}
	var usageLimits usageLimitTracker
	recoveredTurnID := ""
	lastFailures := make(map[string]*codexproto.TurnError)

	for {
		n, ok := next()
		recoveredNotification := c.host != nil && c.host.RecoverMissedCompletions && n.Method == recoveredTurnCompleted
		if !ok {
			break
		}
		if recoveredNotification {
			n.Method = codexproto.MethodTurnCompleted
		}
		n.DecodeObjectErrors = c.host != nil
		// Before normalizing, because a token-usage report is the only place the
		// context position is stated and a compaction event that arrives in the same
		// batch has to be able to read it.
		c.trackContext(n)
		c.observeBackgroundNotification(n)
		c.observeMCPSignIn(n)
		c.observeGoal(n)
		now := time.Now()
		usageLimits.observe(n, c.threadID, now)
		// Some normalized output events omit their thread ID. Read the native
		// envelope so child-thread recovery cannot settle the root's retry.
		var scope struct {
			ThreadID string `json:"threadId"`
		}
		_ = json.Unmarshal(n.Params, &scope)
		switch n.Method {
		case codexproto.MethodTurnStarted:
			if scope.ThreadID != "" && scope.ThreadID != c.threadID {
				c.mu.Lock()
				if c.activeChildren == nil {
					c.activeChildren = make(map[string]bool)
				}
				c.activeChildren[scope.ThreadID] = true
				c.mu.Unlock()
			}
		case codexproto.MethodTurnCompleted, codexproto.MethodThreadClosed:
			threadID := scope.ThreadID
			if threadID == "" {
				threadID = c.threadID
			}
			c.mu.Lock()
			if threadID != c.threadID {
				delete(c.activeChildren, threadID)
			}
			delete(c.reconnectedActiveThreads, threadID)
			c.reconnectedBusy = false
			c.mu.Unlock()
		}
		citations.observeNotification(n, c.threadID)
		subagents.Observe(n, c.threadID)
		if c.proc.reconnected && scope.ThreadID != "" && scope.ThreadID != c.threadID && !subagents.Placed(scope.ThreadID) &&
			!recoveryTried[scope.ThreadID] && len(recoveryTried) < maxSubagentRecoveries {
			recoveryTried[scope.ThreadID] = true
			subagents.Recover(scope.ThreadID)
			go c.recoverLaunchChain(scope.ThreadID, subagents.PlacedThreads(), recoveries)
		}

		// The clock is passed in rather than read inside: a rate-limit reset arrives
		// as an absolute instant and has to become a remaining duration, and a
		// normalizer that reads the clock itself cannot be tested deterministically.
		refusedAt, refusal := turnCompletedAt(n)
		events := normalizeNotification(n, now)
		if asked, ok := c.parkAsyncQuestion(n, scope.ThreadID); ok {

			events = []ports.ChatEvent{asked}
		}
		for _, ev := range events {
			if refusal && ev.Err != nil {
				// A model this account cannot use: refuse the next session on it
				// before it starts (#4518), dated by the provider so a turn
				// replayed on reattach cannot revive a refusal since cleared.
				codexagent.RecordUnavailableModelFrom(c.codexHome, ev.Err.Error(), refusedAt)
			}
			ev = usageLimits.decorate(ev, now)
			threadID := ev.ProviderConversationID
			if threadID == "" {
				threadID = scope.ThreadID
			}
			if threadID == "" {
				threadID = c.threadID
			}
			if c.host != nil {
				ev.ProviderConversationID = threadID
			}
			var threadStatus *ports.ChatEvent
			ev, threadStatus = usageLimits.threadStatus(ev, threadID)
			var visible bool
			ev, visible = citations.formatEvent(threadID, ev)
			if !visible {
				continue
			}
			key := threadID + ":" + ev.ProviderTurnID
			if ev.Kind == ports.ChatEventError {
				// Turn settlement will settle the running retry along with the failure.
				delete(retries, key)
			}
			isRetry := ev.Kind == ports.ChatEventActivityStarted && strings.HasPrefix(ev.ProviderItemID, "codex-retry:")
			if isRetry {
				if active, ok := retries[key]; ok {
					ev.ProviderItemID = active.ProviderItemID
				} else {
					// Live Codex errors have no item/replay ID. Keep attempts on one
					// row, but never overwrite a recovered episode later in the turn.
					ev.ProviderItemID += ":" + uuid.NewString()
				}
				retries[key] = ev
			}
			completed := ev.Kind == ports.ChatEventTurnCompleted
			recovered := !isRetry && (ev.Kind == ports.ChatEventMessageDelta || ev.Kind == ports.ChatEventMessageCompleted ||
				ev.Kind == ports.ChatEventActivityStarted || ev.Kind == ports.ChatEventReasoningDelta || ev.Kind == ports.ChatEventPlanUpdated)
			if completed || recovered {
				if retry, ok := retries[key]; ok {
					retry.Kind = ports.ChatEventActivityCompleted
					retry.ActivityStatus = domain.ActivityStatusCompleted
					if !completed || (ev.TurnState != domain.TurnStateFailed && ev.Err == nil) {
						// Routed like its start, which a child thread's router may
						// still hold: the completion must follow it, under the launch.
						c.emitRouted(subagents, subagents.Route(c.threadID, threadID, retry))
					}
					delete(retries, key)
				}
			}
			rootConversation := ev.ProviderConversationID == "" || ev.ProviderConversationID == c.threadID
			failureKey := ev.ProviderTurnID
			if c.host != nil && ev.Kind == ports.ChatEventError && ev.ProviderTurnID != "" && ev.Err != nil && rootConversation {
				var failure codexproto.ErrorNotification
				if json.Unmarshal(n.Params, &failure) == nil {
					lastFailures[failureKey] = &failure.Error
				}
			}
			if ev.Kind == ports.ChatEventTurnStarted && ev.ProviderTurnID != "" && rootConversation {
				clear(lastFailures)
				recoveredTurnID = ""
				c.mu.Lock()
				c.activeTurn = ev.ProviderTurnID
				// Snapshot the context position this turn starts from. Cheap on every
				// turn, and the only way to know what a compaction reclaimed.
				c.contextAtTurnStart = c.contextTokens
				c.mu.Unlock()
			}
			if ev.Kind == ports.ChatEventTurnCompleted && ev.ProviderTurnID != "" && rootConversation {
				if c.host != nil && ev.TurnState != domain.TurnStateCompleted {
					var native struct {
						Turn TurnStatus `json:"turn"`
					}
					_ = json.Unmarshal(n.Params, &native)
					native.Turn.Status = string(ev.TurnState)
					failure := native.Turn.failure()
					if native.Turn.Error == nil || failure.Cause == nil {
						native.Turn.Error = lastFailures[failureKey]
						failure = native.Turn.failure()
					}
					if ev.Err != nil && failure.Cause == nil {
						failure.Cause = ev.Err
					}
					ev.CompletionError = failure
					if ev.Err != nil {
						ev.Err = failure
					}
				}
				delete(lastFailures, failureKey)
				c.mu.Lock()
				if c.lastCompletedTurn == ev.ProviderTurnID && (recoveredNotification || recoveredTurnID == ev.ProviderTurnID) {
					c.mu.Unlock()
					continue
				}
				if recoveredNotification {
					recoveredTurnID = ev.ProviderTurnID
				}
				c.lastCompletedTurn = ev.ProviderTurnID
				if c.activeTurn == ev.ProviderTurnID {
					c.activeTurn = ""
				}
				reload := c.reloadAfterTurn && c.activeTurn == ""
				if reload {
					c.reloadAfterTurn = false
				}
				unreported, from, window := c.compactingItem, c.compactingFrom, c.contextWindow
				c.compactingItem = ""
				c.compactingFrom = 0
				if unreported != "" {
					c.endedTurn, c.endedItem, c.endedFrom = ev.ProviderTurnID, unreported, from
				}
				c.mu.Unlock()
				if reload {
					go c.reloadSignedInServers()
				}
				if unreported != "" && ev.Err == nil && ev.TurnState == domain.TurnStateCompleted {
					// A compaction still under way when its turn ended never said how it
					// went. A stopped or failed turn settles its row as such; one that
					// ended normally would settle it as a finished compaction.
					c.emit(ports.ChatEvent{
						Kind: ports.ChatEventCompacted, ProviderTurnID: ev.ProviderTurnID, ProviderItemID: unreported,
						ActivityStatus: domain.ActivityStatusFailed, Summary: "No result reported",
						Detail: compactionFigures(from, 0, window),
					})
				}
			}
			if ev.Kind == ports.ChatEventCompacted {
				settled, ok := c.settleCompaction(ev)
				if !ok {
					continue
				}
				ev = settled
			}
			if ev.Kind == ports.ChatEventApprovalResolved {
				// The provider resolved it (possibly via another client), so any
				// card AO is still showing is stale.
				c.discardPending(ev.RequestID)
				c.mu.Lock()
				if input := c.pendingInputs[ev.RequestID]; input != nil {
					delete(c.pendingInputs, ev.RequestID)
					if input.resolved {
						c.mu.Unlock()
						continue
					}
					input.result <- inputResult{err: ports.ErrChatRequestNotPending}
					ev.Kind = ports.ChatEventInputResolved
				}
				c.mu.Unlock()
			}
			c.emitRouted(subagents, subagents.Route(c.threadID, threadID, ev))
			if threadStatus != nil {
				c.emit(*threadStatus)
			}
		}
		c.emitRouted(subagents, subagents.Release())
	}
	c.emitRouted(subagents, subagents.Flush())
	// The connection ended. Say so explicitly rather than letting the stream go
	// quiet: a silent channel close is indistinguishable from an idle agent.
	state := ports.ChatEvent{Kind: ports.ChatEventControllerState, ControllerState: ports.ChatControllerStopped}
	if err := c.conn.err(); err != nil {
		state.Err = err
	}
	c.emit(state)
	c.failPendingApprovals()
}

// emitRouted delivers what the subagent router returned. A piece of a child's reply
// is as droppable as an assistant delta: its completion restates the whole reply.
func (c *conversation) emitRouted(subagents *codexreader.Router, events []ports.ChatEvent) {
	for _, ev := range events {
		c.deliver(ev, subagents.ReplyChunk(ev))
	}
}

// turnCompletedAt is when Codex says a failed turn ended, for a turn/completed
// notification that carries it. A model refusal is recorded only from these:
// the provider's own time stays the same when a detached host replays the
// notification, where the time AO received it would not.
//
// Codex reports whole seconds, so the refusal is dated to the last instant of
// that second: a catalog observed within the same second cannot be shown to
// come after the refusal, and must not clear it.
func turnCompletedAt(n notification) (time.Time, bool) {
	if n.Method != codexproto.MethodTurnCompleted {
		return time.Time{}, false
	}
	var p codexproto.TurnCompletedNotification
	if json.Unmarshal(n.Params, &p) != nil || p.Turn.Error == nil || p.Turn.CompletedAt == nil || *p.Turn.CompletedAt <= 0 {
		return time.Time{}, false
	}
	return time.Unix(*p.Turn.CompletedAt+1, 0).Add(-time.Nanosecond).UTC(), true
}

// emit delivers an event, preferring to drop a delta over blocking the reader. A
// lifecycle event is never dropped silently.
func (c *conversation) emit(ev ports.ChatEvent) { c.deliver(ev, false) }

// deliver emits ev. A droppable event, like a delta, is dropped at once when the
// reader is behind rather than waited on.
func (c *conversation) deliver(ev ports.ChatEvent, droppable bool) {
	c.eventsMu.RLock()
	defer c.eventsMu.RUnlock()
	if c.eventsClosed {
		return
	}
	ev = c.scopedEvent(ev)
	select {
	case c.events <- ev:
		return
	default:
	}

	if c.host != nil && c.host.ReliableEvents {
		select {
		case c.events <- ev:
		case <-c.deliveryDone:
		}
		return
	}

	switch {
	case droppable, ev.Kind == ports.ChatEventMessageDelta, ev.Kind == ports.ChatEventReasoningDelta:
		// The settled text arrives on item/completed for both of these — a message's
		// as `text`, a reasoning item's as `summary` — so a dropped delta costs
		// smoothness, not correctness. A droppable event, such as a piece of a
		// child's reply, is restated the same way.
		//
		// The other streams are deliberately NOT droppable. Command output, terminal
		// keystrokes and tool progress have no settled restatement: the delta is the
		// only account of them, so losing one loses the record.
		c.log.Warn("dropped chat delta: consumer behind",
			"kind", ev.Kind, "item", ev.ProviderItemID)
		return
	}

	select {
	case c.events <- ev:
	case <-time.After(5 * time.Second):
		c.log.Error("dropped chat lifecycle event: consumer stalled", "kind", ev.Kind)
	}
}

// configuredServiceTier is the service_tier the user's Codex config sets, or
// "" for none or when it cannot be read.
func (c *conversation) configuredServiceTier(ctx context.Context) string {
	var resp struct {
		Config struct {
			ServiceTier string `json:"service_tier"`
		} `json:"config"`
	}
	if err := c.readConfig(ctx, &resp); err != nil {
		return ""
	}
	return resp.Config.ServiceTier
}

// configLeavesUnset reports whether the user's Codex config was read and no
// layer of it, such as config.toml, sets key.
func (c *conversation) configLeavesUnset(ctx context.Context, key string) bool {
	var resp struct {
		Origins map[string]json.RawMessage `json:"origins"`
	}
	if err := c.readConfig(ctx, &resp); err != nil {
		return false
	}
	_, set := resp.Origins[key]
	return !set
}

func (c *conversation) readConfig(ctx context.Context, out any) error {
	readCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	params := codexproto.ConfigReadParams{}
	if c.workspace != "" {
		params.Cwd = &c.workspace
	}
	return c.conn.request(readCtx, "config/read", params, out)
}

// codexFastServiceTier is the fast tier's id before a model list is read.
const codexFastServiceTier = "priority"

// SendTurn delivers one message to the provider.
func (c *conversation) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	input := make([]any, 0, 1+len(msg.Content))
	if strings.TrimSpace(msg.Text) != "" {
		input = append(input, map[string]any{"type": "text", "text": msg.Text})
	}
	for _, item := range msg.Content {
		if item.Type != "image" {
			continue
		}
		if item.Data == "" || !strings.HasPrefix(strings.ToLower(item.MIMEType), "image/") {
			return ports.ChatTurnRef{}, errors.New("image content requires data and image MIME type")
		}
		input = append(input, map[string]any{
			"type": "image",
			"url":  "data:" + item.MIMEType + ";base64," + item.Data,
		})
	}
	if len(input) == 0 {
		// There is no keystroke concept here: an empty message is a caller bug,
		// not a way to nudge the agent.
		return ports.ChatTurnRef{}, errors.New("chat message text is empty")
	}

	c.sendMu.Lock()
	defer c.sendMu.Unlock()

	params := map[string]any{
		"threadId": c.threadID,
		"input":    input,
	}
	if msg.ClientMessageID != "" {
		// The provider's own idempotency handle: a retry carrying the same id
		// must not produce a second turn.
		params["clientUserMessageId"] = msg.ClientMessageID
	}
	applyTurnSettings(params, msg.Settings, c.readOnly, c.noFileEdits, c.disableNetwork)
	if sandbox, ok := params["sandboxPolicy"].(map[string]any); c.host != nil && c.host.TurnWritableRoots && ok && sandbox["type"] == "workspaceWrite" && len(c.writableRoots) > 0 {
		sandbox["writableRoots"] = c.writableRoots
	}
	if msg.Settings.Approval != "" {
		c.mu.Lock()
		c.turnMode = msg.Settings.Approval
		c.mu.Unlock()
	}
	// A service tier sticks to the thread once set, so leaving the fast tier
	// has to be said: an explicit null returns the thread to its default.
	if msg.Settings.Fast {
		params["serviceTier"] = cmp.Or(c.fastTiers[msg.Settings.Model], c.fastTiers[c.threadModel], codexFastServiceTier)
	} else if c.fastTier || c.tierUnknown && c.configuredServiceTier(ctx) == "" {
		params["serviceTier"] = nil
	}

	// Plan mode is a collaboration mode, sticky too, so leaving it sends the
	// default mode. The mode names its model; with none known nothing is sent.
	planMode := c.planMode
	if model := cmp.Or(msg.Settings.Model, c.threadModel); (msg.Settings.Plan != c.planMode || c.planUnknown) && model != "" {
		mode := "default"
		if msg.Settings.Plan {
			mode = "plan"
		}
		settings := map[string]any{"model": model, "developer_instructions": nil}
		if effort := cmp.Or(msg.Settings.Effort, c.threadEffort); effort != "" {
			settings["reasoning_effort"] = effort
		}
		params["collaborationMode"] = map[string]any{"mode": mode, "settings": settings}
		planMode = msg.Settings.Plan
	}
	planKnown := params["collaborationMode"] != nil

	if c.host != nil {
		c.mu.Lock()
		c.turnContext = ctx
		c.mu.Unlock()
	}

	var resp struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if err := c.conn.request(ctx, "turn/start", params, &resp); err != nil {
		return ports.ChatTurnRef{}, errors.Errorf("turn/start: %w", err)
	}
	c.fastTier = msg.Settings.Fast
	c.planMode = planMode
	c.tierUnknown, c.planUnknown = false, c.planUnknown && !planKnown

	c.recordTurnReply(resp.Turn.ID)
	if c.host != nil && c.host.RecoverMissedCompletions {
		go c.watchTurn(ctx, resp.Turn.ID)
	}
	if msg.Origin == domain.MessageOriginHuman {
		c.closeAsyncQuestions()
	}
	return ports.ChatTurnRef{ProviderTurnID: c.scopedID(resp.Turn.ID)}, nil
}

func (c *conversation) recordTurnReply(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// The notification pump can finish a turn before its start or steer call resumes.
	if id != c.lastCompletedTurn {
		c.activeTurn = id
	}
}

// applyTurnSettings folds the caller's per-turn choices into a turn/start payload.
//
// Only fields the caller actually chose are sent. An omitted field lets the
// provider fall back to what the thread was started with, which is why a caller
// that chooses nothing behaves exactly as it did before per-turn settings existed.
func applyTurnSettings(
	params map[string]any, settings ports.ChatTurnSettings, readOnly, noFileEdits, disableNetwork bool,
) {
	if settings.Model != "" {
		params["model"] = settings.Model
	}
	if settings.Effort != "" {
		params["effort"] = settings.Effort
	}
	if settings.Approval != "" {
		// The same posture thread/start applies, so a per-turn choice and a launch
		// choice cannot mean different things. The wire shapes differ though: a
		// thread takes `sandbox: "workspace-write"`, a turn takes a tagged
		// `sandboxPolicy: {type: "workspaceWrite"}`. Sending a thread's shape to a
		// turn is rejected as a missing `type`, so the two are mapped separately
		// rather than assumed to be interchangeable.
		policy, sandbox := approvalSettings(settings.Approval)
		params["approvalPolicy"] = policy
		params["approvalsReviewer"] = approvalReviewer(settings.Approval)
		params["sandboxPolicy"] = turnSandboxPolicy(sandbox)
	}
	if noFileEdits && !readOnly {
		// Every turn restates the no-edit posture, so no approval mode can reopen
		// workspace writes or skip AO's patch check; network stays on for ao and gh.
		policy, _, reviewer := noFileEditsApproval()
		params["approvalPolicy"] = policy
		params["approvalsReviewer"] = reviewer
		params["sandboxPolicy"] = map[string]any{"type": "readOnly", "networkAccess": !disableNetwork}
	}
	if readOnly {
		// Reviewers need gh and ao review submit; text-only background calls
		// explicitly disable that tool network access.
		params["approvalPolicy"] = "never"
		params["approvalsReviewer"] = "user"
		params["sandboxPolicy"] = map[string]any{"type": "readOnly", "networkAccess": !disableNetwork}
	}
}

// turnSandboxPolicy converts a thread-level sandbox name into the tagged object
// turn/start expects.
func turnSandboxPolicy(sandbox string) map[string]any {
	switch sandbox {
	case "workspace-write":
		return map[string]any{"type": "workspaceWrite"}
	case "read-only":
		return map[string]any{"type": "readOnly"}
	default:
		return map[string]any{"type": "dangerFullAccess"}
	}
}

// ListModels asks the provider which models this account may use.
//
// The provider is the only honest source: models get added, renamed, hidden per
// account, and gated by entitlement that AO cannot see. A table in AO would be
// wrong within a week.
func (c *conversation) ListModels(ctx context.Context) ([]ports.ChatModel, error) {
	models, err := listModels(ctx, c.conn)
	if err != nil {
		return nil, err
	}
	fastTiers := make(map[string]string, len(models))
	for _, model := range models {
		if model.FastTier != "" {
			fastTiers[model.ID] = model.FastTier
		}
	}
	c.sendMu.Lock()
	c.fastTiers = fastTiers
	threadEffort := c.threadEffort
	c.sendMu.Unlock()
	// Thread settings include the user's config; model/list only has generic defaults.
	for i := range models {
		// An omitted turn model inherits thread/start (including config.toml),
		// not model/list's generic catalog default. If the configured model is
		// absent, leave no catalog default rather than advertise another model.
		if c.threadModel != "" {
			models[i].Default = models[i].ID == c.threadModel
		}
		if models[i].ID == c.threadModel && threadEffort != "" {
			models[i].DefaultEffort = threadEffort
		}
	}
	return models, nil
}

// ReadRateLimits asks the provider where the account stands right now.
//
// The provider also pushes account/rateLimits/updated, but only alongside a turn.
// That is too late for the question this answers: a user opening a conversation
// wants to know whether they have quota BEFORE spending a turn finding out. The
// controller reads once at startup for exactly that reason.
func (c *conversation) ReadRateLimits(ctx context.Context) (ports.ChatRateLimits, error) {
	var resp capacityReadEnvelope
	if err := c.conn.request(ctx, "account/rateLimits/read", map[string]any{}, &resp); err != nil {
		return ports.ChatRateLimits{}, errors.Errorf("account/rateLimits/read: %w", err)
	}
	observedAt := time.Now().UTC()
	return chatRateLimitsFromCapacity(capacityObservationFromEnvelope(resp, observedAt, false), observedAt), nil
}

// Compact asks the provider to summarize earlier history and reclaim context.
//
// This is what keeps a long session usable: every turn re-sends the conversation,
// so context fills whether or not the user is doing anything unusual, and once it
// is full the thread cannot accept another turn at all. Compaction is the
// difference between a session that works for an hour and one that works for a day.
//
// The provider accepts the request and returns an empty result immediately; the
// work then runs as its own turn and took 9 to 15 seconds in every measured run.
// So this reports what is about to be reclaimed rather than what was: TokensAfter
// stays zero, and the settled figures reach the client as a ChatEventCompacted on
// the timeline. Blocking here would hold the controller's dispatch lock for the
// duration and make the whole conversation unresponsive while it ran.
func (c *conversation) Compact(ctx context.Context) (ports.ChatCompactionResult, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()

	c.mu.Lock()
	before := c.contextTokens
	c.mu.Unlock()

	// thread/compact/start takes the thread id and nothing else. Notably NOT a turn
	// id: compaction is a property of the thread, and passing turn-shaped params
	// here is rejected.
	if err := c.conn.request(ctx, "thread/compact/start", map[string]any{
		"threadId": c.threadID,
	}, nil); err != nil {
		return ports.ChatCompactionResult{}, errors.Errorf("thread/compact/start: %w", err)
	}

	return ports.ChatCompactionResult{TokensBefore: before}, nil
}

// trackContext folds a token-usage report into the conversation's known context
// position.
func (c *conversation) trackContext(n notification) {
	used, window, ok := codexreader.ContextPosition(n)
	if !ok {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.contextTokens = used
	if window > 0 {
		// The provider omits the window on some reports; a remembered one is better
		// than dropping the scale the used figure is measured against.
		c.contextWindow = window
	}
}

// settleCompaction fills in what a compaction reclaimed, or reports false for one
// already accounted for.
//
// The figures are bracketed rather than read off the event because the provider
// reports neither: `thread/compacted` carries only ids, and the contextCompaction
// item carries only its own id. The reduced token figure arrives as an ordinary
// token-usage report between the item starting and completing, so by the time this
// runs the "after" side is already known.
func (c *conversation) settleCompaction(ev ports.ChatEvent) (ports.ChatEvent, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if ev.ActivityStatus == domain.ActivityStatusRunning {
		if ev.ProviderItemID != "" && ev.ProviderItemID == c.compactingItem {
			return ports.ChatEvent{}, false
		}
		c.compactingItem = ev.ProviderItemID
		c.compactingFrom = c.contextTokens
		ev.Detail = compactionFigures(c.compactingFrom, 0, c.contextWindow)
		return ev, true
	}
	endedFrom := int64(0)
	if ev.ProviderItemID == "" {
		// The deprecated notification names no item: it settles the one under way,
		// or, arriving after its turn ended, the one that turn left unsettled.
		ev.ProviderItemID = c.compactingItem
		if ev.ProviderItemID == "" && ev.ProviderTurnID != "" && ev.ProviderTurnID == c.endedTurn {
			ev.ProviderItemID = c.endedItem
		}
	}
	if ev.ProviderItemID != "" && ev.ProviderItemID == c.endedItem {
		endedFrom = c.endedFrom
		c.endedTurn, c.endedItem, c.endedFrom = "", "", 0
	}
	if ev.ProviderTurnID != "" && ev.ProviderTurnID == c.compactedTurn &&
		(ev.ProviderItemID == "" || c.compactedItem == "" || ev.ProviderItemID == c.compactedItem) {
		return ports.ChatEvent{}, false
	}
	c.compactedTurn = ev.ProviderTurnID
	c.compactedItem = ev.ProviderItemID

	before, after, window := c.contextAtTurnStart, c.contextTokens, c.contextWindow
	if c.compactingFrom > 0 && (ev.ProviderItemID == "" || ev.ProviderItemID == c.compactingItem) {
		before = c.compactingFrom
	} else if endedFrom > 0 {
		before = endedFrom
	}
	if ev.ProviderItemID == c.compactingItem {
		c.compactingItem = ""
		c.compactingFrom = 0
	}
	ev.Summary = compactionSummary(before, after)
	ev.Detail = compactionFigures(before, after, window)
	return ev, true
}

// compactionFigures is what a compaction reclaimed, as far as the token reports
// either side of it show. Zero means unknown and is left out.
func compactionFigures(before, after, window int64) []byte {
	detail := map[string]any{}
	if before > 0 {
		detail["tokensBefore"] = before
	}
	if after > 0 {
		detail["tokensAfter"] = after
	}
	if before > after && after > 0 {
		detail["tokensReclaimed"] = before - after
	}
	if window > 0 {
		detail["contextWindow"] = window
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		return nil
	}
	return encoded
}

// compactionSummary labels the reclaim for a timeline row.
//
// It only claims a number it actually has. AO has no context figure until the
// provider reports one, so a compaction right after a restart genuinely does not
// know what it saved, and "reclaimed 0 tokens" would be a lie rather than a gap.
func compactionSummary(before, after int64) string {
	if before <= 0 || after <= 0 || after >= before {
		return "Compacted the conversation history"
	}
	return fmt.Sprintf("Compacted history, freeing %s of context", formatTokens(before-after))
}

// formatTokens renders a token count the way a reader scans it. Exact below a
// thousand, because that is where the digits still mean something.
func formatTokens(tokens int64) string {
	if tokens < 1000 {
		return fmt.Sprintf("%d tokens", tokens)
	}
	return fmt.Sprintf("%.1fk tokens", float64(tokens)/1000)
}

// Interrupt cancels a turn. An empty turn id targets the active one.
func (c *conversation) Interrupt(ctx context.Context, providerTurnID string) error {
	providerTurnID = c.nativeID(providerTurnID)
	if providerTurnID == "" {
		c.mu.Lock()
		providerTurnID = c.activeTurn
		c.mu.Unlock()
	}
	if providerTurnID == "" {
		return ports.ErrChatNoActiveTurn
	}
	if err := c.conn.request(ctx, "turn/interrupt", map[string]any{
		"threadId": c.threadID,
		"turnId":   providerTurnID,
	}, nil); err != nil {
		// The provider refuses an interrupt for a turn it does not consider
		// active — which happens either side of the turn: pressed before it has
		// acknowledged the start, or after it already finished. Neither is an
		// internal failure, so it is translated here, where the provider's
		// vocabulary is known, instead of escaping as a protocol error and
		// reaching the user as "Internal server error".
		if isNoActiveTurn(err) {
			return ports.ErrChatNoActiveTurn
		}
		return errors.Errorf("turn/interrupt: %w", err)
	}
	return nil
}

// isNoActiveTurn recognizes the provider's "nothing to interrupt" refusal.
//
// Matched on the message because that is all app-server gives: the code is the
// generic -32600 it uses for any invalid request, so the code alone cannot
// distinguish this from a malformed call.
func isNoActiveTurn(err error) bool {
	var rpcErr *rpcError
	if !errors.As(err, &rpcErr) {
		return false
	}
	return strings.Contains(strings.ToLower(rpcErr.Message), "no active turn")
}

// ResolveRequest answers a parked approval request.
//
// The decision is checked against the set the provider offered for THIS request,
// and the request stays parked unless a valid answer is actually going through.
// Both halves matter: forwarding an invented decision is consent AO made up, and
// consuming the request on a bad one would leave the user's real answer with
// nothing left to answer while the provider waits out its timeout.
func (c *conversation) ResolveRequest(ctx context.Context, requestID string, decision ports.ChatDecision) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	requestID = c.nativeID(requestID)
	c.mu.Lock()
	parked, ok := c.pending[requestID]
	closed := c.closed
	if closed {
		c.mu.Unlock()
		return errConversationClosed
	}
	if !ok {
		input := c.pendingInputs[requestID] != nil
		c.mu.Unlock()
		if input {
			return ports.ErrChatDecisionNotOffered
		}
		// Already resolved, superseded, or from a previous controller. Refusing is
		// required: a stale card must never resolve a newer request.
		return errors.Errorf("%w: %q", ports.ErrChatRequestNotPending, requestID)
	}
	reply, err := parked.reply(decision)
	if err != nil {
		c.mu.Unlock()
		return err
	}
	delete(c.pending, requestID)
	c.mu.Unlock()

	select {
	case parked.ch <- reply:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// parkedRequest is one server-to-client request waiting on a person, together
// with the decisions the provider said were valid for it.
//
// Keeping the provider's own payload for each decision is what makes structured
// decisions answerable at all: some arrive as objects carrying parameters
// (acceptWithExecpolicyAmendment), and a client that only knows the id cannot
// reconstruct them. AO echoes what the provider sent rather than rebuilding it.
type parkedRequest struct {
	ch      chan ports.ChatDecision
	offered map[string]json.RawMessage
}

// reply resolves a client decision into the payload to send back.
func (p *parkedRequest) reply(decision ports.ChatDecision) (ports.ChatDecision, error) {
	raw, ok := p.offered[decision.ID]
	if !ok {
		return ports.ChatDecision{}, errors.Errorf("%w: %q (offered: %s)",
			ports.ErrChatDecisionNotOffered, decision.ID, strings.Join(p.offeredIDs(), ", "))
	}
	// The provider's own encoding of the decision wins over whatever the client
	// sent, so an object-shaped decision round-trips exactly.
	decision.Raw = raw
	return decision, nil
}

func (p *parkedRequest) offeredIDs() []string {
	ids := make([]string, 0, len(p.offered))
	for id := range p.offered {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// handleServerRequest parks a provider request until a decision arrives.
//
// The provider blocks its turn on the reply, so this deliberately waits rather
// than answering immediately. Everything AO does not model is refused with an
// error, never with a fabricated decision.
func (c *conversation) handleServerRequest(ctx context.Context, req serverRequest) (any, error) {
	switch req.Method {
	case codexproto.MethodAccountChatgptAuthTokensRefresh:
		return nil, c.reportAuthRefreshRequest(req.Params)
	case codexproto.MethodItemToolCall:
		return nil, c.refuseDynamicToolCall(req.Params)
	case codexproto.MethodItemToolRequestUserInput:
		return c.requestUserInput(ctx, req)
	}

	kind, known := approvalMethods[req.Method]
	var tool *toolApproval
	if req.Method == codexproto.MethodMcpServerElicitationRequest {
		tool = parseToolApproval(req.Params)
		kind, known = domain.ActivityKindApproval, tool != nil
	}
	if !known {
		c.log.Warn("refusing unmodelled app-server request", "method", req.Method)
		return nil, errors.Errorf("unsupported request %s", req.Method)
	}
	if c.disableNetwork && (c.host == nil || c.host.Decide == nil) {
		return nil, errors.New("background task does not permit approval or input requests")
	}

	requestID := codexreader.RawID(req.ID)
	if requestID == "" {
		return nil, errors.New("server request carried no id")
	}
	nativeParams := req.Params
	if len(req.NativeParams) > 0 {
		nativeParams = req.NativeParams
	}
	var scope struct {
		ThreadID string `json:"threadId"`
		TurnID   string `json:"turnId"`
		ItemID   string `json:"itemId"`
	}
	_ = json.Unmarshal(nativeParams, &scope)
	c.mu.Lock()
	rootThreadID := c.threadID
	c.mu.Unlock()
	approvalItemID := requestID
	if scope.ItemID != "" {
		approvalItemID = scope.ItemID
	}
	childRequest := c.host != nil && c.host.ChildRequestsBypassPolicy && rootThreadID != "" && scope.ThreadID != "" && scope.ThreadID != rootThreadID
	if c.noFileEdits && childRequest && tool == nil {
		c.mu.Lock()
		mode := c.turnMode
		c.mu.Unlock()
		if mode == "" {
			mode = c.launchMode
		}
		if mode == ports.PermissionModeBypassPermissions || (mode == ports.PermissionModeAcceptEdits && req.Method == codexproto.MethodItemFileChangeRequestApproval) {
			return map[string]any{"decision": "accept"}, nil
		}
	}
	if c.noFileEdits && !childRequest {
		if tool != nil && c.host != nil && c.host.RestrictConnectors {
			policyTool := tool
			if original := parseToolApproval(nativeParams); original != nil {
				policyTool = original
			}
			servers := []string{policyTool.ServerName, policyTool.Meta.ConnectorName}
			if policyTool.Meta.ConnectorID == "connector_76869538009648d5b282a4bb21c3d157" || policyTool.Meta.ConnectorID == "templated_apps_GitHubEnterprise" {
				servers = append(servers, "GitHub")
			}
			for _, server := range servers {
				if reason := (orchestratorpolicy.Policy{}).Tool(server, ""); reason != "" {
					if c.host != nil && c.host.Refused != nil {
						c.reportRefusal(ctx, scope.TurnID, "mcp-"+requestID, reason)
					}
					return tool.reply(ports.ChatDecision{ID: "cancel"}), nil
				}
			}
		}
		// AO decides for a V2 orchestrator and does not ask the user. Codex takes no
		// reason with a decline, so the log has it.
		if decision, reason := c.orchestratorDecision(req.Method, nativeParams); decision != "" {
			if reason != "" && c.log != nil {
				c.log.Info("orchestrator tool call blocked", "method", req.Method, "reason", reason)
			}
			if reason != "" && c.host != nil && c.host.Refused != nil {
				c.reportRefusal(ctx, scope.TurnID, approvalItemID, reason)
			}
			return map[string]any{"decision": decision}, nil
		}
		if tool != nil && c.acceptsEdits() {
			return tool.reply(ports.ChatDecision{ID: "accept"}), nil
		}
	}

	decisions, summary, detail, turnID := parseApproval(req.Method, req.Params)
	if tool != nil {
		decisions, summary, detail, turnID = tool.decisions(), tool.summary(), tool.detail(req.Method), tool.TurnID
	}
	if len(decisions) == 0 {
		return nil, errors.New("invalid approval choices")
	}
	if tool == nil && len(req.NativeParams) > 0 {
		counts := make(map[string]int, len(decisions))
		repeated := false
		for _, option := range decisions {
			counts[option.ID]++
			repeated = repeated || counts[option.ID] > 1
		}
		if repeated {
			for i := range decisions {
				decisions[i].Label = cmp.Or(decisions[i].Label, decisions[i].ID)
				decisions[i].ID = fmt.Sprintf("ao-choice:%d", i)
			}
		}
	}

	offered := make(map[string]json.RawMessage, len(decisions))
	for _, option := range decisions {
		offered[option.ID] = option.Raw
	}
	if tool == nil && len(req.NativeParams) > 0 {
		original, _, _, _ := parseApproval(req.Method, req.NativeParams)
		for i, option := range decisions {
			if i < len(original) {
				offered[option.ID] = original[i].Raw
			}
		}
	}

	if c.host != nil && c.host.Decide != nil {
		decisionCtx, cancel := context.WithTimeout(ctx, approvalWait)
		defer cancel()
		id, err := c.host.Decide(decisionCtx, ApprovalRequest{
			ID: requestID, Method: req.Method, Params: req.Params, Summary: summary, Detail: detail, Decisions: decisions,
		})
		if err != nil {
			return nil, err
		}
		for _, option := range decisions {
			if option.ID == id {
				decision := ports.ChatDecision{ID: id, Raw: offered[id]}
				if tool != nil {
					return tool.reply(decision), nil
				}
				return approvalReply(decision), nil
			}
		}
		return nil, ports.ErrChatDecisionNotOffered
	}

	ch := make(chan ports.ChatDecision, 1)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, errConversationClosed
	}
	if c.pending[requestID] != nil || c.pendingInputs[requestID] != nil {
		c.mu.Unlock()
		return nil, errors.New("server request id is already pending")
	}
	c.pending[requestID] = &parkedRequest{ch: ch, offered: offered}
	c.mu.Unlock()

	c.emit(ports.ChatEvent{
		Kind:           ports.ChatEventApprovalRequested,
		ProviderTurnID: turnID,
		ProviderItemID: requestID,
		RequestID:      requestID,
		ActivityKind:   kind,
		ActivityStatus: domain.ActivityStatusPending,
		Summary:        summary,
		Detail:         detail,
		Decisions:      decisions,
	})

	select {
	case decision := <-ch:
		if tool != nil {
			return tool.reply(decision), nil
		}
		return approvalReply(decision), nil

	case <-time.After(approvalWait):
		c.discardPending(requestID)
		return nil, errors.New("approval timed out without a decision")

	case <-ctx.Done():
		c.discardPending(requestID)
		return nil, ctx.Err()
	}
}

func (c *conversation) reportRefusal(ctx context.Context, turnID, requestID, reason string) {
	text := c.host.Refused(ctx, requestID, reason)
	if text == "" {
		return
	}
	c.mu.Lock()
	turnCtx := c.turnContext
	c.mu.Unlock()
	steerCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	_, err := c.Steer(steerCtx, turnID, ports.ChatUserMessage{Text: text})
	cancel()
	if err == nil {
		return
	}
	if turnCtx == nil {
		return
	}
	go func() {
		retryCtx, cancel := context.WithTimeout(turnCtx, 5*time.Second)
		defer cancel()
		select {
		case <-time.After(300 * time.Millisecond):
		case <-retryCtx.Done():
			return
		}
		_, _ = c.Steer(retryCtx, turnID, ports.ChatUserMessage{Text: text})
	}()
}

// reportAuthRefreshRequest surfaces the provider asking for ChatGPT credentials and
// returns the refusal to send back.
//
// AO does not hold provider credentials. Codex owns its own ChatGPT OAuth tokens
// (authMode `chatgpt`) and refreshes them itself; this request belongs to authMode
// `chatgptAuthTokens`, where an external host app supplies them, and the generated
// schema marks that mode OpenAI-internal. So the honest answer is an error — but the
// error alone would only reach a log, and what the user needs to know is that the
// session has stopped working for a reason no retry will fix.
//
// NEVER OBSERVED live: reaching it requires the provider to take a 401 while running
// in a mode AO does not use, which a test cannot arrange without breaking real auth.
func (c *conversation) reportAuthRefreshRequest(params json.RawMessage) error {
	var p codexproto.ChatgptAuthTokensRefreshParams
	// A payload this build cannot parse still means the same thing: the provider
	// asked for credentials AO cannot supply.
	_ = json.Unmarshal(params, &p)

	reason := string(p.Reason)
	if reason == "" {
		reason = "unauthorized"
	}
	c.log.Warn("app-server asked for ChatGPT auth tokens AO does not hold", "reason", reason)
	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventAccountChanged,
		Account: &ports.ChatAccount{
			ReauthRequired: true,
			ReauthReason:   reason,
		},
	})
	return errors.Errorf("%w: this client does not supply ChatGPT auth tokens (reason: %s)",
		ports.ErrChatAuthRequired, reason)
}

// orchestratorDecision answers a V2 orchestrator's command or patch, with the
// reason for a decline. It is empty for a request the user answers.
func (c *conversation) orchestratorDecision(method string, params json.RawMessage) (decision, reason string) {
	var policy requestPolicy = localshell.Policy(c.workspace, c.writableDir)
	if c.host != nil && c.host.Policy != nil {
		policy = c.host.Policy
	}
	switch method {
	case codexproto.MethodItemCommandExecutionRequestApproval:
		var p approvalPayload
		_ = json.Unmarshal(params, &p)
		if p.Command == "" {
			return "decline", "the command could not be read"
		}
		if reason := policy.Command(p.Command, p.Cwd); reason != "" {
			return "decline", reason
		}
		return "accept", ""
	case codexproto.MethodItemFileChangeRequestApproval:
		if reason := c.patchBlocked(params, policy); reason != "" {
			return "decline", reason
		}
		if c.acceptsEdits() {
			return "accept", ""
		}
	}
	return "", ""
}

// patchBlocked says why a V2 orchestrator may not apply a patch, or "". A
// request to write under a whole root, or one whose files are unknown, is blocked.
func (c *conversation) patchBlocked(params json.RawMessage, policy requestPolicy) string {
	const unknown = "the patch doesn't say which files it changes"
	var p codexproto.FileChangeRequestApprovalParams
	if json.Unmarshal(params, &p) != nil || p.ItemID == "" || c.conn == nil {
		return unknown
	}
	if p.GrantRoot != nil && *p.GrantRoot != "" {
		return "write access to a whole folder is not available to an orchestrator"
	}
	paths := c.conn.fileChangePaths(p.ItemID)
	if len(paths) == 0 {
		return unknown
	}
	for _, path := range paths {
		if reason := policy.Edit(path); reason != "" {
			return reason
		}
	}
	return ""
}

// acceptsEdits reports whether the user's mode for this turn accepts edits
// without asking. For Codex only ask mode asks (see approvalSettings).
func (c *conversation) acceptsEdits() bool {
	c.mu.Lock()
	mode := cmp.Or(c.turnMode, c.launchMode)
	c.mu.Unlock()
	return ports.NormalizePermissionMode(mode) != ports.PermissionModeAsk
}

// refuseDynamicToolCall declines a request to run a tool AO never offered.
//
// `item/tool/call` asks the CLIENT to execute a tool the client declared during
// initialize. AO declares none, so a well-behaved provider will never send this and
// one that does is asking AO to run something it has no definition for. Refusing is
// the only safe answer: inventing a result would feed the model a fabrication.
func (c *conversation) refuseDynamicToolCall(params json.RawMessage) error {
	var p codexproto.DynamicToolCallParams
	_ = json.Unmarshal(params, &p)
	c.log.Warn("refusing dynamic tool call: AO declares no client-side tools",
		"tool", p.Tool, "callId", p.CallID)
	return errors.Errorf("client declares no tools; %q is not available", p.Tool)
}

const (
	mcpSignInFailed  = "signInFailed"
	mcpSignInWait    = 10 * time.Minute
	mcpSignInNoCause = "The sign-in did not complete."
)

// SignInMCPServer starts Codex's own sign-in for one of its tool servers and returns the page to open.
func (c *conversation) SignInMCPServer(ctx context.Context, name string) (string, error) {
	threadID := c.threadID
	wait := int64(mcpSignInWait / time.Second)
	var resp codexproto.McpServerOauthLoginResponse
	params := codexproto.McpServerOauthLoginParams{Name: name, ThreadID: &threadID, TimeoutSecs: &wait}
	if err := c.conn.request(ctx, codexproto.MethodMcpServerOauthLogin, params, &resp); err != nil {
		return "", errors.Errorf("%s: %w", codexproto.MethodMcpServerOauthLogin, err)
	}
	c.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: []ports.ChatMCPServer{{Name: name, Status: codexreader.MCPNeedsSignIn}}})
	return resp.AuthorizationURL, nil
}

func (c *conversation) observeMCPSignIn(n notification) {
	if n.Method != codexproto.MethodMcpServerOauthLoginCompleted {
		return
	}
	var p codexproto.McpServerOauthLoginCompletedNotification
	if err := json.Unmarshal(n.Params, &p); err != nil || p.Name == "" {
		return
	}
	if !p.Success {
		cause := mcpSignInNoCause
		if p.Error != nil && *p.Error != "" {
			cause = *p.Error
		}
		c.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: []ports.ChatMCPServer{
			{Name: p.Name, Status: codexreader.MCPNeedsSignIn, Error: cause, FailureReason: mcpSignInFailed},
		}})
		return
	}
	c.mu.Lock()
	busy := c.activeTurn != ""
	c.reloadAfterTurn = busy
	c.mu.Unlock()
	if !busy {
		go c.reloadSignedInServers()
	}
}

func (c *conversation) reloadSignedInServers() {
	ctx, cancel := context.WithTimeout(context.Background(), handshakeTimeout)
	defer cancel()
	if err := c.conn.request(ctx, codexproto.MethodConfigMcpServerReload, map[string]any{}, nil); err != nil {
		c.log.Warn("tool servers did not reload after a sign-in", "error", err)
	}
}

// ReloadMCPServers restarts the provider's tool servers and reports their state.
//
// Worth a typed operation because of the failure it addresses: a server that failed
// to start stays failed for the life of the app-server process, so without this the
// only way to recover a tool the agent needs is to throw the conversation away. The
// provider re-announces every server's startup state as notifications afterwards, so
// the returned list is a convenience for the caller that asked, not the only path by
// which AO learns the outcome.
func (c *conversation) ReloadMCPServers(ctx context.Context) (ports.ChatMCPReloadResult, error) {
	// config/mcpServer/reload takes no params, verified against a live app-server.
	if err := c.conn.request(ctx, codexproto.MethodConfigMcpServerReload, map[string]any{}, nil); err != nil {
		return ports.ChatMCPReloadResult{}, errors.Errorf("%s: %w", codexproto.MethodConfigMcpServerReload, err)
	}

	// toolsAndAuthOnly avoids the resource schemas from the full response while
	// using the provider-declared enum value. "summary" was never part of the app
	// server protocol and made an otherwise successful reload look unenumerated.
	detail := codexproto.McpServerStatusDetailToolsAndAuthOnly
	threadID := c.threadID
	var cursor *string
	servers := make([]ports.ChatMCPServer, 0)
	seen := make(map[string]struct{})
	seenCursors := make(map[string]struct{})
	for {
		var resp codexproto.ListMcpServerStatusResponse
		params := codexproto.ListMcpServerStatusParams{
			Cursor:   cursor,
			Detail:   &detail,
			ThreadID: &threadID,
		}
		if err := c.conn.request(ctx, codexproto.MethodMcpServerStatusList, params, &resp); err != nil {
			// The reload itself succeeded. Mark the inventory unavailable so the
			// controller retains known state rather than mistaking failure for an
			// authoritative empty configuration.
			c.log.Debug("mcp server list after reload failed", "error", err)
			return ports.ChatMCPReloadResult{}, nil
		}
		for _, entry := range resp.Data {
			// serverInfo is supplied by the MCP initialize handshake. A configured
			// server whose startup failed can still have a status-list row, but it
			// must remain failed via its startup notification rather than being
			// promoted to ready merely because configuration knows its name.
			if entry.Name == "" || entry.ServerInfo == nil {
				continue
			}
			if _, duplicate := seen[entry.Name]; duplicate {
				continue
			}
			seen[entry.Name] = struct{}{}
			// A server that answers the inventory call is running. Failed enabled
			// servers arrive through startup-status notifications and are reconciled
			// by the controller with this complete ready-server inventory.
			servers = append(servers, ports.ChatMCPServer{
				Name:   entry.Name,
				Status: string(codexproto.McpServerStartupStateReady),
			})
		}
		if resp.NextCursor == nil || *resp.NextCursor == "" {
			break
		}
		if _, repeated := seenCursors[*resp.NextCursor]; repeated {
			c.log.Debug("mcp server list after reload repeated its cursor", "cursor", *resp.NextCursor)
			return ports.ChatMCPReloadResult{}, nil
		}
		seenCursors[*resp.NextCursor] = struct{}{}
		cursor = resp.NextCursor
	}
	return ports.ChatMCPReloadResult{Servers: servers, Authoritative: true}, nil
}

func (c *conversation) discardPending(requestID string) {
	c.mu.Lock()
	delete(c.pending, requestID)
	c.mu.Unlock()
}

// failPendingApprovals unblocks every parked handler when the controller ends.
func (c *conversation) failPendingApprovals() {
	c.mu.Lock()
	pending := c.pending
	c.pending = map[string]*parkedRequest{}
	c.closed = true
	for id, input := range c.pendingInputs {
		delete(c.pendingInputs, id)
		if !input.resolved {
			input.result <- inputResult{err: errConversationClosed}
			input.written <- errConversationClosed
		}
	}
	c.mu.Unlock()
	for _, parked := range pending {
		close(parked.ch)
	}
}

// Close releases the controller without touching provider-side history.
func (c *conversation) Close() error {
	c.closeOnce.Do(func() {
		if c.deliveryDone != nil {
			close(c.deliveryDone)
		}
		if c.conn != nil && !c.started.Load() {
			c.conn.discardNotifications()
		}
		if c.proc.terminate == nil {
			c.failPendingApprovals()
		}
		if c.proc.stop != nil {
			c.closeErr = c.proc.stop()
		}
	})
	return c.closeErr
}

// Terminate destroys the provider host. Close only detaches and is used by
// daemon-wide shutdown; explicit session/controller replacement calls this.
func (c *conversation) Terminate() error {
	c.closeOnce.Do(func() {
		if c.deliveryDone != nil {
			close(c.deliveryDone)
		}
		if c.conn != nil && !c.started.Load() {
			c.conn.discardNotifications()
		}
		c.failPendingApprovals()
		if c.proc.terminate != nil {
			c.closeErr = c.proc.terminate()
		} else if c.proc.stop != nil {
			c.closeErr = c.proc.stop()
		}
	})
	return c.closeErr
}

// CanHibernate reads Codex's live exec registry, since a settled turn can leave
// a terminal running and terminating app-server also terminates those commands.
func (c *conversation) CanHibernate(ctx context.Context) (bool, error) {
	c.mu.Lock()
	busy := len(c.activeChildren) > 0 || len(c.pending) > 0 || len(c.pendingInputs) > 0 ||
		c.activeTurn != "" || c.reconnectedBusy || len(c.reconnectedActiveThreads) > 0
	c.mu.Unlock()
	if goal, _ := c.goals.read(); busy || (goal != nil && goal.Status == ports.ChatGoalActive) {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	// Subset of Codex 0.160.1's experimental background-terminal response.
	var resp struct {
		Data       []json.RawMessage `json:"data"`
		NextCursor *string           `json:"nextCursor"`
	}
	if err := c.conn.request(ctx, "thread/backgroundTerminals/list", map[string]any{"threadId": c.threadID, "limit": 1}, &resp); err != nil {
		var rpcErr *rpcError
		if errors.As(err, &rpcErr) && rpcErr.Code == -32601 {
			return false, nil // Older builds cannot prove that background work ended.
		}
		return false, err
	}
	if resp.Data == nil {
		return false, errors.New("background-terminal response is missing data")
	}
	return len(resp.Data) == 0 && (resp.NextCursor == nil || *resp.NextCursor == ""), nil
}

func (c *conversation) IdleTimeout() time.Duration {
	if c.shared {
		return 2 * time.Minute
	}
	return 0
}

// The host unsubscribes this thread and exits after the last session leaves.
func (c *conversation) Hibernate() error { return c.Terminate() }

// approvalPayload is the subset of an approval request AO renders.
type approvalPayload struct {
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	ItemID   string `json:"itemId"`
	Command  string `json:"command"`
	Cwd      string `json:"cwd"`
	Reason   string `json:"reason"`
	// AvailableDecisions is authoritative: the provider varies the offered set
	// per request and does not always offer a plain decline, so a client must
	// render from this rather than a fixed set of buttons.
	AvailableDecisions []json.RawMessage `json:"availableDecisions"`
}

// parseApproval extracts the decisions, label, and neutral detail for a request.
func parseApproval(method string, params json.RawMessage) ([]ports.ChatDecisionOption, string, []byte, string) {
	var p approvalPayload
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, "Approval required", nil, ""
	}
	if method == "item/fileChange/requestApproval" && len(p.AvailableDecisions) == 0 {
		p.AvailableDecisions = []json.RawMessage{json.RawMessage(`"accept"`), json.RawMessage(`"acceptForSession"`), json.RawMessage(`"decline"`)}
	}

	options := make([]ports.ChatDecisionOption, 0, len(p.AvailableDecisions))
	for _, raw := range p.AvailableDecisions {
		if opt, ok := decisionOption(raw); ok {
			options = append(options, opt)
		}
	}

	summary := "Approval required"
	switch {
	case p.Command != "":
		summary = "Run " + codexreader.CommandSummary(p.Command)
	case method == "item/fileChange/requestApproval":
		summary = "Apply file changes"
	case p.Reason != "":
		summary = p.Reason
	}

	detail := map[string]any{"method": method}
	if p.Command != "" {
		detail["command"] = commanddetail.UnwrapShell(p.Command)
		detail["rawCommand"] = p.Command
	}
	if p.Cwd != "" {
		detail["cwd"] = p.Cwd
	}
	if p.ItemID != "" {
		detail["itemId"] = p.ItemID
	}
	if p.Reason != "" {
		detail["reason"] = p.Reason
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		encoded = nil
	}
	return options, summary, encoded, p.TurnID
}

// decisionOption reads one entry of availableDecisions, which is either a plain
// string ("accept") or a single-key object carrying parameters
// ({"acceptWithExecpolicyAmendment": {...}}).
func decisionOption(raw json.RawMessage) (ports.ChatDecisionOption, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return ports.ChatDecisionOption{}, false
	}

	var asString string
	if err := json.Unmarshal(raw, &asString); err == nil {
		if asString == "" {
			return ports.ChatDecisionOption{}, false
		}
		return ports.ChatDecisionOption{
			ID: asString, Label: decisionLabel(asString), Kind: codexDecisionKind(asString), Raw: raw,
		}, true
	}

	var asObject map[string]json.RawMessage
	if err := json.Unmarshal(raw, &asObject); err != nil || len(asObject) != 1 {
		return ports.ChatDecisionOption{}, false
	}
	for key := range asObject {
		return ports.ChatDecisionOption{
			ID: key, Label: decisionLabel(key), Kind: codexDecisionKind(key), Raw: raw,
		}, true
	}
	return ports.ChatDecisionOption{}, false
}

func codexDecisionKind(id string) ports.ChatDecisionKind {
	switch id {
	case "accept":
		return ports.ChatDecisionAllowOnce
	case "acceptForSession", "acceptWithExecpolicyAmendment":
		return ports.ChatDecisionAllowAlways
	case "decline", "cancel":
		return ports.ChatDecisionRejectOnce
	default:
		return ""
	}
}

// decisionLabel gives known decision ids readable text. An unknown id falls back
// to its own name rather than being hidden, so a new provider decision still
// renders as a usable button.
func decisionLabel(id string) string {
	switch id {
	case "accept":
		return "Approve"
	case "acceptForSession":
		return "Approve for this session"
	case "acceptWithExecpolicyAmendment":
		return "Approve and remember this command"
	case "decline":
		return "Decline"
	case "cancel":
		return "Cancel"
	default:
		return id
	}
}

type toolApproval struct {
	Mode string `json:"mode"`
	Meta struct {
		Kind          string          `json:"codex_approval_kind"`
		Persist       json.RawMessage `json:"persist"`
		ConnectorID   string          `json:"connector_id"`
		ConnectorName string          `json:"connector_name"`
	} `json:"_meta"`
	Message         string          `json:"message"`
	RequestedSchema json.RawMessage `json:"requestedSchema"`
	ServerName      string          `json:"serverName"`
	TurnID          string          `json:"turnId"`
}

func parseToolApproval(params json.RawMessage) *toolApproval {
	var p toolApproval
	if json.Unmarshal(params, &p) != nil || p.Meta.Kind != "mcp_tool_call" || (p.Mode != "" && p.Mode != "form") {
		return nil
	}
	var schema struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if len(p.RequestedSchema) > 0 && (json.Unmarshal(p.RequestedSchema, &schema) != nil || len(schema.Properties) > 0) {
		return nil
	}
	return &p
}

func (t *toolApproval) decisions() []ports.ChatDecisionOption {
	ids := []string{"accept", "cancel"}
	var one string
	var many []string
	_ = json.Unmarshal(t.Meta.Persist, &one)
	_ = json.Unmarshal(t.Meta.Persist, &many)
	if one == "session" || slices.Contains(many, "session") {
		ids = []string{"accept", "acceptForSession", "cancel"}
	}
	out := make([]ports.ChatDecisionOption, 0, len(ids))
	for _, id := range ids {
		raw, _ := json.Marshal(id)
		out = append(out, ports.ChatDecisionOption{ID: id, Label: decisionLabel(id), Kind: codexDecisionKind(id), Raw: raw})
	}
	return out
}

func (t *toolApproval) summary() string {
	switch {
	case strings.TrimSpace(t.Message) != "":
		return strings.TrimSpace(t.Message)
	case t.ServerName != "":
		return "Use a tool of " + t.ServerName
	default:
		return "Approval required"
	}
}

func (t *toolApproval) detail(method string) []byte {
	detail := map[string]any{"method": method, "subjectKind": string(domain.ActivityKindMCPTool)}
	if t.ServerName != "" {
		detail["server"] = t.ServerName
	}
	encoded, _ := json.Marshal(detail)
	return encoded
}

func (t *toolApproval) reply(decision ports.ChatDecision) any {
	if decision.ID != "accept" && decision.ID != "acceptForSession" {
		return map[string]any{"action": "cancel"}
	}
	reply := map[string]any{"action": "accept"}
	if decision.ID == "acceptForSession" {
		reply["_meta"] = map[string]any{"persist": "session"}
	}
	if len(t.RequestedSchema) > 0 && string(t.RequestedSchema) != "null" {
		reply["content"] = map[string]any{}
	}
	return reply
}

// approvalReply builds the provider response for a decision. A decision carrying
// Raw is echoed verbatim so the structured forms round-trip exactly.
func approvalReply(decision ports.ChatDecision) any {
	if len(decision.Raw) > 0 {
		return map[string]any{"decision": json.RawMessage(decision.Raw)}
	}
	return map[string]any{"decision": decision.ID}
}
