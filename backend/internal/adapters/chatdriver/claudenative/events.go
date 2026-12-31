package claudenative

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

type block struct {
	Type, ID, Name, Text, Thinking string
	Input                          object
	Content                        json.RawMessage
	ToolID                         string `json:"tool_use_id"`
	Failed                         bool   `json:"is_error"`
}
type usage struct {
	Input   int64 `json:"input_tokens"`
	Output  int64 `json:"output_tokens"`
	Read    int64 `json:"cache_read_input_tokens"`
	Created int64 `json:"cache_creation_input_tokens"`
}
type frame struct {
	replayed                                                      bool
	Type, Subtype, UUID, State, Status, Suggestion, Result, Error string
	PermissionMode                                                string `json:"permissionMode"`
	RequestID                                                     string `json:"request_id"`
	Detail                                                        json.RawMessage
	Request                                                       request
	Response                                                      reply
	Parent                                                        string `json:"parent_tool_use_id"`
	SessionID                                                     string `json:"session_id"`
	Message                                                       struct {
		ID      string
		Model   string
		Content json.RawMessage
		Usage   usage
	}
	Event struct {
		Type    string
		Index   int
		Message struct{ ID string }
		Delta   block
	}
	ToolResult json.RawMessage `json:"tool_use_result"`
	IsError    bool            `json:"is_error"`
	Errors     []string
	Terminal   string   `json:"terminal_reason"`
	User       string   `json:"user_message_uuid"`
	Users      []string `json:"user_message_uuids"`
	Queued     int      `json:"queued_turn_count"`
	Usage      usage
	Cost       *float64 `json:"total_cost_usd"`
	ModelUsage map[string]struct{ ContextWindow int64 }
	Rate       struct {
		Windows map[string]struct {
			Utilization float64
			ResetsAt    int64
		} `json:"unifiedWindows"`
	} `json:"rate_limit_info"`
	Patch                                           struct{ Status string }
	Tasks                                           []task
	RunID                                           string                 `json:"run_id"`
	TaskID                                          string                 `json:"task_id"`
	TaskType                                        string                 `json:"task_type"`
	Description                                     string                 `json:"description"`
	Ambient                                         bool                   `json:"ambient"`
	SkipTranscript                                  bool                   `json:"skip_transcript"`
	OutputFile                                      string                 `json:"output_file"`
	MCPServers                                      []acp.ClaudeToolServer `json:"mcp_servers"`
	IsMeta, IsCompactSummary, IsSidechain, IsReplay bool
}

type stream struct {
	id               string
	index            int
	tools            map[string]block
	plan             map[string]domain.ConversationPlanStep
	order            []string
	context          int64
	diffs            []ports.ChatDiffFile
	subagentMsg      map[string]string
	subagentStreamed map[string]bool
	servedModel      string
}

func (c *conversation) handle(m frame) {
	if m.Type == "system" && m.Subtype == "init" {
		if m.PermissionMode == "acceptEdits" {
			c.mu.Lock()
			wasAuto := c.info.Mode == "auto"
			c.mu.Unlock()
			if wasAuto && c.proc != nil && c.proc.Stdin != nil {
				go func() {
					if err := c.set(context.Background(), "mode", "default"); err == nil {
						c.mu.Lock()
						c.autoModeRefusal = formatAutoModeRefusal(nil, "acceptEdits")
						c.mu.Unlock()
						c.emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
					}
				}()
			}
		}
		if m.MCPServers != nil {
			c.reportServers(m.MCPServers)
			if len(m.MCPServers) > 0 {
				go c.refreshServers(context.Background(), "")
			}
		}
		return
	}
	c.mu.Lock()
	turn, session := c.turn, c.info.ID
	if m.Type == "user" && m.IsReplay && m.Parent == "" {
		if ch := c.steers[m.UUID]; ch != nil {
			delete(c.steers, m.UUID)
			c.latestSteer = m.UUID
			if c.turnUUIDs == nil {
				c.turnUUIDs = make(map[string]bool)
			}
			c.turnUUIDs[m.UUID] = true
			ch <- true
		}
	}
	if c.inCycle && m.Parent == "" && m.Type == "user" && m.UUID == turn && turn != "" {
		c.inCycle = false
		c.stream = stream{plan: c.stream.plan, order: c.stream.order}
	}
	eventTurn := turn
	if c.inCycle {
		eventTurn = ""
	}
	var events []ports.ChatEvent
	if c.accepted != nil && !c.inCycle && m.Parent == "" && (m.Type == "user" && m.UUID == turn || m.Type == "stream_event" || m.Type == "control_request" && m.Request.AgentID == "" || m.Type == "system" && m.Subtype == "session_state_changed" && m.State != "" && m.State != "idle") {
		close(c.accepted)
		c.accepted = nil
		if c.compact == nil {
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventTurnStarted})
		}
	}
	var changed func()
	var answer object
	var rejected bool
	var refreshMCP bool
	switch m.Type {
	case "control_request":
		if m.Parent != "" || m.Request.AgentID != "" {
			eventTurn = ""
		}
		var perms []ports.ChatEvent
		perms, answer = c.permission(m)
		events = append(events, perms...)
	case "control_cancel_request", "ao_resolved":
		if req, ok := c.requests[m.RequestID]; ok {
			delete(c.requests, m.RequestID)
			eventTurn = req.turn
			kind := ports.ChatEventApprovalResolved
			if req.Tool == "AskUserQuestion" {
				kind = ports.ChatEventInputResolved
			}
			events = append(events, ports.ChatEvent{Kind: kind, RequestID: m.RequestID, Detail: m.Detail})
		}
	case "prompt_suggestion":
		if text := strings.TrimSpace(m.Suggestion); c.cfg.PromptSuggestions && text != "" {
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventPromptSuggestion, Text: text})
		}
	case "system":
		switch m.Subtype {
		case "session_state_changed":
			c.busy = m.State != "idle"
			switch m.State {
			case "running":
				if turn == "" {
					c.inCycle = true
				}
				events = append(events, ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusActive}})
			case "idle":
				c.inCycle = false
				events = append(events, ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusIdle}})
			}
		case "status":
			c.compacting = m.Status == "compacting"
		case "compact_boundary":
			c.compacting = false
			if c.compact == nil {
				events = append(events, ports.ChatEvent{Kind: ports.ChatEventCompacted, ProviderItemID: m.UUID})
			}
		case "api_retry":
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderItemID: m.UUID, ActivityKind: domain.ActivityKindSystem, Summary: "Claude Code is retrying the request. " + m.Error})
		case "background_tasks_changed", "task_started", "task_notification", "task_updated":
			c.updateTasks(m)
			changed = c.changed
		}
	case "rate_limit_event":
		limits := ports.ChatRateLimits{PrimaryUsedPercent: -1, SecondaryUsedPercent: -1}
		for k, w := range m.Rate.Windows {
			remaining := max(0, w.ResetsAt-time.Now().Unix())
			switch k {
			case "five_hour":
				limits.PrimaryUsedPercent = w.Utilization * 100
				limits.PrimaryResetsInSeconds = remaining
			case "seven_day":
				limits.SecondaryUsedPercent = w.Utilization * 100
				limits.SecondaryResetsInSeconds = remaining
			}
		}
		if len(m.Rate.Windows) > 0 {
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: &limits})
		}
	case "result":
		if m.Parent == "" {
			hasPrompts := m.User != "" || len(m.Users) > 0
			cycleNoID := c.inCycle && !hasPrompts
			if turn != "" && !cycleNoID && m.matchesTurn(turn, c.latestSteer, c.turnUUIDs) {
				c.inCycle = false
				eventTurn = turn
				events, rejected = c.finish(m)
				refreshMCP = !m.replayed && c.info.Models != nil && c.proc != nil && c.proc.Stdin != nil
				c.clearTurn()
			} else if turn == "" || c.inCycle {
				c.inCycle = false
				eventTurn = ""
				events = append(events, c.finishCycle(m)...)
			}
		}
	case "stream_event", "assistant", "user":
		if m.Type == "user" && c.observeTaskLaunch(m) {
			changed = c.changed
		}
		if turn == "" && (m.Type == "stream_event" || m.Type == "assistant") {
			c.inCycle = true
		}
		events = append(events, c.stream.consume(m, c.cfg.WorkspacePath)...)
	}
	c.mu.Unlock()
	if changed != nil {
		changed()
	}
	if refreshMCP {
		c.postTurnMCP.Do(func() { go c.refreshServers(context.Background(), "") })
	}
	if rejected && c.driver.rejected != nil {
		c.driver.rejected()
	}
	if answer != nil {
		if err := c.answer(m.RequestID, answer, nil); err != nil {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: err})
		}
	}
	for i, e := range events {
		e.ProviderTurnID = eventTurn
		e.ProviderItemID = acp.ProviderItemID(c.cfg.ProviderScopeID, e.ProviderItemID)
		if e.ProviderEventID == "" {
			key := m.UUID
			if key == "" && m.RequestID != "" {
				key = m.Type + ":" + m.RequestID
			}
			if key != "" {
				e.ProviderEventID = fmt.Sprintf("claude:%s:%s:%d", session, key, i)
			}
		}
		c.emit(e)
	}
}

func (m frame) matchesTurn(turn, latest string, turnUUIDs map[string]bool) bool {
	if latest == "" {
		latest = turn
	}
	aborted := m.Terminal == "aborted_streaming" || m.Terminal == "aborted_tools" || m.Terminal == "interrupted"
	hasPrompts := m.User != "" || len(m.Users) > 0
	if hasPrompts {
		if aborted {
			if m.User == turn || m.User == latest || turnUUIDs[m.User] {
				return true
			}
			return slices.ContainsFunc(m.Users, func(u string) bool { return u == turn || u == latest || turnUUIDs[u] })
		}
		if m.Queued > 0 {
			return false
		}
		return m.User == latest || slices.Contains(m.Users, latest)
	}
	return aborted || m.Queued == 0
}

func (c *conversation) finishCycle(m frame) []ports.ChatEvent {
	c.compacting = false
	u := m.Usage
	cached := u.Read + u.Created
	stats := &ports.ChatUsage{InputTokens: u.Input, CachedTokens: cached, OutputTokens: u.Output, TotalTokens: u.Input + cached + u.Output, TotalsKnown: true, Cost: m.Cost, Currency: "USD", ContextUsed: c.stream.context}
	for _, model := range m.ModelUsage {
		stats.ContextWindow = max(stats.ContextWindow, model.ContextWindow)
	}
	stats.ContextKnown = stats.ContextWindow > 0 && stats.ContextUsed > 0
	c.stream = stream{plan: c.stream.plan, order: c.stream.order}
	return []ports.ChatEvent{{Kind: ports.ChatEventUsage, Usage: stats}}
}

func (c *conversation) finish(m frame) ([]ports.ChatEvent, bool) {
	selected := cmp.Or(c.turnModel, c.info.Model)
	served := c.stream.servedModel
	c.compacting = false
	state := domain.TurnStateCompleted
	var err error
	var rejected bool
	if m.Terminal == "aborted_streaming" || m.Terminal == "aborted_tools" || m.Terminal == "interrupted" {
		state = domain.TurnStateInterrupted
	} else if m.IsError || m.Error != "" || m.Terminal == "api_error" || m.Subtype != "success" {
		state = domain.TurnStateFailed
		rejected, err = m.failure(selected)
	}
	u := m.Usage
	cached := u.Read + u.Created
	stats := &ports.ChatUsage{InputTokens: u.Input, CachedTokens: cached, OutputTokens: u.Output, TotalTokens: u.Input + cached + u.Output, TotalsKnown: true, Cost: m.Cost, Currency: "USD", ContextUsed: c.stream.context}
	for _, model := range m.ModelUsage {
		stats.ContextWindow = max(stats.ContextWindow, model.ContextWindow)
	}
	stats.ContextKnown = stats.ContextWindow > 0 && stats.ContextUsed > 0
	c.stream = stream{plan: c.stream.plan, order: c.stream.order}
	out := []ports.ChatEvent{{Kind: ports.ChatEventUsage, Usage: stats}}
	if state == domain.TurnStateCompleted && c.compact == nil && c.driver != nil && c.driver.aliases != nil && selected != "" && served != "" && served != selected {
		if rerouted, reason := c.driver.aliases.Check(c.cfg.SessionID, selected, served); rerouted != "" {
			key := selected + "\x00" + rerouted
			if c.lastServedModel != key {
				c.lastServedModel = key
				out = append(out, ports.ChatEvent{
					Kind:    ports.ChatEventModelRerouted,
					Reroute: &ports.ChatModelReroute{FromModel: selected, ToModel: rerouted, Reason: reason},
				})
			}
		}
	}
	last := ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, TurnState: state, Err: err, ProviderEventID: "claude-result:" + m.UUID}
	if c.compact != nil {
		c.compact <- err
		c.compact = nil
		last.Kind = ports.ChatEventCompacted
	}
	return append(out, last), rejected
}

func (m frame) failure(model string) (bool, error) {
	text := strings.Join(m.Errors, "\n")
	if text == "" {
		text = m.Result
	}
	if text == "" {
		text = m.Error
	}
	if text == "" {
		text = "Claude Code returned " + m.Subtype
	}
	if tooOld := claudeacp.VersionTooOldFailure(text, "", model); tooOld != nil {
		return false, tooOld
	}
	rejected := strings.Contains(strings.ToLower(text), "not logged in") || m.Error == "authentication_failed"
	var cause error
	if rejected {
		cause = ports.ErrChatAuthRequired
	} else if m.Terminal == "blocking_limit" || m.Terminal == "five_hour_line_reached" {
		cause = ports.ErrChatUsageLimited
	}
	return rejected, ports.NewChatProviderFailure(text, "", cause)
}

func blocks(raw json.RawMessage) []block {
	var out []block
	if json.Unmarshal(raw, &out) != nil {
		var text string
		if json.Unmarshal(raw, &text) == nil {
			return []block{{Type: "text", Text: text}}
		}
	}
	return out
}
func blockText(raw json.RawMessage) string {
	var texts []string
	for _, b := range blocks(raw) {
		if b.Type == "text" {
			texts = append(texts, b.Text)
		}
	}
	return strings.Join(texts, "\n")
}

func (s *stream) consume(m frame, workspace string) []ports.ChatEvent {
	var out []ports.ChatEvent
	if m.Type == "stream_event" {
		e := m.Event
		if m.Parent != "" {
			switch e.Type {
			case "message_start":
				if s.subagentMsg == nil {
					s.subagentMsg = make(map[string]string)
				}
				s.subagentMsg[m.Parent] = e.Message.ID
			case "content_block_delta":
				if e.Delta.Text != "" {
					if msgID := s.subagentMsg[m.Parent]; msgID != "" {
						if s.subagentStreamed == nil {
							s.subagentStreamed = make(map[string]bool)
						}
						s.subagentStreamed[m.Parent+":"+msgID] = true
					}
					out = append(out, ports.ChatEvent{Kind: ports.ChatEventActivityText, ProviderItemID: m.Parent, Delta: e.Delta.Text})
				}
			}
			return out
		}
		switch e.Type {
		case "message_start":
			s.id = e.Message.ID
			s.index = 0
		case "content_block_start":
			s.index = e.Index
		case "content_block_delta":
			item := fmt.Sprintf("%s:%d", s.id, e.Index)
			if e.Delta.Text != "" {
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderItemID: item, Delta: e.Delta.Text})
			}
			if e.Delta.Thinking != "" {
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderItemID: item, Delta: e.Delta.Thinking})
			}
		}
		return out
	}
	if m.Type == "assistant" && m.Parent == "" {
		u := m.Message.Usage
		s.context = u.Input + u.Created + u.Read + u.Output
		if m.Message.Model != "" && m.Message.Model != "<synthetic>" {
			s.servedModel = m.Message.Model
		}
	}
	for i, b := range blocks(m.Message.Content) {
		switch b.Type {
		case "text", "thinking":
			if m.Type != "assistant" {
				continue
			}
			if m.Parent != "" {
				streamed := m.Message.ID != "" && s.subagentStreamed[m.Parent+":"+m.Message.ID]
				if b.Text != "" && !streamed {
					out = append(out, ports.ChatEvent{Kind: ports.ChatEventActivityText, ProviderItemID: m.Parent, Delta: b.Text})
				}
				continue
			}
			index := i
			if s.id == m.Message.ID {
				index += s.index
			}
			item := fmt.Sprintf("%s:%d", m.Message.ID, index)
			if b.Type == "text" {
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, Text: b.Text, ProviderItemID: item, NativeTurnID: m.Message.ID})
			} else {
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ActivityKind: domain.ActivityKindReasoning, ActivityStatus: domain.ActivityStatusCompleted, ProviderItemID: item, Summary: b.Thinking})
			}
		case "tool_use":
			if s.tools == nil {
				s.tools = make(map[string]block)
			}
			s.tools[b.ID] = b
			out = append(out, toolEvent(b, m.Parent, nil, nil))
		case "tool_result":
			t, ok := s.tools[b.ToolID]
			if !ok {
				continue
			}
			delete(s.tools, b.ToolID)
			var file object
			var diff ports.ChatDiffFile
			if !b.Failed {
				diff, file = editDiff(t, m.ToolResult, workspace)
			}
			out = append(out, toolEvent(t, m.Parent, &b, file))
			if b.Failed {
				continue
			}
			if file != nil && diff.Path != "" {
				s.addDiff(diff)
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventTurnDiff, Diff: &ports.ChatTurnDiff{Files: slices.Clone(s.diffs)}})
			}
			if plan := s.updatePlan(t, m.ToolResult); plan != nil {
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, Plan: plan})
			}
		}
	}
	return out
}

func (s *stream) addDiff(diff ports.ChatDiffFile) {
	for i := range s.diffs {
		if s.diffs[i].Path == diff.Path {
			s.diffs[i].Additions += diff.Additions
			s.diffs[i].Deletions += diff.Deletions
			s.diffs[i].Status = diff.Status
			return
		}
	}
	s.diffs = append(s.diffs, diff)
}

func str(data object, key string) string { v, _ := data[key].(string); return v }

func editPath(tool string, input object) string {
	if tool == "NotebookEdit" {
		return cmp.Or(str(input, "notebook_path"), str(input, "file_path"), str(input, "path"))
	}
	return cmp.Or(str(input, "file_path"), str(input, "path"))
}

func editDiff(t block, raw json.RawMessage, workspace string) (ports.ChatDiffFile, object) {
	path := editPath(t.Name, t.Input)
	if path == "" {
		return ports.ChatDiffFile{}, nil
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(workspace, path)
	}
	switch t.Name {
	case "Write":
		var result struct{ OriginalFile *string }
		_ = json.Unmarshal(raw, &result)
		return acp.FileChange(path, result.OriginalFile, str(t.Input, "content"))
	case "Edit":
		old := str(t.Input, "old_string")
		return acp.FileChange(path, &old, str(t.Input, "new_string"))
	case "MultiEdit":
		return multiEditDiff(path, t.Input, raw)
	case "NotebookEdit":
		var result struct{ OriginalFile *string }
		_ = json.Unmarshal(raw, &result)
		if newSource, ok := t.Input["new_source"].(string); ok {
			if str(t.Input, "edit_mode") == "delete" {
				newSource = ""
			}
			return acp.FileChange(path, result.OriginalFile, newSource)
		}
		return ports.ChatDiffFile{}, object{"path": path}
	}
	return ports.ChatDiffFile{}, nil
}

func multiEditDiff(path string, input object, raw json.RawMessage) (ports.ChatDiffFile, object) {
	items, _ := input["edits"].([]any)
	if len(items) == 0 {
		return ports.ChatDiffFile{}, object{"path": path}
	}
	type editOp struct {
		oldStr     string
		newStr     string
		replaceAll bool
	}
	ops := make([]editOp, 0, len(items))
	var oldParts, newParts []string
	for _, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		oldStr := str(m, "old_string")
		newStr := str(m, "new_string")
		replaceAll, _ := m["replace_all"].(bool)
		ops = append(ops, editOp{oldStr: oldStr, newStr: newStr, replaceAll: replaceAll})
		oldParts = append(oldParts, oldStr)
		newParts = append(newParts, newStr)
	}
	if len(ops) == 0 {
		return ports.ChatDiffFile{}, object{"path": path}
	}
	var result struct{ OriginalFile *string }
	_ = json.Unmarshal(raw, &result)
	if result.OriginalFile != nil {
		updated := *result.OriginalFile
		for _, op := range ops {
			if op.oldStr == "" {
				continue
			}
			if op.replaceAll {
				updated = strings.ReplaceAll(updated, op.oldStr, op.newStr)
			} else {
				updated = strings.Replace(updated, op.oldStr, op.newStr, 1)
			}
		}
		return acp.FileChange(path, result.OriginalFile, updated)
	}
	oldCombined := strings.Join(oldParts, "\n")
	newCombined := strings.Join(newParts, "\n")
	return acp.FileChange(path, &oldCombined, newCombined)
}

func toolEvent(t block, parent string, result *block, file object) ports.ChatEvent {
	e := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusRunning, ProviderItemID: t.ID, Summary: t.Name}
	detail := object{"toolName": t.Name, "rawInput": t.Input}
	if parent != "" {
		detail["parentToolCallId"] = parent
	}
	if command := str(t.Input, "command"); command != "" {
		detail["command"] = command
		e.Summary = command
	}
	switch t.Name {
	case "Bash", "PowerShell":
		e.ActivityKind = domain.ActivityKindCommand
	case "Edit", "Write", "NotebookEdit", "MultiEdit":
		e.ActivityKind = domain.ActivityKindFileChange
		if path := editPath(t.Name, t.Input); path != "" {
			e.Summary = t.Name + " " + path
		}
	}
	if file != nil {
		detail["files"] = []object{file}
	}
	if result != nil {
		e.Kind = ports.ChatEventActivityCompleted
		e.ActivityStatus = domain.ActivityStatusCompleted
		if result.Failed {
			e.ActivityStatus = domain.ActivityStatusFailed
		}
		detail["output"] = blockText(result.Content)
	}
	e.Detail, _ = json.Marshal(detail)
	return e
}

func (s *stream) updatePlan(t block, raw json.RawMessage) *domain.ConversationPlan {
	if t.Name != "TaskCreate" && t.Name != "TaskUpdate" {
		return nil
	}
	id := str(t.Input, "taskId")
	if t.Name == "TaskCreate" {
		var result struct{ Task struct{ ID string } }
		if json.Unmarshal(raw, &result) != nil || result.Task.ID == "" {
			return nil
		}
		id = result.Task.ID
		if s.plan == nil {
			s.plan = map[string]domain.ConversationPlanStep{}
		}
		if _, ok := s.plan[id]; !ok {
			s.order = append(s.order, id)
		}
		s.plan[id] = domain.ConversationPlanStep{Text: str(t.Input, "subject"), Status: domain.PlanStepPending}
	}
	step, ok := s.plan[id]
	if !ok {
		return nil
	}
	if subject := str(t.Input, "subject"); subject != "" {
		step.Text = subject
	}
	switch status := str(t.Input, "status"); status {
	case "pending", "in_progress", "completed":
		step.Status = domain.PlanStepStatus(status)
	case "deleted":
		delete(s.plan, id)
		s.order = slices.DeleteFunc(s.order, func(v string) bool { return v == id })
	}
	if _, ok := s.plan[id]; ok {
		s.plan[id] = step
	}
	plan := &domain.ConversationPlan{SpansTurns: true}
	for _, key := range s.order {
		plan.Steps = append(plan.Steps, s.plan[key])
	}
	return plan
}
