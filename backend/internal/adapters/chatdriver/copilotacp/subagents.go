package copilotacp

import (
	"regexp"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Copilot subagents, filed the way the chat reads Claude's.
//
// `copilot --acp` (as of 1.0.117) launches a subagent with its task tool: a
// tool call with rawInput {description, prompt, agent_type, name, mode,
// model?}. mode "sync" completes with the child's final message; "background"
// completes at once with "Agent started in background with agent_id: <id>",
// and the parent reads the child back with read_agent, whose result says
// "agent_id: <id>, …, status: idle|completed|failed|cancelled". Copilot holds
// the prompt until it has.
//
// The child's own tool calls and messages arrive on the parent's session,
// tagged _meta["github.com/copilot"].agentId but not with their launch. The
// rewrite matches each agent to its launch (the launch whose result names it,
// else the oldest open launch, else the oldest launch) and tags its frames
// with _meta.claudeCode.parentToolUseId, so the chat nests them as it does
// Claude's. A background child reports when read_agent first finds it done.

const (
	copilotMetaKey = "github.com/copilot"
	// launchTool is the name the renderer lists as a launch.
	launchTool   = "Task"
	handbackTool = "SubagentHandback"
	maxLaunches  = 256
)

var (
	startedAgentID = regexp.MustCompile(`^Agent started in background with agent_id:\s*([A-Za-z0-9_-]+)`)
	readAgentState = regexp.MustCompile(`status:\s*([a-z]+)`)
	readAgentTurns = regexp.MustCompile(`total_turns:\s*(\d+)`)
	turnHeader     = regexp.MustCompile(`(?m)^\[Turn [0-9]+\]\r?$`)
)

type copilotLaunch struct {
	id         string
	agent      string
	background bool
	done       bool
}

// subagentRewriter is one conversation's matching of Copilot agents to
// launches. It is called in wire order from one goroutine.
type subagentRewriter struct {
	launches []*copilotLaunch
	byID     map[string]*copilotLaunch
	byAgent  map[string]*copilotLaunch
	// reads are read_agent calls by tool call id, naming the agent read.
	reads map[string]string
	// said is each agent's current message and its text, its report if it
	// stops there; reported names the turns already reported.
	saidID   map[string]string
	said     map[string]string
	reported map[string]map[string]bool
}

func newSubagentRewriter() acpdriver.UpdateRewriter {
	r := &subagentRewriter{
		byID: map[string]*copilotLaunch{}, byAgent: map[string]*copilotLaunch{}, reads: map[string]string{},
		saidID: map[string]string{}, said: map[string]string{}, reported: map[string]map[string]bool{},
	}
	return r.rewrite
}

func (r *subagentRewriter) rewrite(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
	switch {
	case update.ToolCall != nil:
		call := update.ToolCall
		if agent := agentOf(call.Meta); agent != "" {
			call.Meta = r.tag(call.Meta, agent)
			return []acpsdk.SessionUpdate{update}
		}
		if input, ok := call.RawInput.(map[string]any); ok {
			if isTaskInput(input) {
				r.addLaunch(string(call.ToolCallId), input["mode"] == "background")
				claude := map[string]any{"toolName": launchTool}
				if input["mode"] == "background" {
					claude["background"] = true
				}
				call.Meta = withClaude(call.Meta, claude)
			} else if agent, _ := input["agent_id"].(string); agent != "" && call.Title == "read_agent" {
				r.reads[string(call.ToolCallId)] = agent
			}
		}
	case update.ToolCallUpdate != nil:
		call := update.ToolCallUpdate
		id := string(call.ToolCallId)
		if agent := agentOf(call.Meta); agent != "" {
			call.Meta = r.tag(call.Meta, agent)
			return []acpsdk.SessionUpdate{update}
		}
		if launch := r.byID[id]; launch != nil {
			if call.Status != nil && (*call.Status == acpsdk.ToolCallStatusCompleted || *call.Status == acpsdk.ToolCallStatusFailed) {
				launch.done = true
			}
			if match := startedAgentID.FindStringSubmatch(strings.TrimSpace(updateText(call))); match != nil {
				agent := match[1]
				delete(r.byAgent, launch.agent)
				if previous := r.byAgent[agent]; previous != nil {
					previous.agent = ""
				}
				launch.agent, launch.background = agent, true
				r.byAgent[agent] = launch
				call.Meta = withClaude(call.Meta, map[string]any{"background": true})
			}
		}
		if agent, ok := r.reads[id]; ok && call.Status != nil && *call.Status == acpsdk.ToolCallStatusCompleted {
			delete(r.reads, id)
			if handback, ok := r.readBack(agent, updateText(call)); ok {
				return []acpsdk.SessionUpdate{update, handback}
			}
		}
	case update.AgentMessageChunk != nil:
		chunk := update.AgentMessageChunk
		if agent := agentOf(chunk.Meta); agent != "" {
			chunk.Meta = r.tag(chunk.Meta, agent)
			messageID := ""
			if chunk.MessageId != nil {
				messageID = *chunk.MessageId
			}
			if messageID != r.saidID[agent] {
				r.saidID[agent], r.said[agent] = messageID, ""
			}
			if chunk.Content.Text != nil {
				r.said[agent] += chunk.Content.Text.Text
			}
		}
	case update.AgentThoughtChunk != nil:
		if agent := agentOf(update.AgentThoughtChunk.Meta); agent != "" {
			update.AgentThoughtChunk.Meta = r.tag(update.AgentThoughtChunk.Meta, agent)
		}
	}
	return []acpsdk.SessionUpdate{update}
}

func (r *subagentRewriter) addLaunch(id string, background bool) {
	if r.byID[id] != nil {
		return
	}
	if len(r.launches) >= maxLaunches {
		r.forget(r.launches[0])
		r.launches = r.launches[1:]
	}
	launch := &copilotLaunch{id: id, background: background}
	r.launches = append(r.launches, launch)
	r.byID[id] = launch
}

// forget drops an evicted launch, and its child's state once that child has
// settled: a sync child when its launch completed, a background one once
// read_agent reported it. A child still working keeps its state, so its frames
// still file under the launch and its report still comes.
func (r *subagentRewriter) forget(launch *copilotLaunch) {
	delete(r.byID, launch.id)
	agent := launch.agent
	if agent == "" || r.byAgent[agent] != launch {
		return
	}
	settled := (launch.done && !launch.background) || (launch.background && len(r.reported[agent]) > 0)
	if !settled {
		return
	}
	delete(r.byAgent, agent)
	delete(r.saidID, agent)
	delete(r.said, agent)
	delete(r.reported, agent)
}

// tag files a frame of agent's under its launch.
func (r *subagentRewriter) tag(meta map[string]any, agent string) map[string]any {
	launch := r.launchOf(agent)
	if launch == nil {
		return meta
	}
	return withClaude(meta, map[string]any{"parentToolUseId": launch.id})
}

// launchOf is the launch that started agent, matched the first time it is
// seen: the oldest launch still running with no agent, else the oldest with
// none.
func (r *subagentRewriter) launchOf(agent string) *copilotLaunch {
	if launch := r.byAgent[agent]; launch != nil {
		return launch
	}
	for _, open := range []bool{true, false} {
		for _, launch := range r.launches {
			if launch.agent == "" && (!open || !launch.done) {
				launch.agent = agent
				r.byAgent[agent] = launch
				return launch
			}
		}
	}
	return nil
}

// readBack is the report of a background agent read_agent found finished,
// once per turn of the agent's.
func (r *subagentRewriter) readBack(agent, text string) (acpsdk.SessionUpdate, bool) {
	launch := r.byAgent[agent]
	if launch == nil || !launch.background {
		return acpsdk.SessionUpdate{}, false
	}
	state := ""
	if match := readAgentState.FindStringSubmatch(text); match != nil {
		state = match[1]
	}
	status := acpsdk.ToolCallStatusCompleted
	switch state {
	case "idle", "completed":
	case "failed", "cancelled":
		status = acpsdk.ToolCallStatusFailed
	default:
		return acpsdk.SessionUpdate{}, false
	}
	turns := "1"
	if match := readAgentTurns.FindStringSubmatch(text); match != nil {
		turns = match[1]
	}
	if r.reported[agent] == nil {
		r.reported[agent] = map[string]bool{}
	}
	if r.reported[agent][turns] {
		return acpsdk.SessionUpdate{}, false
	}
	r.reported[agent][turns] = true
	report := strings.TrimSpace(r.said[agent])
	if headers := turnHeader.FindAllStringIndex(text, -1); len(headers) > 0 {
		if latest := strings.TrimSpace(text[headers[len(headers)-1][1]:]); latest != "" {
			report = latest
		}
	}
	if report == "" && status != acpsdk.ToolCallStatusCompleted {
		report = "The subagent " + state + "."
	}
	input := map[string]any{}
	if report != "" {
		input["message"] = report
	}
	handback := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-handback:"+agent+":"+turns), handbackTool,
		acpsdk.WithStartKind(acpsdk.ToolKindOther), acpsdk.WithStartStatus(status), acpsdk.WithStartRawInput(input))
	handback.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launch.id, "toolName": handbackTool}}
	return handback, true
}

// isTaskInput tells Copilot's task tool by the fields only it sends together.
func isTaskInput(input map[string]any) bool {
	_, prompt := input["prompt"].(string)
	_, agentType := input["agent_type"].(string)
	_, name := input["name"].(string)
	return prompt && agentType && name
}

func agentOf(meta map[string]any) string {
	copilot, _ := meta[copilotMetaKey].(map[string]any)
	agent, _ := copilot["agentId"].(string)
	return agent
}

// withClaude merges fields into meta's claudeCode object, the annotations the
// chat reads for nesting and launches.
func withClaude(meta, fields map[string]any) map[string]any {
	out := make(map[string]any, len(meta)+1)
	for key, value := range meta {
		out[key] = value
	}
	claude := map[string]any{}
	if existing, ok := out["claudeCode"].(map[string]any); ok {
		for key, value := range existing {
			claude[key] = value
		}
	}
	for key, value := range fields {
		claude[key] = value
	}
	out["claudeCode"] = claude
	return out
}

func updateText(call *acpsdk.SessionToolCallUpdate) string {
	var b strings.Builder
	for _, content := range call.Content {
		if content.Content != nil && content.Content.Content.Text != nil {
			b.WriteString(content.Content.Content.Text.Text)
		}
	}
	if b.Len() == 0 {
		if output, ok := call.RawOutput.(map[string]any); ok {
			text, _ := output["content"].(string)
			return text
		}
	}
	return b.String()
}
