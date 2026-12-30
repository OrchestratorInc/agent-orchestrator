package codexreader

import (
	"encoding/json"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

// Codex subagents, in the shape AO's chat already reads for Claude's.
//
// A Codex launch is a collabAgentToolCall item (tool spawnAgent) on the parent's
// thread, or, in the v2 multi-agent protocol, a subAgentActivity item of kind
// "started". The child runs on a thread of its own, and app-server multiplexes that
// thread's notifications over the root connection. Nothing on the child's events
// names the launch: only the spawn's item/completed does, in receiverThreadIds, or
// the v2 item, in agentThreadId.
//
// The renderer groups a launch's steps by detail.parentProviderItemId and takes a
// SubagentHandback step as the child's report (subagent-team.ts). Router
// writes exactly that. The steps stay on the child's own turn, so that turn's
// start and end settle them, and each says so (detail.childTurn) so the timeline
// shows the turn on the subagent rather than as a turn of the parent's.

// codexSpawnTool is the launch's providerToolName. The renderer lists it among the
// tool names that start a subagent.
const codexSpawnTool = string(codexproto.CollabAgentToolSpawnAgent)

// subagentHandbackTool marks the child's report back to the launch. It is the name
// the renderer already reads for Claude's hand-back.
const subagentHandbackTool = "SubagentHandback"

// maxHeldSubagentEvents caps what the router holds while it waits for a spawn to
// name its child. Spawn completes as soon as the child starts, so the wait is
// short; past the cap, everything held goes out unfiled rather than piling up.
const maxHeldSubagentEvents = 2000

func isSpawnAgent(it ThreadItem) bool {
	return it.Type == itemCollabAgentToolCall && deref(it.Tool) == codexSpawnTool
}

// isSubagentStart reports a v2 launch: the child exists and has a thread.
func isSubagentStart(it ThreadItem) bool {
	return it.Type == itemSubAgentActivity && it.Kind != nil &&
		*it.Kind == codexproto.SubAgentActivityKindStarted && deref(it.AgentThreadID) != ""
}

// agentPathSummary labels a v2 launch with the task name in its agent path
// (/root/check_build reads "check build"); v2 does not carry the prompt.
func agentPathSummary(path string) string {
	name := path[strings.LastIndex(path, "/")+1:]
	if name = strings.TrimSpace(strings.ReplaceAll(name, "_", " ")); name != "" {
		return truncateLabel(name)
	}
	return "Started a subagent"
}

// spawnSummary labels a launch with the first line of the task it was given, the
// way Claude's launch is labelled by its description.
func spawnSummary(prompt string) string {
	for _, line := range strings.Split(prompt, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			return truncateLabel(line)
		}
	}
	return "Started a subagent"
}

// spawnDetail is the launch's payload. `background` says the launch settles as
// soon as the child starts, so only the child's hand-back says it finished.
func spawnDetail(it ThreadItem) []byte {
	detail := map[string]any{
		"providerToolName": codexSpawnTool,
		"background":       true,
	}
	if prompt := strings.TrimSpace(deref(it.Prompt)); prompt != "" {
		detail["input"] = map[string]any{"prompt": prompt}
	}
	if model := strings.TrimSpace(deref(it.Model)); model != "" {
		detail["model"] = model
	}
	// A spawn that could not start the child says why in the state it reports for it.
	for _, state := range it.AgentsStates {
		if state.Message == nil || strings.TrimSpace(*state.Message) == "" {
			continue
		}
		if state.Status == codexproto.CollabAgentStatusErrored || state.Status == codexproto.CollabAgentStatusNotFound {
			detail["output"] = strings.TrimSpace(*state.Message)
			break
		}
	}
	return encodeDetail(detail)
}

// Router files each child thread's events under the launch that started
// it. It only reads and rewrites events; it never drops a child's work, so a
// thread it cannot place goes out exactly as it did before.
type Router struct {
	LinkAllEvents bool
	// scope turns a native item id into the projected one. The parent id inside a
	// detail payload is not touched by the conversation's own event scoping.
	scope func(string) string

	// inflight holds spawn calls that started but have not named their child.
	inflight map[string]struct{}
	// launchOf maps a child thread to the spawn call that started it.
	launchOf map[string]string
	// expected holds child threads Codex announced (thread/started with a parent)
	// that no launch has named yet. A v2 child can start before its launch item, so
	// its events wait for it until the root turn ends.
	expected map[string]bool
	// recovering holds threads whose launch chain is being read back after a
	// reattach. Their events wait for the answer.
	recovering map[string]bool
	// origin is the thread each spawn call was made on. A nested launch's steps wait
	// until its chain of launches reaches the root, so the launch they hang from has
	// gone out before them.
	origin map[string]string
	// root is the conversation's own thread, as last seen.
	root string

	// held keeps a child thread's events, in order, until its spawn names it.
	held      map[string][]ports.ChatEvent
	heldOrder []string
	heldCount int

	// streaming marks a child's message the router already opened as a step.
	streaming map[string]bool
	// lastSaid is the child's latest message, which becomes its report.
	lastSaid map[string]string
}

// NewRouter files a subagent's events; scope makes an item id unique in the chat.
func NewRouter(scope func(string) string) *Router {
	return &Router{
		scope:      scope,
		inflight:   map[string]struct{}{},
		launchOf:   map[string]string{},
		expected:   map[string]bool{},
		recovering: map[string]bool{},
		origin:     map[string]string{},
		held:       map[string][]ports.ChatEvent{},
		streaming:  map[string]bool{},
		lastSaid:   map[string]string{},
	}
}

// Observe records spawn calls. It runs before the notification's events are
// routed, so a launch is in flight before anything waits on it.
func (r *Router) Observe(n Notification, root string) {
	if n.Method == codexproto.MethodThreadStarted {
		var started codexproto.ThreadStartedNotification
		if json.Unmarshal(n.Params, &started) == nil && deref(started.Thread.ParentThreadID) != "" &&
			started.Thread.ID != root {
			if _, placed := r.launchOf[started.Thread.ID]; !placed {
				r.expected[started.Thread.ID] = true
			}
		}
		return
	}
	if n.Method != codexproto.MethodItemStarted && n.Method != codexproto.MethodItemCompleted {
		return
	}
	var p struct {
		ThreadID string     `json:"threadId"`
		Item     ThreadItem `json:"item"`
	}
	r.root = root
	if json.Unmarshal(n.Params, &p) != nil {
		return
	}
	launch := p.Item.ItemID()
	if n.Method == codexproto.MethodItemStarted && isSpawnAgent(p.Item) && launch != "" {
		if _, known := r.origin[launch]; !known {
			r.origin[launch] = p.ThreadID
		}
		r.inflight[launch] = struct{}{}
		return
	}
	if n.Method == codexproto.MethodItemCompleted && isSpawnAgent(p.Item) {
		delete(r.inflight, launch)
	}
	r.place(p.ThreadID, p.Item, root)
}

// NamedChildren is the child threads a launch item names: a completed spawn in
// receiverThreadIds, a v2 launch in agentThreadId as soon as the child exists.
func NamedChildren(it ThreadItem) []string {
	switch {
	case it.ItemID() == "":
		return nil
	case isSubagentStart(it):
		return []string{deref(it.AgentThreadID)}
	case isSpawnAgent(it):
		return it.ReceiverThreadIds
	}
	return nil
}

// place records the child threads a launch item on thread names.
func (r *Router) place(thread string, it ThreadItem, root string) {
	for _, child := range NamedChildren(it) {
		if child != "" && child != root && child != thread {
			r.placeChild(child, it.ItemID(), thread)
		}
	}
}

func (r *Router) placeChild(child, launch, thread string) {
	if _, known := r.origin[launch]; !known {
		r.origin[launch] = thread
	}
	r.launchOf[child] = launch
}

// Launch is the item that started thread, or "" when none is known.
func (r *Router) Launch(thread string) string { return r.launchOf[thread] }

// Placed reports whether a launch names thread.
func (r *Router) Placed(thread string) bool {
	_, ok := r.launchOf[thread]
	return ok
}

// PlacedThreads is a copy of the threads a launch names, for a reader off the pump.
func (r *Router) PlacedThreads() map[string]bool {
	placed := make(map[string]bool, len(r.launchOf))
	for thread := range r.launchOf {
		placed[thread] = true
	}
	return placed
}

// Recovery is what reading back one thread's launch chain found: for each
// thread on the chain, the launch that named it and the thread it was made on.
type Recovery struct {
	Thread     string
	Placements []Placement
}

// Placement is one launch on a read-back chain.
type Placement struct{ Child, Launch, Parent string }

// Recover holds thread's events while its launch chain is read back.
func (r *Router) Recover(thread string) { r.recovering[thread] = true }

// Recovered places what a read-back found. A thread it could not place stops
// waiting, and release() lets its events out as they were.
func (r *Router) Recovered(found Recovery) {
	for _, p := range found.Placements {
		if !r.Placed(p.Child) {
			r.placeChild(p.Child, p.Launch, p.Parent)
		}
	}
	delete(r.recovering, found.Thread)
}

// Route returns what to emit for one event from thread.
func (r *Router) Route(root, thread string, ev ports.ChatEvent) []ports.ChatEvent {
	r.root = root
	if thread == "" || thread == root {
		if ev.Kind == ports.ChatEventTurnCompleted {
			// A child no launch named by the end of the root turn is not coming;
			// release() lets its events out as they were.
			r.expected = map[string]bool{}
		}
		return []ports.ChatEvent{ev}
	}
	_, waiting := r.held[thread]
	if r.settled(thread) {
		if waiting {
			// Keep the child's order: what it did first goes out first.
			return append(r.Release(), r.adopt(thread, ev)...)
		}
		return r.adopt(thread, ev)
	}
	if _, placed := r.launchOf[thread]; !placed && !r.claimable(thread) && !waiting {
		// No spawn could claim this thread, such as a provider-internal one.
		return []ports.ChatEvent{ev}
	}
	if r.heldCount >= maxHeldSubagentEvents {
		return append(r.Flush(), ev)
	}
	if !waiting {
		r.heldOrder = append(r.heldOrder, thread)
	}
	r.held[thread] = append(r.held[thread], ev)
	r.heldCount++
	return nil
}

// ReplyChunk reports a piece of a child's reply as it streams. Its message's
// completion restates the whole reply, so a chunk may be dropped under load like
// an assistant delta, unlike tool output, which nothing restates.
func (r *Router) ReplyChunk(ev ports.ChatEvent) bool {
	return ev.Kind == ports.ChatEventActivityText && r.streaming[ev.ProviderItemID]
}

// claimable reports whether a launch may still name a thread that none has yet:
// a spawn is in flight, Codex announced the thread as a child, or its launch is
// being read back.
func (r *Router) claimable(thread string) bool {
	return len(r.inflight) > 0 || r.expected[thread] || r.recovering[thread]
}

// settled reports whether a thread's events can be filed now: a launch named the
// thread, and that launch's chain reaches the root, so the launch it hangs from has
// gone out first. A nested launch whose own thread is not placed yet waits for its
// ancestor while anything could still place that thread.
func (r *Router) settled(thread string) bool {
	launch, placed := r.launchOf[thread]
	if !placed {
		return false
	}
	seen := map[string]bool{}
	for !seen[launch] {
		seen[launch] = true
		from := r.origin[launch]
		if from == r.root {
			return true
		}
		parent, nested := r.launchOf[from]
		if !nested {
			return !r.claimable(from)
		}
		launch = parent
	}
	// A malformed chain that loops back cannot resolve: file it under its own launch.
	return true
}

// Release returns held events whose launch is now settled, filed under it. A
// thread nothing can claim any more goes out as it was.
func (r *Router) Release() []ports.ChatEvent {
	var out []ports.ChatEvent
	kept := r.heldOrder[:0]
	for _, thread := range r.heldOrder {
		events := r.held[thread]
		_, placed := r.launchOf[thread]
		switch {
		case r.settled(thread):
			for _, ev := range events {
				out = append(out, r.adopt(thread, ev)...)
			}
		case !placed && !r.claimable(thread):
			out = append(out, events...)
		default:
			kept = append(kept, thread)
			continue
		}
		r.heldCount -= len(events)
		delete(r.held, thread)
	}
	r.heldOrder = kept
	return out
}

// Flush returns everything held, unfiled. Used when the stream ends or the cap is hit.
func (r *Router) Flush() []ports.ChatEvent {
	var out []ports.ChatEvent
	for _, thread := range r.heldOrder {
		out = append(out, r.held[thread]...)
	}
	r.held = map[string][]ports.ChatEvent{}
	r.heldOrder = nil
	r.heldCount = 0
	return out
}

// adopt rewrites one child event into a step under its launch.
//
// Every event keeps the child's own turn. The child's turn start and end are what
// settle its steps, so a parent that finishes first leaves a running child command
// running, and a child that fails settles its own rows. The renderer files the steps
// under the launch by their parent link, whichever turn they are in.
func (r *Router) adopt(thread string, ev ports.ChatEvent) []ports.ChatEvent {
	parent := r.scope(r.launchOf[thread])
	switch ev.Kind {
	case ports.ChatEventActivityStarted, ports.ChatEventActivityCompleted, ports.ChatEventPlanUpdated, ports.ChatEventError,
		ports.ChatEventCompacted:
		// A plan, a fatal error or a compaction is a step too: on the child's turn it
		// can never replace the parent's plan or fail the parent's turn, and its row
		// reads as the child's rather than as the parent's history shrinking.
		ev.Detail = withParent(ev.Detail, parent, false, nil)
		return []ports.ChatEvent{ev}

	case ports.ChatEventMessageDelta:
		// What the child says is a step of its own, not the parent's reply.
		var out []ports.ChatEvent
		if !r.streaming[ev.ProviderItemID] {
			r.streaming[ev.ProviderItemID] = true
			out = append(out, ports.ChatEvent{
				Kind: ports.ChatEventActivityStarted, ProviderTurnID: ev.ProviderTurnID,
				ProviderConversationID: ev.ProviderConversationID, ProviderItemID: ev.ProviderItemID,
				ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusRunning,
				Summary: "Subagent response", Detail: withParent(nil, parent, true, nil),
			})
		}
		return append(out, ports.ChatEvent{
			Kind: ports.ChatEventActivityText, ProviderTurnID: ev.ProviderTurnID,
			ProviderConversationID: ev.ProviderConversationID, ProviderItemID: ev.ProviderItemID, Delta: ev.Delta,
			Detail: r.linkEvent(nil, parent, true),
		})

	case ports.ChatEventMessageCompleted:
		delete(r.streaming, ev.ProviderItemID)
		if text := strings.TrimSpace(ev.Text); text != "" {
			r.lastSaid[thread] = text
		}
		var extra map[string]any
		if text := strings.TrimSpace(ev.Text); text != "" {
			extra = map[string]any{"text": text}
		}
		detail := withParent(nil, parent, true, extra)
		return []ports.ChatEvent{{
			Kind: ports.ChatEventActivityCompleted, ProviderTurnID: ev.ProviderTurnID,
			ProviderConversationID: ev.ProviderConversationID, ProviderItemID: ev.ProviderItemID,
			ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
			Summary: "Subagent response", Text: ev.Text, Detail: detail,
		}}

	case ports.ChatEventTurnCompleted:
		ev.Detail = r.linkEvent(ev.Detail, parent, false)
		// The report goes out before the turn ends, so the child never reads as
		// finished without one.
		return []ports.ChatEvent{r.handback(thread, parent, ev), ev}
	}
	ev.Detail = r.linkEvent(ev.Detail, parent, false)
	return []ports.ChatEvent{ev}
}

func (r *Router) linkEvent(detail json.RawMessage, parent string, nested bool) json.RawMessage {
	if r.LinkAllEvents {
		return withParent(detail, parent, nested, nil)
	}
	return detail
}

// handback is the child's report to its launch: its last message when its turn
// ends, or why the turn did not finish.
func (r *Router) handback(thread, parent string, ev ports.ChatEvent) ports.ChatEvent {
	message := r.lastSaid[thread]
	delete(r.lastSaid, thread)
	status := domain.ActivityStatusCompleted
	switch {
	case ev.TurnState == domain.TurnStateFailed || ev.Err != nil:
		status = domain.ActivityStatusFailed
		if ev.Err != nil {
			message = ev.Err.Error()
		}
	case ev.TurnState == domain.TurnStateInterrupted || ev.TurnState == domain.TurnStateCancelled:
		status = domain.ActivityStatusCancelled
	}
	extra := map[string]any{"providerToolName": subagentHandbackTool}
	if message != "" {
		extra["input"] = map[string]any{"message": message}
	}
	detail := withParent(nil, parent, false, extra)
	return ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: ev.ProviderTurnID,
		ProviderConversationID: ev.ProviderConversationID,
		ProviderItemID:         "codex-handback:" + thread + ":" + ev.ProviderTurnID,
		ActivityKind:           domain.ActivityKindMCPTool, ActivityStatus: status,
		Summary: subagentHandbackTool, Detail: detail,
	}
}

// withParent stamps a detail payload with the launch it belongs to. childTurn says
// the step sits on the child's own turn, which the renderer then leaves out of the
// timeline: that turn's progress and outcome show on the subagent instead.
// Any extra fields are set in the same pass: a child command's detail carries its
// output, so it is decoded and encoded once.
func withParent(detail []byte, parent string, message bool, extra map[string]any) []byte {
	fields := map[string]any{}
	if len(detail) > 0 && json.Unmarshal(detail, &fields) != nil {
		// Not an object: keep the payload rather than lose it to a stamp.
		return detail
	}
	for key, value := range extra {
		fields[key] = value
	}
	fields["parentProviderItemId"] = parent
	fields["childTurn"] = true
	if message {
		fields["nestedAgent"] = true
	}
	return encodeDetail(fields)
}
