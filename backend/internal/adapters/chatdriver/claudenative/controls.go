package claudenative

import (
	"cmp"
	"context"
	"encoding/json"
	"io"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/localshell"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	AgentID     string   `json:"agent_id"`
	form        *ports.ChatInputRequest
	answering   bool
	turn        string
}

func deny(reason string) object { return object{"behavior": "deny", "message": reason} }
func allow(input object) object { return object{"behavior": "allow", "updatedInput": input} }

func (c *conversation) permission(m frame) ([]ports.ChatEvent, object) {
	if _, exists := c.requests[m.RequestID]; exists {
		return nil, nil
	}
	r := m.Request
	if r.Subtype != "can_use_tool" || r.Tool == "" {
		return nil, deny("Unsupported Claude Code request.")
	}
	if c.interrupted && !c.inCycle && m.Parent == "" && r.AgentID == "" {
		return nil, deny("The user stopped this turn.")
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
		refuse := func(reason string) ([]ports.ChatEvent, object) {
			summary := "Blocked by Orchestrator, not by you: " + reason + "."
			detail, _ := json.Marshal(map[string]string{"text": summary})
			notice := ports.ChatEvent{
				Kind:           ports.ChatEventActivityCompleted,
				ProviderItemID: "blocked:" + m.RequestID,
				ActivityKind:   domain.ActivityKindSystem,
				ActivityStatus: domain.ActivityStatusCompleted,
				Summary:        summary,
				Detail:         detail,
			}
			return []ports.ChatEvent{notice}, deny("Blocked by Orchestrator, not by the user: " + reason + ".")
		}
		isEdit := false
		isShell := false
		switch r.Tool {
		case "Write", "Edit", "MultiEdit", "NotebookEdit":
			isEdit = true
			path := editPath(r.Tool, r.Input)
			if path == "" {
				return refuse("the edit doesn't say which file it changes")
			}
			if reason := policy.Edit(path); reason != "" {
				return refuse(reason)
			}
		case "Bash", "PowerShell":
			isShell = true
			cmd := str(r.Input, "command")
			if strings.TrimSpace(cmd) == "" {
				return refuse("the command could not be read")
			}
			if reason := policy.Command(cmd, ""); reason != "" {
				return refuse(reason)
			}
		}
		if r.Tool != "AskUserQuestion" {
			mode := ports.NormalizePermissionMode(c.permissions)
			if mode == ports.PermissionModeBypassPermissions ||
				(isEdit && (mode == ports.PermissionModeAcceptEdits || mode == ports.PermissionModeAuto)) ||
				(isShell && mode == ports.PermissionModeAuto) {
				return nil, allow(r.Input)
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
	if !c.inCycle && m.Parent == "" && r.AgentID == "" {
		r.turn = c.turn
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
	selectedName := claudeacp.ModelName(model.Current.Select)
	for _, m := range c.info.Models {
		model.Choices = append(model.Choices, ports.ChatConfigOptionChoice{Value: m.Value, Name: m.DisplayName})
		if m.Value == model.Current.Select || (len(effort.Choices) == 0 && (m.ResolvedModel == model.Current.Select || modelDisplayMatches(m.DisplayName, selectedName))) {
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
			if p == ports.PermissionModeBypassPermissions && c.info.BypassBlocked {
				continue
			}
			value := permissionMode(p)
			choice := ports.ChatConfigOptionChoice{Value: value, Name: value, PermissionMode: p}
			if value == "auto" {
				choice.UnavailableReason = c.autoModeRefusal
			}
			mode.Choices = append(mode.Choices, choice)
		}
		out = append(out, mode)
	}
	return out, nil
}

func modelDisplayMatches(displayName, want string) bool {
	if want == "" {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(displayName), want) {
		return true
	}
	label, _, _ := strings.Cut(displayName, "·")
	return strings.EqualFold(strings.TrimSpace(label), want)
}

func resolveModel(info catalog, requested string) (string, bool) {
	if requested == "" {
		return "", false
	}
	for _, m := range info.Models {
		if m.Value == requested {
			return m.Value, false
		}
	}
	for _, m := range info.Models {
		if m.ResolvedModel == requested {
			return m.Value, false
		}
	}
	if name := claudeacp.ModelName(requested); name != "" {
		for _, m := range info.Models {
			if modelDisplayMatches(m.DisplayName, name) {
				return m.Value, false
			}
		}
		if len(info.Models) > 0 {
			return "", true
		}
	}
	return requested, false
}

func (c *conversation) SetConfigOption(ctx context.Context, id string, v ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	if v.Boolean != nil {
		return nil, ports.ErrChatConfigOptionInvalid
	}
	if id == "model" {
		if err := c.ValidateModelSwitch(ctx, v.Select); err != nil {
			return nil, err
		}
	}
	options, _ := c.ListConfigOptions(ctx)
	for _, o := range options {
		if o.ID != id {
			continue
		}
		target := v.Select
		if !slices.ContainsFunc(o.Choices, func(ch ports.ChatConfigOptionChoice) bool { return ch.Value == target }) {
			if id != "model" {
				break
			}
			c.mu.Lock()
			resolved, skip := resolveModel(c.info, target)
			c.mu.Unlock()
			if skip || !slices.ContainsFunc(o.Choices, func(ch ports.ChatConfigOptionChoice) bool { return ch.Value == resolved }) {
				break
			}
			target = resolved
		}
		if err := c.set(ctx, id, target); err != nil {
			return nil, err
		}
		return c.ListConfigOptions(ctx)
	}
	return nil, ports.ErrChatConfigOptionInvalid
}

func formatAutoModeRefusal(err error, returned string) string {
	if err != nil {
		msg := err.Error()
		if _, reason, ok := strings.Cut(msg, "Cannot set permission mode to auto: "); ok && reason != "" {
			if reason == "auto mode disabled by settings" {
				return "Turned off in Claude's settings"
			}
			return strings.ToUpper(reason[:1]) + reason[1:]
		}
		return msg
	}
	if returned != "" && returned != "auto" {
		return "The selected model does not support Auto mode"
	}
	return "Auto mode is unavailable"
}

func (c *conversation) requestAutoMode(ctx context.Context, currentMode string) (string, string, error) {
	raw, err := c.control(ctx, object{"subtype": "set_permission_mode", "mode": "auto"})
	if err != nil {
		if ctx.Err() != nil || errors.Is(err, io.ErrClosedPipe) || errors.Is(err, context.DeadlineExceeded) {
			return "", "", err
		}
		applied := "default"
		if currentMode != "" && currentMode != "default" {
			if _, resetErr := c.control(ctx, object{"subtype": "set_permission_mode", "mode": "default"}); resetErr != nil {
				applied = currentMode
			}
		}
		return applied, formatAutoModeRefusal(err, ""), nil
	}
	var result struct{ Mode string }
	if json.Unmarshal(raw, &result) == nil && result.Mode != "" && result.Mode != "auto" {
		applied := "default"
		if result.Mode != "default" {
			if _, resetErr := c.control(ctx, object{"subtype": "set_permission_mode", "mode": "default"}); resetErr != nil {
				applied = result.Mode
			}
		}
		return applied, formatAutoModeRefusal(nil, result.Mode), nil
	}
	return "auto", "", nil
}

func (c *conversation) setModeWithFallback(ctx context.Context, value string) error {
	return c.setModeWithFallbackForRevision(ctx, value, 0)
}

func (c *conversation) setModeWithFallbackForRevision(ctx context.Context, value string, revision uint64) error {
	if value != "auto" || c.cfg.DisableTools || c.cfg.NoFileEdits || c.cfg.ReadOnly {
		return c.setForRevision(ctx, "mode", value, revision)
	}
	c.settingsMu.Lock()
	defer c.settingsMu.Unlock()
	c.mu.Lock()
	if revision > 0 && revision < c.revision {
		c.mu.Unlock()
		return nil
	}
	info := c.info
	prevRefusal := c.autoModeRefusal
	c.mu.Unlock()
	if info.Mode == "auto" && prevRefusal == "" {
		return nil
	}
	applied, refusal, err := c.requestAutoMode(ctx, info.Mode)
	if err != nil {
		return err
	}
	c.mu.Lock()
	stale := revision > 0 && revision < c.revision
	modeChanged := c.info.Mode != applied
	changed := modeChanged || (!stale && c.autoModeRefusal != refusal)
	c.info.Mode = applied
	if !stale {
		if applied == "auto" {
			c.info.Permissions = ports.PermissionModeAuto
		} else {
			c.info.Permissions = permissionFromClaudeMode(applied, ports.PermissionModeDefault)
		}
		c.permissions = c.info.Permissions
		c.autoModeRefusal = refusal
	}
	info = c.info
	c.mu.Unlock()
	if !changed {
		return nil
	}
	if err := c.write(object{"type": "ao_session", "data": info}); err != nil {
		return err
	}
	if !stale {
		c.emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
	}
	return nil
}

func (c *conversation) set(ctx context.Context, id, value string) error {
	return c.setForRevision(ctx, id, value, 0)
}

func (c *conversation) setForRevision(ctx context.Context, id, value string, revision uint64) error {
	c.settingsMu.Lock()
	defer c.settingsMu.Unlock()
	c.mu.Lock()
	if revision > 0 && revision < c.revision {
		c.mu.Unlock()
		return nil
	}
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
		if c.cfg.DisableTools || c.cfg.NoFileEdits || c.cfg.ReadOnly {
			return nil
		}
		if value == "bypassPermissions" && info.BypassBlocked {
			return errors.Errorf("%w: Claude Code refuses bypass-permissions when running as root without IS_SANDBOX", ports.ErrChatPermissionModeUnsupported)
		}
		if info.Mode == value {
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
			actual := result.Mode
			if value == "auto" && result.Mode != "default" {
				if _, resetErr := c.control(ctx, object{"subtype": "set_permission_mode", "mode": "default"}); resetErr == nil {
					actual = "default"
				}
			}
			c.mu.Lock()
			if c.info.Mode != actual {
				c.info.Mode = actual
				updated := c.info
				c.mu.Unlock()
				_ = c.write(object{"type": "ao_session", "data": updated})
			} else {
				c.mu.Unlock()
			}
			return errors.Errorf("Claude Code selected %s instead of %s", result.Mode, value)
		}
	}
	c.mu.Lock()
	stale := revision > 0 && revision < c.revision
	c.info.Mode, c.info.Model, c.info.Effort = info.Mode, info.Model, info.Effort
	if !stale {
		if id == "model" || (id == "mode" && value == "auto") {
			c.autoModeRefusal = ""
		}
		if id == "mode" {
			c.permissions = permissionFromClaudeMode(value, c.permissions)
			c.info.Permissions = c.permissions
		}
	}
	info = c.info
	c.mu.Unlock()
	if err := c.write(object{"type": "ao_session", "data": info}); err != nil {
		return err
	}
	if !stale {
		c.emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
	}
	return nil
}

func permissionFromClaudeMode(mode string, fallback ports.PermissionMode) ports.PermissionMode {
	switch mode {
	case "default":
		return ports.PermissionModeDefault
	case "acceptEdits":
		return ports.PermissionModeAcceptEdits
	case "auto":
		return ports.PermissionModeAuto
	case "bypassPermissions":
		return ports.PermissionModeBypassPermissions
	default:
		return fallback
	}
}

func (c *conversation) SetApprovalMode(mode ports.PermissionMode, revision uint64) {
	if mode == "" {
		return
	}
	normalized := ports.NormalizePermissionMode(mode)
	c.mu.Lock()
	if revision == 0 {
		revision = c.revision + 1
	}
	if revision < c.revision {
		c.mu.Unlock()
		return
	}
	c.revision = revision
	c.permissions = normalized
	c.info.Permissions = normalized
	c.mu.Unlock()
	if c.proc == nil || c.proc.Stdin == nil {
		return
	}
	go c.applyApprovalModeAsync(normalized, revision)
}

func (c *conversation) applyApprovalModeAsync(normalized ports.PermissionMode, revision uint64) {
	select {
	case <-c.done:
		return
	default:
	}
	if c.cfg.NoFileEdits {
		c.settingsMu.Lock()
		defer c.settingsMu.Unlock()
		c.mu.Lock()
		if revision < c.revision {
			c.mu.Unlock()
			return
		}
		info := c.info
		c.mu.Unlock()
		_ = c.write(object{"type": "ao_session", "data": info})
		return
	}
	if err := c.setModeWithFallbackForRevision(context.Background(), permissionMode(normalized), revision); err != nil && c.driver != nil && c.driver.log != nil {
		c.driver.log.Warn("Claude Code refused the permission change", "error", err)
	}
}

func (c *conversation) apply(ctx context.Context, s ports.ChatTurnSettings) error {
	if err := c.ValidateTurnSettings(s); err != nil {
		return err
	}
	if s.Model != "" {
		c.mu.Lock()
		resolved, skip := resolveModel(c.info, s.Model)
		c.mu.Unlock()
		if !skip {
			if err := c.set(ctx, "model", resolved); err != nil {
				return err
			}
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
	currentPerm := c.permissions
	c.mu.Unlock()
	if s.Plan {
		return c.set(ctx, "mode", "plan")
	}
	if !stale && (s.Approval != "" || plan) {
		effective := s.Approval
		if effective == "" {
			effective = currentPerm
		}
		normalized := ports.NormalizePermissionMode(effective)
		if c.cfg.NoFileEdits {
			c.mu.Lock()
			changed := c.permissions != normalized
			c.permissions = normalized
			c.info.Permissions = normalized
			info := c.info
			c.mu.Unlock()
			if changed {
				return c.write(object{"type": "ao_session", "data": info})
			}
			return nil
		}
		return c.setModeWithFallback(ctx, permissionMode(normalized))
	}
	return nil
}

func (c *conversation) SignInMCPServer(ctx context.Context, name string) (string, error) {
	raw, err := c.control(ctx, object{"subtype": "mcp_authenticate", "serverName": name})
	if err != nil {
		return "", err
	}
	var result struct {
		AuthURL            string `json:"authUrl"`
		RequiresUserAction *bool  `json:"requiresUserAction"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return "", err
	}
	go c.refreshServers(context.WithoutCancel(ctx), name)
	if result.RequiresUserAction != nil && !*result.RequiresUserAction {
		return "", nil
	}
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
	mcpSignInLimit     = 10 * time.Minute
	mcpInitSettleLimit = 30 * time.Second
	mcpStatusPoll      = time.Second
)

func (c *conversation) refreshServers(parent context.Context, login string) {
	limit := mcpSignInLimit
	if login == "" {
		limit = mcpInitSettleLimit
	}
	ctx, cancel := context.WithTimeout(parent, limit)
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
		pendingInit := false
		if login != "" {
			for i := range servers {
				server := &servers[i]
				if server.Name == login && (server.Status == "needs-auth" || server.Status == "pending") {
					server.Status = "pending"
					waiting = server
				}
			}
		} else {
			for _, server := range servers {
				if server.Status == "pending" || server.Status == "connecting" {
					pendingInit = true
					break
				}
			}
		}
		c.reportServers(servers)
		if waiting == nil && !pendingInit {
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
	modelName := claudeacp.ModelName(model)
	for _, m := range c.info.Models {
		if (m.Value == model || m.ResolvedModel == model || modelDisplayMatches(m.DisplayName, modelName)) && len(m.SupportedEffortLevels) > 0 && !slices.Contains(m.SupportedEffortLevels, s.Effort) {
			return errors.Errorf("%w: %s does not support %s effort", ports.ErrChatConfigOptionInvalid, model, s.Effort)
		}
	}
	return nil
}
