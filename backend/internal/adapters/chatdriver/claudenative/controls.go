package claudenative

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/localshell"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentruntime"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

type request struct {
	Subtype     string
	Tool        string `json:"tool_name"`
	Input       object
	Suggestions []object `json:"permission_suggestions"`
	form        *ports.ChatInputRequest
	answering   bool
}

func deny(reason string) object { return object{"behavior": "deny", "message": reason} }
func allow(input object) object { return object{"behavior": "allow", "updatedInput": input} }

func (c *conversation) permission(m frame) ([]ports.ChatEvent, object) {
	r := m.Request
	if r.Subtype != "can_use_tool" || r.Tool == "" {
		return nil, deny("Unsupported Claude Code request.")
	}
	if c.cfg.DisableTools {
		return nil, deny("Tools are disabled for this session.")
	}
	if c.cfg.ReadOnly {
		if r.Tool == "Bash" && claudecode.ReviewerSubmitCommandAllowed(str(r.Input, "command"), c.cfg.Env["AO_REVIEW_WORKER_SESSION_ID"]) {
			return nil, allow(r.Input)
		}
		return nil, deny("This review is read-only.")
	}
	if c.cfg.NoFileEdits {
		policy := localshell.Policy(c.cfg.WorkspacePath, sessionartifacts.Dir(c.cfg.DataDir, ports.SkillsOf(c.cfg.SessionID, c.cfg.SkillSessionID)))
		switch r.Tool {
		case "Write", "Edit", "MultiEdit", "NotebookEdit":
			path := str(r.Input, "file_path")
			if path == "" {
				return nil, deny("The edit has no file path.")
			}
			if reason := policy.Edit(path); reason != "" {
				return nil, deny(reason)
			}
		case "Bash", "PowerShell":
			if reason := policy.Command(str(r.Input, "command"), ""); reason != "" {
				return nil, deny(reason)
			}
		}
	}
	e := ports.ChatEvent{RequestID: m.RequestID, ProviderItemID: m.RequestID}
	if r.Tool == "AskUserQuestion" {
		e.Input = acp.QuestionForm(r.Input["questions"])
		if e.Input == nil {
			return nil, deny("Claude Code sent an invalid question.")
		}
		r.form = e.Input
		e.Kind = ports.ChatEventInputRequested
		e.Summary = e.Input.Message
	} else {
		tool := toolEvent(block{Name: r.Tool, Input: r.Input}, m.Parent, nil, nil)
		e.Kind, e.Summary, e.Detail, e.ActivityKind = ports.ChatEventApprovalRequested, tool.Summary, tool.Detail, tool.ActivityKind
		e.Decisions = []ports.ChatDecisionOption{{ID: "allow_once", Label: "Allow once", Kind: ports.ChatDecisionAllowOnce}}
		if len(r.Suggestions) > 0 {
			e.Decisions = append(e.Decisions, ports.ChatDecisionOption{ID: "allow_always", Label: "Always allow", Kind: ports.ChatDecisionAllowAlways})
		}
		e.Decisions = append(e.Decisions, ports.ChatDecisionOption{ID: "reject_once", Label: "Deny", Kind: ports.ChatDecisionRejectOnce})
	}
	c.requests[m.RequestID] = r
	return []ports.ChatEvent{e}, nil
}

func (c *conversation) answer(id string, response, detail object) error {
	data := object{"type": "control_response", "response": object{"subtype": "success", "request_id": id, "response": response}}
	return c.write(object{"type": "ao_answer", "id": id, "data": data, "detail": detail})
}

func (c *conversation) ResolveRequest(ctx context.Context, id string, d ports.ChatDecision) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	r, ok := c.requests[id]
	if !ok || r.answering || r.Tool == "AskUserQuestion" {
		return ports.ErrChatRequestNotPending
	}
	if len(d.Raw) > 0 {
		return ports.ErrChatDecisionNotOffered
	}
	response := allow(r.Input)
	switch d.ID {
	case "allow_once":
	case "allow_always":
		if len(r.Suggestions) == 0 {
			return ports.ErrChatDecisionNotOffered
		}
		response["updatedPermissions"] = r.Suggestions
	case "reject_once":
		response = deny("The user denied this request.")
	default:
		return ports.ErrChatDecisionNotOffered
	}
	if err := c.answer(id, response, object{"decision": d.ID}); err != nil {
		return err
	}
	r.answering = true
	c.requests[id] = r
	return nil
}

func (c *conversation) ResolveInput(ctx context.Context, id string, input ports.ChatInputResponse) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	r, ok := c.requests[id]
	if !ok || r.answering || r.form == nil {
		return ports.ErrChatRequestNotPending
	}
	if err := acp.ValidateInputResponse(*r.form, input); err != nil {
		return err
	}
	response := deny("The user skipped these questions.")
	if input.Action == ports.ChatInputActionAccept {
		updated := maps.Clone(r.Input)
		answers := acp.QuestionAnswers(r.Input["questions"], input.Content)
		if len(answers) > 0 {
			updated["answers"] = answers
			response = allow(updated)
		}
	}
	if err := c.answer(id, response, object{"action": input.Action, "content": input.Content}); err != nil {
		return err
	}
	r.answering = true
	c.requests[id] = r
	return nil
}

func permissionMode(mode ports.PermissionMode) string {
	return cmp.Or(claudeacp.SessionMode(mode), "default")
}

func (c *conversation) ListSkills(context.Context) ([]ports.ChatSkill, error) {
	var skills []ports.ChatSkill
	hidden := agentruntime.HiddenChatCommands(agentruntime.HarnessClaudeCode)
	for _, cmd := range c.info.Commands {
		if !slices.Contains(hidden, cmd.Name) {
			skills = append(skills, ports.ChatSkill{Name: cmd.Name, Description: cmd.Description, InputHint: cmd.ArgumentHint})
		}
	}
	return skills, nil
}

func (c *conversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	option := func(id, name, category, value string) ports.ChatConfigOption {
		return ports.ChatConfigOption{ID: id, Name: name, Category: category, Type: ports.ChatConfigOptionSelect, Current: ports.ChatConfigOptionValue{Select: value}}
	}
	model := option("model", "Model", "model", c.info.Model)
	effort := option("effort", "Effort", "thought_level", c.info.Effort)
	mode := option("mode", "Mode", "mode", c.info.Mode)
	if model.Current.Select == "" {
		model.Current.Select = "default"
	}
	for _, m := range c.info.Models {
		model.Choices = append(model.Choices, ports.ChatConfigOptionChoice{Value: m.Value, Name: m.DisplayName})
		if m.Value == model.Current.Select || m.ResolvedModel == model.Current.Select && len(effort.Choices) == 0 {
			for _, v := range m.SupportedEffortLevels {
				effort.Choices = append(effort.Choices, ports.ChatConfigOptionChoice{Value: v, Name: v})
			}
		}
	}
	out := []ports.ChatConfigOption{model}
	if len(effort.Choices) > 0 {
		out = append(out, effort)
	}
	if !c.cfg.ReadOnly && !c.cfg.NoFileEdits && !c.cfg.DisableTools {
		for _, p := range []ports.PermissionMode{ports.PermissionModeDefault, ports.PermissionModeAcceptEdits, ports.PermissionModeAuto, ports.PermissionModeBypassPermissions} {
			value := permissionMode(p)
			mode.Choices = append(mode.Choices, ports.ChatConfigOptionChoice{Value: value, Name: value, PermissionMode: p})
		}
		out = append(out, mode)
	}
	return out, nil
}

func (c *conversation) SetConfigOption(ctx context.Context, id string, v ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	options, _ := c.ListConfigOptions(ctx)
	for _, o := range options {
		if o.ID == id && slices.ContainsFunc(o.Choices, func(ch ports.ChatConfigOptionChoice) bool { return ch.Value == v.Select }) {
			if err := c.set(ctx, id, v.Select); err != nil {
				return nil, err
			}
			return c.ListConfigOptions(ctx)
		}
	}
	return nil, ports.ErrChatConfigOptionInvalid
}
func (c *conversation) set(ctx context.Context, id, value string) error {
	c.settingsMu.Lock()
	defer c.settingsMu.Unlock()
	c.mu.Lock()
	info := c.info
	c.mu.Unlock()
	var req object
	switch id {
	case "model":
		if info.Model == value {
			return nil
		}
		req = object{"subtype": "set_model", "model": value}
		info.Model = value
	case "effort":
		if info.Effort == value {
			return nil
		}
		req = object{"subtype": "apply_flag_settings", "settings": object{"effortLevel": value}}
		info.Effort = value
	case "mode":
		if info.Mode == value || c.cfg.DisableTools || c.cfg.NoFileEdits || c.cfg.ReadOnly {
			return nil
		}
		req = object{"subtype": "set_permission_mode", "mode": value}
		info.Mode = value
	default:
		return ports.ErrChatConfigOptionInvalid
	}
	raw, err := c.control(ctx, req)
	if err != nil {
		return err
	}
	if id == "mode" {
		var result struct{ Mode string }
		if json.Unmarshal(raw, &result) == nil && result.Mode != "" && result.Mode != value {
			return errors.Errorf("Claude Code selected %s instead of %s", result.Mode, value)
		}
	}
	c.mu.Lock()
	c.info.Mode, c.info.Model, c.info.Effort = info.Mode, info.Model, info.Effort
	c.mu.Unlock()
	return c.write(object{"type": "ao_session", "data": info})
}

func (c *conversation) SetApprovalMode(mode ports.PermissionMode, revision uint64) {
	c.mu.Lock()
	if revision == 0 {
		revision = c.revision + 1
	}
	if revision < c.revision {
		c.mu.Unlock()
		return
	}
	c.revision = revision
	c.mu.Unlock()
	if err := c.set(context.Background(), "mode", permissionMode(mode)); err != nil && c.driver.log != nil {
		c.driver.log.Warn("Claude Code refused the permission change", "error", err)
	}
}

func (c *conversation) apply(ctx context.Context, s ports.ChatTurnSettings) error {
	if err := c.ValidateTurnSettings(s); err != nil {
		return err
	}
	if s.Model != "" {
		if err := c.set(ctx, "model", s.Model); err != nil {
			return err
		}
	}
	if s.Effort != "" {
		if err := c.set(ctx, "effort", s.Effort); err != nil {
			return err
		}
	}
	c.mu.Lock()
	stale := s.ApprovalRevision < c.revision
	plan := c.info.Mode == "plan"
	c.mu.Unlock()
	if s.Plan {
		return c.set(ctx, "mode", "plan")
	}
	if !stale && (s.Approval != "" || plan) {
		return c.set(ctx, "mode", permissionMode(s.Approval))
	}
	return nil
}

func (c *conversation) SignInMCPServer(ctx context.Context, name string) (string, error) {
	raw, err := c.control(ctx, object{"subtype": "mcp_authenticate", "serverName": name})
	if err != nil {
		return "", err
	}
	var result struct{ AuthURL string }
	if err := json.Unmarshal(raw, &result); err != nil {
		return "", err
	}
	go c.refreshServers(context.WithoutCancel(ctx), name)
	return result.AuthURL, nil
}
func (c *conversation) SetMCPServerEnabled(ctx context.Context, name string, enabled bool) error {
	_, err := c.control(ctx, object{"subtype": "mcp_toggle", "serverName": name, "enabled": enabled})
	if err == nil {
		go c.refreshServers(context.WithoutCancel(ctx), "")
	}
	return err
}

func (c *conversation) reportServers(servers []acp.ClaudeToolServer) {
	c.serversMu.Lock()
	defer c.serversMu.Unlock()
	select {
	case <-c.done:
		return
	default:
	}
	if changes := c.servers.Update(servers); len(changes) > 0 {
		c.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: changes})
	}
}

const (
	mcpSignInLimit = 10 * time.Minute
	mcpStatusPoll  = time.Second
)

func (c *conversation) refreshServers(parent context.Context, login string) {
	ctx, cancel := context.WithTimeout(parent, mcpSignInLimit)
	defer cancel()
	poll := time.NewTicker(mcpStatusPoll)
	defer poll.Stop()
	var servers []acp.ClaudeToolServer
	var waiting *acp.ClaudeToolServer
	for {
		raw, err := c.control(ctx, object{"subtype": "mcp_status"})
		var status struct{ MCPServers []acp.ClaudeToolServer }
		if err != nil || json.Unmarshal(raw, &status) != nil || status.MCPServers == nil {
			break
		}
		servers, waiting = status.MCPServers, nil
		if login != "" {
			for i := range servers {
				server := &servers[i]
				if server.Name == login && (server.Status == "needs-auth" || server.Status == "pending") {
					server.Status = "pending"
					waiting = server
				}
			}
		}
		c.reportServers(servers)
		if waiting == nil {
			return
		}
		select {
		case <-c.done:
			return
		case <-poll.C:
			continue
		case <-ctx.Done():
		}
		break
	}
	if waiting != nil {
		waiting.Status, waiting.FailureReason = "needs-auth", "signInFailed"
		waiting.Error = "Could not confirm sign-in. Start again."
		c.reportServers(servers)
	}
}

func (c *conversation) ValidateTurnSettings(s ports.ChatTurnSettings) error {
	if s.Effort == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	model := s.Model
	if model == "" {
		model = c.info.Model
	}
	if model == "" {
		model = "default"
	}
	for _, m := range c.info.Models {
		if (m.Value == model || m.ResolvedModel == model) && len(m.SupportedEffortLevels) > 0 && !slices.Contains(m.SupportedEffortLevels, s.Effort) {
			return errors.Errorf("%w: %s does not support %s effort", ports.ErrChatConfigOptionInvalid, model, s.Effort)
		}
	}
	return nil
}
