package acp

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
}

type storedLaunchState struct {
	turn    string
	result  string
	since   time.Time
	pending bool // still running: no result to read children from yet
}

// storedLaunchShown is how the chat shows a tool call that launches stored
// subagents, if it is one.
func (c *conversation) storedLaunchShown(tool *toolState) (StoredLaunch, bool) {
	if c.storedSubagents == nil {
		return StoredLaunch{}, false
	}
	return c.storedSubagents.Launch(StoredCall{Title: tool.title, RawInput: tool.rawInput, Text: toolContentText(tool.content)})
}

// decorateStoredLaunch marks a launch in its activity detail.
func (c *conversation) decorateStoredLaunch(tool *toolState, detail map[string]any) {
	launch, ok := c.storedLaunchShown(tool)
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
}

// observeStoredLaunch follows a launch from the turn that makes it, turnID as
// processUpdate read it, and reads its children once its result names them. sent
// is the content the update itself carried, nil when it sent none.
func (c *conversation) observeStoredLaunch(tool *toolState, turnID string, sent []acpsdk.ToolCallContent) {
	if _, ok := c.storedLaunchShown(tool); !ok {
		return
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
		}
	}
	follower := c.stored
	state := follower.launches[tool.id]
	if state == nil {
		if follower.reader == nil || turnID == "" || len(follower.launches) >= maxStoredLaunches {
			c.mu.Unlock()
			return
		}
		state = &storedLaunchState{turn: turnID, since: time.Now(), pending: true}
		follower.launches[tool.id] = state
	}
	if toolTerminal(tool.status) {
		// The result is what the terminal update itself says. The tool keeps an
		// earlier update's content when the terminal one sends none, and that is the
		// start text ("Delegating task: …"), not the dispatch.
		state.pending = false
		state.result = toolContentText(sent)
		if state.result == "" {
			state.result = toolOutputText(tool.rawOutput)
		}
	}
	start := !follower.polling && !state.pending
	if start {
		follower.polling = true
	}
	c.mu.Unlock()
	if start {
		go c.pollStoredSubagents(follower)
	}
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
		for id, state := range follower.launches {
			if time.Since(state.since) > storedSubagentFollowFor {
				delete(follower.launches, id)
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
			c.mu.Unlock()
			return
		}
		c.mu.Unlock()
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
	c.mu.Unlock()
	if state == nil || stored.Child == "" {
		return
	}
	launch := c.providerItemID(stored.Launch)
	scope := lengthPrefixedTuple(stored.Child)
	if end := stored.End; end != nil {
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

const (
	storedHandbackTool    = "SubagentHandback"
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
