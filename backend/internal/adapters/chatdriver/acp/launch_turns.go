package acp

import (
	acpsdk "github.com/coder/acp-go-sdk"
)

// A background subagent can end after the turn that launched it. An agent
// that reports the end as a single completed tool call tagged with its launch
// (_meta.claudeCode.parentToolUseId), as Qwen's rewrite does, would otherwise
// see it filed outside any turn, apart from the launch it belongs to. The
// launches a binding marks (claudeCode.toolName "Task" or "Agent") remember
// their turn, and such a call files on it.

// maxLaunchTurns caps the launches remembered.
const maxLaunchTurns = 256

// noteLaunchTurn remembers a marked launch's turn.
func (c *conversation) noteLaunchTurn(tool *toolState, turnID string) {
	if turnID == "" {
		return
	}
	claude := nestedMap(tool.meta, "claudeCode")
	if name, _ := claude["toolName"].(string); name != "Task" && name != "Agent" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.launchTurns == nil {
		c.launchTurns = map[string]string{}
	}
	if _, ok := c.launchTurns[tool.id]; !ok && len(c.launchTurns) >= maxLaunchTurns {
		c.launchTurns = map[string]string{}
	}
	c.launchTurns[tool.id] = turnID
}

// fileOnLaunchTurn files a completed tool call that names an earlier turn's
// launch on that turn, when no turn runs, and reports whether it did.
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
	c.mu.Unlock()
	if active != "" || turnID == "" || (sessionID != "" && string(params.SessionId) != sessionID) {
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
