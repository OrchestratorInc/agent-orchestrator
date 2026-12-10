package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Subagents that run as ACP sessions of their own, in the shape AO's chat
// already reads for Claude's.
//
// Some agents (Antigravity's `agy acp`) launch a subagent with an ordinary tool
// call that completes as soon as the child starts, and send nothing of the
// child's work on the parent's session: not its id, its steps or its report.
// The child is a session of the same agent, though, and session/load on the
// same connection streams it, history first and then live. The binding knows
// where the agent records which launch started which session (ChildSessions);
// this file finds the child once its launch completes, loads it, and files what
// the child does under the launch:
//
//   - its tool calls become steps with detail.parentProviderItemId and no turn,
//     because the child runs on its own clock and a step filed on the parent's
//     turn would be settled with it;
//   - what it says becomes nested "Subagent response" steps;
//   - its report to the parent becomes a SubagentHandback step, one per report;
//   - a SubagentRun step runs from the child's first tool call to its report,
//     or until the child goes idle, so the child reads as working between
//     steps after the parent's turn.
//
// The renderer groups those by parentProviderItemId (subagent-team.ts), so the
// timeline needs no agent-specific code.

// ChildSessions is a binding's knowledge of subagents that run as sessions of
// their own. Every func is required.
type ChildSessions struct {
	// Launch reports whether a tool call starts a subagent, and how to show it.
	Launch func(ChildToolCall) (SubagentLaunch, bool)
	// Report returns the text of a child's tool call that reports to the
	// session that launched it, parentSession.
	Report func(call ChildToolCall, parentSession string) (string, bool)
	// Children lists the sessions that session has started, as the agent has
	// recorded them so far. env is the launch environment.
	Children func(env map[string]string, session string) []string
	// LaunchOf returns the session and the launch tool call that started
	// child, once the agent has recorded it.
	LaunchOf func(env map[string]string, child string) (parentSession, launchID string, ok bool)
}

// ChildToolCall is what ChildSessions reads of a tool call.
type ChildToolCall struct {
	Title    string
	Kind     acpsdk.ToolKind
	Status   acpsdk.ToolCallStatus
	RawInput any
}

// SubagentLaunch is how a launch shows: the tool name the renderer lists as a
// launch, a short title, the task, and the agent type (empty for the default).
type SubagentLaunch struct {
	ToolName, Title, Prompt, AgentType string
}

const (
	// childSessionHandbackTool marks the child's report to its launch, the name
	// the renderer already reads for Claude's hand-back.
	childSessionHandbackTool = "SubagentHandback"
	// childSessionRunTool marks one run of a child under its launch, from its
	// first tool call to its report. It is how the renderer knows a child is
	// working while it has no step running.
	childSessionRunTool     = "SubagentRun"
	childSessionFindEvery   = 250 * time.Millisecond
	childSessionLoadTimeout = 30 * time.Second
	// A child's load that fails is tried this many times in all, this far
	// apart.
	childSessionLoadAttempts   = 3
	childSessionLoadRetryAfter = time.Second
	// maxChildSessions caps the launches one conversation looks up and the
	// children it follows mid-run, at once.
	maxChildSessions = 64
)

// childRunSettleGrace is how long a child stays quiet after a usage_update,
// with none of its tool calls open, before its run ends. It is the rule that
// ends the parent's own provider cycles (providerCycleSettleGrace): agy closes
// every model response with a usage_update, and a response that calls a tool
// reports the call right after it.
var childRunSettleGrace = providerCycleSettleGrace

// childSessionFindTimeout bounds how long a completed launch waits for the
// agent to record the session it started; the agent writes it at once.
var childSessionFindTimeout = 30 * time.Second

// childSessionState is what the conversation knows about its children. It
// outlives turns, as the children do, and is guarded by conversation.mu.
type childSessionState struct {
	// finding holds launches whose child is being looked for, or was found, by
	// the launch's item id, and looking holds those still being looked for.
	finding map[string]struct{}
	looking map[string]struct{}
	// launchOf maps a child session to its launch's item id, and parentOf to
	// the session that made the launch: the conversation's, or another child's.
	launchOf map[string]string
	parentOf map[string]string
	// notChild holds sessions already looked up and found not to be ours.
	notChild map[string]struct{}
	// adopting counts the lookups under way for a session found streaming, so
	// the finder leaves it to them instead of loading it beside its live work.
	adopting map[string]int
	// tools are each child's tool calls, by child, kept apart from the turn's
	// own so the end of the parent's turn does not settle a child's work. A
	// tool call id is unique only within its session.
	tools map[string]map[string]*toolState
	// said is each child's message so far, and messages counts the messages a
	// child has sent since it was loaded, which names them stably across loads.
	said     map[string]*childSaying
	messages map[string]int
	// adopted holds children found already streaming, loaded by an earlier
	// attachment. Their count restarts here, short of the messages they sent
	// before, so their messages are named under attachment, which is this
	// attachment's alone, and never take an earlier message's name.
	adopted    map[string]struct{}
	attachment string
	// run names each child's run in progress, and runs counts the runs a child
	// has started since it was loaded, which names them stably across loads as
	// messages are. titles is each launch's title, for the run's background task.
	run    map[string]string
	runs   map[string]int
	titles map[string]string
	// quiet counts each child's updates, so a run's idle end armed by a
	// usage_update is dropped once the child sends anything after it.
	quiet map[string]int
}

type childSaying struct{ id, text string }

func (c *conversation) childStateLocked() *childSessionState {
	if c.children == nil {
		c.children = &childSessionState{
			finding:  map[string]struct{}{},
			looking:  map[string]struct{}{},
			launchOf: map[string]string{},
			parentOf: map[string]string{},
			notChild: map[string]struct{}{},
			adopting: map[string]int{},
			tools:    map[string]map[string]*toolState{},
			said:     map[string]*childSaying{},
			messages: map[string]int{},
			adopted:  map[string]struct{}{},
			run:      map[string]string{},
			runs:     map[string]int{},
			titles:   map[string]string{},
			quiet:    map[string]int{},
			// Random, not the clock, which can step back and name two
			// attachments alike.
			attachment: uuid.NewString(),
		}
	}
	return c.children
}

func childCallView(tool *toolState) ChildToolCall {
	return ChildToolCall{Title: tool.title, Kind: tool.kind, Status: tool.status, RawInput: tool.rawInput}
}

// childItemID names a child's tool call. ACP keeps a tool call id unique only
// within its session, so two children, or a child and the conversation, can
// use the same one.
func (c *conversation) childItemID(session, toolID string) string {
	return c.providerItemID("subagent-tool:" + lengthPrefixedTuple(session, toolID))
}

// launchItemLocked names the launch toolID made on session: one of the
// conversation's own tool calls, or a child's. The caller holds c.mu.
func (c *conversation) launchItemLocked(session, toolID string) string {
	if session == c.sessionID {
		return c.providerItemID(toolID)
	}
	return c.childItemID(session, toolID)
}

// decorateSubagentLaunch marks a launch in its activity detail: the renderer's
// launch name, the child's task as input, and background, because the launch
// settles as soon as the child starts and only the hand-back says it finished.
func (c *conversation) decorateSubagentLaunch(tool *toolState, detail map[string]any) {
	if c.childSessions == nil {
		return
	}
	launch, ok := c.childSessions.Launch(childCallView(tool))
	if !ok {
		return
	}
	detail["providerToolName"] = launch.ToolName
	detail["background"] = true
	input := map[string]any{"prompt": launch.Prompt}
	if launch.Title != "" {
		input["description"] = launch.Title
	}
	detail["input"] = cappedPayload(input)
	if launch.AgentType != "" {
		detail["subagentType"] = launch.AgentType
	}
}

// observeChildLaunch starts looking for the session a completed launch started.
// session is the session that made the launch.
func (c *conversation) observeChildLaunch(tool *toolState, session string) {
	if c.childSessions == nil || tool.status != acpsdk.ToolCallStatusCompleted || session == "" {
		return
	}
	launch, ok := c.childSessions.Launch(childCallView(tool))
	if !ok {
		return
	}
	c.mu.Lock()
	s := c.childStateLocked()
	item := c.launchItemLocked(session, tool.id)
	if _, seen := s.finding[item]; seen || s.busy() >= maxChildSessions {
		c.mu.Unlock()
		return
	}
	s.finding[item] = struct{}{}
	s.looking[item] = struct{}{}
	s.titles[item] = launch.Title
	c.mu.Unlock()
	go c.findChildSession(session, tool.id, item)
}

// findChildSession waits for the agent to record the session launchID started,
// then loads it so its work streams here. item is the launch's item id.
func (c *conversation) findChildSession(session, launchID, item string) {
	defer func() {
		c.mu.Lock()
		delete(c.childStateLocked().looking, item)
		c.mu.Unlock()
	}()
	deadline := time.NewTimer(childSessionFindTimeout)
	defer deadline.Stop()
	tick := time.NewTicker(childSessionFindEvery)
	defer tick.Stop()
	for {
		for _, child := range c.childSessions.Children(c.childEnv, session) {
			c.mu.Lock()
			filed, known := c.childStateLocked().launchOf[child]
			c.mu.Unlock()
			if known && filed == item {
				// Adopted while it was looked for.
				return
			}
			if known {
				continue
			}
			parent, launch, ok := c.childSessions.LaunchOf(c.childEnv, child)
			if !ok || parent != session || launch != launchID {
				continue
			}
			c.mu.Lock()
			s := c.childStateLocked()
			if _, adopted := s.launchOf[child]; adopted {
				// Found streaming while its launch was looked up, so its history
				// was shown by the attachment that loaded it, and a replay would
				// run into what it says live.
				c.mu.Unlock()
				return
			}
			if s.adopting[child] > 0 {
				// An adoption is settling it: look again on the next tick, which
				// finds it filed, or released if the adoption could not place it.
				c.mu.Unlock()
				continue
			}
			// A session refused as not ours has streamed here, so an earlier
			// attachment loaded it: it is followed live, as an adopted child is,
			// not loaded beside its live work.
			_, streamed := s.notChild[child]
			s.launchOf[child] = item
			s.parentOf[child] = session
			delete(s.notChild, child)
			if streamed {
				s.adopted[child] = struct{}{}
				c.mu.Unlock()
				return
			}
			c.mu.Unlock()
			c.followChildSession(child)
			return
		}
		select {
		case <-tick.C:
		case <-deadline.C:
			c.log.Debug("subagent launch named no session", "launch", launchID)
			return
		case <-c.closing:
			return
		case <-c.conn.Done():
			return
		}
	}
}

// followChildSession loads a child the conversation found, and tries again a
// few times if the load fails. Each load replays the child from the start, so
// its messages are counted afresh and keep the names they had. A child that
// never loads is let go: if it streams after all, it is adopted.
func (c *conversation) followChildSession(child string) {
	forget := func(registered bool) {
		c.mu.Lock()
		s := c.childStateLocked()
		launch := s.launchOf[child]
		delete(s.said, child)
		delete(s.messages, child)
		delete(s.runs, child)
		if registered {
			// The next load replays the open run under the same name.
			delete(s.run, child)
		} else {
			delete(s.launchOf, child)
			delete(s.parentOf, child)
		}
		c.mu.Unlock()
		if !registered {
			// Nothing more of a child let go is followed, so its run ends here.
			c.endChildRun(child, launch, domain.ActivityStatusFailed, c.sourceEmitter(""))
		}
	}
	for attempt := 1; ; attempt++ {
		err := c.loadChildSession(child)
		if err == nil {
			return
		}
		if attempt == childSessionLoadAttempts {
			c.log.Warn("could not follow subagent session", "child", child, "err", err)
			forget(false)
			return
		}
		c.log.Debug("subagent session did not load, trying again", "child", child, "err", err)
		select {
		case <-time.After(childSessionLoadRetryAfter):
		case <-c.closing:
			return
		case <-c.conn.Done():
			return
		}
		forget(true)
	}
}

// loadChildSession opens the child's session beside the conversation's. The
// agent then replays what the child did and streams the rest.
func (c *conversation) loadChildSession(child string) error {
	ctx, cancel := context.WithTimeout(context.Background(), childSessionLoadTimeout)
	defer cancel()
	go func() {
		select {
		case <-c.closing:
			cancel()
		case <-ctx.Done():
		}
	}()
	_, err := c.conn.LoadSession(ctx, acpsdk.LoadSessionRequest{
		SessionId: acpsdk.SessionId(child), Cwd: c.childCwd, McpServers: []acpsdk.McpServer{},
		Meta: map[string]any{persistenthost.ACPChildSessionMetaKey: true},
	})
	return err
}

// routeChildUpdate files an update of a child session under its launch and
// reports whether it did. An update of an unknown session is a child when the
// agent recorded a launch of ours for it: one loaded by an earlier daemon
// attachment, still streaming through the persistent host.
func (c *conversation) routeChildUpdate(params acpsdk.SessionNotification) bool {
	if c.childSessions == nil {
		return false
	}
	child := string(params.SessionId)
	c.mu.Lock()
	if c.sessionID == "" || child == c.sessionID {
		c.mu.Unlock()
		return false
	}
	s := c.childStateLocked()
	launch, known := s.launchOf[child]
	_, notChild := s.notChild[child]
	if !known && !notChild {
		// Reserved until adoptChild settles it, before its lookup starts.
		s.adopting[child]++
	}
	c.mu.Unlock()
	if !known {
		if notChild {
			return false
		}
		var ours bool
		if launch, ours = c.adoptChild(child); !ours {
			return false
		}
	}
	c.childUpdate(child, launch, params)
	return true
}

// adoptChild files child, and each ancestor of it not yet known, under the
// launch the agent recorded for it, when the chain of launches leads back to
// the conversation, and returns child's launch. A grandchild can stream before
// its parent does: after a reattach the parent may be idle while its own child
// still works. A chain that leads elsewhere is not ours, and none of its
// sessions is looked up again.
func (c *conversation) adoptChild(child string) (string, bool) {
	type link struct{ session, parent, launch string }
	var chain []link
	for session := child; ; {
		parent, launchID, ok := c.childSessions.LaunchOf(c.childEnv, session)
		c.mu.Lock()
		s := c.childStateLocked()
		if ok {
			chain = append(chain, link{session, parent, launchID})
		}
		_, parentKnown := s.launchOf[parent]
		_, parentElsewhere := s.notChild[parent]
		ours := ok && (parent == c.sessionID || parentKnown)
		// A link whose launch is being looked up is counted already.
		adding := 0
		for _, l := range chain {
			if _, counted := s.looking[c.launchItemLocked(l.parent, l.launch)]; !counted {
				adding++
			}
		}
		// The cap also ends a chain the records loop.
		if !ok || (!ours && parentElsewhere) || len(chain) > maxChildSessions || s.busy()+adding > maxChildSessions {
			for _, l := range chain {
				s.notChild[l.session] = struct{}{}
			}
			s.notChild[session] = struct{}{}
			s.doneAdopting(child)
			c.mu.Unlock()
			return "", false
		}
		if ours {
			for _, l := range chain {
				item := c.launchItemLocked(l.parent, l.launch)
				s.launchOf[l.session], s.parentOf[l.session] = item, l.parent
				s.finding[item] = struct{}{}
				s.adopted[l.session] = struct{}{}
				delete(s.notChild, l.session)
			}
			launch := s.launchOf[child]
			s.doneAdopting(child)
			c.mu.Unlock()
			return launch, true
		}
		c.mu.Unlock()
		session = parent
	}
}

// busy counts the launches being looked up and the children mid-run: a child
// that has reported or gone idle leaves room for a new one, and keeps its
// launch for when its parent sends it more work.
func (s *childSessionState) busy() int {
	busy := len(s.looking) + len(s.run)
	for child := range s.run {
		// Adopted while its own launch is still looked up.
		if _, looking := s.looking[s.launchOf[child]]; looking {
			busy--
		}
	}
	return busy
}

func (s *childSessionState) doneAdopting(child string) {
	s.adopting[child]--
	if s.adopting[child] <= 0 {
		delete(s.adopting, child)
	}
}

// childUpdate turns what a child did into steps under its launch, the launch's
// item id. Only its tool
// calls and what it says are steps: its plan, usage, modes, commands and
// session details describe the child's session, and applied here they would
// replace the parent's. Its reasoning is left out, as Claude's subagent
// reasoning is.
func (c *conversation) childUpdate(child, launch string, params acpsdk.SessionNotification) {
	emit := c.sourceEmitter(stableACPEventID(params.Meta))
	update := params.Update
	c.mu.Lock()
	s := c.childStateLocked()
	s.quiet[child]++
	quiet := s.quiet[child]
	c.mu.Unlock()
	switch {
	case update.UsageUpdate != nil:
		c.armChildIdle(child, launch, quiet)

	case update.ToolCall != nil, update.ToolCallUpdate != nil:
		c.mu.Lock()
		s := c.childStateLocked()
		tools := s.tools[child]
		if tools == nil {
			tools = map[string]*toolState{}
			s.tools[child] = tools
		}
		var stored *toolState
		if update.ToolCall != nil {
			stored = newToolState(update.ToolCall)
			tools[stored.id] = stored
		} else {
			stored = mergeToolState(tools, update.ToolCallUpdate)
		}
		snapshot := *stored
		tool := &snapshot
		if toolTerminal(tool.status) {
			delete(tools, tool.id)
			if len(tools) == 0 {
				delete(s.tools, child)
			}
		}
		parent := s.parentOf[child]
		// A tool call ends what the child was saying; its next text is a new message.
		delete(s.said, child)
		c.mu.Unlock()
		if report, ok := c.childSessions.Report(childCallView(tool), parent); ok {
			if tool.status == acpsdk.ToolCallStatusCompleted {
				c.endChildRun(child, launch, domain.ActivityStatusCompleted, emit)
				emit(c.childHandbackEvent(launch, tool.id, report))
				return
			}
			// A report still in flight shows once it lands, as the hand-back. One
			// that failed shows as the failed call, so the reader sees why.
			if !toolTerminal(tool.status) {
				return
			}
		} else {
			c.childWorking(child, launch, true, emit)
		}
		event := c.toolEvent("", tool, toolTerminal(tool.status))
		event.ProviderItemID = c.childItemID(child, tool.id)
		event.Detail = withParentItem(event.Detail, launch, false)
		emit(event)
		// A child can start a child of its own.
		c.observeChildLaunch(tool, child)

	case update.AgentMessageChunk != nil:
		delta := contentText(update.AgentMessageChunk.Content)
		if delta == "" {
			return
		}
		c.mu.Lock()
		s := c.childStateLocked()
		said := s.said[child]
		if said == nil {
			s.messages[child]++
			key := fmt.Sprintf("subagent-message:%s:%d", child, s.messages[child])
			if _, adopted := s.adopted[child]; adopted {
				key = fmt.Sprintf("subagent-message:%s:%s:%d", child, s.attachment, s.messages[child])
			}
			said = &childSaying{id: c.providerItemID(key)}
			s.said[child] = said
		}
		said.text += delta
		text := strings.TrimSpace(said.text)
		id := said.id
		c.mu.Unlock()
		c.childWorking(child, launch, false, emit)
		// Nothing on the wire says a child's message is over, so each piece settles
		// it with the text so far: a message the child stops at stays complete.
		detail, _ := json.Marshal(map[string]any{"parentProviderItemId": launch, "nestedAgent": true})
		emit(ports.ChatEvent{
			Kind: ports.ChatEventActivityCompleted, ProviderItemID: id,
			ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
			Summary: "Subagent response", Detail: detail, Text: text,
		})
	}
}

// childWorking opens a run of child under launch when opens is set and none is
// open, and keeps an open run from reading as stale. A run's first tool call
// opens it, not what the child says: after its report a child can still say it
// is done, which starts no work.
func (c *conversation) childWorking(child, launch string, opens bool, emit func(ports.ChatEvent)) {
	c.mu.Lock()
	s := c.childStateLocked()
	run, open := s.run[child]
	if !open && opens {
		s.runs[child]++
		run = strconv.Itoa(s.runs[child])
		if _, adopted := s.adopted[child]; adopted {
			// Named under this attachment, as an adopted child's messages are.
			run = s.attachment + ":" + run
		}
		s.run[child] = run
	}
	title := s.titles[launch]
	c.mu.Unlock()
	if !open && !opens {
		return
	}
	// An open run counts as a background task, so the conversation does not
	// hibernate under the child (CanHibernate).
	c.backgroundObserved.Update(ports.ChatBackgroundTask{
		ID: childRunTaskID(child), RunID: run, Kind: "agent", Description: title, State: "running",
	}, time.Now())
	if !open {
		emit(c.childRunEvent(launch, run, domain.ActivityStatusRunning))
	}
}

// armChildIdle ends child's open run once it stays quiet after the
// usage_update that closed its model response, with none of its tool calls
// open: agy says nothing else when a child stops, as when it ends with a plain
// message, its model fails, or it made a tool call after its last report. The
// child then reads as unknown, or done if a report follows. quiet is the
// update's place among the child's updates; anything later keeps the run open.
func (c *conversation) armChildIdle(child, launch string, quiet int) {
	c.mu.Lock()
	s := c.childStateLocked()
	_, open := s.run[child]
	for _, tool := range s.tools[child] {
		if toolStatusOpen(tool.status) {
			open = false
		}
	}
	c.mu.Unlock()
	if !open {
		return
	}
	time.AfterFunc(childRunSettleGrace, func() {
		c.endChildRunWhen(child, launch, domain.ActivityStatusCompleted, c.sourceEmitter(""), func(s *childSessionState) bool {
			return !c.closed && s.quiet[child] == quiet
		})
	})
}

// endChildRun closes child's open run, if any, with status.
func (c *conversation) endChildRun(child, launch string, status domain.ActivityStatus, emit func(ports.ChatEvent)) {
	c.endChildRunWhen(child, launch, status, emit, nil)
}

// endChildRunWhen closes child's open run, if any, with status, when ends,
// called under c.mu, allows it.
func (c *conversation) endChildRunWhen(
	child, launch string, status domain.ActivityStatus, emit func(ports.ChatEvent), ends func(*childSessionState) bool,
) {
	c.mu.Lock()
	s := c.childStateLocked()
	if ends != nil && !ends(s) {
		c.mu.Unlock()
		return
	}
	run, open := s.run[child]
	delete(s.run, child)
	c.mu.Unlock()
	if !open || launch == "" {
		return
	}
	state := "completed"
	if status == domain.ActivityStatusFailed {
		state = "failed"
	}
	c.backgroundObserved.Finish(childRunTaskID(child), state, time.Now())
	emit(c.childRunEvent(launch, run, status))
}

// childRunEvent opens or ends one run of a child under its launch. It carries
// no turn: the child runs on its own clock.
func (c *conversation) childRunEvent(launch, run string, status domain.ActivityStatus) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{
		"parentProviderItemId": launch,
		"providerToolName":     childSessionRunTool,
	})
	event := ports.ChatEvent{
		Kind:           ports.ChatEventActivityCompleted,
		ProviderItemID: c.providerItemID("subagent-run:" + lengthPrefixedTuple(launch, run)),
		ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: status,
		Summary: childSessionRunTool, Detail: detail,
	}
	if status == domain.ActivityStatusRunning {
		event.Kind = ports.ChatEventActivityStarted
	}
	return event
}

func childRunTaskID(child string) string { return "subagent-session:" + child }

// childHandbackEvent is a child's report to the launch that started it. Each
// report is an item of its own, named by the report's tool call, which a replay
// of the child's history names alike: a child that reports again adds a report
// rather than overwriting its first, and the latest one stands.
func (c *conversation) childHandbackEvent(launch, call, message string) ports.ChatEvent {
	detail := map[string]any{
		"parentProviderItemId": launch,
		"providerToolName":     childSessionHandbackTool,
	}
	if message = strings.TrimSpace(message); message != "" {
		detail["input"] = map[string]any{"message": message}
	}
	encoded, _ := json.Marshal(detail)
	return ports.ChatEvent{
		Kind:           ports.ChatEventActivityCompleted,
		ProviderItemID: c.providerItemID("subagent-handback:" + lengthPrefixedTuple(launch, call)),
		ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: childSessionHandbackTool, Detail: encoded,
	}
}
