package acp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"
	"mvdan.cc/sh/v3/syntax"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/commanddetail"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/localshell"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorpolicy"
)

// AO deliberately advertises neither client-side filesystem nor terminal
// capabilities. Claude's ACP adapter uses Claude Code's native tools inside the
// worktree; routing those operations through Electron or the daemon would create
// a second execution/security model beside AO's existing one.
func (c *conversation) ReadTextFile(context.Context, acpsdk.ReadTextFileRequest) (acpsdk.ReadTextFileResponse, error) {
	return acpsdk.ReadTextFileResponse{}, errClientCapability
}

func (c *conversation) WriteTextFile(context.Context, acpsdk.WriteTextFileRequest) (acpsdk.WriteTextFileResponse, error) {
	return acpsdk.WriteTextFileResponse{}, errClientCapability
}

func (c *conversation) CreateTerminal(context.Context, acpsdk.CreateTerminalRequest) (acpsdk.CreateTerminalResponse, error) {
	return acpsdk.CreateTerminalResponse{}, errClientCapability
}

func (c *conversation) KillTerminal(context.Context, acpsdk.KillTerminalRequest) (acpsdk.KillTerminalResponse, error) {
	return acpsdk.KillTerminalResponse{}, errClientCapability
}

func (c *conversation) TerminalOutput(context.Context, acpsdk.TerminalOutputRequest) (acpsdk.TerminalOutputResponse, error) {
	return acpsdk.TerminalOutputResponse{}, errClientCapability
}

func (c *conversation) ReleaseTerminal(context.Context, acpsdk.ReleaseTerminalRequest) (acpsdk.ReleaseTerminalResponse, error) {
	return acpsdk.ReleaseTerminalResponse{}, errClientCapability
}

func (c *conversation) WaitForTerminalExit(context.Context, acpsdk.WaitForTerminalExitRequest) (acpsdk.WaitForTerminalExitResponse, error) {
	return acpsdk.WaitForTerminalExitResponse{}, errClientCapability
}

func (c *conversation) RequestPermission(
	ctx context.Context,
	params acpsdk.RequestPermissionRequest,
) (acpsdk.RequestPermissionResponse, error) {
	if c.host != nil && ctx.Err() != nil {
		return c.cancelPermission(ctx, "unavailable", nil)
	}
	if len(params.Options) == 0 {
		return c.cancelPermission(ctx, "options", nil)
	}
	if c.host != nil && c.host.AwaitTurn != nil && !c.host.AwaitTurn(ctx) {
		return c.cancelPermission(ctx, "unavailable", nil)
	}
	c.mu.Lock()
	stopping := c.stopping
	policy, mode, noFileEdits, writableDir, workDir := c.permissionFor, c.permissionMode, c.noFileEdits, c.writableDir, c.workDir
	params.ToolCall = mergePermissionToolCall(c.tools[string(params.ToolCall.ToolCallId)], params.ToolCall)
	c.mu.Unlock()
	if stopping {
		// Before any automatic allow: the turn's subagents may still be asking.
		if requestID := stableACPRequestID(params.Meta); requestID != "" {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: requestID})
		}
		return c.cancelPermission(ctx, "decision", nil)
	}
	if isQwenUserQuestion(params.ToolCall) {
		return c.handleQwenUserQuestion(ctx, params)
	}
	policyParams := params
	if c.proc != nil {
		if stream, ok := c.proc.stdin.(*hostStream); ok {
			policyParams.ToolCall = stream.permissionTool(params.ToolCall)
		}
	}
	if c.host != nil && c.host.PermissionOptions != nil {
		params.Options = c.host.PermissionOptions(policyParams)
		policyParams.Options = params.Options
		if len(params.Options) == 0 {
			return c.cancelPermission(ctx, "options", nil)
		}
	}
	skipAutoAllow := false
	if noFileEdits && c.host != nil && c.host.Policy != nil && c.host.Policy.AppliesTo != nil {
		noFileEdits = c.host.Policy.AppliesTo(policyParams.ToolCall)
	}
	if noFileEdits {
		// AO decides for a V2 orchestrator and does not ask the user: what it leaves
		// to workers is refused with the reason, and the rest runs.
		if reason := c.blockedForOrchestrator(policyParams.ToolCall, localshell.Policy(workDir, writableDir)); reason != "" {
			if c.log != nil {
				// Only the call's shape is logged: its input and a free-text title can carry credentials.
				title := pointerValue(params.ToolCall.Title)
				titleAttr := slog.Int("titleLength", len(title))
				if toolTitle.MatchString(title) {
					titleAttr = slog.String("title", title)
				}
				c.log.Info("orchestrator tool call blocked", "tool", pointerValue(params.ToolCall.Kind), "reason", reason,
					titleAttr, "inputKeys", inputKeys(params.ToolCall.RawInput))
			}
			if c.host != nil && c.host.Refused != nil {
				c.host.Refused(reason)
			}
			c.noteBlocked(params.ToolCall.ToolCallId, reason)
			return refuseWithReason(params, reason), nil
		}
		kind := pointerValue(policyParams.ToolCall.Kind)
		// The provider runs ask-first here, so an allowed edit or command in a mode
		// that accepts it runs without asking the user.
		if (changesFiles(policyParams.ToolCall.Kind) && acceptsEdits(mode)) ||
			(kind == acpsdk.ToolKindExecute && ports.NormalizePermissionMode(mode) == ports.PermissionModeAuto) {
			if allow, ok := allowOnceOption(params); ok {
				return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected(allow)}, nil
			}
		}
		// A call that says nothing about itself could be an edit.
		input, _ := policyParams.ToolCall.RawInput.(map[string]any)
		skipAutoAllow = kind == "" && len(input) == 0
	}
	if !skipAutoAllow && policy != nil {
		if selected, handled := policy(mode, policyParams); handled {
			if selected == CancelPermission {
				return c.cancelPermission(ctx, "policy", nil)
			}
			for _, option := range params.Options {
				if option.OptionId == selected {
					return acpsdk.RequestPermissionResponse{
						Outcome: acpsdk.NewRequestPermissionOutcomeSelected(selected),
					}, nil
				}
			}
			return acpsdk.RequestPermissionResponse{}, errors.Errorf(
				"provider permission policy selected unoffered option %q", selected)
		}
	}
	if !skipAutoAllow && noFileEdits && ports.NormalizePermissionMode(mode) == ports.PermissionModeBypassPermissions {
		// The provider runs ask-first for a session that may not edit files (see
		// askingPermission); AO keeps the user's bypass for everything but edits.
		if allow, ok := allowOnceOption(params); ok {
			return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected(allow)}, nil
		}
	}
	decisions := make([]ports.ChatDecisionOption, 0, len(params.Options))
	for _, option := range params.Options {
		id := string(option.OptionId)
		raw, _ := json.Marshal(option)
		decisions = append(decisions, ports.ChatDecisionOption{
			ID: id, Label: option.Name, Kind: ports.ChatDecisionKind(option.Kind), Raw: raw,
		})
	}
	summary := "Permission required"
	if params.ToolCall.Title != nil && strings.TrimSpace(*params.ToolCall.Title) != "" {
		summary = *params.ToolCall.Title
	}
	selected, err := c.requestApproval(ctx, stableACPRequestID(params.Meta), ClientApprovalRequest{
		Summary: summary, ActivityKind: activityKindFromTool(pointerValue(params.ToolCall.Kind)),
		Detail:    approvalToolDetail(params.ToolCall, activityKindFromTool(pointerValue(params.ToolCall.Kind))),
		Decisions: decisions,
	})
	if err != nil || selected == "" {
		return c.cancelPermission(ctx, "decision", err)
	}
	return acpsdk.RequestPermissionResponse{
		Outcome: acpsdk.NewRequestPermissionOutcomeSelected(acpsdk.PermissionOptionId(selected)),
	}, nil
}

func (c *conversation) cancelPermission(ctx context.Context, stage string, err error) (acpsdk.RequestPermissionResponse, error) {
	response := acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeCancelled()}
	if c.host != nil && c.host.PermissionCancelled != nil {
		var reason string
		reason, err = c.host.PermissionCancelled(ctx, stage, err)
		if reason != "" {
			response.Meta = map[string]any{denyReasonMeta: reason}
		}
	}
	return response, err
}

// executeCommand reads the shell command of an execute tool call: a string, or
// an argv whose words are quoted back into one command.
func executeCommand(raw any) (string, bool) {
	input, ok := raw.(map[string]any)
	if !ok {
		return "", false
	}
	var value any
	for _, key := range []string{"command", "cmd", "CommandLine"} {
		if value = input[key]; value != nil {
			break
		}
	}
	switch command := value.(type) {
	case string:
		return command, strings.TrimSpace(command) != ""
	case []any:
		words := make([]string, 0, len(command))
		for _, word := range command {
			text, ok := word.(string)
			if !ok {
				return "", false
			}
			quoted, err := syntax.Quote(text, syntax.LangBash)
			if err != nil {
				return "", false
			}
			words = append(words, quoted)
		}
		return strings.Join(words, " "), len(words) > 0
	}
	return "", false
}

func mergePermissionToolCall(stored *toolState, call acpsdk.ToolCallUpdate) acpsdk.ToolCallUpdate {
	if stored == nil {
		return call
	}
	if (call.Kind == nil || *call.Kind == "") && stored.kind != "" {
		kind := stored.kind
		call.Kind = &kind
	}
	if (call.Title == nil || strings.TrimSpace(*call.Title) == "") && stored.title != "" {
		title := stored.title
		call.Title = &title
	}
	if (call.Status == nil || *call.Status == "") && stored.status != "" {
		status := stored.status
		call.Status = &status
	}
	if len(call.Locations) == 0 && len(stored.locations) > 0 {
		call.Locations = append([]acpsdk.ToolCallLocation(nil), stored.locations...)
	}
	if len(call.Content) == 0 && len(stored.content) > 0 {
		call.Content = append([]acpsdk.ToolCallContent(nil), stored.content...)
	}
	if call.RawInput == nil && stored.rawInput != nil {
		call.RawInput = stored.rawInput
	}
	if call.RawOutput == nil && stored.rawOutput != nil {
		call.RawOutput = stored.rawOutput
	}
	if len(stored.meta) > 0 {
		call.Meta = mergeMeta(stored.meta, call.Meta)
	}
	return call
}

// aoMCPToolCall reports a call to one of AO's own ao MCP tools, which the ao
// server gates itself. The agent sets the title, so it only excuses a call that
// carries no command. Agents name them mcp(ao/<tool>), ao/<tool> or mcp__ao__<tool>;
// agy calls them through call_mcp_tool with ServerName and ToolName.
func aoMCPToolCall(call acpsdk.ToolCallUpdate) bool {
	if input, ok := call.RawInput.(map[string]any); ok {
		if server, named := input["ServerName"]; named {
			tool, _ := input["ToolName"].(string)
			return server == "ao" && aoMCPToolName.MatchString(tool)
		}
	}
	if call.Title == nil {
		return false
	}
	title := strings.TrimSpace(*call.Title)
	if inner, ok := strings.CutPrefix(title, "mcp("); ok {
		title, ok = strings.CutSuffix(inner, ")")
		if !ok {
			return false
		}
	}
	tool, ok := strings.CutPrefix(title, "ao/")
	if !ok {
		tool, ok = strings.CutPrefix(title, "mcp__ao__")
	}
	return ok && aoMCPToolName.MatchString(tool)
}

var aoMCPToolName = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

var toolTitle = regexp.MustCompile(`^(mcp\()?[A-Za-z0-9_-]{1,64}(/|__)[A-Za-z0-9_-]{1,64}\)?$`)

func inputKeys(raw any) []string {
	input, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	if len(keys) > 20 {
		keys = keys[:20]
	}
	return keys
}

// denyReasonMeta carries why AO refused a call. The Claude adapter gives it to
// the agent (patchClaudeDenyReason); others say the user refused.
const denyReasonMeta = "orchestrator.inc/denyReason"

// refuseWithReason rejects a call on AO's own behalf: once when the agent
// offers that, otherwise by cancelling the request.
func refuseWithReason(params acpsdk.RequestPermissionRequest, reason string) acpsdk.RequestPermissionResponse {
	meta := map[string]any{denyReasonMeta: "Blocked by Orchestrator, not by the user: " + reason + "."}
	for _, option := range params.Options {
		if option.Kind == acpsdk.PermissionOptionKindRejectOnce {
			return acpsdk.RequestPermissionResponse{Meta: meta, Outcome: acpsdk.NewRequestPermissionOutcomeSelected(option.OptionId)}
		}
	}
	return acpsdk.RequestPermissionResponse{Meta: meta, Outcome: acpsdk.NewRequestPermissionOutcomeCancelled()}
}

// noteBlocked tells the user in the chat, since agents such as agy report AO's
// refusal to the model as the user's own denial.
func (c *conversation) noteBlocked(callID acpsdk.ToolCallId, reason string) {
	c.mu.Lock()
	turnID := c.activeTurn
	c.mu.Unlock()
	summary := "Blocked by Orchestrator, not by you: " + reason + "."
	detail, _ := json.Marshal(map[string]string{"text": summary})
	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turnID,
		ProviderItemID: c.providerItemID("blocked:" + string(callID)),
		ActivityKind:   domain.ActivityKindSystem, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: summary, Detail: detail,
	})
}

func acceptsEdits(mode ports.PermissionMode) bool {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		return true
	}
	return false
}

func editTargetPaths(call acpsdk.ToolCallUpdate) []string {
	var paths []string
	for _, location := range call.Locations {
		paths = append(paths, location.Path)
	}
	if input, ok := call.RawInput.(map[string]any); ok {
		keys := []string{
			"file_path", "filePath", "path", "notebook_path", "notebookPath",
			"old_path", "oldPath", "new_path", "newPath",
			"source_path", "sourcePath", "destination_path", "destinationPath",
			"target_path", "targetPath", "source", "destination",
			"TargetFile", "AbsolutePath", "FilePath", "Path", "SourcePath", "DestinationPath", "TargetPath",
		}
		switch pointerValue(call.Kind) {
		case acpsdk.ToolKindMove:
			keys = append(keys, "from", "to", "target")
		case "":
			for _, key := range []string{"from", "to", "target"} {
				if path, ok := input[key].(string); ok && filepath.IsAbs(path) {
					paths = append(paths, path)
				}
			}
		}
		for _, key := range keys {
			if path, ok := input[key].(string); ok {
				paths = append(paths, path)
			}
		}
	}
	return paths
}

// blockedForOrchestrator says why a V2 orchestrator may not make call, or "".
// An edit or a command whose target cannot be read is blocked too.
func (c *conversation) blockedForOrchestrator(call acpsdk.ToolCallUpdate, policy orchestratorpolicy.Policy) string {
	edit, command := policy.Edit, policy.Command
	var host *RequestPolicy
	if c.host != nil {
		host = c.host.Policy
	}
	if host != nil {
		if host.Edit != nil {
			edit = host.Edit
		}
		if host.Command != nil {
			command = host.Command
		}
		if host.Tool != nil {
			if reason := host.Tool(call); reason != "" {
				return reason
			}
		}
	}
	edits, kind := changesFiles(call.Kind), pointerValue(call.Kind)
	if edits || kind == "" {
		paths := editTargetPaths(call)
		if edits && len(paths) == 0 {
			return "the edit doesn't say which file it changes"
		}
		for _, path := range paths {
			if reason := edit(path); reason != "" {
				return reason
			}
		}
	}
	if kind != acpsdk.ToolKindExecute && host != nil && host.Read != nil {
		for _, path := range editTargetPaths(call) {
			if reason := host.Read(path); reason != "" {
				return reason
			}
		}
	}
	if kind == acpsdk.ToolKindExecute || kind == "" {
		text, ok := executeCommand(call.RawInput)
		if ok {
			dir := ""
			if host != nil && host.Command != nil {
				dir = executeDir(call.RawInput, policy.WorkDir)
			}
			return command(text, dir)
		}
		if kind == acpsdk.ToolKindExecute && !aoMCPToolCall(call) {
			return "the command could not be read"
		}
	}
	return ""
}

func executeDir(raw any, workDir string) string {
	input, _ := raw.(map[string]any)
	for _, key := range []string{"cwd", "Cwd"} {
		if dir, _ := input[key].(string); strings.TrimSpace(dir) != "" {
			if !filepath.IsAbs(dir) {
				dir = filepath.Join(workDir, dir)
			}
			if resolved, err := filepath.EvalSymlinks(dir); err == nil {
				return resolved
			}
			return dir
		}
	}
	return ""
}

func allowOnceOption(params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
	for _, option := range params.Options {
		if option.Kind == acpsdk.PermissionOptionKindAllowOnce {
			return option.OptionId, true
		}
	}
	return "", false
}

// RequestApproval parks a provider extension on AO's durable approval flow.
func (c *conversation) RequestApproval(
	ctx context.Context,
	params ClientApprovalRequest,
) (string, error) {
	return c.requestApproval(ctx, "", params)
}

func (c *conversation) requestApproval(
	ctx context.Context,
	requestID string,
	params ClientApprovalRequest,
) (string, error) {
	if len(params.Decisions) == 0 {
		return "", nil
	}
	if requestID == "" {
		requestID = uuid.NewString()
	}
	options := make(map[string]json.RawMessage, len(params.Decisions))
	for _, option := range params.Decisions {
		options[option.ID] = append(json.RawMessage(nil), option.Raw...)
	}
	if c.host != nil && c.host.Decide != nil {
		selected, err := c.host.Decide(ctx, params)
		if err == nil && selected != "" {
			if _, offered := options[selected]; !offered {
				return "", ports.ErrChatDecisionNotOffered
			}
		}
		return selected, err
	}
	request := &parkedPermission{
		options: options, result: make(chan string, 1), ready: make(chan struct{}),
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return "", nil
	}
	if c.stopping {
		c.mu.Unlock()
		c.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: requestID})
		return "", nil
	}
	request.round = c.requestRound
	accepted, hasAccepted := c.accepted[requestID]
	if hasAccepted && accepted.Kind == persistentInteractionApproval {
		delete(c.accepted, requestID)
	} else {
		c.pending[requestID] = request
	}
	turnID := c.activeTurn
	c.mu.Unlock()
	c.emit(ports.ChatEvent{
		Kind:           ports.ChatEventApprovalRequested,
		ProviderTurnID: turnID,
		ProviderItemID: requestID,
		ActivityKind:   params.ActivityKind,
		ActivityStatus: domain.ActivityStatusPending,
		Summary:        params.Summary,
		Detail:         params.Detail,
		RequestID:      requestID,
		Decisions:      params.Decisions,
	})
	close(request.ready)
	if hasAccepted && accepted.Kind == persistentInteractionApproval {
		c.emit(persistentInteractionEvent(accepted))
		c.answerPermission(request, accepted.Decision.ID)
	}

	timer := timeAfter(approvalWait)
	select {
	case selected := <-request.result:
		return selected, nil
	case <-ctx.Done():
		c.discardPermission(requestID)
		if !c.providerDetaching() {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: requestID})
		}
		return "", nil
	case <-timer:
		c.discardPermission(requestID)
		c.emit(ports.ChatEvent{Kind: ports.ChatEventApprovalResolved, RequestID: requestID})
		return "", nil
	}
}

func approvalToolDetail(tool acpsdk.ToolCallUpdate, activityKind domain.ActivityKind) []byte {
	detail := map[string]any{
		"protocol": "acp", "toolKind": pointerValue(tool.Kind),
		"subjectKind": string(activityKind),
	}
	if tool.RawInput != nil {
		detail["input"] = cappedPayload(tool.RawInput)
	}
	if claude := nestedMap(tool.Meta, "claudeCode"); claude != nil {
		copyDetail(detail, claude, "toolName", "providerToolName")
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		return nil
	}
	return encoded
}

// UnstableCreateElicitation bridges ACP's structured input request into AO's
// ordinary durable conversation/event path. The JSON-RPC call remains parked
// until a client answers, exactly like a permission request, but it has a
// separate response contract so form data can never be mistaken for consent.
func (c *conversation) UnstableCreateElicitation(
	ctx context.Context,
	params acpsdk.UnstableCreateElicitationRequest,
) (acpsdk.UnstableCreateElicitationResponse, error) {
	c.beginNativeElicitation()
	defer c.endNativeElicitation()
	request := ports.ChatInputRequest{}
	switch {
	case params.Form != nil:
		request.Mode = ports.ChatInputModeForm
		request.Message = params.Form.Message
		schema, err := schemaMap(params.Form.RequestedSchema)
		if err != nil {
			return acpsdk.NewUnstableCreateElicitationResponseCancel(), err
		}
		request.Schema = schema
	case params.Url != nil:
		request.Mode = ports.ChatInputModeURL
		request.Message = params.Url.Message
		request.URL = params.Url.Url
		request.ElicitationID = string(params.Url.ElicitationId)
	default:
		return acpsdk.NewUnstableCreateElicitationResponseCancel(), errors.New("ACP elicitation has no mode")
	}

	requestID := ""
	if params.Form != nil {
		requestID = stableACPRequestID(params.Form.Meta)
	} else if params.Url != nil {
		requestID = stableACPRequestID(params.Url.Meta)
	}
	response, err := c.requestInput(ctx, requestID, request)
	if err != nil {
		return acpsdk.NewUnstableCreateElicitationResponseCancel(), err
	}
	return acpInputResponse(response), nil
}

// RequestInput parks a provider extension on AO's durable structured-input flow.
func (c *conversation) RequestInput(
	ctx context.Context,
	request ports.ChatInputRequest,
) (ports.ChatInputResponse, error) {
	return c.requestInput(ctx, "", request)
}

func (c *conversation) requestInput(
	ctx context.Context,
	requestID string,
	request ports.ChatInputRequest,
) (ports.ChatInputResponse, error) {
	return c.requestInputWithMode(ctx, requestID, request, false)
}

func (c *conversation) requestInputWithMode(
	ctx context.Context,
	requestID string,
	request ports.ChatInputRequest,
	localOnly bool,
) (ports.ChatInputResponse, error) {
	if c.host != nil && c.host.Ask != nil {
		response, err := c.host.Ask(ctx, request)
		if err == nil {
			err = validateInputResponse(request, response)
		}
		return response, err
	}
	if requestID == "" {
		requestID = uuid.NewString()
	}
	parked := &parkedInput{
		request: request, result: make(chan ports.ChatInputResponse, 1), ready: make(chan struct{}),
		localOnly: localOnly,
	}
	c.mu.Lock()
	if c.closed || (localOnly && (c.elicitationActive || ctx.Err() != nil)) {
		c.mu.Unlock()
		return ports.ChatInputResponse{Action: ports.ChatInputActionCancel}, ctx.Err()
	}
	accepted, hasAccepted := c.accepted[requestID]
	turnID := c.activeTurn
	parked.turnID, parked.round = turnID, c.requestRound
	if hasAccepted && accepted.Kind == persistentInteractionInput {
		delete(c.accepted, requestID)
	} else if c.stopping || c.turnInterruptedLocked(turnID) {
		// Stop already closed this turn's questions; one that arrives after
		// that scan would otherwise wait with no deadline.
		stopping := c.stopping
		c.mu.Unlock()
		if stopping {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventInputResolved, RequestID: requestID})
		}
		return ports.ChatInputResponse{Action: ports.ChatInputActionCancel}, nil
	} else {
		c.pendingInputs[requestID] = parked
	}
	c.mu.Unlock()

	c.emit(ports.ChatEvent{
		Kind: ports.ChatEventInputRequested, ProviderTurnID: turnID,
		RequestID: requestID, Input: &request, Summary: request.Message,
	})
	close(parked.ready)
	if hasAccepted && accepted.Kind == persistentInteractionInput {
		c.emit(persistentInteractionEvent(accepted))
		c.answerInput(parked, *accepted.Input)
	}

	// Unlike an approval, a question has no deadline: it waits for an answer, the
	// provider withdrawing it (Stop does this), or the conversation ending. An
	// expired form reaches the agent as an empty one, which reads as the user
	// having answered nothing.
	select {
	case response := <-parked.result:
		return response, nil
	case <-ctx.Done():
		c.discardInput(requestID)
		if !c.providerDetaching() {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventInputResolved, RequestID: requestID})
		}
		return ports.ChatInputResponse{Action: ports.ChatInputActionCancel}, nil
	}
}

func (c *conversation) providerDetaching() bool {
	if c.providerEnded.Load() {
		return false // AO ended the provider: no later daemon answers its requests.
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed && c.proc != nil && c.proc.terminate != nil && c.conn != nil {
		select {
		case <-c.conn.Done():
			return true
		default:
		}
	}
	return c.detaching
}

func stableACPRequestID(meta map[string]any) string {
	requestID, _ := meta[persistenthost.ACPRequestIDMetaKey].(string)
	return strings.TrimSpace(requestID)
}

// UpdatePlan publishes a provider extension plan on the active AO turn.
func (c *conversation) UpdatePlan(plan *domain.ConversationPlan) {
	c.mu.Lock()
	turnID := c.activeTurn
	c.mu.Unlock()
	c.emit(ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: turnID, Plan: plan})
}

func (c *conversation) ResolveInput(
	ctx context.Context,
	requestID string,
	response ports.ChatInputResponse,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	request, ok := c.pendingInputs[requestID]
	if !ok || c.stopping {
		c.mu.Unlock()
		return ports.ErrChatRequestNotPending
	}
	if err := validateInputResponse(request.request, response); err != nil {
		c.mu.Unlock()
		return err
	}
	delete(c.pendingInputs, requestID)
	c.mu.Unlock()
	command := persistentInteractionCommand{
		RequestID: requestID, Kind: persistentInteractionInput, Input: &response,
	}
	if request.localOnly {
		c.emit(persistentInteractionEvent(command))
		c.answerInput(request, response)
		return nil
	}
	eventID, err := c.recordPersistentInteraction(ctx, command)
	if err != nil {
		c.mu.Lock()
		// A question whose turn was stopped or has since ended is not put back:
		// nothing would close it, since questions have no deadline.
		stopped := !c.closed && (request.round != c.requestRound || c.turnInterruptedLocked(request.turnID) ||
			(request.turnID != "" && request.turnID != c.activeTurn))
		if !c.closed && !stopped {
			c.pendingInputs[requestID] = request
		}
		c.mu.Unlock()
		if stopped {
			// Stop's scan, or the turn's end, came while the answer was being
			// recorded and could not see this question, so close it as Stop would.
			c.emit(ports.ChatEvent{Kind: ports.ChatEventInputResolved, RequestID: requestID})
			select {
			case request.result <- ports.ChatInputResponse{Action: ports.ChatInputActionCancel}:
			default:
			}
		}
		return err
	}
	command.EventID = eventID

	if c.withdrawn(request.round) {
		cancelled := ports.ChatInputResponse{Action: ports.ChatInputActionCancel}
		command.Input = &cancelled
		c.emit(persistentInteractionEvent(command))
		c.answerInput(request, cancelled)
		return ports.ErrChatRequestNotPending
	}
	c.emit(persistentInteractionEvent(command))
	c.answerInput(request, response)
	return nil
}

func (c *conversation) UnstableCompleteElicitation(
	context.Context,
	acpsdk.UnstableCompleteElicitationNotification,
) error {
	// URL completion describes provider-side progress after the user has already
	// consented. The actionable AO request was resolved when that consent was sent.
	return nil
}

func (c *conversation) UnstableConnectMcp(
	context.Context,
	acpsdk.UnstableConnectMcpRequest,
) (acpsdk.UnstableConnectMcpResponse, error) {
	return acpsdk.UnstableConnectMcpResponse{}, errClientCapability
}

func (c *conversation) UnstableDisconnectMcp(
	context.Context,
	acpsdk.UnstableDisconnectMcpRequest,
) (acpsdk.UnstableDisconnectMcpResponse, error) {
	return acpsdk.UnstableDisconnectMcpResponse{}, errClientCapability
}

func schemaMap(schema acpsdk.UnstableElicitationSchema) (map[string]any, error) {
	encoded, err := json.Marshal(schema)
	if err != nil {
		return nil, errors.Errorf("encode ACP elicitation schema: %w", err)
	}
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, errors.Errorf("normalize ACP elicitation schema: %w", err)
	}
	return out, nil
}

func acpInputResponse(response ports.ChatInputResponse) acpsdk.UnstableCreateElicitationResponse {
	switch response.Action {
	case ports.ChatInputActionAccept:
		result := acpsdk.NewUnstableCreateElicitationResponseAccept()
		result.Accept.Content = response.Content
		return result
	case ports.ChatInputActionDecline:
		return acpsdk.NewUnstableCreateElicitationResponseDecline()
	default:
		return acpsdk.NewUnstableCreateElicitationResponseCancel()
	}
}

func validateInputResponse(request ports.ChatInputRequest, response ports.ChatInputResponse) error {
	switch response.Action {
	case ports.ChatInputActionDecline, ports.ChatInputActionCancel:
		return nil
	case ports.ChatInputActionAccept:
		if request.Mode == ports.ChatInputModeURL {
			return nil
		}
	default:
		return errors.Errorf("%w: unsupported input action %q", ports.ErrChatDecisionNotOffered, response.Action)
	}
	if request.Mode != ports.ChatInputModeForm {
		return errors.Errorf("%w: unsupported input mode %q", ports.ErrChatDecisionNotOffered, request.Mode)
	}
	if err := validateFormContent(request.Schema, response.Content); err != nil {
		return errors.Errorf("%w: %s", ports.ErrChatDecisionNotOffered, err.Error())
	}
	return nil
}

func validateFormContent(schema, content map[string]any) error {
	properties, _ := schema["properties"].(map[string]any)
	customAnswers := formCustomAnswers(properties)
	for _, name := range formRequired(schema["required"]) {
		if name == "" {
			continue
		}
		if _, present := content[name]; present {
			continue
		}
		// A typed "Other" answer stands in for the choice it replaces; the adapter
		// records it as the question's answer.
		if custom, ok := customAnswers[name]; ok {
			if text, _ := content[custom].(string); strings.TrimSpace(text) != "" {
				continue
			}
		}
		return errors.Errorf("required input %q is missing", name)
	}
	for name, value := range content {
		rawProperty, known := properties[name]
		if !known {
			return errors.Errorf("input %q is not in the requested schema", name)
		}
		property, ok := rawProperty.(map[string]any)
		if !ok {
			return errors.Errorf("input %q has an invalid requested schema", name)
		}
		if err := validateFormValue(value, property); err != nil {
			return errors.Errorf("input %q %s", name, err.Error())
		}
	}
	return nil
}

func validateFormValue(value any, property map[string]any) error {
	typeName, _ := property["type"].(string)
	switch typeName {
	case "string", "":
		text, ok := value.(string)
		if !ok {
			return errors.New("must be a string")
		}
		if !formOptionOffered(text, property) {
			return errors.New("is not one of the offered values")
		}
	case "number", "integer":
		numeric, ok := number(value)
		if !ok || math.IsNaN(numeric) || math.IsInf(numeric, 0) {
			return errors.New("must be a finite number")
		}
		if typeName == "integer" && math.Trunc(numeric) != numeric {
			return errors.New("must be an integer")
		}
	case "boolean":
		if _, ok := value.(bool); !ok {
			return errors.New("must be a boolean")
		}
	case "array":
		values, ok := value.([]any)
		if !ok {
			return errors.New("must be an array")
		}
		items, _ := property["items"].(map[string]any)
		for _, item := range values {
			text, ok := item.(string)
			if !ok || !formOptionOffered(text, items) {
				return errors.New("contains a value that was not offered")
			}
		}
	default:
		return errors.Errorf("uses unsupported type %q", typeName)
	}
	return nil
}

// askUserQuestionCustomAnswerMetaKey marks the free-text "Other" field an
// AskUserQuestion bridge (claude-agent-acp) adds after each question, naming the
// question it answers. Only this marker makes a field an alternative answer, so a
// generic form's required fields stay strictly required.
const askUserQuestionCustomAnswerMetaKey = "_askUserQuestionCustomAnswer"

// formCustomAnswers maps each marked question to the field that answers it in free text.
func formCustomAnswers(properties map[string]any) map[string]string {
	var out map[string]string
	for name, raw := range properties {
		property, _ := raw.(map[string]any)
		meta, _ := property["_meta"].(map[string]any)
		marker, _ := meta[askUserQuestionCustomAnswerMetaKey].(map[string]any)
		question, _ := marker["questionId"].(string)
		if marker["isCustomAnswer"] != true || question == "" || question == name {
			continue
		}
		if _, known := properties[question]; !known {
			continue
		}
		if out == nil {
			out = map[string]string{}
		}
		out[question] = name
	}
	return out
}

func formRequired(value any) []string {
	switch values := value.(type) {
	case []string:
		return values
	case []any:
		out := make([]string, 0, len(values))
		for _, value := range values {
			if text, ok := value.(string); ok {
				out = append(out, text)
			}
		}
		return out
	default:
		return nil
	}
}

func formOptionOffered(value string, schema map[string]any) bool {
	var options []any
	if candidates, ok := schema["oneOf"].([]any); ok {
		options = candidates
	} else if candidates, ok := schema["anyOf"].([]any); ok {
		options = candidates
	} else if candidates, ok := schema["enum"].([]any); ok {
		for _, candidate := range candidates {
			if candidate == value {
				return true
			}
		}
		return len(candidates) == 0
	}
	if len(options) == 0 {
		return true
	}
	for _, raw := range options {
		option, _ := raw.(map[string]any)
		if option["const"] == value {
			return true
		}
	}
	return false
}

func (c *conversation) discardInput(requestID string) {
	c.mu.Lock()
	delete(c.pendingInputs, requestID)
	c.mu.Unlock()
}

// timeAfter is a variable so permission timeout behavior can be tested without
// sleeping for the production interval.
var timeAfter = time.After

func (c *conversation) discardPermission(requestID string) {
	c.mu.Lock()
	delete(c.pending, requestID)
	c.mu.Unlock()
}

func (c *conversation) SessionUpdate(_ context.Context, params acpsdk.SessionNotification) error {
	if c.observeProbeConfigUpdate(params) {
		return nil
	}
	// A subagent's own session is filed under its launch, never as the parent's.
	if c.routeChildUpdate(params) {
		return nil
	}
	if c.spawnedSubagents != nil && c.routeSpawnedChild(params) {
		return nil
	}
	if c.announcedSubagents != nil && c.routeAnnouncedChild(params) {
		return nil
	}
	if c.rewriteUpdate == nil {
		return c.sessionUpdate(params)
	}
	// The binding's rewrite runs first, in wire order: it can tag, drop, or add
	// updates (see Config.RewriteUpdates). The updates share the notification's
	// event id, so they share one index: each event gets its own suffix.
	var err error
	eventIndex := new(int)
	for _, update := range c.rewriteUpdate(params.Update) {
		params.Update = update
		if updateErr := c.sessionUpdateFrom(params, eventIndex); updateErr != nil {
			err = updateErr
		}
	}
	return err
}

func (c *conversation) sessionUpdate(params acpsdk.SessionNotification) error {
	return c.sessionUpdateFrom(params, nil)
}

// sessionUpdateFrom is sessionUpdate numbering events from eventIndex, nil for
// a notification of its own.
func (c *conversation) sessionUpdateFrom(params acpsdk.SessionNotification, eventIndex *int) error {
	// Keep replay normalization off the SDK's bounded notification queue.
	if c.captureReplayUpdateFrom(params, eventIndex) {
		return nil
	}
	return c.processUpdateFrom(params, eventIndex)
}

// handleNotification runs updates and host receipts in wire order, before the
// next frame is read. Permission requests retain the SDK's asynchronous
// dispatch, and responses cannot overtake the updates they follow.
func (c *conversation) handleNotification(method string, params json.RawMessage) bool {
	var err error
	switch method {
	case acpsdk.ClientMethodSessionUpdate:
		if bytes.Contains(params, []byte("compaction_")) {
			if handled, compactErr := c.handleCompactionUpdate(context.Background(), params); handled {
				err = compactErr
				break
			}
		}
		// Decode for an async task only when its discriminator can be present,
		// so ordinary frames are not decoded twice on the frame reader.
		if bytes.Contains(params, []byte("async_task")) && c.observeAsyncTaskNotification(params) {
			return true
		}
		if c.spawnedSubagents != nil && bytes.Contains(params, []byte("subagent_")) && c.spawnedSubagentNotification(params) {
			return true
		}
		if c.announcedSubagents != nil && c.announcedSubagents.SessionUpdates && (bytes.Contains(params, []byte(sessionSubagentUpdate)) ||
			bytes.Contains(params, []byte(sessionMessage)) || bytes.Contains(params, []byte(`"`+sessionLinkContent+`"`))) {
			var consumed bool
			if params, consumed = c.sessionSubagentFrame(params); consumed {
				return true
			}
		}
		var update acpsdk.SessionNotification
		if err = json.Unmarshal(params, &update); err == nil {
			err = update.Validate()
		}
		if err == nil {
			err = c.SessionUpdate(context.Background(), update)
		}
	case persistenthost.ACPPromptResultMethod, persistenthost.ACPPromptHandoffMethod,
		persistenthost.ACPInteractionCommandMethod:
		_, err = c.HandleExtensionMethod(context.Background(), method, params)
	case claudeSDKMessageMethod:
		err = c.handleClaudeSDKMessage(params)
	case "_ao/session/background_tasks_changed":
		err = c.handleBackgroundTasksChanged(params)
	case claudeMCPServersMethod:
		err = c.handleClaudeMCPServers(params)
	case openCodeChildUpdateMethod:
		err = c.handleOpenCodeChildUpdate(params)
	default:
		// An agent's own notification that can announce subagents (Grok's);
		// anything else on it goes on as before.
		return c.announcedSubagentMethod(method) && bytes.Contains(params, []byte("subagent_")) &&
			c.announcedSubagentNotification(params)
	}
	if err != nil {
		c.log.Error("failed to handle ACP notification", "method", method, "err", err)
	}
	return true
}

func (c *conversation) handleCompactionUpdate(ctx context.Context, params json.RawMessage) (bool, error) {
	var notification struct {
		SessionID acpsdk.SessionId `json:"sessionId"`
		Meta      map[string]any   `json:"_meta"`
		Update    struct {
			SessionUpdate string         `json:"sessionUpdate"`
			CompactionID  string         `json:"compactionId"`
			Status        string         `json:"status"`
			Error         string         `json:"error"`
			Meta          map[string]any `json:"_meta"`
			Content       struct {
				Text string `json:"text"`
			} `json:"content"`
			Summary []struct {
				Text string `json:"text"`
			} `json:"summary"`
		} `json:"update"`
	}
	if err := json.Unmarshal(params, &notification); err != nil {
		return false, err
	}
	update := notification.Update
	if update.SessionUpdate != "compaction_update" && update.SessionUpdate != "compaction_summary_chunk" {
		return false, nil
	}
	c.mu.Lock()
	if string(notification.SessionID) != c.sessionID {
		c.mu.Unlock()
		return true, nil
	}
	if c.compactingTurnID != "" {
		if update.SessionUpdate == "compaction_summary_chunk" {
			c.compactionSummary += update.Content.Text
		} else if c.compactionSummary == "" {
			for _, block := range update.Summary {
				c.compactionSummary += block.Text
			}
		}
	}
	c.mu.Unlock()
	if update.SessionUpdate == "compaction_summary_chunk" {
		return true, nil
	}
	status := update.Status
	switch status {
	case "in_progress":
		status = "started"
	case "cancelled":
		status = "failed"
		update.Error = "Compaction cancelled."
	case "completed", "failed":
	default:
		return true, nil
	}
	facts := nestedMap(nestedMap(nestedMap(update.Meta, "jetbrains"), "air"), "contextCompaction")
	return true, c.SessionUpdate(ctx, acpsdk.SessionNotification{
		SessionId: notification.SessionID,
		Meta:      notification.Meta,
		Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
			SessionUpdate: "session_info_update",
			Meta: map[string]any{"ao/compaction": map[string]any{
				"status": status, "providerID": update.CompactionID,
				"tokensBefore": facts["preTokens"], "tokensAfter": facts["postTokens"],
				"trigger": facts["trigger"], "error": map[string]any{"message": update.Error},
			}},
		}},
	})
}

const claudeAdapterToolServer = "claude_agent_acp"

type claudeToolServer struct {
	Name          string `json:"name"`
	Status        string `json:"status"`
	Error         string `json:"error"`
	FailureReason string `json:"failureReason"`
	URL           string `json:"url"`
}

// serverOrigin keeps only a server URL's scheme and host: its path and query can
// hold keys, and the site is all a client needs to show its icon.
func serverOrigin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// askServerOrigins asks Claude for its servers' addresses, which the
// session's opening report leaves out.
func (c *conversation) askServerOrigins(sessionID string) {
	c.mu.Lock()
	asked := c.askedServerOrigins
	c.askedServerOrigins = true
	c.mu.Unlock()
	if asked || c.conn == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		// Only icons depend on it, so a failure is left for the next opening report.
		if _, err := c.conn.CallExtension(ctx, "_ao/session/mcp_status", map[string]any{"sessionId": sessionID}); err != nil {
			if c.log != nil {
				c.log.Debug("failed to query Claude MCP server origins", "err", err)
			}
			c.mu.Lock()
			c.askedServerOrigins = false
			c.mu.Unlock()
		}
	}()
}

func (c *conversation) reportClaudeToolServers(reported []claudeToolServer) {
	now := make(map[string]ports.ChatMCPServer, len(reported))
	order := make([]string, 0, len(reported))
	for _, server := range reported {
		if server.Name == "" || server.Name == claudeAdapterToolServer {
			continue
		}
		status := server.Status
		switch status {
		case "connected":
			status = "ready"
		case "pending":
			status = "starting"
		}
		if _, twice := now[server.Name]; !twice {
			order = append(order, server.Name)
		}
		report := claudeToolServerReport(server.Name, status, server.Error, server.FailureReason)
		report.Origin = serverOrigin(server.URL)
		now[server.Name] = report
	}
	c.mu.Lock()
	before := c.reportedServers
	for name, report := range now {
		if report.Origin == "" {
			report.Origin = before[name].Origin
			now[name] = report
		}
	}
	c.reportedServers = now
	c.mu.Unlock()
	var changed []ports.ChatMCPServer
	for _, name := range order {
		if prev, ok := before[name]; !ok || prev != now[name] {
			changed = append(changed, now[name])
		}
	}
	for _, name := range slices.Sorted(maps.Keys(before)) {
		if _, still := now[name]; !still && before[name].Status != "disabled" {
			changed = append(changed, ports.ChatMCPServer{Name: name, Status: "disabled", Origin: before[name].Origin})
		}
	}
	if len(changed) > 0 {
		c.emit(ports.ChatEvent{Kind: ports.ChatEventMCPServers, MCPServers: changed})
	}
}

const (
	claudeMCPServersMethod = "_ao/session/mcp_servers"
	claudeAIServerPrefix   = "claude.ai "
	mcpSignInElsewhere     = "signInElsewhere"
	mcpSignInFailed        = "signInFailed"
)

func claudeToolServerReport(name, status, cause, reason string) ports.ChatMCPServer {
	report := ports.ChatMCPServer{Name: name, Status: status, Error: cause}
	switch {
	case status == "needs-auth" && strings.HasPrefix(name, claudeAIServerPrefix):
		report.FailureReason = mcpSignInElsewhere
	case status == "needs-auth" && reason == mcpSignInFailed:
		report.FailureReason = mcpSignInFailed
	}
	return report
}

func (c *conversation) handleClaudeMCPServers(params json.RawMessage) error {
	var payload struct {
		SessionID  string             `json:"sessionId"`
		MCPServers []claudeToolServer `json:"mcp_servers"`
	}
	if err := json.Unmarshal(params, &payload); err != nil {
		return err
	}
	c.mu.Lock()
	sessionID := c.sessionID
	c.mu.Unlock()
	if sessionID != "" && payload.SessionID == sessionID {
		c.reportClaudeToolServers(payload.MCPServers)
	}
	return nil
}

// claudeSDKMessageMethod carries the raw Claude Agent SDK messages a session
// asked for with _meta.claudeCode.emitRawSDKMessages.
const claudeSDKMessageMethod = "_claude/sdkMessage"

// handleClaudeSDKMessage reports the SDK's running and idle states. Claude Code
// starts cycles on its own after an AO turn, for example to answer a finished
// background task, and those cycles have no ACP prompt, so no turn events.
func (c *conversation) handleClaudeSDKMessage(params json.RawMessage) error {
	var payload struct {
		SessionID string `json:"sessionId"`
		Message   struct {
			Type       string             `json:"type"`
			Subtype    string             `json:"subtype"`
			State      string             `json:"state"`
			MCPServers []claudeToolServer `json:"mcp_servers"`
			Suggestion string             `json:"suggestion"`
		} `json:"message"`
		Meta map[string]any `json:"_meta"`
	}
	if err := json.Unmarshal(params, &payload); err != nil {
		return err
	}
	suggestion := payload.Message.Type == "prompt_suggestion"
	c.mu.Lock()
	sessionID := c.sessionID
	c.mu.Unlock()
	if sessionID == "" || payload.SessionID != sessionID {
		return nil
	}
	// Only the live state means anything; history replay must not carry one.
	c.historyMu.Lock()
	loadingHistory := c.history != nil
	c.historyMu.Unlock()
	if loadingHistory {
		return nil
	}
	if c.host != nil && c.host.WorkChanged != nil {
		var work struct {
			Message struct {
				TaskID         string `json:"task_id"`
				TaskType       string `json:"task_type"`
				Subagent       string `json:"subagent_type"`
				Ambient        bool   `json:"ambient"`
				SkipTranscript bool   `json:"skip_transcript"`
				RunID          string `json:"run_id"`
				Description    string `json:"description"`
				Summary        string `json:"summary"`
				Result         string `json:"result"`
				IsError        bool   `json:"is_error"`
				Origin         struct {
					Kind string `json:"kind"`
				} `json:"origin"`
				Status string `json:"status"`
				Tasks  []struct {
					ID          string `json:"task_id"`
					Kind        string `json:"task_type"`
					RunID       string `json:"run_id"`
					Description string `json:"description"`
					Ambient     bool   `json:"ambient"`
				} `json:"tasks"`
				Patch struct {
					Status string `json:"status"`
				} `json:"patch"`
			} `json:"message"`
		}
		if err := json.Unmarshal(params, &work); err != nil {
			return err
		}
		var resultEvent *ports.ChatEvent
		c.mu.Lock()
		c.workState.LastActivity = time.Now()
		message := work.Message
		switch payload.Message.Type {
		case "result":
			c.workState.Results++
			detail, _ := json.Marshal(WorkResult{Sequence: c.workState.Results, Origin: message.Origin.Kind})
			resultEvent = &ports.ChatEvent{Kind: "work.result", ProviderTurnID: c.activeTurn, Detail: detail}
			c.workState.Refusal = ""
			if message.IsError {
				c.workState.Refusal = message.Result
			}
		case "system":
			switch payload.Message.Subtype {
			case "session_state_changed":
				switch payload.Message.State {
				case "running":
					c.workState.Running = true
				case "idle":
					c.workState.Running = false
					c.workState.Idles++
					c.workState.IdleAt = time.Now()
				}
			case "background_tasks_changed":
				kinds := make(map[string]string, len(message.Tasks))
				for _, task := range message.Tasks {
					if task.ID == "" {
						continue
					}
					known := c.nativeWorkTaskLocked(task.ID, task.RunID, task.Kind, task.Description)
					known.background, known.ended = true, false
					known.ambient = known.ambient || task.Ambient
					kinds[task.ID] = task.Kind
					c.observeNativeWorkTask(known)
				}
				for id, kind := range c.workTaskKinds {
					if _, alive := kinds[id]; !alive {
						c.finishWorkLocked(id, "", kind, "", "")
					}
				}
				c.workTaskKinds = kinds
			case "task_started":
				if message.TaskID != "" {
					task := c.nativeWorkTaskLocked(message.TaskID, message.RunID, message.TaskType, message.Description)
					if task.task.StartedAt == nil {
						now := time.Now()
						task.task.StartedAt = &now
					}
					task.ambient = task.ambient || message.Ambient || message.SkipTranscript
					if message.Subagent == "" {
						if c.workTaskKinds == nil {
							c.workTaskKinds = map[string]string{}
						}
						c.workTaskKinds[message.TaskID] = message.TaskType
					}
					c.observeNativeWorkTask(task)
				}
			case "task_notification":
				if task := c.workNativeTasks[message.TaskID]; task != nil {
					c.finishWorkLocked(message.TaskID, message.RunID, task.kind, message.Summary, backgroundSDKState(message.Status))
				}

			case "task_updated":
				if message.Patch.Status == "completed" || message.Patch.Status == "failed" || message.Patch.Status == "killed" {
					if task := c.workNativeTasks[message.TaskID]; task != nil {
						c.finishWorkLocked(message.TaskID, message.RunID, task.kind, "", backgroundSDKState(message.Patch.Status))
					}
				}
			}
		}
		c.mu.Unlock()
		if resultEvent != nil {
			c.emit(*resultEvent)
		}
	}
	if !suggestion && (payload.Message.Type != "system" || (payload.Message.Subtype != "session_state_changed" && payload.Message.Subtype != "init")) {
		if c.host != nil && c.host.WorkChanged != nil {
			c.reportWorkState()
		}
		return nil
	}
	if suggestion {
		if text := strings.TrimSpace(payload.Message.Suggestion); text != "" {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventPromptSuggestion, Text: text})
		}
		return nil
	}
	if payload.Message.Subtype == "init" {
		c.reportClaudeToolServers(payload.Message.MCPServers)
		if len(payload.Message.MCPServers) > 0 {
			c.askServerOrigins(sessionID)
		}
		return nil
	}
	var status domain.ThreadStatus
	switch payload.Message.State {
	case "running":
		status = domain.ThreadStatusActive
	case "idle":
		status = domain.ThreadStatusIdle
	default:
		// requires_action: the approval or input request already reports it.
		return nil
	}
	c.mu.Lock()
	c.providerReportsState = true
	c.mu.Unlock()
	if status == domain.ThreadStatusIdle {
		// The agent's own idle ends the cycle it ran without a prompt.
		c.endProviderCycle()
	}
	if c.host != nil && c.host.WorkChanged != nil {
		c.reportWorkState()
	}
	event := ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: status}}
	if eventID := stableACPEventID(payload.Meta); eventID != "" {
		event.ProviderEventID = eventID + ":0"
	}
	c.emit(event)
	if status == domain.ThreadStatusIdle && c.host != nil && c.host.WorkChanged != nil {
		c.emit(ports.ChatEvent{Kind: "work.idle"})
	}
	return nil
}

// processUpdate runs the full ACP -> AO normalization for one update: live
// notifications and replayed updates during the post-load drain.
func (c *conversation) processUpdate(params acpsdk.SessionNotification) error {
	return c.processUpdateFrom(params, nil)
}

// processUpdateFrom is processUpdate numbering its events' ids from
// eventIndex, which it advances, so the updates one notification was rewritten
// into give each event a distinct id. Nil numbers from 0.
func (c *conversation) processUpdateFrom(params acpsdk.SessionNotification, eventIndex *int) error {
	if c.prepareHistoryUpdate(params.Update) {
		return nil
	}
	if c.fileSubagentRun(params, eventIndex) || c.fileOnLaunchTurn(params) {
		return nil
	}
	update := params.Update
	// Outside a turn, the update belongs to the agent's own cycle. The turn is
	// read and the cycle entered under one hold of mu, so a turn starting in
	// between cannot find a cycle open, or this update's items in its maps.
	// cycleStateMu is held through a cycle update's events (see
	// emitEndedCycle), and otherwise only until the cycle check is done.
	replaying := c.historyReplayActive()
	if !replaying {
		c.cycleStateMu.Lock()
	}
	holdingCycleState := !replaying
	c.mu.Lock()
	sessionID := c.sessionID
	turnID := c.activeTurn
	sessionMatches := sessionID == "" || string(params.SessionId) == sessionID
	if sessionMatches && !replaying && c.host != nil && c.host.WorkChanged != nil {
		c.workState.LastActivity = time.Now()
	}
	var cycle *providerCycle
	opened := false
	if sessionMatches && turnID == "" && !replaying {
		cycle, opened = c.enterProviderCycleLocked(update)
	}
	c.mu.Unlock()
	if opened {
		c.emit(ports.ChatEvent{Kind: ports.ChatEventProviderState, ThreadState: &ports.ChatThreadState{Status: domain.ThreadStatusActive}})
	}
	if holdingCycleState {
		if cycle != nil {
			// Deferred first, so it runs last: after the late settles below.
			defer c.cycleStateMu.Unlock()
		} else {
			c.cycleStateMu.Unlock()
		}
	}
	if !sessionMatches {
		return errors.Errorf("ACP update for unexpected session %q", params.SessionId)
	}
	// itemTurn names this update's message and reasoning items: the turn's, or
	// in a cycle the cycle's, so each cycle gets items of its own.
	itemTurn := turnID
	if cycle != nil {
		itemTurn = cycle.id
		defer c.armProviderCycle(cycle, update)
	}
	sourceID := stableACPEventID(params.Meta)
	if eventIndex == nil {
		eventIndex = new(int)
	}
	emit := c.sourceEmitterAt(sourceID, eventIndex)

	providerOutputResumed := update.AgentMessageChunk != nil ||
		update.AgentThoughtChunk != nil ||
		update.ToolCall != nil ||
		update.Plan != nil
	if providerOutputResumed {
		c.completeProviderFailure(turnID, emit)
		c.settleFinishedCompaction(emit)
	}
	// History replay ends nothing early, so replayed event identities stay the same.
	inTurn := turnID != "" && cycle == nil && !replaying
	var ended []endedText
	var reopened []ports.ChatEvent
	switch {
	case update.AgentMessageChunk != nil:
		if c.agentNotice != nil && c.agentNotice(contentText(update.AgentMessageChunk.Content), update.AgentMessageChunk.Meta) {
			break
		}
		if c.steerAcknowledgement(turnID, contentText(update.AgentMessageChunk.Content)) {
			// The agent's note that it took a steer prompt; the "↳ Steered" mark
			// already says so.
			break
		}
		compactionTurn := turnID
		if c.host != nil {
			compactionTurn = itemTurn
		}
		if compactionTurn != "" && c.compactionMessage != nil && parentToolUseID(update.AgentMessageChunk.Meta) == "" && (c.harness != domain.HarnessClaudeCode || update.AgentMessageChunk.MessageId == nil) {
			if report, ok := c.compactionMessage(contentText(update.AgentMessageChunk.Content), update.AgentMessageChunk.Meta); ok &&
				c.reportCompaction(compactionTurn, report, emit) {
				break
			}
		}
		c.mu.Lock()
		isCompacting := c.compactingTurnID != "" && c.compactingTurnID == turnID
		c.mu.Unlock()
		if isCompacting {
			if delta := contentText(update.AgentMessageChunk.Content); delta != "" {
				c.mu.Lock()
				c.compactionSummary += delta
				c.mu.Unlock()
			}
			break
		}
		delta := contentText(update.AgentMessageChunk.Content)
		if delta == "" {
			break
		}
		parent := parentToolUseID(update.AgentMessageChunk.Meta)
		parentID := c.providerItemID(parent)
		if parentID != "" {
			// A steer goes to the parent turn, so a subagent's reply stays one
			// message.
			id := c.providerItemID(segmentedMessageID(update.AgentMessageChunk.MessageId, childScoped("assistant", parent), itemTurn, 0))
			follows, opensAgain := c.followTextItem(inTurn, parent, textItem{itemNested, id}, agentNamedItem(update.AgentMessageChunk.MessageId))
			ended = append(ended, follows...)
			if opensAgain {
				reopened = append(reopened, withTextEventID(nestedMessageStartedEvent(turnID, id, parentID),
					sourceID, "reopen", textItem{itemNested, id}))
			}
			existed, late := c.appendItemText(cycle, itemNested, id, parentID, delta)
			defer c.emitSettledCycle(late)
			detail, _ := json.Marshal(map[string]any{"parentProviderItemId": parentID, "nestedAgent": true})
			if !existed {
				emit(ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: turnID,
					ProviderItemID: id, ActivityKind: domain.ActivityKindMCPTool,
					ActivityStatus: domain.ActivityStatusRunning, Summary: "Subagent response", Detail: detail})
			}
			emit(ports.ChatEvent{Kind: ports.ChatEventActivityText, ProviderTurnID: turnID,
				ProviderItemID: id, Delta: delta})
			break
		}
		c.sealUnnamed(cycle, turnID, false, true, emit)
		id := c.resolveStreamItemID(cycle, turnID, itemTurn, itemMessage, update.AgentMessageChunk.MessageId, emit)
		// A reopened message needs no start event: the store re-streams it on the delta.
		follows, _ := c.followTextItem(inTurn, "", textItem{itemMessage, id}, agentNamedItem(update.AgentMessageChunk.MessageId))
		ended = append(ended, follows...)
		_, late := c.appendItemText(cycle, itemMessage, id, "", delta)
		defer c.emitSettledCycle(late)
		emit(ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderTurnID: turnID, ProviderItemID: id, Delta: delta})
	case update.AgentThoughtChunk != nil:
		c.mu.Lock()
		isCompacting := c.compactingTurnID != "" && c.compactingTurnID == turnID
		c.mu.Unlock()
		if isCompacting {
			break
		}
		delta := contentText(update.AgentThoughtChunk.Content)
		if delta == "" {
			break
		}
		parent := parentToolUseID(update.AgentThoughtChunk.Meta)
		var id string
		if parent != "" {
			// A child's reasoning is its own, apart from the parent's steers and
			// its open thought.
			id = c.providerItemID(segmentedMessageID(update.AgentThoughtChunk.MessageId, childScoped("thought", parent), itemTurn, 0))
		} else {
			c.sealUnnamed(cycle, turnID, true, false, emit)
			id = c.resolveStreamItemID(cycle, turnID, itemTurn, itemThought, update.AgentThoughtChunk.MessageId, emit)
		}
		parentID := c.providerItemID(parent)
		follows, opensAgain := c.followTextItem(inTurn, parent, textItem{itemThought, id}, agentNamedItem(update.AgentThoughtChunk.MessageId))
		ended = append(ended, follows...)
		if opensAgain {
			reopened = append(reopened, withTextEventID(reasoningStartedEvent(turnID, id, parentID),
				sourceID, "reopen", textItem{itemThought, id}))
		}
		// A child's reasoning files under its launch, also once settled.
		existed, late := c.appendItemText(cycle, itemThought, id, parentID, delta)
		defer c.emitSettledCycle(late)
		if !existed {
			started := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: turnID,
				ProviderItemID: id, ActivityKind: domain.ActivityKindReasoning,
				ActivityStatus: domain.ActivityStatusRunning, Summary: "Reasoning"}
			if parentID != "" {
				started.Detail = reasoningDetail(parentID)
			}
			emit(started)
		}
		emit(ports.ChatEvent{Kind: ports.ChatEventReasoningDelta, ProviderTurnID: turnID, ProviderItemID: id, Delta: delta})
	case update.ToolCall != nil:
		if parentToolUseID(update.ToolCall.Meta) == "" {
			c.sealUnnamed(cycle, turnID, true, true, emit)
		}
		tool := newToolState(update.ToolCall)
		if !replaying && (c.proc == nil || !c.proc.reconnected || turnID != "") {
			tool.startedAt = time.Now()
		}
		c.mu.Lock()
		c.tools[tool.id] = tool
		c.mu.Unlock()
		c.observeBackgroundTool(tool)
		ended = append(ended, c.endTextItem(inTurn, parentToolUseID(update.ToolCall.Meta))...)
		if toolTerminal(tool.status) {
			// A subagent's output ends with the tool call it runs under.
			ended = append(ended, c.endTextItem(inTurn, tool.id)...)
		}
		emit(c.toolEvent(turnID, tool, toolTerminal(tool.status)))
		c.emitDiffs(turnID, tool.id, c.toolDiffContent(tool), emit)
		c.observeChildLaunch(tool, sessionID)
		c.observeRecordedLaunch(tool)
		c.observeSubagentLaunch(turnID, tool, emit)
		c.noteAnnouncedLaunch(tool, turnID)
		c.observeStoredLaunch(tool, turnID, update.ToolCall.Content)
		c.noteLaunchTurn(tool, turnID)
		c.observeJournalLaunch(tool)
		c.observePendingQuestion(turnID, tool)
	case update.ToolCallUpdate != nil:
		c.mu.Lock()
		_, knownTool := c.tools[string(update.ToolCallUpdate.ToolCallId)]
		c.mu.Unlock()
		if !knownTool && parentToolUseID(update.ToolCallUpdate.Meta) == "" {
			c.sealUnnamed(cycle, turnID, true, true, emit)
		}
		tool := c.mergeToolUpdate(update.ToolCallUpdate)
		if delta := terminalOutput(update.ToolCallUpdate.Meta); delta != "" {
			emit(ports.ChatEvent{Kind: ports.ChatEventCommandOutputDelta, ProviderTurnID: turnID,
				ProviderItemID: c.providerItemID(tool.id), Delta: delta})
		}
		c.observeBackgroundTool(tool)
		if !knownTool {
			// An update for a tool never seen starting is that tool starting.
			ended = append(ended, c.endTextItem(inTurn, parentToolUseID(update.ToolCallUpdate.Meta))...)
		}
		if toolTerminal(tool.status) {
			ended = append(ended, c.endTextItem(inTurn, tool.id)...)
		}
		emit(c.toolEvent(turnID, tool, toolTerminal(tool.status)))
		c.emitDiffs(turnID, tool.id, c.toolDiffContent(tool), emit)
		c.observeChildLaunch(tool, sessionID)
		c.observeRecordedLaunch(tool)
		c.observeSubagentLaunch(turnID, tool, emit)
		c.noteAnnouncedLaunch(tool, turnID)
		c.observeStoredLaunch(tool, turnID, update.ToolCallUpdate.Content)
		c.noteLaunchTurn(tool, turnID)
		c.observeJournalLaunch(tool)
		c.observePendingQuestion(turnID, tool)
	case update.Plan != nil:
		plan := normalizePlan(update.Plan.Entries)
		ended = append(ended, c.endTextItem(inTurn, parentToolUseID(update.Plan.Meta))...)
		plan.SpansTurns = c.plansSpanTurns
		emit(ports.ChatEvent{Kind: ports.ChatEventPlanUpdated, ProviderTurnID: turnID, Plan: plan})
	case update.SessionInfoUpdate != nil:
		if update.SessionInfoUpdate.Title != nil {
			if title, ok := providerTitle(*update.SessionInfoUpdate.Title); ok {
				emit(ports.ChatEvent{Kind: ports.ChatEventThreadRenamed, Title: title})
			}
		}
		if turnID != "" {
			// A retry or limit notice is live status. The live run already stored
			// and settled it; replayed into a reconstructed turn it would come back
			// as a new running row (direct connections give it a fresh id) on a turn
			// that has long ended, spinning in every client.
			if !c.historyReplayActive() {
				if event, ok := c.sessionFailureEvent(turnID, sourceID, update.SessionInfoUpdate.Meta); ok {
					emit(event)
				}
			}
			c.trackCompactionStatus(turnID, update.SessionInfoUpdate.Meta, emit)
		} else if cycle != nil {
			// A compaction the agent runs between prompts, as when a background
			// task wakes it: tracked by its cycle, its row turn-less like the rest.
			c.trackCompactionStatus(cycle.id, update.SessionInfoUpdate.Meta, emit)
		}
	case update.CurrentModeUpdate != nil:
		modeID := string(update.CurrentModeUpdate.CurrentModeId)
		c.mu.Lock()
		c.appliedMode = modeID
		c.nativeMode = modeID
		c.mu.Unlock()
		if modeID != "" && c.applyAcceptedConfigOption("mode", ports.ChatConfigOptionValue{Select: modeID}) && !c.historyReplayActive() {
			emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
		}
	case update.ConfigOptionUpdate != nil:
		// The update is a complete replacement, not a delta. Model changes can
		// rebuild effort and fast-mode choices, including removing an option.
		changed := c.replaceConfigOptions(update.ConfigOptionUpdate.ConfigOptions)
		if changed && !c.historyReplayActive() {
			emit(ports.ChatEvent{Kind: ports.ChatEventConfigOptions})
		}
	case update.AvailableCommandsUpdate != nil:
		// Like config options, ACP command updates replace the entire catalog. The
		// provider may discover project commands after session setup or remove one
		// when its configuration changes, so retaining absent entries is wrong.
		c.replaceAvailableCommands(update.AvailableCommandsUpdate.AvailableCommands)
	case update.UsageUpdate != nil:
		c.trackContext(itemTurn, int64(update.UsageUpdate.Used), int64(update.UsageUpdate.Size))
		c.settleFinishedCompaction(emit)
		usage := &ports.ChatUsage{
			ContextUsed: int64(update.UsageUpdate.Used), ContextWindow: int64(update.UsageUpdate.Size),
			ContextKnown: true,
		}
		if update.UsageUpdate.Cost != nil {
			cost := update.UsageUpdate.Cost.Amount
			usage.Cost = &cost
			usage.Currency = update.UsageUpdate.Cost.Currency
		}
		emit(ports.ChatEvent{Kind: ports.ChatEventUsage, Usage: usage})
		if limits := claudeRateLimits(update.UsageUpdate.Meta); limits != nil {
			emit(ports.ChatEvent{Kind: ports.ChatEventRateLimits, RateLimits: limits})
		}
		c.trackClaudeRateLimit(update.UsageUpdate.Meta, time.Now())
	}
	// Named apart from the frame's numbered events, which keep the indices an
	// earlier version journaled, a rewrite's later updates' included.
	for _, event := range reopened {
		c.emit(event)
	}
	c.completeEndedText(turnID, sourceID, ended)
	return nil
}

// sourceEmitter emits the events one provider notification produces. A
// notification the persistent host journaled carries a stable id, and each of
// its events is numbered under it so a replay of the same frame is recognised.
func (c *conversation) sourceEmitter(sourceID string) func(ports.ChatEvent) {
	return c.sourceEmitterAt(sourceID, new(int))
}

// sourceEmitterAt is sourceEmitter numbering from sourceIndex, which the
// updates a binding's rewrite made of one notification share.
func (c *conversation) sourceEmitterAt(sourceID string, sourceIndex *int) func(ports.ChatEvent) {
	return func(event ports.ChatEvent) {
		if sourceID != "" {
			event.ProviderEventID = fmt.Sprintf("%s:%d", sourceID, *sourceIndex)
			*sourceIndex++
		}
		c.emit(event)
	}
}

func stableACPEventID(meta map[string]any) string {
	eventID, _ := meta[persistenthost.ACPEventIDMetaKey].(string)
	return strings.TrimSpace(eventID)
}

func contentText(content acpsdk.ContentBlock) string {
	if content.Text == nil {
		return ""
	}
	return content.Text.Text
}

// childScoped is a fallback item prefix for a child's message or reasoning,
// named by the launch it files under, so each child's text is its own and not
// the parent's or another child's in the same turn. A parent's is unchanged.
func childScoped(prefix, parent string) string {
	if parent == "" {
		return prefix
	}
	return prefix + "-" + lengthPrefixedTuple("child", parent)
}

func (c *conversation) resetTurnItemsLocked() {
	c.clearNativeTools()
	c.messages = make(map[string]string)
	c.steerSegment = 0
	c.messageSegment = 0
	c.thoughtSegment = 0
	c.openUnnamedMessage = ""
	c.openUnnamedThought = ""
	c.thoughts = make(map[string]string)
	c.thoughtParents = make(map[string]string)
	c.nestedMessages = make(map[string]nestedMessageState)
	c.textStreams, c.settledText = nil, nil
	c.tools = make(map[string]*toolState)
}

// resolveStreamItemID returns the provider item ID for a top-level streamed
// assistant message or thought. When the agent omits messageId, it tracks the
// open unnamed item so subsequent steers or intervening tool calls start a new
// timeline entry instead of appending into an earlier one.
func (c *conversation) resolveStreamItemID(
	cycle *providerCycle,
	turnID, itemTurn string,
	kind itemKind,
	rawID *string,
	emit func(ports.ChatEvent),
) string {
	if rawID != nil && *rawID != "" {
		// A named item interleaves like a tool call: later unnamed chunks of the
		// same kind start a new item instead of reopening the one before it.
		c.sealUnnamed(cycle, turnID, kind == itemMessage, kind == itemThought, emit)
		return c.providerItemID(*rawID)
	}
	prefix := "assistant"
	if kind == itemThought {
		prefix = "thought"
	}
	var id, prevID, prevText string
	c.mu.Lock()
	var segment int
	if cycle != nil {
		if kind == itemThought {
			segment = cycle.thoughtSegment
		} else {
			segment = cycle.messageSegment
		}
		id = c.providerItemID(segmentedMessageID(nil, prefix, itemTurn, segment))
		if c.cycle == cycle {
			if kind == itemThought {
				cycle.openUnnamedThought = id
			} else {
				cycle.openUnnamedMessage = id
			}
		}
	} else {
		if kind == itemThought {
			segment = c.steerSegment + c.thoughtSegment
		} else {
			segment = c.steerSegment + c.messageSegment
		}
		id = c.providerItemID(segmentedMessageID(nil, prefix, itemTurn, segment))
		if kind == itemThought {
			if c.openUnnamedThought != "" && c.openUnnamedThought != id {
				prevID = c.openUnnamedThought
				prevText = c.thoughts[prevID]
				delete(c.thoughts, prevID)
			}
			c.openUnnamedThought = id
		} else {
			if c.openUnnamedMessage != "" && c.openUnnamedMessage != id {
				prevID = c.openUnnamedMessage
				prevText = c.messages[prevID]
				delete(c.messages, prevID)
			}
			c.openUnnamedMessage = id
		}
	}
	c.mu.Unlock()
	if prevID != "" {
		if kind == itemThought {
			emit(ports.ChatEvent{
				Kind:           ports.ChatEventActivityCompleted,
				ProviderTurnID: turnID,
				ProviderItemID: prevID,
				ActivityKind:   domain.ActivityKindReasoning,
				ActivityStatus: domain.ActivityStatusCompleted,
				Summary:        "Reasoning",
				Text:           prevText,
			})
		} else {
			emit(ports.ChatEvent{
				Kind:           ports.ChatEventMessageCompleted,
				ProviderTurnID: turnID,
				ProviderItemID: prevID,
				Text:           prevText,
			})
		}
	}
	return id
}

// sealUnnamed completes any open id-less assistant message or thought when an
// interleaving timeline item arrives (such as a tool call or a switch between
// reasoning and prose) and advances its segment counter so later id-less chunks
// begin a new timeline item after the interleaving work.
func (c *conversation) sealUnnamed(
	cycle *providerCycle,
	turnID string,
	sealMessage, sealThought bool,
	emit func(ports.ChatEvent),
) {
	var msgID, msgText string
	var thoughtID, thoughtText string
	c.mu.Lock()
	if cycle != nil {
		if c.cycle == cycle {
			if sealMessage && cycle.openUnnamedMessage != "" {
				msgID = cycle.openUnnamedMessage
				msgText = c.messages[msgID]
				delete(c.messages, msgID)
				if _, nested := c.nestedMessages[msgID]; !nested {
					delete(cycle.items, msgID)
				}
				cycle.openUnnamedMessage = ""
				cycle.messageSegment++
			}
			if sealThought && cycle.openUnnamedThought != "" {
				thoughtID = cycle.openUnnamedThought
				thoughtText = c.thoughts[thoughtID]
				delete(c.thoughts, thoughtID)
				delete(cycle.items, thoughtID)
				cycle.openUnnamedThought = ""
				cycle.thoughtSegment++
			}
		}
	} else {
		if sealMessage && c.openUnnamedMessage != "" {
			msgID = c.openUnnamedMessage
			msgText = c.messages[msgID]
			delete(c.messages, msgID)
			c.openUnnamedMessage = ""
			c.messageSegment++
		}
		if sealThought && c.openUnnamedThought != "" {
			thoughtID = c.openUnnamedThought
			thoughtText = c.thoughts[thoughtID]
			delete(c.thoughts, thoughtID)
			c.openUnnamedThought = ""
			c.thoughtSegment++
		}
	}
	c.mu.Unlock()
	if msgID != "" {
		emit(ports.ChatEvent{
			Kind:           ports.ChatEventMessageCompleted,
			ProviderTurnID: turnID,
			ProviderItemID: msgID,
			Text:           msgText,
		})
	}
	if thoughtID != "" {
		emit(ports.ChatEvent{
			Kind:           ports.ChatEventActivityCompleted,
			ProviderTurnID: turnID,
			ProviderItemID: thoughtID,
			ActivityKind:   domain.ActivityKindReasoning,
			ActivityStatus: domain.ActivityStatusCompleted,
			Summary:        "Reasoning",
			Text:           thoughtText,
		})
	}
}

// segmentedMessageID names a streamed message. An agent that sends no message
// id streams without provider-assigned ids, so each steer or interleaving item
// starts a new segment: otherwise later prose would grow an earlier message
// above the steer or tool calls in the timeline.
func segmentedMessageID(id *string, prefix, turnID string, segment int) string {
	if id != nil && *id != "" {
		return *id
	}
	if segment > 0 {
		return fmt.Sprintf("%s-%s-%d", prefix, turnID, segment)
	}
	return prefix + "-" + turnID
}

func newToolState(call *acpsdk.SessionUpdateToolCall) *toolState {
	return &toolState{
		id: string(call.ToolCallId), title: call.Title,
		kind: call.Kind, status: call.Status,
		locations: call.Locations, content: call.Content,
		rawInput: call.RawInput, rawOutput: call.RawOutput,
		meta: cloneMeta(call.Meta),
	}
}

func (c *conversation) mergeToolUpdate(update *acpsdk.SessionToolCallUpdate) *toolState {
	c.mu.Lock()
	defer c.mu.Unlock()
	tool := mergeToolState(c.tools, update)
	if tool.startedAt.IsZero() && !c.historyReplayActive() && (c.proc == nil || !c.proc.reconnected || c.activeTurn != "") {
		now := time.Now()
		tool.startedAt = now
		if canonical := c.tools[string(update.ToolCallId)]; canonical != nil {
			canonical.startedAt = now
		}
	}
	return tool
}

// mergeToolState applies one update to the tool it names in tools and returns a
// snapshot. The caller holds c.mu.
func mergeToolState(tools map[string]*toolState, update *acpsdk.SessionToolCallUpdate) *toolState {
	id := string(update.ToolCallId)
	tool := tools[id]
	if tool == nil {
		tool = &toolState{id: id}
		tools[id] = tool
	}
	applyToolUpdate(tool, update)
	snapshot := *tool
	return &snapshot
}

// applyToolUpdate applies one update to the tool it names.
func applyToolUpdate(tool *toolState, update *acpsdk.SessionToolCallUpdate) {
	if update.Title != nil {
		tool.title = *update.Title
	}
	if update.Kind != nil {
		tool.kind = *update.Kind
	}
	if update.Status != nil {
		tool.status = *update.Status
	}
	if update.Locations != nil {
		tool.locations = update.Locations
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
	tool.meta = mergeMeta(tool.meta, update.Meta)
	if delta := terminalOutput(update.Meta); delta != "" {
		tool.terminalOutput += delta
	}
}

func (c *conversation) toolEvent(turnID string, tool *toolState, completed bool) ports.ChatEvent {
	output := toolOutputText(withoutImageData(tool.rawOutput))
	if tool.terminalOutput != "" {
		output = tool.terminalOutput
	}
	activityKind := activityKindFromTool(tool.kind)
	// Read before the output is cut to its end, which can drop the header.
	agyExit, hasAgyExit := 0, false
	if c.harness == domain.HarnessAgy && activityKind == domain.ActivityKindCommand {
		agyExit, hasAgyExit = agyExitCode(output)
	}
	// The detail is rewritten on every tool update and carried by every snapshot,
	// so a page an agent hands html_render and the screenshot html_preview hands
	// back are not stored whole, and neither is output or a diff that a provider
	// re-sends in full on every update.
	output, outputCut := commanddetail.TailChars(output, commanddetail.MaxOutputChars)
	var content any = contentWithoutImageData(tool.content)
	wsQuery, wsURLs := webSearchActionDetail(tool.kind, tool.rawOutput)
	if len(tool.content) == 0 && len(wsURLs) > 0 {
		content = []map[string]any{{
			"type":    "content",
			"content": map[string]any{"type": "text", "text": strings.Join(wsURLs, "\n")},
		}}
	}
	if activityKind != domain.ActivityKindMCPTool {
		// Only an MCP-style row renders its content, and for a read or a fetch that
		// is all the timeline shows of the result. Other rows render other fields (a
		// command its output, a file change its files), so their content is held to
		// the tool payload cap.
		content = cappedPayload(content)
	}
	detailMap := map[string]any{
		"protocol": "acp", "toolKind": tool.kind, "locations": tool.locations,
		"input": cappedPayload(tool.rawInput), "output": output, "content": content,
	}
	if wsQuery != "" {
		detailMap["query"] = wsQuery
	}
	if outputCut {
		detailMap["outputTruncated"] = true
	}
	if c.harness == domain.HarnessHermes {
		// Hermes omits tool payloads on delegation updates. Keep those fields
		// absent, and use the timeline's arguments key without changing other
		// ACP providers' persisted input contract.
		delete(detailMap, "input")
		if input, err := json.Marshal(tool.rawInput); err == nil && string(input) != "null" {
			detailMap["arguments"] = cappedPayload(tool.rawInput)
		}
		if len(tool.locations) == 0 {
			delete(detailMap, "locations")
		}
		if len(tool.content) == 0 && len(wsURLs) == 0 {
			delete(detailMap, "content")
		}
	}
	if activityKind == domain.ActivityKindFileChange {
		files := make([]map[string]any, 0)
		for _, item := range c.toolDiffContent(tool) {
			if item.Diff == nil {
				continue
			}
			stats := diffFileFromSnapshot(item.Diff.Path, item.Diff.OldText, item.Diff.NewText)
			patch := acpFilePatch(item.Diff.Path, item.Diff.OldText, item.Diff.NewText)
			file := map[string]any{
				"path": item.Diff.Path, "status": stats.Status,
				"additions": stats.Additions, "deletions": stats.Deletions,
				"patch": patch, "oldText": item.Diff.OldText, "newText": item.Diff.NewText,
			}
			if len(patch) > commanddetail.MaxPatchChars {
				// A client reads the full texts only for a file with no patch, so
				// past the cap they are not stored.
				capped, cut := cappedACPPatch(item.Diff.Path, item.Diff.OldText, item.Diff.NewText)
				file["patch"] = capped
				if cut {
					file["patchTruncated"] = true
				}
				delete(file, "oldText")
				delete(file, "newText")
			}
			files = append(files, file)
		}
		if len(files) > 0 {
			detailMap["files"] = files
		}
	}
	if claude := nestedMap(tool.meta, "claudeCode"); claude != nil {
		copyDetail(detailMap, claude, "toolName", "providerToolName")
		if parentID, ok := claude["parentToolUseId"].(string); ok && parentID != "" {
			detailMap["parentProviderItemId"] = c.providerItemID(parentID)
		}
		copyDetail(detailMap, claude, "subagent", "nestedAgent")
		copyDetail(detailMap, claude, "background", "background")
		copyDetail(detailMap, claude, "subagentType", "subagentType")
		copyDetail(detailMap, claude, "subagentRetry", "subagentRetry")
		if title, ok := claude["title"].(string); ok && strings.TrimSpace(title) != "" {
			detailMap["providerTitle"] = title
		}
	}
	c.decorateSubagentLaunch(tool, detailMap)
	c.decorateRecordedLaunch(tool, detailMap)
	if tool.parentID != "" {
		detailMap["parentProviderItemId"] = c.providerItemID(tool.parentID)
	}
	openCodeLaunchDetail(c.harness, tool, detailMap)
	if terminal := nestedMap(tool.meta, "terminal_info"); terminal != nil {
		copyDetail(detailMap, terminal, "terminal_id", "terminalId")
	}
	if terminal := nestedMap(tool.meta, "terminal_exit"); terminal != nil {
		copyDetail(detailMap, terminal, "exit_code", "exitCode")
		copyDetail(detailMap, terminal, "signal", "signal")
	}
	if activityKind == domain.ActivityKindCommand {
		// OpenCode includes the shell result in rawOutput.metadata.exit, even
		// when ACP marks the tool call completed. Preserve it separately from
		// output text; an explicit terminal_exit remains authoritative.
		if _, exists := detailMap["exitCode"]; !exists {
			if raw, ok := tool.rawOutput.(map[string]any); ok {
				if exit, ok := number(nestedMap(raw, "metadata")["exit"]); ok &&
					!math.IsNaN(exit) && !math.IsInf(exit, 0) && math.Trunc(exit) == exit {
					detailMap["exitCode"] = exit
				}
			}
		}
		// Antigravity marks a command completed whatever it exited with and
		// names the exit code only in its result text.
		if _, exists := detailMap["exitCode"]; !exists && hasAgyExit {
			detailMap["exitCode"] = agyExit
		}
		if rawCommand := rawCommandFromInput(tool.rawInput); rawCommand != "" {
			// The neutral command-detail contract (`detail.command`) is what the
			// chat timeline renders as the row's subject. rawInput is a
			// provider-shaped object (claude-code Bash: {"command": "..."}); the
			// codex driver sets this key directly, and ACP-backed harnesses must
			// too or the UI can only ever say "Ran command".
			detailMap["command"] = commanddetail.UnwrapShell(rawCommand)
			// Keep the exact provider value beside the display form. The timeline is
			// an audit surface, so callers must be able to recover what actually ran
			// even when a provider wraps it in a shell invocation.
			detailMap["rawCommand"] = rawCommand
		}
	}
	c.decorateAnnouncedLaunch(tool, detailMap)
	c.decorateStoredLaunch(tool, detailMap)
	if name := c.launchToolName(tool); name != "" {
		detailMap["providerToolName"] = name
	}
	detail, _ := json.Marshal(detailMap)
	status := activityStatusFromTool(tool.status)
	if completed && activityKind == domain.ActivityKindCommand && status == domain.ActivityStatusCompleted {
		if exit, ok := number(detailMap["exitCode"]); ok && exit != 0 {
			status = domain.ActivityStatusFailed
		}
	}
	kind := ports.ChatEventActivityStarted
	if completed {
		kind = ports.ChatEventActivityCompleted
	}
	summary := strings.TrimSpace(tool.title)
	if summary == "" {
		summary = "Agent tool"
	}
	return ports.ChatEvent{
		Kind: kind, ProviderTurnID: turnID, ProviderItemID: c.providerItemID(tool.id),
		ActivityKind: activityKind, ActivityStatus: status,
		Summary: summary, Detail: detail,
	}
}

func acpFilePatch(path string, oldText *string, newText string) string {
	oldLines, newLines := acpPatchLines(oldText, newText)
	return acpPatch(path, oldLines, newLines)
}

func acpPatchLines(oldText *string, newText string) (oldLines, newLines []string) {
	oldLines = []string{}
	if oldText != nil {
		oldLines = strings.Split(strings.ReplaceAll(*oldText, "\r\n", "\n"), "\n")
	}
	return oldLines, strings.Split(strings.ReplaceAll(newText, "\r\n", "\n"), "\n")
}

// cappedACPPatch is the patch for a file past the per-file cap. The full form lists
// every old line before any new one, so cutting it would keep only removals and read
// as though the file had been emptied. Lines both sides share at the start and the
// end are dropped first; if the rest still does not fit, the removed and the added
// lines share the budget, each side keeping its first lines. Reports whether any of
// the change itself was cut.
func cappedACPPatch(path string, oldText *string, newText string) (string, bool) {
	oldLines, newLines := acpPatchLines(oldText, newText)
	for len(oldLines) > 0 && len(newLines) > 0 && oldLines[0] == newLines[0] {
		oldLines, newLines = oldLines[1:], newLines[1:]
	}
	for len(oldLines) > 0 && len(newLines) > 0 && oldLines[len(oldLines)-1] == newLines[len(newLines)-1] {
		oldLines, newLines = oldLines[:len(oldLines)-1], newLines[:len(newLines)-1]
	}
	// The full path is stored separately; reserve room for both sides of the change.
	if len(path) > commanddetail.MaxPatchChars/4 {
		path = commanddetail.Head(path, commanddetail.MaxPatchChars/4-3) + "..."
	}
	if patch := acpPatch(path, oldLines, newLines); len(patch) <= commanddetail.MaxPatchChars {
		return patch, false
	}
	budget := commanddetail.MaxPatchChars - len(acpPatch(path, nil, nil))
	// Half each, and whatever one side does not need goes to the other.
	oldBudget := max(min(patchLinesSize(oldLines), budget/2), budget-patchLinesSize(newLines))
	return acpPatch(path, keepPatchLines(oldLines, oldBudget), keepPatchLines(newLines, budget-oldBudget)), true
}

// patchLinesSize is what lines add to a patch: each line, its marker and a newline.
func patchLinesSize(lines []string) int {
	size := 0
	for _, line := range lines {
		size += len(line) + 2
	}
	return size
}

// keepPatchLines keeps the first lines that fit in budget bytes of patch. A first
// line that alone does not fit is cut on a character boundary.
func keepPatchLines(lines []string, budget int) []string {
	kept := 0
	for _, line := range lines {
		if len(line)+2 > budget {
			break
		}
		budget -= len(line) + 2
		kept++
	}
	if kept == 0 && len(lines) > 0 && budget > 2 {
		return []string{commanddetail.Head(lines[0], budget-2)}
	}
	return lines[:kept]
}

func acpPatch(path string, oldLines, newLines []string) string {
	lines := make([]string, 0, 2+len(oldLines)+len(newLines))
	lines = append(lines, "--- "+path, "+++ "+path)
	for _, line := range oldLines {
		lines = append(lines, "-"+line)
	}
	for _, line := range newLines {
		lines = append(lines, "+"+line)
	}
	return strings.Join(lines, "\n")
}

// cappedPayload keeps a tool payload (its input, or content its row does not
// render) only while it fits the tool payload cap, as the Codex driver does for
// MCP arguments and results.
func cappedPayload(raw any) any {
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	return commanddetail.TruncatedJSON(encoded)
}

// imageStub stands in for an image block. Its base64 data would be stored as
// text and printed as text when the row is expanded; bytes is its length.
func imageStub(mimeType any, data string) map[string]any {
	return map[string]any{"type": "image", "mimeType": mimeType, "bytes": len(data)}
}

// contentWithoutImageData keeps a tool's content blocks, text included, and
// replaces each image block with imageStub.
func contentWithoutImageData(content []acpsdk.ToolCallContent) []any {
	if content == nil {
		return nil
	}
	out := make([]any, len(content))
	for i, item := range content {
		if item.Content != nil && item.Content.Content.Image != nil {
			image := item.Content.Content.Image
			out[i] = map[string]any{"type": "content", "content": imageStub(image.MimeType, image.Data)}
			continue
		}
		out[i] = item
	}
	return out
}

// withoutImageData replaces every image block in a decoded JSON value with
// imageStub: MCP's {type:"image", data, mimeType} and the Anthropic
// {type:"image", source:{type:"base64", media_type, data}} that
// claude-agent-acp passes through as rawOutput.
func withoutImageData(value any) any {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = withoutImageData(item)
		}
		return out
	case map[string]any:
		if v["type"] == "image" {
			if data, ok := v["data"].(string); ok {
				return imageStub(v["mimeType"], data)
			}
			if source, ok := v["source"].(map[string]any); ok {
				if data, ok := source["data"].(string); ok {
					return imageStub(source["media_type"], data)
				}
			}
		}
		out := make(map[string]any, len(v))
		for key, item := range v {
			out[key] = withoutImageData(item)
		}
		return out
	}
	return value
}

// toolOutputText translates ACP's provider-defined rawOutput into AO's neutral
// command-detail contract, where output is always text. ACP deliberately permits
// any JSON value here; OpenCode, for example, wraps the text as
// {"output":"...","metadata":{...}}. Persisting that object unchanged makes the
// typed frontend contract untrue and crashes text-only renderers such as ANSI
// cleanup.
func toolOutputText(raw any) string {
	switch value := raw.(type) {
	case nil:
		return ""
	case string:
		return value
	case map[string]any:
		for _, key := range []string{"output", "text", "error"} {
			if text := toolOutputText(value[key]); text != "" {
				return text
			}
		}
		if text := toolOutputText(value["metadata"]); text != "" {
			return text
		}
	}

	encoded, err := json.Marshal(raw)
	if err != nil || string(encoded) == "null" {
		return ""
	}
	return string(encoded)
}

const maxWebSearchURLs = 20
const maxWebSearchQueryBytes = 1024
const maxWebSearchURLBytes = 2048

// webSearchActionDetail extracts the search query and bounded deduplicated
// source URLs from an ACP tool's rawOutput.action object (used by Grok web search).
func webSearchActionDetail(toolKind acpsdk.ToolKind, raw any) (string, []string) {
	if toolKind != acpsdk.ToolKindFetch && toolKind != acpsdk.ToolKindSearch {
		return "", nil
	}
	rawMap, ok := raw.(map[string]any)
	if !ok {
		return "", nil
	}
	action := nestedMap(rawMap, "action")
	if action == nil {
		return "", nil
	}
	kind, ok := action["type"].(string)
	if !ok {
		return "", nil
	}
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "search", "web_search", "websearch":
	default:
		return "", nil
	}
	var query string
	if q, ok := action["query"].(string); ok {
		query = cappedWebSearchQuery(q)
	}
	if query == "" {
		if queries, ok := action["queries"].([]any); ok {
			for _, item := range queries {
				if q, ok := item.(string); ok && strings.TrimSpace(q) != "" {
					query = cappedWebSearchQuery(q)
					break
				}
			}
		}
	}
	seen := make(map[string]struct{})
	var urls []string
	addURL := func(rawURL string) {
		u := strings.TrimSpace(rawURL)
		if u == "" || len(urls) >= maxWebSearchURLs || len(u) > maxWebSearchURLBytes {
			return
		}
		lower := strings.ToLower(u)
		var dedupeKey string
		switch {
		case strings.HasPrefix(lower, "http://"):
			dedupeKey = "http://" + u[len("http://"):]
		case strings.HasPrefix(lower, "https://"):
			dedupeKey = "https://" + u[len("https://"):]
		default:
			return
		}
		if _, dup := seen[dedupeKey]; dup {
			return
		}
		seen[dedupeKey] = struct{}{}
		urls = append(urls, u)
	}
	for _, listKey := range []string{"sources", "results", "urls"} {
		items, ok := action[listKey].([]any)
		if !ok {
			continue
		}
		for _, item := range items {
			switch v := item.(type) {
			case string:
				addURL(v)
			case map[string]any:
				if u, ok := v["url"].(string); ok {
					addURL(u)
				}
			}
		}
	}
	if u, ok := action["url"].(string); ok {
		addURL(u)
	}
	return query, urls
}

func cappedWebSearchQuery(query string) string {
	query = strings.TrimSpace(query)
	if len(query) <= maxWebSearchQueryBytes {
		return query
	}
	return commanddetail.Head(query, maxWebSearchQueryBytes-3) + "..."
}

// rawCommandFromInput extracts the verbatim shell command from a tool's
// provider-defined rawInput so execute activities can carry AO's neutral command
// detail without making the provider object itself part of that contract.
// Providers wrap the command differently (claude-code Bash uses
// {"command": "..."}); anything unrecognizable stays empty rather than putting
// a provider DTO on the wire as if it were the command.
func rawCommandFromInput(raw any) string {
	value, ok := raw.(map[string]any)
	if !ok {
		return ""
	}
	// Antigravity's run_command names its command line CommandLine.
	for _, key := range []string{"command", "cmd", "CommandLine"} {
		if text, ok := value[key].(string); ok && strings.TrimSpace(text) != "" {
			return text
		}
	}
	return ""
}

var agyExitLine = regexp.MustCompile(`(?m)^Command exited with code (-?\d+)\.\s*$`)

// agyExitCode reads the exit code from the header Antigravity's run_command
// puts ahead of "Command output:" in its result text. The command's own output
// follows that marker and is not searched, so it cannot stand in for the header.
func agyExitCode(output string) (int, bool) {
	header := ""
	if !strings.HasPrefix(output, "Command output:") {
		header, _, _ = strings.Cut(output, "\nCommand output:")
	}
	match := agyExitLine.FindStringSubmatch(header)
	if match == nil {
		return 0, false
	}
	code, err := strconv.Atoi(match[1])
	return code, err == nil
}

func parentToolUseID(meta map[string]any) string {
	claude := nestedMap(meta, "claudeCode")
	if claude == nil {
		return ""
	}
	value, _ := claude["parentToolUseId"].(string)
	return value
}

func terminalOutput(meta map[string]any) string {
	terminal := nestedMap(meta, "terminal_output")
	if terminal == nil {
		return ""
	}
	value, _ := terminal["data"].(string)
	return value
}

func nestedMap(meta map[string]any, key string) map[string]any {
	if meta == nil {
		return nil
	}
	value, _ := meta[key].(map[string]any)
	return value
}

// sessionFailureEvent translates the retry/failure extension advertised by
// claude-agent-acp into an ordinary durable activity. The extension is parsed at
// the ACP boundary so neither the service nor the renderer depends on its vendor
// namespace. A stable provider item id makes successive retry attempts update one
// row; settling the enclosing turn then settles this running status with it.
func (c *conversation) sessionFailureEvent(
	turnID, sourceID string,
	meta map[string]any,
) (ports.ChatEvent, bool) {
	failure := sessionFailure(meta)
	if failure == nil {
		return ports.ChatEvent{}, false
	}
	title, _ := failure["title"].(string)
	title = strings.TrimSpace(title)

	detailMap := map[string]any{"event": "provider.failure"}
	for _, key := range []string{"category", "severity"} {
		if value, ok := failure[key].(string); ok && strings.TrimSpace(value) != "" {
			detailMap[key] = strings.TrimSpace(value)
		}
	}
	if details, ok := failure["details"].(string); ok && strings.TrimSpace(details) != "" {
		detailMap["text"] = strings.TrimSpace(details)
	}
	if revision, ok := number(failure["revision"]); ok && revision >= 0 {
		detailMap["revision"] = revision
	}
	detail, _ := json.Marshal(detailMap)
	event := ports.ChatEvent{
		Kind:           ports.ChatEventActivityStarted,
		ProviderTurnID: turnID,
		ActivityKind:   domain.ActivityKindSystem,
		ActivityStatus: domain.ActivityStatusRunning,
		Summary:        title,
		Detail:         detail,
	}
	c.mu.Lock()
	if c.providerFailure != nil && c.providerFailure.ProviderTurnID == turnID {
		event.ProviderItemID = c.providerFailure.ProviderItemID
	} else {
		// One row per uninterrupted retry episode. Host identity survives replay;
		// direct connections have no replay ID and need a fresh local identity.
		if sourceID == "" {
			sourceID = uuid.NewString()
		}
		event.ProviderItemID = c.providerItemID("session-failure:" + sourceID)
	}
	c.providerFailure = &event
	c.mu.Unlock()
	return event, true
}

func sessionFailure(meta map[string]any) map[string]any {
	air := nestedMap(nestedMap(meta, "jetbrains"), "air")
	version, versionOK := number(air["version"])
	failure := nestedMap(air, "sessionFailure")
	id, _ := failure["id"].(string)
	title, _ := failure["title"].(string)
	if !versionOK || version < 1 || strings.TrimSpace(id) == "" || strings.TrimSpace(title) == "" {
		return nil
	}
	return failure
}

// AIR sends no recovery update, so output completes the active retry episode.
func (c *conversation) completeProviderFailure(turnID string, emit func(ports.ChatEvent)) {
	c.mu.Lock()
	if c.providerFailure == nil || c.providerFailure.ProviderTurnID != turnID {
		c.mu.Unlock()
		return
	}
	event := *c.providerFailure
	c.providerFailure = nil
	c.mu.Unlock()

	event.Kind = ports.ChatEventActivityCompleted
	event.ActivityStatus = domain.ActivityStatusCompleted
	emit(event)
}

func cloneMeta(meta map[string]any) map[string]any {
	return mergeMeta(nil, meta)
}

func mergeMeta(existing, update map[string]any) map[string]any {
	if len(existing) == 0 && len(update) == 0 {
		return nil
	}
	out := make(map[string]any, len(existing)+len(update))
	for key, value := range existing {
		out[key] = value
	}
	for key, value := range update {
		if current, ok := out[key].(map[string]any); ok {
			if incoming, ok := value.(map[string]any); ok {
				out[key] = mergeMeta(current, incoming)
				continue
			}
		}
		out[key] = value
	}
	return out
}

func copyDetail(target, source map[string]any, sourceKey, targetKey string) {
	if value, ok := source[sourceKey]; ok {
		target[targetKey] = value
	}
}

func claudeRateLimits(meta map[string]any) *ports.ChatRateLimits {
	value := nestedMap(meta, "_claude/rateLimit")
	if value == nil {
		return nil
	}
	limits := &ports.ChatRateLimits{PrimaryUsedPercent: -1, SecondaryUsedPercent: -1}
	if utilization, ok := number(value["utilization"]); ok {
		// The Claude SDK reports utilization as 0..1.
		limits.PrimaryUsedPercent = utilization * 100
	}
	if resetsAt, ok := number(value["resetsAt"]); ok {
		remaining := int64(resetsAt) - time.Now().Unix()
		if remaining < 0 {
			remaining = 0
		}
		limits.PrimaryResetsInSeconds = remaining
	}
	if kind, ok := value["rateLimitType"].(string); ok {
		limits.PlanLabel = strings.ReplaceAll(kind, "_", " ")
	}
	return limits
}

const claudeUsageLimitMaxWait = 31 * 24 * time.Hour

func (c *conversation) trackClaudeRateLimit(meta map[string]any, now time.Time) {
	info := nestedMap(meta, "_claude/rateLimit")
	if info == nil {
		return
	}
	kind, _ := info["rateLimitType"].(string)
	if kind == "" {
		kind = "unknown"
	}
	status, _ := info["status"].(string)
	overageStatus, _ := info["overageStatus"].(string)
	usingOverage, _ := info["isUsingOverage"].(bool)
	overageInUse, _ := info["overageInUse"].(bool)
	overage := overageStatus == "allowed" || overageStatus == "allowed_warning" || usingOverage || overageInUse
	c.mu.Lock()
	defer c.mu.Unlock()
	switch {
	case status == "rejected" && !overage:
		var reset time.Time
		if seconds, ok := number(info["resetsAt"]); ok && seconds > 0 {
			if at := time.Unix(int64(seconds), 0).UTC(); at.Sub(now) <= claudeUsageLimitMaxWait {
				reset = at
			}
		}
		if c.claudeRejectedLimits == nil {
			c.claudeRejectedLimits = make(map[string]time.Time)
		}
		c.claudeRejectedLimits[kind] = reset
	case status == "allowed" || status == "allowed_warning" || overage:
		delete(c.claudeRejectedLimits, kind)
	}
}

func (c *conversation) claudeUsageLimitReset(now time.Time) (time.Time, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for kind, reset := range c.claudeRejectedLimits {
		if !reset.IsZero() && !reset.After(now) {
			delete(c.claudeRejectedLimits, kind)
		}
	}
	var latest time.Time
	for _, reset := range c.claudeRejectedLimits {
		if reset.IsZero() {
			return time.Time{}, false
		}
		if reset.After(latest) {
			latest = reset
		}
	}
	return latest, !latest.IsZero()
}

func number(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case float32:
		return float64(typed), true
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	default:
		return 0, false
	}
}

func activityKindFromTool(kind acpsdk.ToolKind) domain.ActivityKind {
	switch kind {
	case acpsdk.ToolKindExecute:
		return domain.ActivityKindCommand
	case acpsdk.ToolKindEdit, acpsdk.ToolKindDelete, acpsdk.ToolKindMove:
		return domain.ActivityKindFileChange
	case acpsdk.ToolKindThink:
		return domain.ActivityKindReasoning
	default:
		return domain.ActivityKindMCPTool
	}
}

func activityStatusFromTool(status acpsdk.ToolCallStatus) domain.ActivityStatus {
	switch status {
	case acpsdk.ToolCallStatusCompleted:
		return domain.ActivityStatusCompleted
	case acpsdk.ToolCallStatusFailed:
		return domain.ActivityStatusFailed
	case acpsdk.ToolCallStatusPending:
		return domain.ActivityStatusPending
	default:
		return domain.ActivityStatusRunning
	}
}

func toolTerminal(status acpsdk.ToolCallStatus) bool {
	return status == acpsdk.ToolCallStatusCompleted || status == acpsdk.ToolCallStatusFailed
}

func (c *conversation) toolDiffContent(tool *toolState) []acpsdk.ToolCallContent {
	for _, item := range tool.content {
		if item.Diff != nil {
			return tool.content
		}
	}
	if c.harness != domain.HarnessOpenCodeV2 || tool.kind != acpsdk.ToolKindEdit || tool.status != acpsdk.ToolCallStatusCompleted {
		return tool.content
	}
	input, ok := tool.rawInput.(map[string]any)
	if !ok {
		return tool.content
	}
	path, pathOK := input["path"].(string)
	text, textOK := input["content"].(string)
	if !pathOK || strings.TrimSpace(path) == "" || !textOK {
		return tool.content
	}
	for _, item := range tool.content {
		if item.Content == nil {
			continue
		}
		resource, created := strings.CutPrefix(contentText(item.Content.Content), "Created file successfully: ")
		if !created || resource == "" {
			continue
		}
		if resource != path {
			if c.workDir == "" {
				continue
			}
			target, reported := path, resource
			if !filepath.IsAbs(target) {
				target = filepath.Join(c.workDir, target)
			}
			if !filepath.IsAbs(reported) {
				reported = filepath.Join(c.workDir, reported)
			}
			if filepath.Clean(target) != filepath.Clean(reported) {
				continue
			}
		}
		if !filepath.IsAbs(path) && c.workDir != "" {
			path = filepath.Join(c.workDir, path)
		}
		return []acpsdk.ToolCallContent{acpsdk.ToolDiffContent(path, text)}
	}
	return tool.content
}

func (c *conversation) emitDiffs(
	turnID, toolID string,
	content []acpsdk.ToolCallContent,
	emit func(ports.ChatEvent),
) {
	// One tool call contributes at most one entry per path. If the provider
	// lists the same path more than once in a single content payload, the last
	// snapshot wins — summing those would reintroduce inflated counts.
	byPath := make(map[string]ports.ChatDiffFile)
	var pathOrder []string
	for _, item := range content {
		if item.Diff == nil {
			continue
		}
		path := item.Diff.Path
		if _, exists := byPath[path]; !exists {
			pathOrder = append(pathOrder, path)
		}
		byPath[path] = diffFileFromSnapshot(path, item.Diff.OldText, item.Diff.NewText)
	}
	if len(byPath) == 0 {
		return
	}
	files := make([]ports.ChatDiffFile, 0, len(pathOrder))
	for _, path := range pathOrder {
		files = append(files, byPath[path])
	}
	c.mu.Lock()
	if c.turnDiffTurnID != turnID || c.turnDiffs == nil {
		c.turnDiffs = &turnDiffAccumulator{}
		c.turnDiffTurnID = turnID
	}
	c.turnDiffs.replaceTool(toolID, files)
	aggregated := c.turnDiffs.aggregate()
	c.mu.Unlock()
	emit(ports.ChatEvent{Kind: ports.ChatEventTurnDiff, ProviderTurnID: turnID, Diff: &ports.ChatTurnDiff{Files: aggregated}})
}

func normalizePlan(entries []acpsdk.PlanEntry) *domain.ConversationPlan {
	plan := &domain.ConversationPlan{Steps: make([]domain.ConversationPlanStep, 0, len(entries))}
	for _, entry := range entries {
		status := domain.PlanStepPending
		switch entry.Status {
		case acpsdk.PlanEntryStatusInProgress:
			status = domain.PlanStepInProgress
		case acpsdk.PlanEntryStatusCompleted:
			status = domain.PlanStepCompleted
		}
		plan.Steps = append(plan.Steps, domain.ConversationPlanStep{Text: entry.Content, Status: status})
	}
	return plan
}

func pointerValue[T any](value *T) T {
	if value == nil {
		var zero T
		return zero
	}
	return *value
}
