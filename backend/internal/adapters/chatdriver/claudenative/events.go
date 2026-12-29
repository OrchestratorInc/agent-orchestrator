package claudenative

import (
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
	RequestID                                                     string `json:"request_id"`
	Detail                                                        json.RawMessage
	Request                                                       request
	Response                                                      reply
	Parent                                                        string `json:"parent_tool_use_id"`
	SessionID                                                     string `json:"session_id"`
	Message                                                       struct {
		ID      string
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
	Terminal   string `json:"terminal_reason"`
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
	OutputFile                                      string                 `json:"output_file"`
	MCPServers                                      []acp.ClaudeToolServer `json:"mcp_servers"`
	IsMeta, IsCompactSummary, IsSidechain, IsReplay bool
}

type stream struct {
	id      string
	index   int
	tools   map[string]block
	plan    map[string]domain.ConversationPlanStep
	order   []string
	context int64
	diffs   []ports.ChatDiffFile
}

func (c *conversation) handle(m frame) {
	if m.Type == "system" && m.Subtype == "init" && m.MCPServers != nil {
		c.reportServers(m.MCPServers)
		if len(m.MCPServers) > 0 {
			c.origins.Do(func() { go c.refreshServers(context.Background(), "") })
		}
		return
	}
	c.mu.Lock()
	turn, session := c.turn, c.info.ID
	if m.Type == "user" && m.IsReplay && m.Parent == "" {
		if ch := c.steers[m.UUID]; ch != nil {
			delete(c.steers, m.UUID)
			ch <- true
		}
	}
	var events []ports.ChatEvent
	if c.accepted != nil && m.Parent == "" && (m.Type == "user" && m.UUID == turn || m.Type == "stream_event" || m.Type == "control_request" || m.Type == "system" && m.Subtype == "session_state_changed" && m.State != "" && m.State != "idle") {
		close(c.accepted)
		c.accepted = nil
		if c.compact == nil {
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventTurnStarted})
		}
	}
	var changed func()
	var answer object
	var rejected bool
	switch m.Type {
	case "control_request":
		var perms []ports.ChatEvent
		perms, answer = c.permission(m)
		events = append(events, perms...)
	case "control_cancel_request", "ao_resolved":
		if req, ok := c.requests[m.RequestID]; ok {
			delete(c.requests, m.RequestID)
			kind := ports.ChatEventApprovalResolved
			if req.Tool == "AskUserQuestion" {
				kind = ports.ChatEventInputResolved
			}
			events = append(events, ports.ChatEvent{Kind: kind, RequestID: m.RequestID, Detail: m.Detail})
		}
	case "prompt_suggestion":
		if c.cfg.PromptSuggestions && m.Suggestion != "" {
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventPromptSuggestion, Text: m.Suggestion})
		}
	case "system":
		switch m.Subtype {
		case "session_state_changed":
			c.busy = m.State != "idle"
			status := domain.ThreadStatusIdle
			if c.busy {
				status = domain.ThreadStatusActive
			}
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: status}})
		case "compact_boundary":
			if c.compact == nil {
				events = append(events, ports.ChatEvent{Kind: ports.ChatEventCompacted, ProviderItemID: m.UUID})
			}
		case "api_retry":
			events = append(events, ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderItemID: m.UUID, ActivityKind: domain.ActivityKindSystem, Summary: "Claude Code is retrying the request. " + m.Error})
		case "background_tasks_changed", "task_notification", "task_updated":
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
		if turn != "" && m.Parent == "" {
			events, rejected = c.finish(m)
			c.clearTurn()
		}
	case "stream_event", "assistant", "user":
		if turn != "" {
			events = append(events, c.stream.consume(m, c.cfg.WorkspacePath)...)
		}
	}
	c.mu.Unlock()
	if changed != nil {
		changed()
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
		e.ProviderTurnID = turn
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

func (c *conversation) finish(m frame) ([]ports.ChatEvent, bool) {
	state := domain.TurnStateCompleted
	var err error
	var rejected bool
	if m.Terminal == "aborted_streaming" || m.Terminal == "aborted_tools" || m.Terminal == "interrupted" {
		state = domain.TurnStateInterrupted
	} else if m.IsError || m.Error != "" || m.Terminal == "api_error" || m.Subtype != "success" {
		state = domain.TurnStateFailed
		rejected, err = m.failure()
	}
	u := m.Usage
	cached := u.Read + u.Created
	stats := &ports.ChatUsage{InputTokens: u.Input, CachedTokens: cached, OutputTokens: u.Output, TotalTokens: u.Input + cached + u.Output, TotalsKnown: true, Cost: m.Cost, Currency: "USD", ContextUsed: c.stream.context}
	for _, model := range m.ModelUsage {
		stats.ContextWindow = max(stats.ContextWindow, model.ContextWindow)
	}
	stats.ContextKnown = stats.ContextWindow > 0 && stats.ContextUsed > 0
	c.stream = stream{plan: c.stream.plan, order: c.stream.order}
	last := ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, TurnState: state, Err: err, ProviderEventID: "claude-result:" + m.UUID}
	if c.compact != nil {
		c.compact <- err
		c.compact = nil
		last.Kind = ports.ChatEventCompacted
	}
	return []ports.ChatEvent{{Kind: ports.ChatEventUsage, Usage: stats}, last}, rejected
}

func (m frame) failure() (bool, error) {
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
		if m.Parent != "" {
			return nil
		}
		e := m.Event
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
	}
	for i, b := range blocks(m.Message.Content) {
		switch b.Type {
		case "text", "thinking":
			if m.Type != "assistant" {
				continue
			}
			if m.Parent != "" {
				if b.Text != "" {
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
				s.diffs = append(s.diffs, diff)
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventTurnDiff, Diff: &ports.ChatTurnDiff{Files: slices.Clone(s.diffs)}})
			}
			if plan := s.updatePlan(t, m.ToolResult); plan != nil {
				out = append(out, ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, Plan: plan})
			}
		}
	}
	return out
}

func str(data object, key string) string { v, _ := data[key].(string); return v }

func editDiff(t block, raw json.RawMessage, workspace string) (ports.ChatDiffFile, object) {
	path := str(t.Input, "file_path")
	if t.Name == "NotebookEdit" {
		path = str(t.Input, "notebook_path")
	}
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
	case "NotebookEdit", "MultiEdit":
		return ports.ChatDiffFile{}, object{"path": path}
	}
	return ports.ChatDiffFile{}, nil
}

func toolEvent(t block, parent string, result *block, file object) ports.ChatEvent {
	e := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ActivityKind: domain.ActivityKindCommand, ActivityStatus: domain.ActivityStatusRunning, ProviderItemID: t.ID, Summary: t.Name}
	detail := object{"toolName": t.Name, "rawInput": t.Input}
	if parent != "" {
		detail["parentToolCallId"] = parent
	}
	if command := str(t.Input, "command"); command != "" {
		detail["command"] = command
		e.Summary = command
	}
	if strings.HasPrefix(t.Name, "mcp__") {
		e.ActivityKind = domain.ActivityKindMCPTool
	}
	if t.Name == "Edit" || t.Name == "Write" || t.Name == "NotebookEdit" || t.Name == "MultiEdit" {
		e.ActivityKind = domain.ActivityKindFileChange
		e.Summary = t.Name + " " + str(t.Input, "file_path")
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
