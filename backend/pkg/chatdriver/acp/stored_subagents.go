package acp

import (
	"context"
	"encoding/json"
	"io"
	"sort"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Subagents an agent runs after the turn that launched them, recording their
// work only in its own store.
//
// Hermes sends a subagent over ACP as one tool call that completes at once
// with the ids of the children it dispatched, then ends the turn while they
// work. Nothing else of theirs crosses ACP: Hermes records their steps in its
// own store, and delivers their result to the parent later, as a turn of its
// own. A binding that can read the store (StoredSubagents) reports what each
// launch's children did; this file follows every launch until its children
// have ended, whether or not its turn still runs, and files their steps,
// messages and reports under the launch, on the turn that launched it.
//
// The chat reads one launch as one subagent. A call that starts one child is
// that child's launch. A call that starts several (a batch) stays the tool
// call it is, and each child it dispatched gets a launch of its own on the
// same turn, titled by its task. Each child's run is a SubagentRun row under
// its launch, open from the dispatch to the child's end: it is how the chat
// reads the child as working while none of its steps runs, and it counts as a
// background task, so the conversation does not hibernate under the child.
// The run carries no turn: the delegation's turn settles right after the
// dispatch, and settling it would end a row on it. A controller that starts,
// or one that goes away, fails a run still open (FailDetachedSubagentActivities).

// StoredSubagents is a binding's knowledge of subagents its agent records only
// in its own store. Launch and Open are required.
type StoredSubagents struct {
	// Launch reports whether a tool call starts subagents, and how it shows.
	Launch func(StoredCall) (StoredLaunch, bool)
	// Open returns a reader of the subagents session launches, for the
	// conversation's launch.
	Open func(cfg LaunchConfig, session string) StoredSubagentReader
}

// StoredCall is what a binding reads of a tool call to tell a launch.
type StoredCall struct {
	Title    string
	RawInput any
	// Text is the call's text content, its result once it has one.
	Text string
}

// StoredLaunch is how a launch shows: the tool name the chat lists as a
// launch, a short title and the task. Every stored launch is background: it
// completes when its children start.
type StoredLaunch struct {
	ToolName, Title, Prompt string
	// Batch marks a call that starts several children. Tasks are their tasks
	// in order, as far as the call says them; each child shows as a launch of
	// its own, titled by its task.
	Batch bool
	Tasks []string
	// Children are the ids of the children a call's result dispatched, in
	// task order, once its text is that result.
	Children []string
}

// FollowedLaunch is a launch whose children are still followed: its tool call
// id and its result text.
type FollowedLaunch struct {
	ID, Result string
}

// StoredSubagentReader reads what an agent recorded of its subagents. It is
// called from one goroutine at a time. A reader that also implements io.Closer
// is closed whenever no launch is left to follow, and opens again on its next
// Read.
type StoredSubagentReader interface {
	// Read returns, in order, what the launches' children did since the last
	// Read, and the launches whose children have all ended. Each update names
	// its launch and child; tool call ids need only be unique within a child.
	Read(ctx context.Context, launches []FollowedLaunch) (updates []StoredUpdate, done []string)
}

// StoredUpdate is one thing a child did. Exactly one of Update and End is set.
// Update is a tool_call, a tool_call_update, or an agent_message_chunk whose
// messageId names the message and whose text is all of it so far.
type StoredUpdate struct {
	Launch, Child string
	Update        *acpsdk.SessionUpdate
	End           *StoredEnd
}

// StoredEnd is how one run of a child ended. Run names it stably across reads.
type StoredEnd struct {
	Run    string
	Status domain.ActivityStatus
	Report string
}

var (
	storedSubagentPollEvery = time.Second
	// storedSubagentFollowFor bounds how long one launch is followed.
	storedSubagentFollowFor = 6 * time.Hour
)

const maxStoredLaunches = 64

// storedFollower follows the conversation's launches, created on the first.
// Its fields are guarded by conversation.mu except where noted.
type storedFollower struct {
	reader StoredSubagentReader
	// launches are the launches followed, by tool call id.
	launches map[string]*storedLaunchState
	polling  bool
	// tools are each child's open tool calls; touched only by the poll.
	tools map[string]map[string]*toolState
	// runs are the children's open runs, by launch and child; ran names every
	// run opened, so a launch seen again never opens one the store already
	// reported the end of.
	runs map[string]*storedRun
	ran  map[string]bool
}

type storedLaunchState struct {
	turn    string
	result  string
	since   time.Time
	pending bool // still running: no result to read children from yet
	// batch says each child shows as a launch of its own, titled by its task
	// in tasks, or by the call's title when the call did not say it.
	batch    bool
	toolName string
	title    string
	tasks    []string
	// prompt is the task the start text gave, kept once a result replaces it.
	prompt string
}

// storedRun is one child's run in progress: the call that dispatched the
// child, its row's item, and the launch it runs under.
type storedRun struct {
	call, child         string
	item, launch, title string
}

// storedLaunchShown is how the chat shows a tool call that launches stored
// subagents, if it is one.
func (c *conversation) storedLaunchShown(tool *toolState) (StoredLaunch, bool) {
	if c.storedSubagents == nil {
		return StoredLaunch{}, false
	}
	return c.storedSubagents.Launch(StoredCall{Title: tool.title, RawInput: tool.rawInput, Text: toolContentText(tool.content)})
}

// decorateStoredLaunch marks a launch in its activity detail. A batch stays
// the tool call it is: each of its children has a launch of its own.
func (c *conversation) decorateStoredLaunch(tool *toolState, detail map[string]any) {
	launch, ok := c.storedLaunchShown(tool)
	if !ok || launch.Batch {
		return
	}
	if launch.Prompt == "" {
		// The dispatch replaced the start text: keep the task it gave.
		c.mu.Lock()
		if c.stored != nil && c.stored.launches[tool.id] != nil {
			launch.Prompt = c.stored.launches[tool.id].prompt
		}
		c.mu.Unlock()
	}
	detail["providerToolName"] = launch.ToolName
	detail["background"] = true
	input := map[string]any{"prompt": launch.Prompt}
	if launch.Title != "" {
		input["description"] = launch.Title
	}
	detail["input"] = cappedPayload(input)
}

// observeStoredLaunch follows a launch from the turn that makes it, turnID as
// processUpdate read it, and reads its children once its result names them. sent
// is the content the update itself carried, nil when it sent none.
func (c *conversation) observeStoredLaunch(tool *toolState, turnID string, sent []acpsdk.ToolCallContent) {
	shown, ok := c.storedLaunchShown(tool)
	if !ok {
		return
	}
	terminal := toolTerminal(tool.status)
	var result string
	var dispatched StoredLaunch
	if terminal {
		// The result is what the terminal update itself says. The tool keeps an
		// earlier update's content when the terminal one sends none, and that is the
		// start text ("Delegating task: …"), not the dispatch.
		result = toolContentText(sent)
		if result == "" {
			result = toolOutputText(tool.rawOutput)
		}
		dispatched, _ = c.storedSubagents.Launch(StoredCall{Title: tool.title, RawInput: tool.rawInput, Text: result})
	}
	c.mu.Lock()
	if c.sessionID == "" {
		c.mu.Unlock()
		return
	}
	if c.stored == nil {
		c.stored = &storedFollower{
			reader:   c.storedSubagents.Open(c.storedLaunch, c.sessionID),
			launches: map[string]*storedLaunchState{},
			tools:    map[string]map[string]*toolState{},
			runs:     map[string]*storedRun{},
			ran:      map[string]bool{},
		}
	}
	follower := c.stored
	state := follower.launches[tool.id]
	if state == nil {
		if follower.reader == nil || turnID == "" || len(follower.launches) >= maxStoredLaunches {
			c.mu.Unlock()
			return
		}
		state = &storedLaunchState{turn: turnID, since: time.Now(), pending: true, toolName: shown.ToolName, title: shown.Title}
		follower.launches[tool.id] = state
	}
	state.batch = state.batch || shown.Batch
	if len(state.tasks) == 0 {
		state.tasks = shown.Tasks
	}
	if state.prompt == "" {
		state.prompt = shown.Prompt
	}
	if !terminal || (result == "" && state.result != "") {
		// An update with no result of its own keeps the dispatch already read.
		c.mu.Unlock()
		return
	}
	// The launch stays pending, unread by the poll, until its runs are open.
	state.pending = true
	state.result = result
	state.batch = state.batch || dispatched.Batch
	opened := c.openStoredRunsLocked(follower, tool.id, state, dispatched.Children)
	turn, batch, toolName := state.turn, state.batch, state.toolName
	c.mu.Unlock()
	// The runs open before the poll reads the result (it skips a pending
	// launch), so a child's end never comes before its start.
	for _, run := range opened {
		// The run counts as a background task until the child ends.
		c.backgroundObserved.Update(storedChildTask(run.child, run, "running"), time.Now())
		if batch {
			c.emit(c.storedChildLaunchEvent(turn, run, toolName))
		}
		c.emit(c.storedRunEvent(run, domain.ActivityStatusRunning))
	}
	c.mu.Lock()
	state.pending = false
	start := !follower.polling
	if start {
		follower.polling = true
	}
	c.mu.Unlock()
	if start {
		go c.pollStoredSubagents(follower)
	}
}

// openStoredRunsLocked opens a run for each child a launch dispatched that has
// none yet.
func (c *conversation) openStoredRunsLocked(follower *storedFollower, launch string, state *storedLaunchState, children []string) []*storedRun {
	var opened []*storedRun
	for index, child := range children {
		key := lengthPrefixedTuple(launch, child)
		if child == "" || follower.ran[key] {
			continue
		}
		follower.ran[key] = true
		run := &storedRun{
			call: launch, child: child,
			item:   c.providerItemID("subagent-run:" + key),
			launch: c.storedChildLaunch(launch, child, state.batch),
			title:  state.title,
		}
		if state.batch && index < len(state.tasks) && state.tasks[index] != "" {
			run.title = state.tasks[index]
		}
		follower.runs[key] = run
		opened = append(opened, run)
	}
	return opened
}

// storedChildLaunch is the item a child's work files under: the call that
// launched it, or for a batch, the child's own launch.
func (c *conversation) storedChildLaunch(launch, child string, batch bool) string {
	if batch {
		return c.providerItemID("subagent-launch:" + lengthPrefixedTuple(launch, child))
	}
	return c.providerItemID(launch)
}

// storedChildLaunchEvent is a batch child's own launch, on the batch's turn.
func (c *conversation) storedChildLaunchEvent(turn string, run *storedRun, toolName string) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{
		"providerToolName": toolName,
		"background":       true,
		"input":            cappedPayload(map[string]any{"description": run.title, "prompt": run.title}),
	})
	return ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turn, ProviderItemID: run.launch,
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: run.title, Detail: detail,
	}
}

// storedRunEvent opens or ends a child's run under its launch. It carries no
// turn: the child runs on its own clock, past the turn that launched it.
func (c *conversation) storedRunEvent(run *storedRun, status domain.ActivityStatus) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{"parentProviderItemId": run.launch, "providerToolName": storedRunTool})
	event := ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderItemID: run.item,
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: status,
		Summary: storedRunTool, Detail: detail,
	}
	if status == domain.ActivityStatusRunning {
		event.Kind = ports.ChatEventActivityStarted
	}
	return event
}

// storedChildTask is a child's run as a background task, which keeps the
// conversation from hibernating while it runs (CanHibernate).
func storedChildTask(child string, run *storedRun, state string) ports.ChatBackgroundTask {
	return ports.ChatBackgroundTask{ID: "stored-subagent:" + child, RunID: run.item, Kind: "agent", Description: run.title, State: state}
}

// endStoredRun closes a child's open run, if it has one, as status.
func (c *conversation) endStoredRun(follower *storedFollower, launch, child string, status domain.ActivityStatus) {
	key := lengthPrefixedTuple(launch, child)
	c.mu.Lock()
	run := follower.runs[key]
	delete(follower.runs, key)
	c.mu.Unlock()
	if run != nil {
		c.closeStoredRun(run, status)
	}
}

func (c *conversation) closeStoredRun(run *storedRun, status domain.ActivityStatus) {
	state := "completed"
	switch status {
	case domain.ActivityStatusFailed:
		state = "failed"
	case domain.ActivityStatusCancelled:
		state = "stopped"
	}
	c.backgroundObserved.Finish(storedChildTask(run.child, run, state).ID, state, time.Now())
	c.emit(c.storedRunEvent(run, status))
}

// pollStoredSubagents reads the store until every followed launch is done.
func (c *conversation) pollStoredSubagents(follower *storedFollower) {
	ticker := time.NewTicker(storedSubagentPollEvery)
	defer ticker.Stop()
	// The reader holds what it opened only while there is something to read.
	// It is closed before polling is cleared, so a poll that starts next never
	// reads while it closes.
	closeReader := func() {
		if closer, ok := follower.reader.(io.Closer); ok {
			_ = closer.Close()
		}
	}
	for {
		c.mu.Lock()
		var launches []FollowedLaunch
		// read is each launch's result as Read sees it: a launch it reports done
		// stays followed if its result changed meanwhile.
		read := map[string]string{}
		type expiredRun struct {
			run   *storedRun
			turn  string
			tools map[string]*toolState
		}
		var expired []expiredRun
		for id, state := range follower.launches {
			if time.Since(state.since) > storedSubagentFollowFor {
				// No end will come for a child still running: its run fails.
				delete(follower.launches, id)
				for key, run := range follower.runs {
					if run.call == id {
						delete(follower.runs, key)
						// Its tool calls left open will not end either: they fail with it.
						scope := lengthPrefixedTuple(run.child)
						expired = append(expired, expiredRun{run, state.turn, follower.tools[scope]})
						delete(follower.tools, scope)
					}
				}
				continue
			}
			if !state.pending {
				launches = append(launches, FollowedLaunch{ID: id, Result: state.result})
				read[id] = state.result
			}
		}
		if len(launches) == 0 {
			closeReader()
			follower.polling = false
		}
		c.mu.Unlock()
		for _, each := range expired {
			c.endStoredTools(each.turn, each.run.launch, each.run.child, each.tools, domain.ActivityStatusFailed)
			c.closeStoredRun(each.run, domain.ActivityStatusFailed)
		}
		if len(launches) == 0 {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		updates, done := follower.reader.Read(ctx, launches)
		cancel()
		for _, update := range updates {
			c.fileStoredUpdate(follower, update)
		}
		c.mu.Lock()
		for _, id := range done {
			if state := follower.launches[id]; state != nil && !state.pending && state.result == read[id] {
				delete(follower.launches, id)
			}
		}
		c.mu.Unlock()
		select {
		case <-c.closing:
			closeReader()
			return
		case <-ticker.C:
		}
	}
}

// fileStoredUpdate files one child update under its launch, on the launch's
// turn. Each names its child (childId): one launch can start several.
func (c *conversation) fileStoredUpdate(follower *storedFollower, stored StoredUpdate) {
	c.mu.Lock()
	state := follower.launches[stored.Launch]
	var batch bool
	var run *storedRun
	if state != nil {
		batch = state.batch
		run = follower.runs[lengthPrefixedTuple(stored.Launch, stored.Child)]
	}
	c.mu.Unlock()
	if state == nil || stored.Child == "" {
		return
	}
	launch := c.storedChildLaunch(stored.Launch, stored.Child, batch)
	scope := lengthPrefixedTuple(stored.Child)
	if end := stored.End; end != nil {
		// A step still open when the child ends ends with it, as its run does.
		c.endStoredTools(state.turn, launch, stored.Child, follower.tools[scope], end.Status)
		c.endStoredRun(follower, stored.Launch, stored.Child, end.Status)
		detail := map[string]any{"parentProviderItemId": launch, "childId": stored.Child, "providerToolName": storedHandbackTool}
		if report := strings.TrimSpace(end.Report); report != "" {
			detail["input"] = map[string]any{"message": report}
		}
		encoded, _ := json.Marshal(detail)
		c.emit(ports.ChatEvent{
			Kind: ports.ChatEventActivityCompleted, ProviderTurnID: state.turn,
			ProviderItemID: c.providerItemID("subagent-handback:" + lengthPrefixedTuple(stored.Child, end.Run)),
			ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: end.Status,
			Summary: storedHandbackTool, Detail: encoded,
		})
		delete(follower.tools, scope)
		return
	}
	update := stored.Update
	if update == nil {
		return
	}
	if run != nil {
		// Each thing the child does keeps its run from reading as stale.
		c.backgroundObserved.Update(storedChildTask(stored.Child, run, "running"), time.Now())
	}
	switch {
	case update.ToolCall != nil, update.ToolCallUpdate != nil:
		tools := follower.tools[scope]
		if tools == nil {
			tools = map[string]*toolState{}
			follower.tools[scope] = tools
		}
		var tool *toolState
		if update.ToolCall != nil {
			call := update.ToolCall
			tool = &toolState{id: string(call.ToolCallId), title: call.Title, kind: call.Kind, status: call.Status,
				content: call.Content, rawInput: call.RawInput, rawOutput: call.RawOutput, meta: cloneMeta(call.Meta)}
			tools[tool.id] = tool
		} else {
			id := string(update.ToolCallUpdate.ToolCallId)
			if tool = tools[id]; tool == nil {
				tool = &toolState{id: id}
				tools[id] = tool
			}
			mergeStoredToolUpdate(tool, update.ToolCallUpdate)
		}
		terminal := toolTerminal(tool.status)
		if terminal {
			delete(tools, tool.id)
		}
		event := c.toolEvent(state.turn, tool, terminal)
		event.ProviderItemID = c.providerItemID("subagent-tool:" + lengthPrefixedTuple(stored.Child, tool.id))
		event.Detail = withStoredParent(event.Detail, launch, stored.Child)
		c.emit(event)
	case update.AgentMessageChunk != nil:
		chunk := update.AgentMessageChunk
		text := strings.TrimSpace(contentText(chunk.Content))
		if chunk.MessageId == nil || text == "" {
			return
		}
		detail, _ := json.Marshal(map[string]any{"parentProviderItemId": launch, "childId": stored.Child, "nestedAgent": true})
		c.emit(ports.ChatEvent{
			Kind: ports.ChatEventActivityCompleted, ProviderTurnID: state.turn,
			ProviderItemID: c.providerItemID("subagent-message:" + lengthPrefixedTuple(stored.Child, *chunk.MessageId)),
			ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
			Summary: storedResponseSummary, Detail: detail, Text: text,
		})
	}
}

// endStoredTools ends a child's tool calls still open when the child ended,
// or when it stopped being followed, as status.
func (c *conversation) endStoredTools(turn, launch, child string, tools map[string]*toolState, status domain.ActivityStatus) {
	ids := make([]string, 0, len(tools))
	for id := range tools {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		event := c.toolEvent(turn, tools[id], true)
		event.ActivityStatus = status
		event.ProviderItemID = c.providerItemID("subagent-tool:" + lengthPrefixedTuple(child, id))
		event.Detail = withStoredParent(event.Detail, launch, child)
		c.emit(event)
	}
}

const (
	storedHandbackTool    = "SubagentHandback"
	storedRunTool         = "SubagentRun"
	storedResponseSummary = "Subagent response"
)

func mergeStoredToolUpdate(tool *toolState, update *acpsdk.SessionToolCallUpdate) {
	if update.Title != nil {
		tool.title = *update.Title
	}
	if update.Kind != nil {
		tool.kind = *update.Kind
	}
	if update.Status != nil {
		tool.status = *update.Status
	}
	if update.Content != nil {
		tool.content = update.Content
	}
	if update.RawInput != nil {
		tool.rawInput = update.RawInput
	}
	if update.RawOutput != nil {
		tool.rawOutput = update.RawOutput
	}
	if update.Meta != nil {
		if tool.meta == nil {
			tool.meta = map[string]any{}
		}
		for key, value := range update.Meta {
			tool.meta[key] = value
		}
	}
}

func withStoredParent(raw json.RawMessage, parent, child string) json.RawMessage {
	detail := map[string]any{}
	if len(raw) > 0 && json.Unmarshal(raw, &detail) != nil {
		return raw
	}
	detail["parentProviderItemId"] = parent
	detail["childId"] = child
	if encoded, err := json.Marshal(detail); err == nil {
		return encoded
	}
	return raw
}

// toolContentText joins a tool call's text content.
func toolContentText(content []acpsdk.ToolCallContent) string {
	var b strings.Builder
	for _, block := range content {
		if block.Content != nil && block.Content.Content.Text != nil {
			b.WriteString(block.Content.Content.Text.Text)
		}
	}
	return b.String()
}
