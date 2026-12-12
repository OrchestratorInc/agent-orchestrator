package acp

import (
	"encoding/json"
	"fmt"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A background subagent can end after the turn that launched it. An agent
// that reports the end as a single completed tool call tagged with its launch
// (_meta.claudeCode.parentToolUseId), as Qwen's rewrite does, would otherwise
// see it filed outside any turn, apart from the launch it belongs to. The
// background launches a binding marks (claudeCode.toolName "Task" or "Agent"
// with claudeCode.background) remember their turn until their report, and the
// report files on it.
//
// While another turn runs, the report takes the ordinary path and files on
// that turn: emitting into a settled turn while another streams would split
// the active turn's events. The chat still nests it under its launch, since a
// launch gathers its steps across the whole conversation (subagent-team.ts).

// maxLaunchTurns caps the launches awaiting a report that are remembered.
const maxLaunchTurns = 256

// launchRunTool marks one run of a background child under its launch, from the
// launch's completion to the child's end, as a binding's rewrite reports it
// (Qwen's). The renderer reads an open run as the child working while no step
// of it runs (subagent-team.ts).
const launchRunTool = "SubagentRun"

// noteLaunchTurn remembers a marked background launch's first turn.
func (c *conversation) noteLaunchTurn(tool *toolState, turnID string) {
	if turnID == "" {
		return
	}
	claude := nestedMap(tool.meta, "claudeCode")
	if name, _ := claude["toolName"].(string); name != "Task" && name != "Agent" {
		return
	}
	// A foreground launch reports through its own completion, on its turn.
	if background, _ := claude["background"].(bool); !background {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.launchTurns == nil {
		c.launchTurns = map[string]string{}
	}
	if _, ok := c.launchTurns[tool.id]; ok {
		return
	}
	// Each entry awaits its report, which removes it; none is dropped for a new
	// one. Past the cap a launch's report takes the ordinary path.
	if len(c.launchTurns) >= maxLaunchTurns {
		return
	}
	c.launchTurns[tool.id] = turnID
}

// fileOnLaunchTurn files a completed tool call that names an earlier turn's
// launch on that turn, when no turn runs, and reports whether it did. The
// launch's report (SubagentHandback) ends its wait either way.
func (c *conversation) fileOnLaunchTurn(params acpsdk.SessionNotification) bool {
	call := params.Update.ToolCall
	if call == nil || !toolTerminal(call.Status) || c.historyReplayActive() {
		return false
	}
	parent := parentToolUseID(call.Meta)
	if parent == "" {
		return false
	}
	c.mu.Lock()
	sessionID, active, turnID := c.sessionID, c.activeTurn, c.launchTurns[parent]
	// Another session's report is not this launch's: it leaves the launch
	// waiting for its own.
	if sessionID != "" && string(params.SessionId) != sessionID {
		c.mu.Unlock()
		return false
	}
	if name, _ := nestedMap(call.Meta, "claudeCode")["toolName"].(string); name == "SubagentHandback" {
		delete(c.launchTurns, parent)
	}
	c.mu.Unlock()
	if active != "" || turnID == "" {
		return false
	}
	tool := &toolState{
		id: string(call.ToolCallId), title: call.Title, kind: call.Kind, status: call.Status,
		locations: call.Locations, content: call.Content, rawInput: call.RawInput, rawOutput: call.RawOutput,
		meta: cloneMeta(call.Meta),
	}
	c.emit(c.toolEvent(turnID, tool, true))
	return true
}

// fileSubagentRun files a run a binding's rewrite reports for a background
// child (claudeCode.toolName SubagentRun, under its launch), and reports
// whether the update was one. A run carries no turn and is never an open tool:
// the child runs on its own clock, and the parent's turn settling must not end
// it. An open run counts as a background task, so the conversation does not
// hibernate under the child (CanHibernate).
//
// A replay of history files none: a child it shows running is not running now,
// and a controller that starts fails a run left open
// (FailDetachedSubagentActivities).
func (c *conversation) fileSubagentRun(params acpsdk.SessionNotification, eventIndex *int) bool {
	call := params.Update.ToolCall
	if call == nil {
		return false
	}
	if name, _ := nestedMap(call.Meta, "claudeCode")["toolName"].(string); name != launchRunTool {
		return false
	}
	launch := parentToolUseID(call.Meta)
	if launch == "" || c.historyReplayActive() {
		return true
	}
	c.mu.Lock()
	sessionID := c.sessionID
	c.mu.Unlock()
	if sessionID != "" && string(params.SessionId) != sessionID {
		// Another session's child is not this conversation's to show or to keep
		// awake for.
		c.log.Warn("ignoring a subagent run for an unexpected session", "session", params.SessionId)
		return true
	}
	id := string(call.ToolCallId)
	now := time.Now()
	event := ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderItemID: c.providerItemID(id),
		ActivityKind: domain.ActivityKindMCPTool, Summary: launchRunTool,
	}
	event.Detail, _ = json.Marshal(map[string]any{
		"parentProviderItemId": c.providerItemID(launch),
		"providerToolName":     launchRunTool,
	})
	switch call.Status {
	case acpsdk.ToolCallStatusCompleted:
		event.ActivityStatus = domain.ActivityStatusCompleted
		c.backgroundObserved.Finish(id, "completed", now)
	case acpsdk.ToolCallStatusFailed:
		event.ActivityStatus = domain.ActivityStatusFailed
		c.backgroundObserved.Finish(id, "failed", now)
	default:
		event.Kind, event.ActivityStatus = ports.ChatEventActivityStarted, domain.ActivityStatusRunning
		c.backgroundObserved.Update(ports.ChatBackgroundTask{
			ID: id, RunID: id, Kind: "agent", Description: call.Title, State: "running", StartedAt: &now,
		}, now)
	}
	if sourceID := stableACPEventID(params.Meta); sourceID != "" {
		if eventIndex == nil {
			eventIndex = new(int)
		}
		event.ProviderEventID = fmt.Sprintf("%s:%d", sourceID, *eventIndex)
		*eventIndex++
	}
	c.emit(event)
	return true
}
