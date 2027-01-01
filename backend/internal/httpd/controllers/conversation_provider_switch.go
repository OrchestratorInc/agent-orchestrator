package controllers

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func (c *ConversationsController) switchProvider(w http.ResponseWriter, r *http.Request) {
	c.switchProviderRequest(w, r, false)
}

func (c *ConversationsController) freshSession(w http.ResponseWriter, r *http.Request) {
	c.switchProviderRequest(w, r, true)
}

func (c *ConversationsController) switchProviderRequest(w http.ResponseWriter, r *http.Request, resetContext bool) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, r.URL.Path)
		return
	}
	var req ProviderSwitchRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if resetContext && req.Message == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MESSAGE_EMPTY", "message text is required", nil)
		return
	}
	// A message sent with the switch is checked before anything stops, so a
	// malformed one refuses the switch instead of following it.
	var message ports.ChatUserMessage
	if req.Message != nil {
		if len(req.Message.BotMentions) > 0 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "BOT_MENTIONS_UNSUPPORTED", "Another orchestrator cannot be mentioned while switching agents. Send it as a normal message.", nil)
			return
		}
		var invalid *attachmentError
		if message, invalid = chatUserMessage(*req.Message, chi.URLParam(r, "sessionId")); invalid != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", invalid.code, invalid.message, nil)
			return
		}
	}
	sessionID := domain.SessionID(chi.URLParam(r, "sessionId"))
	// The switch and its message finish within the request's time limit even if
	// the client goes away (a restarted app); its retry of the message is a duplicate.
	ctx, cancel := withoutClientCancel(r.Context())
	defer cancel()
	if resetContext && (strings.TrimSpace(message.ClientMessageID) == "" || strings.TrimSpace(message.ClientMessageID) != message.ClientMessageID) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MESSAGE_ID_REQUIRED", "client message id must be nonempty and have no surrounding whitespace", nil)
		return
	}
	if resetContext {
		req.IdempotencyKey = "fresh:" + message.ClientMessageID
	}
	request := domain.ProviderSwitchRequest{
		ModelLoginRevision: req.ModelLoginRevision,
		ResetContext:       resetContext,
		TargetHarness:      domain.AgentHarness(req.TargetHarness), IdempotencyKey: req.IdempotencyKey,
		Model:    capActivityMeta(strings.TrimSpace(domain.SanitizeControlChars(req.Model))),
		Effort:   capActivityMeta(strings.TrimSpace(domain.SanitizeControlChars(req.Effort))),
		FastMode: req.FastMode, Ultracode: req.Ultracode, AutoCompactWindow: req.AutoCompactWindow,
		PermissionMode: domain.PermissionMode(strings.TrimSpace(req.PermissionMode)), Force: req.Force,
		QueueWhenBusy: req.QueueWhenBusy,
		ResumeTurnID:  strings.TrimSpace(req.ResumeTurnID),
	}
	warnings, err := c.checkSwitchPicks(ctx, &request)
	if err != nil {
		writeProviderSwitchError(w, r, err)
		return
	}
	if req.ResumeUsageLimit {
		resumer, err := c.nameLimitedTurn(ctx, sessionID, &request, req.Message != nil)
		if err != nil {
			writeProviderSwitchError(w, r, err)
			return
		}
		result, sameAgent, err := resumer.ResumeWithPicks(ctx, sessionID, request, warnings)
		if err != nil {
			writeUsageLimitResumeError(w, r, err)
			return
		}
		if sameAgent {
			envelope.WriteJSON(w, http.StatusOK, ProviderSwitchResponse{
				Status: "ok", SettingsUpdated: result.SettingsUpdated, Resumed: true, Warnings: result.Warnings,
			})
			return
		}
		resumed, err := resumer.ResumeOnAgent(ctx, sessionID, request)
		if err != nil {
			if resumed.Switched {
				markProviderSwitched(w)
			}
			writeUsageLimitResumeError(w, r, err)
			return
		}
		writeSwitchAndSend(w, resumed, warnings)
		return
	}
	if req.Message == nil {
		result, err := c.Svc.SwitchProviderReport(ctx, sessionID, request)
		if err != nil {
			writeProviderSwitchError(w, r, err)
			return
		}
		envelope.WriteJSON(w, http.StatusOK, ProviderSwitchResponse{
			Status: "ok", StoppedTurn: result.StoppedTurn, CancelledQueuedMessages: result.CancelledQueued,
			FailedPendingApprovals: result.FailedApprovals, SettingsUpdated: result.SettingsUpdated,
			Warnings: append(warnings, result.Warnings...),
		})
		return
	}
	result, err := c.Svc.SwitchProviderAndSend(ctx, sessionID, request, message)
	if err != nil {
		if result.Switched {
			markProviderSwitched(w)
			writeConversationError(w, r, err)
			return
		}
		writeProviderSwitchError(w, r, err)
		return
	}
	writeSwitchAndSend(w, result, warnings)
}

// markProviderSwitched tells the client that the failure it gets is the send's:
// the switch went through.
func markProviderSwitched(w http.ResponseWriter) {
	w.Header().Set(providerSwitchedHeader, "1")
	// The renderer calls the daemon cross-origin, so it reads the header only if exposed.
	w.Header().Set("Access-Control-Expose-Headers", providerSwitchedHeader)
}

func writeSwitchAndSend(w http.ResponseWriter, result chatsvc.ProviderSwitchSendResult, warnings []string) {
	response := sendConversationMessageResponse(result.Turn)
	envelope.WriteJSON(w, http.StatusOK, ProviderSwitchResponse{Status: "ok", Message: &response, State: result.State, Warnings: warnings, SwitchPending: !result.Switched})
}

func (c *ConversationsController) nameLimitedTurn(ctx context.Context, id domain.SessionID, request *domain.ProviderSwitchRequest, withMessage bool) (usageLimitResumeService, error) {
	refuse := func(detail string, cause error) (usageLimitResumeService, error) {
		return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: detail, Cause: cause}
	}
	svc, ok := c.Svc.(usageLimitResumeService)
	if !ok {
		return refuse("resuming a usage-limited request is unavailable", nil)
	}
	if request.Force || request.QueueWhenBusy || request.ResumeTurnID != "" {
		return refuse("resumeUsageLimit does not go with force, queueWhenBusy or resumeTurnId", nil)
	}
	if withMessage {
		return refuse("resumeUsageLimit does not go with message: send it after the switch, so it stays its own request", nil)
	}
	turn, err := svc.UsageLimitedTurn(ctx, id)
	switch {
	case errors.Is(err, chatsvc.ErrNoUsageLimitedTurn):
		return refuse("there is no usage-limited request to resume, so nothing changed. It may have been resumed already: check the chat, or switch without resuming", err)
	case errors.Is(err, chatsvc.ErrNotChatMode):
		return refuse("only a Chat session can resume a usage-limited request; switch without resuming, then send a message", err)
	case err != nil:
		return nil, err
	}
	request.ResumeTurnID = turn.ID
	return svc, nil
}

func (c *ConversationsController) checkSwitchPicks(ctx context.Context, request *domain.ProviderSwitchRequest) ([]string, error) {
	if !request.PermissionMode.Valid() {
		return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported,
			Detail: fmt.Sprintf("permission mode %q is not one of default, accept-edits, auto, bypass-permissions", request.PermissionMode)}
	}
	if problem := domain.AutoCompactWindowProblem(request.TargetHarness, request.AutoCompactWindow); problem != "" {
		return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported, Detail: problem}
	}
	if request.FastMode && !domain.CanUseFastMode(request.TargetHarness) {
		return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported,
			Detail: fmt.Sprintf("%s has no Fast mode", request.TargetHarness)}
	}
	if c.Models == nil || (request.Model == "" && request.Effort == "") {
		return nil, nil
	}
	lookup, cancel := context.WithTimeout(ctx, switchCatalogLookupLimit)
	defer cancel()
	catalog, err := c.Models.ModelCatalog(lookup, string(request.TargetHarness), "", false)
	if err != nil || len(catalog.Models) == 0 {
		return nil, nil //nolint:nilerr // An unreadable catalog must not block a switch.
	}
	target := request.TargetHarness
	var warnings []string
	var picked *ports.AgentModelInfo
	if request.Model != "" {
		base, _, _ := strings.Cut(strings.ToLower(request.Model), "[")
		alias := false
		for i := range catalog.Models {
			id := strings.ToLower(catalog.Models[i].ID)
			if strings.EqualFold(id, request.Model) {
				request.Model = catalog.Models[i].ID
			}
			if strings.EqualFold(id, request.Model) || id == base {
				picked = &catalog.Models[i]
				break
			}
			alias = alias || slices.Contains(strings.Split(id, "-"), base)
		}
		switch {
		case picked != nil || alias:
		case catalog.CustomModelEntry != ports.CustomModelEntryDirect:
			return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported,
				Detail: fmt.Sprintf("%s is not one of %s's models: %s", request.Model, target, strings.Join(catalogModelIDs(catalog), ", "))}
		default:
			warnings = append(warnings, fmt.Sprintf("%s is not in %s's model list; the agent may refuse it", request.Model, target))
		}
	}
	if request.FastMode && picked != nil && !picked.SupportsFast {
		return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported,
			Detail: fmt.Sprintf("%s has no Fast mode", picked.ID)}
	}
	if request.Effort == "" {
		return warnings, nil
	}
	allowed, name := catalogEfforts(catalog), string(target)
	if picked != nil {
		allowed, name = picked.Efforts, picked.ID
	}
	if len(allowed) == 0 {
		return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported,
			Detail: fmt.Sprintf("%s takes no reasoning effort", name)}
	}
	for _, effort := range allowed {
		if strings.EqualFold(effort, request.Effort) {
			request.Effort = effort
			return warnings, nil
		}
	}
	return nil, &domain.ProviderSwitchError{Kind: domain.ProviderSwitchRefusalUnsupported,
		Detail: fmt.Sprintf("effort %q is not one of %s", request.Effort, strings.Join(allowed, ", "))}
}

func catalogModelIDs(catalog ports.AgentModelCatalog) []string {
	ids := make([]string, 0, len(catalog.Models))
	for _, model := range catalog.Models {
		ids = append(ids, model.ID)
	}
	return ids
}

func catalogEfforts(catalog ports.AgentModelCatalog) []string {
	var efforts []string
	for _, model := range catalog.Models {
		for _, effort := range model.Efforts {
			if !slices.Contains(efforts, effort) {
				efforts = append(efforts, effort)
			}
		}
	}
	return efforts
}

var switchCatalogLookupLimit = 3 * time.Second

func writeProviderSwitchError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, ports.ErrModelLoginChanged) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "MODEL_LOGIN_CHANGED", ports.ErrModelLoginChanged.Error(), nil)
		return
	}
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) {
		writeConversationError(w, r, err)
		return
	}
	status, category := http.StatusConflict, "conflict"
	switch refusal.Kind {
	case domain.ProviderSwitchRefusalUnsupported:
		status, category = http.StatusBadRequest, "validation"
	case domain.ProviderSwitchRefusalUnavailable:
		status, category = http.StatusServiceUnavailable, "unavailable"
	}
	envelope.WriteAPIError(w, r, status, category, "PROVIDER_SWITCH_"+string(refusal.Kind), refusal.Error(), providerSwitchRefusalDetails(refusal))
}

// providerSwitchRefusalDetails names, as a new task's refusal does, what an agent
// refused for the chat's permission mode lacks and the modes it runs in (Pi).
func providerSwitchRefusalDetails(refusal *domain.ProviderSwitchError) map[string]any {
	var capabilityErr *ports.ChatCapabilityError
	if !errors.As(refusal, &capabilityErr) {
		return nil
	}
	missing := make([]string, 0, len(capabilityErr.Missing))
	for _, capability := range capabilityErr.Missing {
		missing = append(missing, string(capability))
	}
	allowed := make([]string, 0, len(capabilityErr.AllowedPermissionModes))
	for _, mode := range capabilityErr.AllowedPermissionModes {
		allowed = append(allowed, string(mode))
	}
	return map[string]any{"missingCapabilities": missing, "allowedApprovalModes": allowed}
}

// providerSwitchedHeader marks an error response to a switch that carried a
// message: the switch completed, and only the message's send failed.
const providerSwitchedHeader = "X-AO-Provider-Switched"

// sessionHistory serves `ao session history`: a session's turns in full, newest
// first, for what a handoff note left out.
func (c *ConversationsController) sessionHistory(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, r.URL.Path)
		return
	}
	query := r.URL.Query()
	offset, offsetErr := strconv.Atoi(cmp.Or(query.Get("offset"), "0"))
	limit, limitErr := strconv.Atoi(cmp.Or(query.Get("limit"), "10"))
	if offsetErr != nil || limitErr != nil || offset < 0 || limit < 1 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_HISTORY_PAGE", "offset must be 0 or more and limit 1 or more", nil)
		return
	}
	turns, total, err := c.Svc.SessionHistory(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), offset, min(limit, 50))
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionHistoryResponse{Turns: turns, Total: total, Offset: offset})
}

// withoutClientCancel keeps the request's deadline but not its cancellation
// when the client disconnects.
func withoutClientCancel(parent context.Context) (context.Context, context.CancelFunc) {
	detached := context.WithoutCancel(parent)
	if deadline, ok := parent.Deadline(); ok {
		return context.WithDeadline(detached, deadline)
	}
	return context.WithCancel(detached)
}
