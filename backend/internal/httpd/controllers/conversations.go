package controllers

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	sessioncaller "github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/botmention"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	subagentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/subagent"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/quickreply"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

// Native chat images are sent to the provider and retained in conversation
// history. Workspace file attachments use separate, larger spawn limits. The
// body limit also fits a 25 MiB render page as a JSON string, but only because
// the page's HTML source is capped at 1 MiB: json.Marshal writes each <, > and
// & as a 6-byte escape, so the source can grow sixfold. Inlined images are
// base64 and do not grow.
const (
	maxConversationImageBytes  = 10 << 20
	maxConversationImagesBytes = 25 << 20
	maxConversationBody        = maxConversationImagesBytes*4/3 + (2 << 20)
)

// ConversationService is the controller-facing Chat contract.
type ConversationService interface {
	Snapshot(ctx context.Context, session domain.SessionID) (chatsvc.Snapshot, error)
	Send(ctx context.Context, session domain.SessionID, msg ports.ChatUserMessage) (domain.ConversationTurn, error)
	EditMessage(ctx context.Context, session domain.SessionID, turnID string, msg ports.ChatUserMessage) (chatsvc.EditMessageResult, error)
	ActivateBranch(ctx context.Context, session domain.SessionID, branchID string) (string, error)
	Resolve(ctx context.Context, session domain.SessionID, requestID string, decision ports.ChatDecision) error
	ResolveInput(ctx context.Context, session domain.SessionID, requestID string, response ports.ChatInputResponse) error
	Interrupt(ctx context.Context, session domain.SessionID) error
	Steer(ctx context.Context, session domain.SessionID, msg ports.ChatUserMessage) (chatsvc.SteerResult, error)
	RecoverSteer(ctx context.Context, session domain.SessionID, clientMessageID string) (chatsvc.SteerResult, error)
	PromoteQueuedTurn(ctx context.Context, session domain.SessionID, turnID string) (chatsvc.PromoteQueuedTurnResult, error)
	CancelQueuedTurn(ctx context.Context, session domain.SessionID, turnID string) error
	EditQueuedTurn(ctx context.Context, session domain.SessionID, turnID string, edit chatsvc.QueuedMessageEdit) error
	ReorderQueuedTurns(ctx context.Context, session domain.SessionID, turnIDs []string) error
	Models(ctx context.Context, session domain.SessionID) ([]ports.ChatModel, domain.ConversationSettings, error)
	ConfigOptions(ctx context.Context, session domain.SessionID) ([]ports.ChatConfigOption, error)
	SetConfigOption(ctx context.Context, session domain.SessionID, configID string, value ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error)
	Skills(ctx context.Context, session domain.SessionID) ([]ports.ChatSkill, error)
	SetTurnSettings(ctx context.Context, session domain.SessionID, settings domain.ConversationSettings) (domain.ConversationSettings, error)
	Compact(ctx context.Context, session domain.SessionID) (ports.ChatCompactionResult, error)
	Rollback(ctx context.Context, session domain.SessionID, turnID, filePlanID string) (int, error)
	RollbackPreview(ctx context.Context, session domain.SessionID, turnID string) (chatsvc.RollbackPreview, error)
	RetryTurn(ctx context.Context, session domain.SessionID, turnID string) (domain.ConversationTurn, error)
	SetTitle(ctx context.Context, session domain.SessionID, title string) (string, error)
	ReloadMCPServers(ctx context.Context, session domain.SessionID) ([]domain.ConversationMCPServer, error)
	SignInMCPServer(ctx context.Context, session domain.SessionID, name string) (chatsvc.MCPSignIn, error)
	FinishMCPSignIn(ctx context.Context, session domain.SessionID, name, address string) error
	SetMCPServerEnabled(ctx context.Context, session domain.SessionID, name string, enabled bool) error
	SwitchProviderReport(ctx context.Context, session domain.SessionID, request domain.ProviderSwitchRequest) (domain.ProviderSwitchResult, error)
	SwitchProviderAndSend(ctx context.Context, session domain.SessionID, request domain.ProviderSwitchRequest, msg ports.ChatUserMessage) (chatsvc.ProviderSwitchSendResult, error)
	SessionHistory(ctx context.Context, session domain.SessionID, offset, limit int) ([]domain.HandoffTurn, int, error)
}

type pagedConversationService interface {
	SnapshotPage(ctx context.Context, session domain.SessionID, beforeSequence, afterSequence, limit int64) (chatsvc.Snapshot, error)
}

type reviewerConversationService interface {
	ModelsForOwner(context.Context, domain.ConversationOwner) ([]ports.ChatModel, domain.ConversationSettings, error)
	SetTurnSettingsForOwner(context.Context, domain.ConversationOwner, domain.ConversationSettings) (domain.ConversationSettings, error)
	SnapshotPageForReview(ctx context.Context, reviewID string, beforeSequence, limit int64) (chatsvc.Snapshot, error)
	SendForOwner(ctx context.Context, owner domain.ConversationOwner, msg ports.ChatUserMessage) (domain.ConversationTurn, error)
	ResolveForOwner(ctx context.Context, owner domain.ConversationOwner, requestID string, decision ports.ChatDecision) error
	ResolveInputForOwner(ctx context.Context, owner domain.ConversationOwner, requestID string, response ports.ChatInputResponse) error
	InterruptForOwner(ctx context.Context, owner domain.ConversationOwner) error
}

type chatViewService interface {
	SetChatView(context.Context, domain.SessionID, string, bool) error
}

type turnAutoResumeService interface {
	SetTurnAutoResume(context.Context, domain.SessionID, string, bool) error
}

type usageLimitResumeService interface {
	UsageLimitedTurn(context.Context, domain.SessionID) (domain.ConversationTurn, error)
	ResumeUsageLimitedTurn(context.Context, domain.SessionID, chatsvc.UsageLimitResume) (domain.ConversationTurn, error)
	ResumeWithPicks(context.Context, domain.SessionID, domain.ProviderSwitchRequest, []string) (domain.ProviderSwitchResult, bool, error)
	ResumeOnAgent(context.Context, domain.SessionID, domain.ProviderSwitchRequest) (chatsvc.ProviderSwitchSendResult, error)
}

type switchAndContinueService interface {
	SwitchAndContinue(context.Context, domain.SessionID, chatsvc.SwitchAndContinueRequest) (chatsvc.SwitchAndContinueResult, error)
}

// ConversationsController owns the Chat routes and the explicit Stop turn route.
type ConversationsController struct {
	Sessions *SessionsController
	Svc      ConversationService
	// BotMentions shares a message with the orchestrators it mentions. Nil refuses mentions.
	BotMentions BotMentioner
	// UserMessages counts accepted human steers for product telemetry. Nil
	// counts nothing.
	UserMessages UserMessageRecorder
	// Renders serves agent HTML renders. Nil answers the render route 501.
	Renders *attachmentstore.Store
	// Search serves chat search. Nil answers the search route 501.
	Search ConversationSearch
	Models SwitchModelCatalog
	// Tasks serves task status through Root. Nil answers the route 501.
	Tasks TaskStatusFunc
	Root  http.Handler
}

// SwitchModelCatalog reads an agent's cached model catalog.
type SwitchModelCatalog interface {
	ModelCatalog(ctx context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error)
}

// Register mounts the conversation routes under a session.
func (c *ConversationsController) Register(r chi.Router) {
	r.Get("/conversations/{conversationId}/find", c.findConversation)
	r.Get("/conversations/{conversationId}/find-window", c.findConversationWindow)
	r.Get("/sessions/background-tasks", c.listBackgroundTasks)
	r.Get("/sessions/{sessionId}/background-tasks", c.backgroundTasks)
	r.Post("/sessions/{sessionId}/background-tasks/{taskId}/stop", c.stopBackgroundTask)
	r.Get("/sessions/{sessionId}/background-tasks/{taskId}/output", c.backgroundTaskOutput)
	r.Get("/conversations/search", c.searchConversations)
	r.Patch("/sessions/{sessionId}/conversation/side-chats/{sideId}/label", c.renameSideChat)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/cancel", c.cancelSideQuestion)
	r.Post("/sessions/{sessionId}/conversation/side-chats", c.createSideChat)
	r.Get("/sessions/{sessionId}/conversation/side-chats", c.listSideChats)
	r.Get("/sessions/{sessionId}/conversation/side-chats/{sideId}", c.sideSnapshot)
	r.Get("/sessions/{sessionId}/conversation/side-chats/{sideId}/events", c.streamSideChat)
	r.Delete("/sessions/{sessionId}/conversation/side-chats/{sideId}", c.closeSideChat)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/messages", c.sendSideQuestion)
	r.Patch("/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}", c.editSideQuestion)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/retry", c.retrySideQuestion)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/interrupt", c.interruptSideQuestion)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/recover", c.recoverSideChat)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/compact", c.compactSideChat)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/approvals/{requestId}/resolve", c.resolveSideApproval)
	r.Post("/sessions/{sessionId}/conversation/side-chats/{sideId}/inputs/{requestId}/resolve", c.resolveSideInput)
	r.Patch("/sessions/{sessionId}/conversation/side-chats/{sideId}/settings", c.sideSettings)
	r.Get("/sessions/{sessionId}/conversation/side-chats/{sideId}/draft", c.getSideDraft)
	r.Put("/sessions/{sessionId}/conversation/side-chats/{sideId}/draft", c.putSideDraft)
	r.Put("/sessions/{sessionId}/conversation/composer-draft", c.putComposerDraft)
	r.Post("/side-chats/launch/claim", c.claimSideLaunch)
	r.Get("/side-chats/launch/state", c.exportSideLaunch)
	r.Post("/side-chats/launch/state", c.recoverSideLaunch)
	r.Post("/side-chats/launch/retire", c.retireSideLaunch)
	r.Post("/sessions/{sessionId}/chat-view", c.setChatView)
	r.Get("/sessions/{sessionId}/conversation", c.snapshot)
	r.Get("/sessions/{sessionId}/conversation/output", c.activityOutput)
	r.Get("/sessions/{sessionId}/task", c.taskStatus)
	r.Post("/sessions/{sessionId}/conversation/messages", c.send)
	r.Get("/cloud-bot-mentions", c.listCloudBotMentions)
	r.Post("/cloud-bot-mentions", c.recordCloudBotMention)
	r.Post("/sessions/{sessionId}/conversation/prompt-suggestion", c.promptSuggestion)
	r.Post("/sessions/{sessionId}/conversation/approvals/{requestId}/resolve", c.resolve)
	r.Post("/sessions/{sessionId}/conversation/inputs/{requestId}/resolve", c.resolveInput)
	r.Post("/sessions/{sessionId}/conversation/questions", c.askQuestions)
	r.Post("/sessions/{sessionId}/conversation/secrets", c.requestSecret)
	r.Post("/sessions/{sessionId}/conversation/quick-replies", c.suggestReplies)
	r.Post("/sessions/{sessionId}/conversation/objective-suggestion", c.suggestObjective)
	r.Post("/sessions/{sessionId}/conversation/interrupt", c.interrupt)
	r.Post("/sessions/{sessionId}/stop-turn", c.stopTurn)
	r.Get("/sessions/{sessionId}/subagent-result", c.subagentResult)
	r.Post("/sessions/{sessionId}/conversation/steer", c.steer)
	r.Post("/sessions/{sessionId}/conversation/steer-or-send", c.steerOrSend)
	r.Post("/sessions/{sessionId}/conversation/turns/{turnId}/steer", c.promoteQueuedTurn)
	r.Post("/sessions/{sessionId}/conversation/turns/{turnId}/cancel", c.cancelQueuedTurn)
	r.Post("/sessions/{sessionId}/conversation/turns/{turnId}/queue/edit", c.editQueuedTurn)
	r.Post("/sessions/{sessionId}/conversation/queue/reorder", c.reorderQueuedTurns)
	r.Post("/sessions/{sessionId}/conversation/compact", c.compact)
	r.Post("/agents/{agent}/chat/prewarm", c.prewarmAgent)
	r.Get("/agents/chat/unavailable", c.unavailableChatAgents)
	r.Get("/agents/chat/permission-modes", c.chatPermissionModes)
	r.Get("/sessions/{sessionId}/conversation/models", c.models)
	r.Get("/sessions/{sessionId}/conversation/config-options", c.configOptions)
	r.Patch("/sessions/{sessionId}/conversation/config-options/{configId}", c.setConfigOption)
	r.Get("/sessions/{sessionId}/conversation/skills", c.skills)
	r.Get("/sessions/{sessionId}/conversation/goal", c.goal)
	r.Post("/sessions/{sessionId}/conversation/goal", c.startGoal)
	r.Patch("/sessions/{sessionId}/conversation/goal", c.setGoalStatus)
	r.Delete("/sessions/{sessionId}/conversation/goal", c.clearGoal)
	r.Patch("/sessions/{sessionId}/conversation/settings", c.setSettings)
	r.Post("/sessions/{sessionId}/conversation/switch-and-continue", c.switchAndContinue)
	r.Get("/sessions/{sessionId}/conversation/turns/{turnId}/rollback", c.rollbackPreview)
	r.Post("/sessions/{sessionId}/conversation/turns/{turnId}/rollback", c.rollback)
	r.Post("/sessions/{sessionId}/conversation/turns/{turnId}/edit", c.editMessage)
	r.Post("/sessions/{sessionId}/conversation/turns/{turnId}/retry", c.retryTurn)
	r.Patch("/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume", c.setTurnAutoResume)
	r.Post("/sessions/{sessionId}/conversation/usage-limit/resume", c.resumeUsageLimit)
	r.Post("/sessions/{sessionId}/conversation/branches/{branchId}/activate", c.activateBranch)
	r.Put("/sessions/{sessionId}/conversation/title", c.setTitle)
	r.Post("/sessions/{sessionId}/conversation/mcp/reload", c.reloadMCPServers)
	r.Post("/sessions/{sessionId}/conversation/mcp/sign-in", c.signInMCPServer)
	r.Post("/sessions/{sessionId}/conversation/mcp/sign-in/finish", c.finishMCPSignIn)
	r.Post("/sessions/{sessionId}/conversation/mcp/enabled", c.setMCPServerEnabled)
	r.Post("/sessions/{sessionId}/provider-switch", c.switchProvider)
	r.Post("/sessions/{sessionId}/conversation/fresh-session", c.freshSession)
	r.Get("/sessions/{sessionId}/history", c.sessionHistory)
	r.Post("/sessions/{sessionId}/renders", c.publishRender)
	r.Post("/sessions/{sessionId}/renders/check", c.checkRender)
	r.Get("/sessions/{sessionId}/renders/{renderId}", c.renderFile)
	r.Post("/sessions/{sessionId}/renders/{renderId}/artifact", c.saveRenderArtifact)
	r.Post("/sessions/{sessionId}/media", c.publishMedia)
	r.Get("/sessions/{sessionId}/media/{mediaId}", c.mediaFile)
	r.Post("/sessions/{sessionId}/media/{mediaId}/artifact", c.saveMediaArtifact)
	r.Get("/reviews/{reviewId}/conversation/models", c.reviewModels)
	r.Patch("/reviews/{reviewId}/conversation/settings", c.reviewSetSettings)
	r.Get("/reviews/{reviewId}/conversation", c.reviewSnapshot)
	r.Post("/reviews/{reviewId}/conversation/messages", c.reviewSend)
	r.Post("/reviews/{reviewId}/conversation/approvals/{requestId}/resolve", c.reviewResolve)
	r.Post("/reviews/{reviewId}/conversation/inputs/{requestId}/resolve", c.reviewResolveInput)
	r.Post("/reviews/{reviewId}/conversation/interrupt", c.reviewInterrupt)
}

func (c *ConversationsController) setChatView(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(chatViewService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/chat-view")
		return
	}
	var req SetChatViewRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.ViewID == "" || len(req.ViewID) > 128 || strings.TrimSpace(req.ViewID) != req.ViewID {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_VIEW_ID_INVALID", "viewId must be a nonempty identifier of at most 128 bytes", nil)
		return
	}
	if !req.activePresent {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_VIEW_ACTIVE_INVALID", "active must be true or false", nil)
		return
	}
	if err := svc.SetChatView(r.Context(), sessionID(r), req.ViewID, req.Active); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) reviewService(w http.ResponseWriter, r *http.Request) (reviewerConversationService, bool) {
	svc, ok := c.Svc.(reviewerConversationService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, r.URL.Path)
	}
	return svc, ok
}

func (c *ConversationsController) reviewModels(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	models, selected, err := svc.ModelsForOwner(r.Context(), domain.ReviewConversationOwner(chi.URLParam(r, "reviewId")))
	if err != nil && !errors.Is(err, chatsvc.ErrModelsUnsupported) {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, conversationModelsResponse(models, selected))
}

func (c *ConversationsController) reviewSetSettings(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	var req ConversationTurnSettingsPayload
	if !decodeConversationBody(w, r, &req) {
		return
	}
	approval := domain.PermissionMode(req.ApprovalMode)
	if req.ApprovalMode != "" && !approval.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_APPROVAL_MODE_INVALID", "unknown approval mode", nil)
		return
	}
	settings, err := svc.SetTurnSettingsForOwner(r.Context(), domain.ReviewConversationOwner(chi.URLParam(r, "reviewId")), domain.ConversationSettings{Model: req.Model, ReasoningEffort: req.ReasoningEffort, ApprovalMode: approval})
	if errors.Is(err, chatsvc.ErrReviewerPermissionsFixed) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_REVIEW_PERMISSIONS_FIXED", err.Error(), nil)
		return
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, turnSettingsPayload(settings))
}

func (c *ConversationsController) reviewSnapshot(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	before, err := optionalPositiveInt64(r.URL.Query().Get("beforeSequence"))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_CURSOR_INVALID", err.Error(), nil)
		return
	}
	limit := int64(200)
	if raw := r.URL.Query().Get("limit"); raw != "" {
		limit, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || limit < 1 || limit > 500 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_LIMIT_INVALID", "limit must be between 1 and 500", nil)
			return
		}
	}
	snapshot, err := svc.SnapshotPageForReview(r.Context(), chi.URLParam(r, "reviewId"), before, limit)
	if err != nil {
		writeConversationErrorWithCode(w, r, err, "CONVERSATION_READ_FAILED", "Conversation read failed")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, conversationSnapshotResponse(snapshot))
}

func (c *ConversationsController) reviewSend(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	var req SendConversationMessageRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Text == "" && len(req.Attachments) == 0 && len(req.Resources) == 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MESSAGE_EMPTY", "message text is required", nil)
		return
	}
	content, attachmentErr := conversationContent(req)
	if attachmentErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", attachmentErr.code, attachmentErr.message, nil)
		return
	}
	text := req.Text
	if text == "" {
		text = fmt.Sprintf("Attached %d item(s) for context", len(content))
	}
	turn, err := svc.SendForOwner(r.Context(), domain.ReviewConversationOwner(chi.URLParam(r, "reviewId")), ports.ChatUserMessage{Text: text, Content: content, ClientMessageID: req.ClientMessageID, Origin: domain.MessageOriginHuman})
	if err != nil {
		writeConversationErrorWithCode(w, r, err, "CHAT_DELIVERY_FAILED", "Chat delivery failed")
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, SendConversationMessageResponse{TurnID: turn.ID, ProviderTurnID: turn.ProviderTurnID, State: turn.State, Duplicate: turn.ID == ""})
}

func (c *ConversationsController) reviewResolve(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	var req ResolveConversationApprovalRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.DecisionID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_DECISION_REQUIRED", "decisionId is required", nil)
		return
	}
	requestID, ok := conversationRequestID(w, r)
	if !ok {
		return
	}
	if err := svc.ResolveForOwner(r.Context(), domain.ReviewConversationOwner(chi.URLParam(r, "reviewId")), requestID, ports.ChatDecision{ID: req.DecisionID}); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) reviewResolveInput(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	var req ResolveConversationInputRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	action := ports.ChatInputAction(req.Action)
	if !action.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_INPUT_ACTION_INVALID", "action must be accept, decline, or cancel", nil)
		return
	}
	if action != ports.ChatInputActionAccept && len(req.Content) > 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_INPUT_CONTENT_INVALID", "content is only allowed with accept", nil)
		return
	}
	requestID, ok := conversationRequestID(w, r)
	if !ok {
		return
	}
	if err := svc.ResolveInputForOwner(r.Context(), domain.ReviewConversationOwner(chi.URLParam(r, "reviewId")), requestID, ports.ChatInputResponse{Action: action, Content: req.Content}); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) reviewInterrupt(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.reviewService(w, r)
	if !ok {
		return
	}
	if err := svc.InterruptForOwner(r.Context(), domain.ReviewConversationOwner(chi.URLParam(r, "reviewId"))); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) editMessage(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST",
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/edit")
		return
	}
	var req EditConversationMessageRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.Text) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_EDIT_TURN_INVALID", "edited message text is required", nil)
		return
	}
	result, err := c.Svc.EditMessage(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		chi.URLParam(r, "turnId"), ports.ChatUserMessage{
			Text: req.Text, ClientMessageID: req.ClientMessageID, Origin: domain.MessageOriginHuman,
		})
	if err != nil {
		writeConversationEditError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, EditConversationMessageResponse{
		SourceBranchID: result.SourceBranchID,
		ActiveBranchID: result.ActiveBranchID,
		TurnID:         result.Turn.ID,
		ProviderTurnID: result.Turn.ProviderTurnID,
		State:          result.Turn.State,
	})
}

// retryTurn re-dispatches a failed turn's durable prompt as a new turn. The
// content is read from AO's rows rather than the request, so the daemon owns
// what gets sent again and the original failed turn stays failed.
func (c *ConversationsController) retryTurn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST",
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/retry")
		return
	}
	turn, err := c.Svc.RetryTurn(r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "turnId"))
	if err != nil {
		writeConversationRetryError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, RetryTurnResponse{
		TurnID:         turn.ID,
		ProviderTurnID: turn.ProviderTurnID,
		State:          turn.State,
	})
}

func (c *ConversationsController) resumeUsageLimit(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(usageLimitResumeService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/conversation/usage-limit/resume")
		return
	}
	var req ResumeUsageLimitRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_BODY", "request body is not valid JSON", nil)
		return
	}
	turn, err := svc.ResumeUsageLimitedTurn(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		chatsvc.UsageLimitResume{TurnID: req.TurnID, AccountID: req.AccountID, Harness: domain.AgentHarness(req.Harness)})
	if err != nil {
		writeUsageLimitResumeError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, RetryTurnResponse{
		TurnID: turn.ID, ProviderTurnID: turn.ProviderTurnID, State: turn.State,
	})
}

func writeUsageLimitResumeError(w http.ResponseWriter, r *http.Request, err error) {
	var refusal *domain.ProviderSwitchError
	switch {
	case errors.As(err, &refusal):
		writeProviderSwitchError(w, r, err)
	case errors.Is(err, chatsvc.ErrNoUsageLimitedTurn):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_USAGE_LIMIT_NOT_HELD", chatsvc.ErrNoUsageLimitedTurn.Error(), nil)
	case errors.Is(err, chatsvc.ErrResumeQueued):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_RESUME_QUEUED", chatsvc.ErrResumeQueued.Error(), nil)
	case errors.Is(err, chatsvc.ErrResumeStopped):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_RESUME_STOPPED", chatsvc.ErrResumeStopped.Error(), nil)
	case errors.Is(err, chatsvc.ErrResumeMoved):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_RESUME_MOVED", chatsvc.ErrResumeMoved.Error(), nil)
	default:
		writeConversationRetryError(w, r, err)
	}
}

func (c *ConversationsController) setTurnAutoResume(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(turnAutoResumeService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodPatch, "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume")
		return
	}
	var req SetTurnAutoResumeRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil || req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_AUTO_RESUME_INVALID", "enabled must be a boolean", nil)
		return
	}
	if err := svc.SetTurnAutoResume(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "turnId"), *req.Enabled); err != nil {
		if errors.Is(err, chatsvc.ErrUsageLimitAutoResumeInvalid) || errors.Is(err, chatsvc.ErrUsageLimitResetUnknown) || errors.Is(err, ports.ErrAgentAccountChanged) {
			envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_AUTO_RESUME_UNAVAILABLE", err.Error(), nil)
		} else {
			writeConversationRetryError(w, r, err)
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// writeConversationRetryError maps retry refusals to their HTTP meanings.
func writeConversationRetryError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, chatsvc.ErrTurnNotRetryable):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RETRY_NOT_RETRYABLE",
			"this turn cannot be retried: it is not a failed message you can resend in this conversation", nil)
	case errors.Is(err, chatsvc.ErrRetryDeliveryUncertain):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RETRY_DELIVERY_UNCERTAIN",
			"delivery of this turn was never confirmed by the agent, so retrying it could run the work twice", nil)
	case errors.Is(err, chatsvc.ErrRetryStaleBranch):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RETRY_STALE_BRANCH",
			"this turn is no longer on the active conversation branch", nil)
	case errors.Is(err, chatsvc.ErrRetryContentInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_RETRY_CONTENT_INVALID", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrRetryUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RETRY_UNSUPPORTED", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrTurnRunning), errors.Is(err, chatsvc.ErrControllerHandoff):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RETRY_BUSY", "stop the current turn before retrying this one", nil)
	case errors.Is(err, domain.ErrNoConversationTurn):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_RETRY_TURN_NOT_FOUND", "that turn is not in this conversation", nil)
	default:
		writeConversationError(w, r, err)
	}
}

func (c *ConversationsController) activateBranch(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST",
			"/api/v1/sessions/{sessionId}/conversation/branches/{branchId}/activate")
		return
	}
	branchID, err := url.PathUnescape(chi.URLParam(r, "branchId"))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_BRANCH_INVALID", "conversation branch identifier is invalid", nil)
		return
	}
	active, err := c.Svc.ActivateBranch(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		branchID)
	if errors.Is(err, domain.ErrNoConversationBranch) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_BRANCH_NOT_FOUND", "that conversation branch does not exist", nil)
		return
	}
	if errors.Is(err, chatsvc.ErrTurnRunning) || errors.Is(err, chatsvc.ErrControllerHandoff) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EDIT_BUSY", "stop the current turn before switching conversation branches", nil)
		return
	}
	if errors.Is(err, chatsvc.ErrBranchProviderMismatch) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_BRANCH_PROVIDER_MISMATCH",
			"that branch belongs to the agent that handled this session before the last switch", nil)
		return
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, ActivateConversationBranchResponse{ActiveBranchID: active})
}

func writeConversationEditError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, chatsvc.ErrEditDeliveryUncertain):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EDIT_UNCERTAIN",
			"the provider may have received this edit; retry only with the same recovery action", nil)
	case errors.Is(err, chatsvc.ErrEditIdempotencyConflict):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EDIT_IDEMPOTENCY_CONFLICT",
			"this delivery handle belongs to a different edit", nil)
	case errors.Is(err, chatsvc.ErrEditDeliveryRejected):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EDIT_REJECTED",
			"the edit was not accepted; retry deliberately with a new delivery handle", nil)
	case errors.Is(err, chatsvc.ErrForkUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EDIT_UNSUPPORTED", "this agent cannot branch an earlier prompt", nil)
	case errors.Is(err, chatsvc.ErrTurnRunning), errors.Is(err, chatsvc.ErrControllerHandoff):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EDIT_BUSY", "stop the current turn before branching", nil)
	case errors.Is(err, chatsvc.ErrEditTurnInvalid) && errors.Is(err, domain.ErrNoConversationTurn):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_EDIT_TURN_INVALID", "that editable prompt is not in this conversation", nil)
	case errors.Is(err, chatsvc.ErrEditTurnInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_EDIT_TURN_INVALID", err.Error(), nil)
	default:
		writeConversationError(w, r, err)
	}
}

// configOptions serves every live control the provider advertises. Empty is a
// real capability answer and keeps native drivers free to use AO's older typed
// model/settings surface.
func (c *ConversationsController) configOptions(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/conversation/config-options")
		return
	}
	options, err := c.Svc.ConfigOptions(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")))
	if err != nil {
		if errors.Is(err, chatsvc.ErrConfigOptionsUnsupported) {
			envelope.WriteJSON(w, http.StatusOK, ConversationConfigOptionsResponse{
				Options: []ConversationConfigOptionResponse{},
			})
			return
		}
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, configOptionsPayload(options))
}

// setConfigOption applies one advertised provider value and returns the complete
// rebuilt catalog. This is immediate session state, not a preference to infer on
// the next turn: changing models can alter the other available controls now.
func (c *ConversationsController) setConfigOption(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/conversation/config-options/{configId}")
		return
	}
	var req SetConversationConfigOptionRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if (req.Value == "") == (req.Enabled == nil) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_CONFIG_OPTION_VALUE_REQUIRED",
			"provide exactly one of value or enabled", nil)
		return
	}
	options, err := c.Svc.SetConfigOption(
		r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")),
		chi.URLParam(r, "configId"),
		ports.ChatConfigOptionValue{Select: req.Value, Boolean: req.Enabled},
	)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, configOptionsPayload(options))
}

func (c *ConversationsController) signInMCPServer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/mcp/sign-in")
		return
	}
	var in ConversationMCPSignInRequest
	if err := decodeJSON(r, &in); err != nil || strings.TrimSpace(in.Server) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MCP_SERVER_REQUIRED", "server is required", nil)
		return
	}
	out, err := c.Svc.SignInMCPServer(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), in.Server)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ConversationMCPSignInResponse{AuthorizationURL: out.AuthorizationURL, CallbackURL: out.CallbackURL})
}

func (c *ConversationsController) finishMCPSignIn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/mcp/sign-in/finish")
		return
	}
	var in FinishConversationMCPSignInRequest
	if err := decodeJSON(r, &in); err != nil || strings.TrimSpace(in.Server) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MCP_SERVER_REQUIRED", "server is required", nil)
		return
	}
	if err := c.Svc.FinishMCPSignIn(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), in.Server, in.CallbackURL); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) setMCPServerEnabled(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/mcp/enabled")
		return
	}
	var in struct {
		Server  string `json:"server"`
		Enabled *bool  `json:"enabled"`
	}
	if err := decodeJSON(r, &in); err != nil || strings.TrimSpace(in.Server) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MCP_SERVER_REQUIRED", "server is required", nil)
		return
	}
	if in.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_MCP_ENABLED_REQUIRED", "enabled is required", nil)
		return
	}
	if err := c.Svc.SetMCPServerEnabled(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), in.Server, *in.Enabled); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// reloadMCPServers restarts the provider's tool servers for a session.
//
// A write, not a read, and the only recovery there is for the failure it addresses:
// a tool server that failed to start stays failed for the life of the provider
// process, so without this a session loses a tool permanently and the alternative is
// throwing the conversation away.
func (c *ConversationsController) reloadMCPServers(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/mcp/reload")
		return
	}
	session := domain.SessionID(chi.URLParam(r, "sessionId"))
	servers, err := c.Svc.ReloadMCPServers(r.Context(), session)
	if errors.Is(err, chatsvc.ErrTurnRunning) {
		// Answered here rather than in writeConversationError, whose CHAT_TURN_RUNNING
		// message names rolling back. Same code and same retryable meaning; a reader
		// of this one is not undoing anything.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_RUNNING",
			"stop the agent before reloading its tool servers: it is in the middle of a turn", nil)
		return
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ReloadConversationMCPServersResponse{
		Servers: mcpServersPayload(servers),
	})
}

// rollbackPreview lists every worktree file rolling back to a turn would
// restore, so the confirmation can show them all before anything changes.
func (c *ConversationsController) rollbackPreview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET",
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback")
		return
	}
	preview, err := c.Svc.RollbackPreview(r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "turnId"))
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	files := make([]RollbackFileChange, 0, len(preview.Changes))
	for _, change := range preview.Changes {
		files = append(files, RollbackFileChange{Path: change.Path, Change: string(change.Kind)})
	}
	envelope.WriteJSON(w, http.StatusOK, RollbackPreviewResponse{
		FilesRestorable: preview.Unavailable == "",
		Reason:          preview.Unavailable,
		Files:           files,
		TotalFiles:      len(preview.Changes),
		CommitsSince:    preview.CommitsSince,
		PlanID:          preview.PlanID,
	})
}

// rollback discards a turn and everything after it, from the agent's memory as well
// as from the timeline, and restores the worktree too when the body asks for it.
func (c *ConversationsController) rollback(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST",
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback")
		return
	}
	var req RollbackConversationRequest
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"INVALID_BODY", "request body is not valid JSON", nil)
		return
	}
	var filePlanID string
	if req.RestoreFiles {
		if req.PlanID == "" {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
				"CHAT_ROLLBACK_PLAN_REQUIRED", "restoreFiles needs the planId of the preview the user confirmed", nil)
			return
		}
		filePlanID = req.PlanID
	}
	discarded, err := c.Svc.Rollback(r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "turnId"), filePlanID)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RollbackConversationResponse{TurnsDiscarded: discarded})
}

// setTitle names the provider's thread.
//
// 202 rather than 200: the provider accepts the name and then reports it back on its
// own event, and that report is what moves AO's session label. Claiming 200 would
// promise a change that has not happened yet.
func (c *ConversationsController) setTitle(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/sessions/{sessionId}/conversation/title")
		return
	}
	var req SetConversationTitleRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	title, err := c.Svc.SetTitle(r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")), req.Title)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, SetConversationTitleResponse{Title: title})
}

// compact asks the provider to summarize earlier history and reclaim context.
//
// 202 rather than 200: the provider accepts the request and does the work as its
// own turn afterwards, so this reports acceptance and the reclaim lands on the
// timeline. Claiming 200 would say the compaction is done.
func (c *ConversationsController) compact(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/compact")
		return
	}
	result, err := c.Svc.Compact(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")))
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, CompactConversationResponse{
		TokensBefore: result.TokensBefore,
		TokensAfter:  result.TokensAfter,
	})
}

// chatPrewarmer runs an agent's Chat readiness check ahead of need.
type chatPrewarmer interface {
	PrewarmChat(harness domain.AgentHarness)
}

// prewarmAgent starts an agent's Chat readiness check in the background when it
// is picked, so the switch the next send makes does not wait on it.
func (c *ConversationsController) prewarmAgent(w http.ResponseWriter, r *http.Request) {
	prewarmer, ok := c.Svc.(chatPrewarmer)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/agents/{agent}/chat/prewarm")
		return
	}
	agent := strings.TrimSpace(chi.URLParam(r, "agent"))
	prewarmer.PrewarmChat(domain.AgentHarness(agent))
	envelope.WriteJSON(w, http.StatusAccepted, PrewarmChatAgentResponse{Agent: agent})
}

// chatAvailability reports agents whose chat adapter is missing.
type chatAvailability interface {
	ChatUnavailable(ctx context.Context, harnesses []domain.AgentHarness) map[domain.AgentHarness]string
}

// unavailableChatAgents lists the asked agents missing a chat adapter. It starts nothing.
func (c *ConversationsController) unavailableChatAgents(w http.ResponseWriter, r *http.Request) {
	checker, ok := c.Svc.(chatAvailability)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "GET", "/api/v1/agents/chat/unavailable")
		return
	}
	harnesses := queryHarnesses(r)
	unavailable := checker.ChatUnavailable(r.Context(), harnesses)
	response := UnavailableChatAgentsResponse{Agents: []UnavailableChatAgent{}}
	for _, harness := range harnesses {
		if reason, missing := unavailable[harness]; missing {
			response.Agents = append(response.Agents, UnavailableChatAgent{Agent: string(harness), Reason: reason})
		}
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

// queryHarnesses reads the comma-separated agents query, at most 64 of them.
func queryHarnesses(r *http.Request) []domain.AgentHarness {
	var harnesses []domain.AgentHarness
	for _, agent := range strings.Split(r.URL.Query().Get("agents"), ",") {
		if agent = strings.TrimSpace(agent); agent != "" && len(harnesses) < 64 {
			harnesses = append(harnesses, domain.AgentHarness(agent))
		}
	}
	return harnesses
}

// chatPermissionModesLister reports the permission modes a harness runs a chat in.
type chatPermissionModesLister interface {
	PermissionModes(ctx context.Context, harness domain.AgentHarness) ([]ports.PermissionMode, error)
}

// chatPermissionModes lists the modes each asked agent runs a chat in, so a
// picker can show the one a switch starts it in. Agents with no chat are left
// out; one whose Chat check failed is named in Unavailable with the reason.
func (c *ConversationsController) chatPermissionModes(w http.ResponseWriter, r *http.Request) {
	lister, ok := c.Svc.(chatPermissionModesLister)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "GET", "/api/v1/agents/chat/permission-modes")
		return
	}
	response := ChatPermissionModesResponse{Agents: []ChatAgentPermissionModes{}}
	for _, harness := range queryHarnesses(r) {
		modes, err := lister.PermissionModes(r.Context(), harness)
		if err != nil && !errors.Is(err, ports.ErrChatUnsupported) && r.Context().Err() == nil {
			response.Unavailable = append(response.Unavailable, UnavailableChatAgent{Agent: string(harness), Reason: err.Error()})
		}
		if err != nil || len(modes) == 0 {
			continue
		}
		entry := ChatAgentPermissionModes{Agent: string(harness), Modes: make([]string, 0, len(modes))}
		for _, mode := range modes {
			entry.Modes = append(entry.Modes, string(mode))
		}
		response.Agents = append(response.Agents, entry)
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

// models serves the provider's catalog for this session plus the current choice.
func (c *ConversationsController) models(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/conversation/models")
		return
	}
	session := domain.SessionID(chi.URLParam(r, "sessionId"))
	models, selected, err := c.Svc.Models(r.Context(), session)
	if err != nil {
		if errors.Is(err, chatsvc.ErrModelsUnsupported) {
			// Not a failure: this agent simply offers no choice. An empty list with
			// the current selection lets the client hide the picker rather than
			// show an error the user cannot act on.
			envelope.WriteJSON(w, http.StatusOK, ConversationModelsResponse{
				Models:   []ConversationModelResponse{},
				Selected: turnSettingsPayload(selected),
			})
			return
		}
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, conversationModelsResponse(models, selected))
}

// setSettings records the provider choices for the next turn.
func (c *ConversationsController) setSettings(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/conversation/settings")
		return
	}
	var req ConversationTurnSettingsPayload
	if !decodeConversationBody(w, r, &req) {
		return
	}
	// An unknown approval mode is refused rather than normalized: silently
	// downgrading a permission choice is the one direction that must never happen
	// by accident.
	approval := domain.PermissionMode(req.ApprovalMode)
	if req.ApprovalMode != "" && !approval.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_APPROVAL_MODE_INVALID",
			fmt.Sprintf("unknown approval mode %q", req.ApprovalMode), nil)
		return
	}

	settings, err := c.Svc.SetTurnSettings(r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")), domain.ConversationSettings{
			Model:           req.Model,
			ReasoningEffort: req.ReasoningEffort,
			ApprovalMode:    approval,

			FastMode:          req.FastMode,
			PlanMode:          req.PlanMode,
			AutoCompactWindow: req.AutoCompactWindow,
		})
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, turnSettingsPayload(settings))
}

func conversationModelsResponse(
	models []ports.ChatModel,
	selected domain.ConversationSettings,
) ConversationModelsResponse {
	out := ConversationModelsResponse{
		Models:   make([]ConversationModelResponse, 0, len(models)),
		Selected: turnSettingsPayload(selected),
	}
	for _, model := range models {
		out.Models = append(out.Models, ConversationModelResponse{
			ID:            model.ID,
			DisplayName:   model.DisplayName,
			Description:   model.Description,
			Default:       model.Default,
			Efforts:       model.Efforts,
			DefaultEffort: model.DefaultEffort,
			SupportsFast:  model.FastTier != "",
		})
	}
	return out
}

func configOptionsPayload(options []ports.ChatConfigOption) ConversationConfigOptionsResponse {
	out := ConversationConfigOptionsResponse{
		Options: make([]ConversationConfigOptionResponse, 0, len(options)),
	}
	for _, option := range options {
		item := ConversationConfigOptionResponse{
			ID:             option.ID,
			Name:           option.Name,
			Description:    option.Description,
			Category:       option.Category,
			Type:           string(option.Type),
			CurrentValue:   option.Current.Select,
			CurrentBoolean: option.Current.Boolean,
			Choices:        make([]ConversationConfigChoiceResponse, 0, len(option.Choices)),
		}
		for _, choice := range option.Choices {
			item.Choices = append(item.Choices, ConversationConfigChoiceResponse{
				PermissionMode:    choice.PermissionMode,
				Value:             choice.Value,
				Name:              choice.Name,
				Description:       choice.Description,
				Group:             choice.Group,
				GroupName:         choice.GroupName,
				UnavailableReason: choice.UnavailableReason,
			})
		}
		out.Options = append(out.Options, item)
	}
	return out
}

func (c *ConversationsController) switchAndContinue(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/switch-and-continue")
		return
	}
	svc, ok := c.Svc.(switchAndContinueService)
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/switch-and-continue")
		return
	}
	var req SwitchAndContinueConversationRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.IdempotencyKey) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_IDEMPOTENCY_KEY", "idempotencyKey is required", nil)
		return
	}
	permissionMode := domain.PermissionMode(strings.TrimSpace(req.PermissionMode))
	if req.PermissionMode != "" && !permissionMode.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_APPROVAL_MODE_INVALID", fmt.Sprintf("unknown approval mode %q", req.PermissionMode), nil)
		return
	}
	if strings.TrimSpace(req.ExpectedTurnID) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_EXPECTED_TURN", "expectedTurnId is required", nil)
		return
	}
	configOpts := make(map[string]ports.ChatConfigOptionValue, len(req.ConfigOptions))
	for configID, opt := range req.ConfigOptions {
		if (opt.Value == "") == (opt.Enabled == nil) {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_CONFIG_OPTION_VALUE_REQUIRED", fmt.Sprintf("config option %q must provide exactly one of value or enabled", configID), nil)
			return
		}
		configOpts[configID] = ports.ChatConfigOptionValue{Select: opt.Value, Boolean: opt.Enabled}
	}
	sessionID := domain.SessionID(chi.URLParam(r, "sessionId"))
	ctx, cancel := withoutClientCancel(r.Context())
	defer cancel()

	serviceReq := chatsvc.SwitchAndContinueRequest{
		SenderSessionID:   sessioncaller.From(r.Context()),
		ExpectedTurnID:    strings.TrimSpace(req.ExpectedTurnID),
		IdempotencyKey:    strings.TrimSpace(req.IdempotencyKey),
		TargetHarness:     domain.AgentHarness(strings.TrimSpace(req.TargetHarness)),
		Model:             capActivityMeta(strings.TrimSpace(domain.SanitizeControlChars(req.Model))),
		ReasoningEffort:   capActivityMeta(strings.TrimSpace(domain.SanitizeControlChars(req.ReasoningEffort))),
		FastMode:          req.FastMode,
		PlanMode:          req.PlanMode,
		PermissionMode:    permissionMode,
		Ultracode:         req.Ultracode,
		AutoCompactWindow: req.AutoCompactWindow,
		ConfigOptions:     configOpts,
	}
	var warnings []string
	if serviceReq.TargetHarness != "" {
		pickReq := domain.ProviderSwitchRequest{
			TargetHarness:     serviceReq.TargetHarness,
			Model:             serviceReq.Model,
			Effort:            serviceReq.ReasoningEffort,
			FastMode:          serviceReq.FastMode != nil && *serviceReq.FastMode,
			PermissionMode:    serviceReq.PermissionMode,
			AutoCompactWindow: serviceReq.AutoCompactWindow,
		}
		var warnErr error
		warnings, warnErr = c.checkSwitchPicks(ctx, &pickReq)
		if warnErr != nil {
			writeProviderSwitchError(w, r, warnErr)
			return
		}
		serviceReq.Model = pickReq.Model
		serviceReq.ReasoningEffort = pickReq.Effort
	}

	result, err := svc.SwitchAndContinue(ctx, sessionID, serviceReq)
	if err != nil {
		writeProviderSwitchError(w, r, err)
		return
	}
	resp := SwitchAndContinueConversationResponse{
		Status:               "ok",
		Harness:              string(result.Harness),
		Outcome:              result.Outcome,
		AlreadyApplied:       result.AlreadyApplied,
		Continued:            result.Continued,
		PreservedQueuedCount: result.PreservedQueuedCount,
		Settings:             turnSettingsPayload(result.Settings),
		Warnings:             warnings,
	}
	if result.Turn != nil {
		resp.Turn = &SendConversationMessageResponse{
			TurnID:         result.Turn.ID,
			ProviderTurnID: result.Turn.ProviderTurnID,
			State:          result.Turn.State,
		}
	}
	if len(result.ConfigOptions) > 0 {
		resp.ConfigOptions = configOptionsPayload(result.ConfigOptions).Options
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

func turnSettingsPayload(settings domain.ConversationSettings) ConversationTurnSettingsPayload {
	return ConversationTurnSettingsPayload{
		Model:           settings.Model,
		ReasoningEffort: settings.ReasoningEffort,
		ApprovalMode:    string(settings.ApprovalMode),

		FastMode:          settings.FastMode,
		PlanMode:          settings.PlanMode,
		AutoCompactWindow: settings.AutoCompactWindow,
	}
}

func (c *ConversationsController) snapshot(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/conversation")
		return
	}
	session := domain.SessionID(chi.URLParam(r, "sessionId"))
	query := r.URL.Query()
	before, err := optionalPositiveInt64(query.Get("beforeSequence"))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_CURSOR_INVALID", err.Error(), nil)
		return
	}
	after, err := optionalPositiveInt64(query.Get("afterSequence"))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_CURSOR_INVALID", "afterSequence must be a positive integer", nil)
		return
	}
	limit := int64(200)
	if raw := query.Get("limit"); raw != "" {
		limit, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || limit < 1 || limit > 500 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_LIMIT_INVALID", "limit must be between 1 and 500", nil)
			return
		}
	}
	var outputLimit int64
	if raw := query.Get("outputLimit"); raw != "" {
		outputLimit, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || outputLimit < 64 || outputLimit > 65536 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_OUTPUT_LIMIT_INVALID", "outputLimit must be between 64 and 65536", nil)
			return
		}
	}
	settledThrough, err := optionalPositiveInt64(query.Get("settledThrough"))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_CURSOR_INVALID", "settledThrough must be a positive integer", nil)
		return
	}
	response, err := c.readPage(r.Context(), session, before, after, limit, outputLimit, settledThrough, query.Get("settledDigest"))
	if err != nil {
		writeConversationErrorWithCode(w, r, err, "CONVERSATION_READ_FAILED", "Conversation read failed")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

var errConversationsUnavailable = errors.New("conversations are not available")

// ReadPage is the conversation page GET /sessions/{id}/conversation serves, for
// a caller that already validated the cursors: the event stream builds the rows
// it pushes from the same read, so a pushed row is byte-for-byte a page row.
func (c *ConversationsController) ReadPage(ctx context.Context, session domain.SessionID, before, after, limit, outputLimit int64) (ConversationSnapshotResponse, error) {
	return c.readPage(ctx, session, before, after, limit, outputLimit, 0, "")
}

func (c *ConversationsController) readPage(ctx context.Context, session domain.SessionID, before, after, limit, outputLimit, settledThrough int64, settledDigest string) (ConversationSnapshotResponse, error) {
	if c.Svc == nil {
		return ConversationSnapshotResponse{}, errConversationsUnavailable
	}
	var snapshot chatsvc.Snapshot
	var err error
	if paged, ok := c.Svc.(pagedConversationService); ok {
		snapshot, err = paged.SnapshotPage(ctx, session, before, after, limit)
	} else {
		snapshot, err = c.Svc.Snapshot(ctx, session)
	}
	if err != nil {
		return ConversationSnapshotResponse{}, err
	}
	response := conversationTailResponse(snapshot, settledThrough, settledDigest)
	if outputLimit > 0 {
		for _, activity := range response.Activities {
			capActivityOutput(activity.Detail, int(outputLimit))
		}
	}
	// Excerpt verification is owned by AO, independently of provider capabilities.
	// Older daemons ignore this request field, so clients must negotiate support.
	response.SupportsExcerpts = true
	response.SupportsFileReferences = true
	response.SupportsSteerExcerpts = true
	response.KeepsSlackChannelsApart = true
	return response, nil
}

// activityOutput serves the whole output of the activity at one sequence, for
// a client whose page cut it to its head and tail. It reads the same one-row
// page a client would read for it, and answers with only the output: the rest
// of that page is metadata the client already holds.
func (c *ConversationsController) activityOutput(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/conversation/output")
		return
	}
	sequence, err := strconv.ParseInt(r.URL.Query().Get("sequence"), 10, 64)
	if err != nil || sequence < 1 || sequence == math.MaxInt64 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CONVERSATION_CURSOR_INVALID", "sequence must be a positive integer", nil)
		return
	}
	var after int64
	if sequence > 1 {
		after = sequence - 1
	}
	page, err := c.ReadPage(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), sequence+1, after, 1, 0)
	if err != nil {
		writeConversationErrorWithCode(w, r, err, "CONVERSATION_READ_FAILED", "Conversation read failed")
		return
	}
	for _, activity := range page.Activities {
		if activity.Sequence != sequence {
			continue
		}
		output, _ := activity.Detail["output"].(string)
		envelope.WriteJSON(w, http.StatusOK, ConversationOutputResponse{ID: activity.ID, Revision: activity.Revision, Output: output})
		return
	}
	envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "CONVERSATION_OUTPUT_NOT_FOUND", "no activity at that sequence", nil)
}

// outputElision joins the head and tail of a cut command output.
const outputElision = "\n…\n"

// capActivityOutput keeps the head and tail of a long command output, so a page
// stays small while the first lines and the result line both stay readable.
// outputBytes is the full size; a client reads the whole output with a page that
// holds only this activity and no outputLimit.
func capActivityOutput(detail map[string]any, limit int) {
	output, ok := detail["output"].(string)
	if !ok || len(output) <= limit {
		return
	}
	head := limit / 2
	for head > 0 && !utf8.RuneStart(output[head]) {
		head--
	}
	tail := len(output) - (limit - head)
	for tail < len(output) && !utf8.RuneStart(output[tail]) {
		tail++
	}
	detail["output"] = output[:head] + outputElision + output[tail:]
	detail["outputBytes"] = len(output)
}

// settledRowsDigest must match the renderer's settledRowsDigest: the row count, then the 64-bit
// FNV-1a hash of "id:sequence:revision;" per row in sequence order, as count-%016x.
func settledRowsDigest(messages []domain.ConversationMessage, activities []domain.ConversationActivity, after, through int64) string {
	type row struct {
		id                 string
		sequence, revision int64
	}
	rows := make([]row, 0, len(messages)+len(activities))
	for _, message := range messages {
		if message.Sequence > after && message.Sequence <= through {
			rows = append(rows, row{message.ID, message.Sequence, message.Revision})
		}
	}
	for _, activity := range activities {
		if activity.Sequence > after && activity.Sequence <= through {
			rows = append(rows, row{activity.ID, activity.Sequence, activity.Revision})
		}
	}
	slices.SortFunc(rows, func(a, b row) int { return cmp.Compare(a.sequence, b.sequence) })
	hash := fnv.New64a()
	// Reuse one encoding buffer across the settled prefix.
	buf := make([]byte, 0, 96)
	for _, entry := range rows {
		buf = append(buf[:0], entry.id...)
		buf = strconv.AppendInt(append(buf, ':'), entry.sequence, 10)
		buf = strconv.AppendInt(append(buf, ':'), entry.revision, 10)
		_, _ = hash.Write(append(buf, ';'))
	}
	return fmt.Sprintf("%d-%016x", len(rows), hash.Sum64())
}

func optionalPositiveInt64(raw string) (int64, error) {
	if raw == "" {
		return 0, nil
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 1 {
		return 0, errors.Errorf("beforeSequence must be a positive integer")
	}
	return value, nil
}

func (c *ConversationsController) send(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/messages")
		return
	}
	var req SendConversationMessageRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	_, token := relayed(r, "")
	if token && strings.TrimSpace(req.Text) == "" {
		req.Text = ""
	}
	message, invalid := chatUserMessage(req, chi.URLParam(r, "sessionId"))
	if invalid != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", invalid.code, invalid.message, nil)
		return
	}
	if token {
		message.Text, _ = relayed(r, message.Text)
		message.Origin = domain.MessageOriginAutomation
	}
	var shared botmention.Plan
	if len(req.BotMentions) > 0 {
		var err error
		if shared, err = c.prepareBotMentions(r, req); err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		message.AgentNote = shared.OriginNote
		message.MentionedProjectIDs = mentionedProjects(req.BotMentions)
	}
	turn, err := c.Svc.Send(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), message)
	if err != nil {
		writeConversationErrorWithCode(w, r, err, "CHAT_DELIVERY_FAILED", "Chat delivery failed")
		return
	}
	if len(req.BotMentions) > 0 {
		c.BotMentions.Deliver(context.WithoutCancel(r.Context()), shared, req.Text)
	}
	envelope.WriteJSON(w, http.StatusAccepted, sendConversationMessageResponse(turn))
}

// chatUserMessage validates a send request and turns it into the message the
// agent receives.
func chatUserMessage(req SendConversationMessageRequest, sessionID string) (ports.ChatUserMessage, *attachmentError) {
	for _, ref := range req.FileReferences {
		if ref.SessionID != sessionID {
			return ports.ChatUserMessage{}, &attachmentError{"CHAT_FILE_REFERENCE_INVALID", "file reference belongs to another session"}
		}
	}
	if req.Text == "" && len(req.Attachments) == 0 && len(req.Resources) == 0 && len(req.Excerpts) == 0 && len(req.FileReferences) == 0 {
		// There is no keystroke concept in Chat mode: an empty body is a client
		// bug, not a way to nudge the agent.
		return ports.ChatUserMessage{}, &attachmentError{code: "CHAT_MESSAGE_EMPTY", message: "message text is required"}
	}
	content, attachmentErr := conversationContent(req)
	if attachmentErr != nil {
		return ports.ChatUserMessage{}, attachmentErr
	}
	text := req.Text
	if text == "" {
		if len(req.FileReferences) > 0 {
			text = fmt.Sprintf("Use the attached %d annotation(s) as context", len(req.FileReferences)+len(req.Excerpts))
		} else if len(req.Excerpts) > 0 {
			text = fmt.Sprintf("Use the attached %d chat excerpt(s) as context", len(req.Excerpts))
		} else {
			text = fmt.Sprintf("Attached %d item(s) for context", len(content))
		}
	}
	return ports.ChatUserMessage{
		Text:            text,
		Content:         content,
		Excerpts:        chatExcerptReferences(req.Excerpts),
		ClientMessageID: req.ClientMessageID,
		Origin:          domain.MessageOriginHuman,
		Continuation:    req.Continuation,
	}, nil
}

func chatExcerptReferences(requests []ConversationExcerptReferenceRequest) []ports.ChatExcerptReference {
	excerpts := make([]ports.ChatExcerptReference, 0, len(requests))
	for _, excerpt := range requests {
		excerpts = append(excerpts, ports.ChatExcerptReference{
			ConversationID: excerpt.ConversationID, MessageID: excerpt.MessageID,
			Revision: excerpt.Revision, Text: excerpt.Text, ID: excerpt.ID, Order: excerpt.Order, Snapshot: excerpt.Snapshot, Comment: excerpt.Comment,
		})
	}
	return excerpts
}

// sendConversationMessageResponse reports an accepted send. An empty turn means
// the client message id was already delivered. Reporting the duplicate
// explicitly lets a retrying client stop rather than assume a new turn began.
// queuedSwitchTarget is the agent a turn still in the queue waits to switch to.
func queuedSwitchTarget(turn domain.ConversationTurn) string {
	if turn.State != domain.TurnStateQueued {
		return ""
	}
	return string(chatsvc.QueuedSwitchTarget(turn.ProviderSwitchJSON))
}

func sendConversationMessageResponse(turn domain.ConversationTurn) SendConversationMessageResponse {
	return SendConversationMessageResponse{
		TurnID:         turn.ID,
		ProviderTurnID: turn.ProviderTurnID,
		State:          turn.State,
		Duplicate:      turn.ID == "",
	}
}

func conversationContent(req SendConversationMessageRequest) ([]ports.ChatContent, *attachmentError) {
	spawnInputs := make([]AttachmentInput, 0, len(req.Attachments))
	for _, attachment := range req.Attachments {
		spawnInputs = append(spawnInputs, AttachmentInput{
			MimeType: attachment.MIMEType,
			Data:     attachment.Data,
		})
	}
	if _, err := decodeAttachments(spawnInputs, maxConversationImageBytes, maxConversationImagesBytes); err != nil {
		return nil, err
	}
	content := make([]ports.ChatContent, 0, len(req.Attachments)+len(req.Resources))
	for _, attachment := range req.Attachments {
		content = append(content, ports.ChatContent{
			Type: "image", Data: attachment.Data,
			MIMEType: strings.ToLower(strings.TrimSpace(attachment.MIMEType)),
		})
	}
	for _, resource := range req.Resources {
		if strings.TrimSpace(resource.URI) == "" || strings.TrimSpace(resource.Name) == "" {
			return nil, &attachmentError{"INVALID_RESOURCE", "resource uri and name are required"}
		}
		if resource.URI == ports.ChatInternalReplayResourceURI {
			return nil, &attachmentError{"INVALID_RESOURCE", "resource uri is reserved for Orchestrator internal context"}
		}
		kind, text := "resource_link", ""
		if resource.Text != nil {
			kind = "resource"
			text = *resource.Text
		}
		content = append(content, ports.ChatContent{
			Type: kind, URI: resource.URI, Name: resource.Name,
			MIMEType: resource.MIMEType, Text: text,
		})
	}
	for _, input := range req.FileReferences {
		ref := ports.ChatFileReference(input)
		if err := chatsvc.ValidateFileReference(ref); err != nil {
			return nil, &attachmentError{"CHAT_FILE_REFERENCE_INVALID", err.Error()}
		}
		content = append(content, ports.ChatContent{Type: "file_reference", Text: chatsvc.FileReferenceQuotedPath, FileReference: &ref})
	}
	return content, nil
}

func (c *ConversationsController) resolve(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST",
			"/api/v1/sessions/{sessionId}/conversation/approvals/{requestId}/resolve")
		return
	}
	var req ResolveConversationApprovalRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.DecisionID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_DECISION_REQUIRED", "decisionId is required", nil)
		return
	}

	requestID, ok := conversationRequestID(w, r)
	if !ok {
		return
	}
	err := c.Svc.Resolve(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		requestID, ports.ChatDecision{ID: req.DecisionID})
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) resolveInput(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST",
			"/api/v1/sessions/{sessionId}/conversation/inputs/{requestId}/resolve")
		return
	}
	var req ResolveConversationInputRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	action := ports.ChatInputAction(req.Action)
	if !action.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_INPUT_ACTION_INVALID", "action must be accept, decline, or cancel", nil)
		return
	}
	if action != ports.ChatInputActionAccept && len(req.Content) > 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_INPUT_CONTENT_INVALID", "content is only allowed with accept", nil)
		return
	}
	requestID, ok := conversationRequestID(w, r)
	if !ok {
		return
	}
	if err := c.Svc.ResolveInput(
		r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		requestID,
		ports.ChatInputResponse{Action: action, Content: req.Content},
	); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) askQuestions(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(interface {
		AskQuestions(context.Context, domain.SessionID, []askuser.Question) (askuser.Response, error)
	})
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/questions")
		return
	}
	var req AskConversationQuestionsRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	questions := make([]askuser.Question, 0, len(req.Questions))
	for _, question := range req.Questions {
		options := make([]askuser.Option, 0, len(question.Options))
		for _, option := range question.Options {
			options = append(options, askuser.Option{Label: option.Label, Description: option.Description})
		}
		questions = append(questions, askuser.Question{
			Question: question.Question, Header: question.Header, Context: question.Context, Options: options, MultiSelect: question.MultiSelect,
			ReviewPR: question.ReviewPR, ReviewAsked: question.ReviewAsked,
		})
	}
	questions, err := askuser.Validate(questions)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_QUESTIONS_INVALID", err.Error(), nil)
		return
	}
	answer, err := svc.AskQuestions(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), questions)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	answers := make([]AskConversationQuestionAnswer, 0, len(answer.Answers))
	for _, given := range answer.Answers {
		answers = append(answers, AskConversationQuestionAnswer{Question: given.Question, Answers: given.Answers})
	}
	envelope.WriteJSON(w, http.StatusOK, AskConversationQuestionsResponse{
		Status: answer.Status, RequestID: answer.RequestID, Answers: answers,
	})
}

func (c *ConversationsController) requestSecret(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(interface {
		RequestSecret(context.Context, domain.SessionID, secretrequest.Request) (secretrequest.Response, error)
	})
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/secrets")
		return
	}
	var req RequestConversationSecretRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	fields := make([]secretrequest.Field, 0, len(req.Fields))
	for _, field := range req.Fields {
		fields = append(fields, secretrequest.Field(field))
	}
	request, err := secretrequest.Validate(secretrequest.Request{
		Label: req.Label, Reason: req.Reason, URL: req.URL, Placeholder: req.Placeholder, Fields: fields, Value: req.Value,
	})
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "SECRET_REQUEST_INVALID", err.Error(), nil)
		return
	}
	answer, err := svc.RequestSecret(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), request)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	files := make([]ConversationSecretFile, 0, len(answer.Files))
	for _, file := range answer.Files {
		files = append(files, ConversationSecretFile(file))
	}
	envelope.WriteJSON(w, http.StatusOK, RequestConversationSecretResponse{Status: answer.Status, RequestID: answer.RequestID, Files: files})
}

func (c *ConversationsController) suggestReplies(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(interface {
		SuggestReplies(context.Context, domain.SessionID, []quickreply.Reply) error
	})
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/quick-replies")
		return
	}
	var req SuggestConversationRepliesRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	replies := make([]quickreply.Reply, 0, len(req.Replies))
	for _, reply := range req.Replies {
		replies = append(replies, quickreply.Reply(reply))
	}
	replies, err := quickreply.Validate(replies)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_QUICK_REPLIES_INVALID", err.Error(), nil)
		return
	}
	err = svc.SuggestReplies(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), replies)
	if errors.Is(err, chatsvc.ErrQuickRepliesOrchestratorOnly) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "NOT_ORCHESTRATOR", err.Error(), nil)
		return
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) suggestObjective(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(interface {
		SuggestObjective(ctx context.Context, id domain.SessionID, objective string, prWatch bool) error
	})
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/objective-suggestion")
		return
	}
	var req SuggestObjectiveRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	err := svc.SuggestObjective(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), strings.TrimSpace(req.Objective), req.PRWatch)
	if errors.Is(err, chatsvc.ErrNotOrchestrator) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "NOT_ORCHESTRATOR", err.Error(), nil)
		return
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) stopTurn(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(interface {
		StopTurn(context.Context, domain.SessionID) error
	})
	if !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/stop-turn")
		return
	}
	if err := svc.StopTurn(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId"))); err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) subagentResult(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(interface {
		SubagentResult(ctx context.Context, id, caller domain.SessionID) (subagentsvc.Result, error)
	})
	if !ok {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/subagent-result")
		return
	}
	id := domain.SessionID(chi.URLParam(r, "sessionId"))
	caller := domain.SessionID(r.URL.Query().Get("callerSessionId"))
	if _, token := relayed(r, ""); token {
		caller = ""
	}
	result, err := svc.SubagentResult(r.Context(), id, caller)
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SubagentResultResponse{SessionID: string(id), State: result.State, Result: result.Text, Delivered: result.Delivered})
}

func (c *ConversationsController) interrupt(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/interrupt")
		return
	}
	var req InterruptConversationRequest
	if err := decodeJSON(r, &req); err != nil && !errors.Is(err, io.EOF) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"INVALID_BODY", "request body is not valid JSON", nil)
		return
	}
	sessionID := domain.SessionID(chi.URLParam(r, "sessionId"))
	var err error
	if targeted, ok := c.Svc.(interface {
		InterruptTurn(context.Context, domain.SessionID, string) error
	}); ok && strings.TrimSpace(req.TurnID) != "" {
		err = targeted.InterruptTurn(r.Context(), sessionID, strings.TrimSpace(req.TurnID))
	} else {
		err = c.Svc.Interrupt(r.Context(), sessionID)
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// conversationRequestID decodes the path id the Electron client percent-encodes.
// ACP persistent hosts mint ids such as `acp-request:<host>:<n>`; openapi-fetch
// turns the colons into %3A, and chi.URLParam leaves that encoding in place —
// the same trap ActivateBranch already handles for `conversation-1:root`.
func conversationRequestID(w http.ResponseWriter, r *http.Request) (string, bool) {
	requestID, err := url.PathUnescape(chi.URLParam(r, "requestId"))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_REQUEST_INVALID", "conversation request identifier is invalid", nil)
		return "", false
	}
	return requestID, true
}

func decodeConversationBody(w http.ResponseWriter, r *http.Request, into any) bool {
	return decodeConversationBodyLimit(w, r, into, maxConversationBody)
}

func decodeConversationBodyLimit(w http.ResponseWriter, r *http.Request, into any, limit int64) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"INVALID_BODY", "could not read request body", nil)
		return false
	}
	if err := json.Unmarshal(body, into); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"INVALID_BODY", "request body is not valid JSON", nil)
		return false
	}
	return true
}

// writeConversationError maps the Chat service's typed failures onto stable
// codes, so a client can tell a permanent answer from a retryable one.
func writeConversationError(w http.ResponseWriter, r *http.Request, err error) {
	writeConversationErrorWithCode(w, r, err, "", "")
}

func writeConversationErrorWithCode(w http.ResponseWriter, r *http.Request, err error, fallbackCode, fallbackMessage string) {
	var tooOldErr *ports.ChatAgentVersionError
	var openCodeHistoryErr ports.OpenCodeHistoryError
	switch {
	case errors.Is(err, chatsvc.ErrFileReferenceInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_FILE_REFERENCE_INVALID", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrReviewQuestionInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_QUESTIONS_INVALID", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrReviewQuestionUserOnly):
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "CHAT_REVIEW_USER_ONLY", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrReviewQuestionChanged):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_QUESTION_CHANGED", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrOrchestratorPermissionsFixed):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_ORCHESTRATOR_PERMISSIONS_FIXED", err.Error(), nil)
	case errors.Is(err, ports.ErrSessionNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"SESSION_NOT_FOUND", "session not found", nil)

	case errors.Is(err, chatsvc.ErrNotChatMode):
		// Permanent for this request: retry only after an explicit interface switch.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"SESSION_MODE_MISMATCH",
			"this session was created in Terminal UI mode and has no chat conversation", nil)

	case errors.Is(err, chatsvc.ErrNoController), errors.Is(err, chatsvc.ErrNotProvisioning):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_CONTROLLER_NOT_READY",
			"the agent controller for this session is not running", nil)

	case errors.Is(err, chatsvc.ErrContinuationUnavailable):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_CONTINUATION_UNAVAILABLE", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrExcerptInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_EXCERPT_INVALID", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrExcerptStale):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_EXCERPT_STALE", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrPromptSuggestionStale):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_PROMPT_SUGGESTION_STALE", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrControllerHandoff):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_INTERFACE_TRANSITION",
			"the session is switching interfaces; send again after the handoff completes", nil)

	case errors.Is(err, chatsvc.ErrCompactionUnsupported):
		// Permanent for this harness, and a 409 rather than a 500 because nothing
		// failed: the provider simply has no way to reclaim context. A client should
		// stop offering the control instead of retrying.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_COMPACTION_UNSUPPORTED",
			"this agent cannot compact its conversation history", nil)

	case errors.Is(err, chatsvc.ErrCompactionWhileBusy):
		// Retryable once the turn ends, and refused rather than forwarded: the
		// provider would silently interrupt the running turn to make room.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_COMPACTION_BUSY",
			"finish or stop the current turn before compacting", nil)

	case errors.Is(err, chatsvc.ErrNoActiveTurn):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_NO_ACTIVE_TURN", "there is no turn in flight to interrupt", nil)

	case errors.Is(err, domain.ErrNoConversationTurn):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_TURN_NOT_FOUND", "that turn is not in this session's conversation", nil)

	case errors.Is(err, domain.ErrClientMessageConflict):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_MESSAGE_IDEMPOTENCY_CONFLICT", "clientMessageId belongs to a different message", nil)

	case errors.Is(err, chatsvc.ErrTurnRunning):
		// Retryable, unlike every other refusal here: the same request works once
		// the agent finishes. Rolling back mid-turn is refused rather than raced,
		// because discarding history the agent is still writing into would leave
		// AO's timeline and the agent's memory describing different conversations.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_RUNNING",
			"stop the agent before rolling back: it is in the middle of a turn", nil)

	case errors.Is(err, chatsvc.ErrTurnNotRollbackable):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_NOT_ROLLBACKABLE",
			"that turn never reached the agent, so there is nothing to undo", nil)

	case errors.Is(err, chatsvc.ErrTurnProviderMismatch):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_PROVIDER_MISMATCH",
			"that turn belongs to the agent that handled this session before the last switch", nil)

	case errors.Is(err, chatsvc.ErrRollbackUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_ROLLBACK_UNSUPPORTED", "this agent cannot discard conversation history", nil)

	case errors.Is(err, chatsvc.ErrRollbackOutOfOrder):
		// Nothing changed. The agent took queued messages in a different order than
		// the timeline shows them, so it would forget other turns than AO hides.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_ROLLBACK_OUT_OF_ORDER",
			"this agent received messages here in a different order than they were sent, so it cannot roll back to this one", nil)

	case errors.Is(err, chatsvc.ErrFilesNotRestorable):
		// Nothing changed, files or conversation. The reason names what is missing,
		// and a rollback without restoreFiles still works.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_ROLLBACK_FILES_UNAVAILABLE", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrFilesChanged):
		// Nothing changed. A fresh preview lists what a restore would do now.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_ROLLBACK_FILES_CHANGED", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrForkUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_FORK_UNSUPPORTED", "this agent cannot branch a conversation", nil)

	case errors.Is(err, chatsvc.ErrRenameUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RENAME_UNSUPPORTED", "this agent's conversation carries no title", nil)

	case errors.Is(err, chatsvc.ErrOrchestratorRename):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"ORCHESTRATOR_RENAME_UNSUPPORTED", "the project orchestrator cannot be renamed", nil)

	case errors.Is(err, chatsvc.ErrMCPReloadUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_MCP_RELOAD_UNSUPPORTED", "this agent cannot reload its tool servers", nil)

	case errors.Is(err, chatsvc.ErrMCPSignInUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_MCP_SIGN_IN_UNSUPPORTED", "this agent cannot sign in to its own tool servers from here", nil)

	case errors.Is(err, chatsvc.ErrMCPToggleUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_MCP_TOGGLE_UNSUPPORTED", "this agent cannot turn its own tool servers on or off from here", nil)

	case errors.Is(err, chatsvc.ErrMCPSignInAddress):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_MCP_SIGN_IN_ADDRESS", "Paste the address of the page that opened after you approved the sign-in.", nil)

	case errors.Is(err, chatsvc.ErrMCPSignInClosed):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_MCP_SIGN_IN_CLOSED", "This sign-in is no longer open. Start it again.", nil)

	case errors.Is(err, chatsvc.ErrTitleRequired):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_TITLE_REQUIRED", "title is required", nil)

	// Checked before ErrProviderRefused: a steer into a lost session is wrapped
	// as a refusal so its delivery handle settles, but the conversation is not
	// fine, and the client needs the resume guidance.
	case errors.Is(err, ports.ErrChatProviderSessionLost):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_PROVIDER_SESSION_LOST",
			"the agent's process lost this conversation and was stopped; resume the agent to continue", nil)

	// Checked before ErrProviderRefused: a prompt refused while a rollback is
	// unsettled is a refusal too, but the way out is to roll back again.
	case errors.Is(err, ports.ErrChatRollbackDiverged):
		details, turn := rollbackPendingDetails(err)
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_ROLLBACK_DIVERGED",
			"the agent's history no longer matches this chat; roll back to "+orEarlier(turn, "an earlier turn")+" to bring them back in line", details)

	case errors.Is(err, ports.ErrChatRollbackUnconfirmed):
		details, turn := rollbackPendingDetails(err)
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_ROLLBACK_UNCONFIRMED",
			"the agent may have discarded this turn, but AO could not confirm it; roll back "+orSame(turn)+" again to finish", details)

	case errors.Is(err, chatsvc.ErrProviderRefused):
		// The provider declined and the conversation is fine. Its own explanation is
		// carried through: it says something the user can act on, which a generic
		// conflict message would throw away.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_PROVIDER_REFUSED", err.Error(), nil)

	case errors.Is(err, ports.ErrChatReplyUndelivered):
		// The answer was committed locally; only its delivery to the agent's
		// process failed, so a retry is not possible. Do not claim it was saved:
		// the row may already have been failed by a stopped-controller cleanup.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_REPLY_UNDELIVERED",
			"the agent's process did not receive the answer", nil)

	case errors.Is(err, ports.ErrChatReplyUnconfirmed):
		// The caller stopped waiting before the write outcome was known; the
		// answer may still arrive, so say only that delivery is unconfirmed.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_REPLY_UNCONFIRMED",
			"the answer was submitted, but its delivery could not be confirmed", nil)

	case errors.Is(err, ports.ErrChatRequestNotPending):
		// Two clients can watch the same approval, so arriving second is ordinary.
		// The card is stale; the client should refresh rather than retry.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_REQUEST_NOT_PENDING",
			"this request has already been answered or is no longer waiting", nil)

	case errors.Is(err, ports.ErrChatDecisionNotOffered):
		// A client asking for an option the provider never offered is a bug in the
		// client, not a server failure — and the request is still pending, so the
		// user can still answer it.
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_DECISION_NOT_OFFERED", err.Error(), nil)

	case errors.Is(err, ports.ErrChatPermissionModeUnsupported):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_PERMISSION_MODE_UNSUPPORTED", err.Error(), nil)

	case errors.Is(err, ports.ErrChatRuntimeSettingUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RUNTIME_SETTING_UNSUPPORTED", err.Error(), nil)

	case errors.Is(err, ports.ErrChatConfigOptionInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_CONFIG_OPTION_INVALID", err.Error(), nil)

	case errors.Is(err, ports.ErrChatUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"SESSION_MODE_UNSUPPORTED", err.Error(), nil)

	case errors.As(err, &tooOldErr):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			sessionsvc.ChatAgentUpdateRequiredCode, tooOldErr.Error(), sessionsvc.ChatAgentUpdateRequiredDetails(tooOldErr))

	case errors.As(err, &openCodeHistoryErr):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"OPENCODE_HISTORY_NOT_MOVED", openCodeHistoryErr.Error(), nil)

	case errors.Is(err, ports.ErrChatDriverUnavailable):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_DRIVER_UNAVAILABLE", err.Error(), nil)

	case errors.Is(err, ports.ErrChatDriverIncompatible):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_DRIVER_INCOMPATIBLE", err.Error(), nil)

	case errors.Is(err, ports.ErrChatAuthRequired):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_AUTH_REQUIRED", "the agent is installed but not authenticated", nil)

	case errors.Is(err, ports.ErrChatUsageLimited):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_USAGE_LIMITED", "the agent's account reached its usage limit", nil)

	case errors.Is(err, ports.ErrSessionOpenElsewhere):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"SESSION_OPEN_ELSEWHERE", ports.ErrSessionOpenElsewhere.Error(), nil)

	case errors.Is(err, ports.ErrChatResumeFailed):
		// Deliberately not a silent recovery: the client must offer the user a
		// choice rather than have AO invent a fresh conversation.
		message := "the stored provider conversation could not be resumed"
		if errors.Is(err, ports.ErrAgentAuthRequired) {
			message = "the agent is not signed in, so the stored provider conversation could not be resumed"
		}
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_RESUME_FAILED", message, nil)

	case errors.Is(err, ports.ErrAgentAuthRequired):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_AUTH_REQUIRED", "the agent is installed but not authenticated", nil)

	default:
		if fallbackCode != "" {
			envelope.WriteErrorWithCode(w, r, err, fallbackCode, fallbackMessage)
		} else {
			envelope.WriteError(w, r, err)
		}
	}
}

// releasedTurnAnchor places a turn a provider switch released from a held queue just
// after the switch row: after + rank/(rank+1), below the next row and in queue order.
// It reads only the turn, because a history page carries only the turns with rows in
// it, and a turn must sort the same on every page.
func releasedTurnAnchor(turn domain.ConversationTurn) *float64 {
	if turn.ReleasedAfterSequence <= 0 || turn.ReleasedRank <= 0 {
		return nil
	}
	rank := float64(turn.ReleasedRank)
	anchor := float64(turn.ReleasedAfterSequence) + rank/(rank+1)
	return &anchor
}

// itemTimeFormat keeps a fixed width, so that clients can sort a chat's items by this text.
const itemTimeFormat = "2006-01-02T15:04:05.000Z07:00"

// conversationSnapshotResponse maps the service snapshot onto the wire shape.
// Items arrive already ordered by sequence, so nothing is re-sorted here.
func conversationSnapshotResponse(s chatsvc.Snapshot) ConversationSnapshotResponse {
	return conversationTailResponse(s, 0, "")
}

func conversationTailResponse(s chatsvc.Snapshot, through int64, digest string) ConversationSnapshotResponse {
	// Verify revisions before decoding content and activity details. A partial
	// page cannot prove that the client's entire prefix is still current.
	if through <= s.AfterSequence || s.AfterSequence <= 0 || s.HasMoreBefore || digest == "" ||
		settledRowsDigest(s.Messages, s.Activities, s.AfterSequence, through) != digest {
		through = 0
	}
	messageCap, activityCap := len(s.Messages), len(s.Activities)
	if through > 0 {
		// Most of a long running turn is already on the client.
		messageCap, activityCap = 0, 0
	}
	out := ConversationSnapshotResponse{
		ContinueTurnID:                   chatsvc.ContinuableTurnID(s.Turns),
		ConversationID:                   s.Conversation.ID,
		ActiveBranchID:                   s.Conversation.ActiveBranchID,
		BranchedFromEarlierMessage:       s.BranchedFromEarlierMessage,
		BatchedDeliveries:                s.BatchedDeliveries,
		SessionID:                        string(s.SessionID),
		Harness:                          string(s.Harness),
		Mode:                             string(s.Mode),
		Controller:                       string(s.Controller),
		LatestSequence:                   s.Conversation.LatestSequence,
		OldestSequence:                   s.OldestSequence,
		HasMoreBefore:                    s.HasMoreBefore,
		AfterSequence:                    s.AfterSequence,
		SettledThrough:                   through,
		NativeForkAvailableAfterSequence: s.NativeForkAvailableAfterSequence,
		Turns:                            make([]ConversationTurnResponse, 0, len(s.Turns)),
		Messages:                         make([]ConversationMessageResponse, 0, messageCap),
		Activities:                       make([]ConversationActivityResponse, 0, activityCap),
		BranchPoints:                     make([]ConversationBranchPointResponse, 0, len(s.BranchPoints)),
		BranchMaterialization:            branchMaterializationPayload(s.ActiveBranch),
		Settings:                         turnSettingsPayload(s.Conversation.Settings),
		Usage:                            usagePayload(s.Usage),
		RateLimits:                       rateLimitsPayload(s.RateLimits),
		CompactedAt:                      optionalTimestamp(s.Conversation.CompactedAt),
		Title:                            s.Conversation.ProviderTitle,
		ModelReroute:                     modelReroutePayload(s.Conversation.ModelReroute),
		Account:                          accountPayload(s.Conversation.Account),
		ThreadState:                      threadStatePayload(s.Conversation.ThreadStateFor(s.Harness, s.ActiveBranch.ProviderConversationID)),
		MCPServers:                       mcpServersPayload(s.Conversation.MCPServers),
		Capabilities:                     capabilityNames(s.Capabilities),
	}

	for _, turn := range s.Turns {
		out.Turns = append(out.Turns, ConversationTurnResponse{
			ID:              turn.ID,
			State:           string(turn.State),
			ProviderTurnID:  turn.ProviderTurnID,
			Model:           turn.Model,
			ReasoningEffort: turn.ReasoningEffort,
			RetryOfTurnID:   turn.RetryOfTurnID,
			AnchorSequence:  releasedTurnAnchor(turn),
			HasRetryAttempt: turn.HasRetryAttempt,
			HasHumanPrompt:  turn.HasHumanPrompt,
			HasEventPrompt:  turn.HasEventPrompt,
			UserPrompted:    turn.UserPrompted,
			ErrorMessage:    turn.ErrorMessage,
			FailureCode:     string(turn.FailureCode),
			UsageLimit:      usageLimitPayload(turn.UsageLimit),
			RequestedAt:     turn.RequestedAt.UTC().Format(time.RFC3339),
			StartedAt:       optionalTimestamp(turn.StartedAt),
			CompletedAt:     optionalTimestamp(turn.CompletedAt),
			Diff:            turnDiffPayload(turn.Diff),
			Artifacts:       turnArtifactsPayload(turn.Artifacts),
			Plan:            turnPlanPayload(turn.Plan),
			QuickReplies:    quickRepliesPayload(turn.QuickReplies),
			RolledBack:      turn.RolledBackAt != nil,
			SwitchTo:        queuedSwitchTarget(turn),
			ResetContext:    turn.State == domain.TurnStateQueued && chatsvc.QueuedSwitchResetsContext(turn.ProviderSwitchJSON),
		})
	}

	for _, msg := range s.Messages {
		if through > 0 && msg.Sequence <= through {
			continue
		}
		message := ConversationMessageResponse{
			Kind:              "message",
			ID:                msg.ID,
			TurnID:            msg.TurnID,
			Sequence:          msg.Sequence,
			Revision:          msg.Revision,
			Role:              string(msg.Role),
			Origin:            string(msg.Origin),
			Text:              msg.Text,
			SenderSessionID:   msg.SenderSessionID,
			SenderProjectID:   msg.SenderProjectID,
			SenderDisplayName: msg.SenderDisplayName,
			SenderHost:        messageSenderHost(msg.SenderHost),
			ClientMessageID:   msg.ClientMessageID,
			Streaming:         msg.Streaming,
			CreatedAt:         msg.CreatedAt.UTC().Format(itemTimeFormat),
			Continuation:      msg.Continuation,
			AuthoredByUser:    msg.AuthoredByUser,
		}
		message.Content, message.EditAvailable = conversationContentSummary(msg)
		message.EditAvailable = message.EditAvailable && msg.Sequence > s.EditFloorSequence
		out.Messages = append(out.Messages, message)
	}
	for _, point := range s.BranchPoints {
		out.BranchPoints = append(out.BranchPoints, ConversationBranchPointResponse{
			TurnID: point.TurnID, Position: point.Position, Total: point.Total,
			PreviousBranchID: point.PreviousBranchID, NextBranchID: point.NextBranchID,
		})
	}

	for _, activity := range s.Activities {
		if through > 0 && activity.Sequence <= through {
			continue
		}
		out.Activities = append(out.Activities, conversationActivityResponse(activity))
	}
	for _, question := range s.OpenQuestions {
		out.OpenQuestions = append(out.OpenQuestions, conversationActivityResponse(question))
	}
	return out
}

func conversationActivityResponse(activity domain.ConversationActivity) ConversationActivityResponse {
	return ConversationActivityResponse{
		Kind:           "activity",
		ID:             activity.ID,
		TurnID:         activity.TurnID,
		Sequence:       activity.Sequence,
		Revision:       activity.Revision,
		ActivityKind:   string(activity.Kind),
		Status:         string(activity.Status),
		Summary:        activity.Summary,
		Detail:         activityDetailPayload(activity),
		RequestID:      activity.RequestID,
		ProviderItemID: activity.ProviderItemID,
		CreatedAt:      activity.CreatedAt.UTC().Format(itemTimeFormat),
	}
}

func usageLimitPayload(limit *domain.ConversationUsageLimit) *ConversationUsageLimitResponse {
	if limit == nil {
		return nil
	}
	return &ConversationUsageLimitResponse{ResetsAt: optionalTimestamp(limit.ResetsAt), AutoResume: limit.AutoResume, ResumeError: limit.ResumeError}
}

func branchMaterializationPayload(branch domain.ConversationBranch) *ConversationBranchMaterializationResponse {
	if branch.ID == "" || branch.Strategy == "" {
		return nil
	}
	return &ConversationBranchMaterializationResponse{
		Strategy:        string(branch.Strategy),
		ReplayTruncated: branch.ReplayTruncated,
	}
}

func conversationContentSummary(msg domain.ConversationMessage) ([]ConversationContentSummaryResponse, bool) {
	if msg.Role != domain.MessageRoleUser || msg.Origin != domain.MessageOriginHuman {
		return nil, false
	}
	if msg.DeliveryContentJSON == "" {
		return nil, true
	}
	var content []ports.ChatContent
	if err := json.Unmarshal([]byte(msg.DeliveryContentJSON), &content); err != nil {
		return nil, false
	}
	summaries := make([]ConversationContentSummaryResponse, 0, len(content))
	for _, block := range content {
		// AO's reconstructed-history seed is provider context, not content the
		// person attached. Keeping it out of this public summary prevents it from
		// appearing as a user resource when the edited message is rendered again.
		if block.Type == "text" || ports.IsInternalReplayContent(block) {
			continue
		}
		name := block.Name
		if name == "" && block.Type != "image" && block.Type != "resource" && block.Type != "resource_link" {
			name = block.Type
		}
		summary := ConversationContentSummaryResponse{Type: block.Type, MIMEType: block.MIMEType, Name: name}
		if block.Type == "file_reference" && block.FileReference != nil {
			ref := ConversationFileReferenceRequest(*block.FileReference)
			summary.FileReference = &ref
			summary.Name = ref.Path
			summary.AnnotationID = ref.ID
			summary.AnnotationOrder = ref.Order
		}
		if block.Type == "excerpt" {
			// Excerpts written by current versions carry captured structured
			// context. Older durable messages only have the excerpt resource URI
			// and selected text; keep those navigable without exposing the
			// internal URI in the public content summary.
			summary.Name = "Chat excerpt"
			if block.Excerpt != nil {
				summary.Snapshot = excerptSnapshotSummary(block.Excerpt.Reference.Snapshot)
				summary.AnnotationID = block.Excerpt.Reference.ID
				summary.AnnotationOrder = block.Excerpt.Reference.Order
				summary.Text = block.Excerpt.SelectedText
				summary.Comment = block.Excerpt.Reference.Comment
				summary.SourceConversationID = block.Excerpt.Reference.ConversationID
				summary.SourceMessageID = block.Excerpt.Reference.MessageID
				summary.SourceRevision = &block.Excerpt.Reference.Revision
			} else {
				summary.Text = block.Text
				if strings.HasPrefix(block.URI, ports.ChatExcerptResourceURIPrefix) {
					summary.SourceMessageID = strings.TrimPrefix(block.URI, ports.ChatExcerptResourceURIPrefix)
				}
			}
		} else {
			summary.URI = block.URI
		}
		summaries = append(summaries, summary)
	}
	return summaries, true
}

// usagePayload maps the conversation's token position onto the wire shape. A nil
// snapshot value stays nil: the field being absent is how a client learns the
// provider has not reported yet, which is not the same as a conversation that has
// used nothing.
func usagePayload(usage *domain.ConversationUsage) *ConversationUsagePayload {
	if usage == nil {
		return nil
	}
	return &ConversationUsagePayload{
		ContextUsed:   usage.ContextUsed,
		ContextWindow: usage.ContextWindow,
		InputTokens:   usage.InputTokens,
		OutputTokens:  usage.OutputTokens,
		CachedTokens:  usage.CachedTokens,
		TotalTokens:   usage.TotalTokens,
		Cost:          usage.Cost,
		Currency:      usage.Currency,
	}
}

// rateLimitsPayload maps the account's quota position onto the wire shape.
func rateLimitsPayload(limits *domain.ConversationRateLimits) *ConversationRateLimitsPayload {
	if limits == nil {
		return nil
	}
	return &ConversationRateLimitsPayload{
		PrimaryUsedPercent:       limits.PrimaryUsedPercent,
		SecondaryUsedPercent:     limits.SecondaryUsedPercent,
		PrimaryResetsInSeconds:   limits.PrimaryResetsInSeconds,
		SecondaryResetsInSeconds: limits.SecondaryResetsInSeconds,
		PlanLabel:                limits.PlanLabel,
	}
}

// turnDiffPayload maps a turn's changed-file summary onto the wire shape.
func turnDiffPayload(diff *domain.ConversationTurnDiff) *ConversationTurnDiffResponse {
	if diff == nil {
		return nil
	}
	out := &ConversationTurnDiffResponse{
		Truncated: diff.Truncated,
		Files:     make([]ConversationDiffFileResponse, 0, len(diff.Files)),
	}
	for _, file := range diff.Files {
		out.Files = append(out.Files, ConversationDiffFileResponse{
			Path:      file.Path,
			Additions: file.Additions,
			Deletions: file.Deletions,
			Status:    file.Status,
			OldPath:   file.OldPath,

			OutsideWorkspace: file.OutsideWorkspace,
		})
	}
	return out
}

// turnArtifactsPayload maps the artifacts a turn changed onto the wire shape.
func turnArtifactsPayload(artifacts *domain.ConversationTurnArtifacts) *ConversationTurnArtifactsResponse {
	if artifacts == nil || len(artifacts.Files) == 0 {
		return nil
	}
	out := &ConversationTurnArtifactsResponse{Files: make([]ConversationTurnArtifactResponse, 0, len(artifacts.Files))}
	for _, file := range artifacts.Files {
		out.Files = append(out.Files, ConversationTurnArtifactResponse{Path: file.Path, Status: file.Status})
	}
	return out
}

// turnPlanPayload maps a turn's plan onto the wire shape. A nil plan stays nil: the
// agent made none, which is not the same as making an empty one.
func turnPlanPayload(plan *domain.ConversationPlan) *ConversationPlanResponse {
	if plan == nil {
		return nil
	}
	out := &ConversationPlanResponse{
		Explanation: plan.Explanation,
		Steps:       make([]ConversationPlanStepResponse, 0, len(plan.Steps)),
		SpansTurns:  plan.SpansTurns,
		Superseded:  plan.Superseded,
	}
	for _, step := range plan.Steps {
		out.Steps = append(out.Steps, ConversationPlanStepResponse{
			Text:   step.Text,
			Status: string(step.Status),
			Worked: step.Worked,
		})
	}
	return out
}

func quickRepliesPayload(quick *domain.ConversationQuickReplies) *ConversationQuickRepliesResponse {
	if quick == nil {
		return nil
	}
	out := &ConversationQuickRepliesResponse{Replies: make([]ConversationQuickReply, 0, len(quick.Replies)), Sequence: quick.Sequence}
	for _, reply := range quick.Replies {
		out.Replies = append(out.Replies, ConversationQuickReply(reply))
	}
	return out
}

// modelReroutePayload maps a model substitution onto the wire shape.
//
// Absent means the provider never swapped the model, which is why it is not folded
// into the settings payload: settings say what AO asked for, and this says what
// answered. Collapsing them would leave a client unable to tell "I chose this" from
// "this replied".
func modelReroutePayload(reroute *domain.ConversationModelReroute) *ConversationModelReroutePayload {
	if reroute == nil {
		return nil
	}
	return &ConversationModelReroutePayload{
		FromModel:      reroute.FromModel,
		ToModel:        reroute.ToModel,
		Reason:         reroute.Reason,
		ProviderTurnID: reroute.ProviderTurnID,
		At:             reroute.At.UTC().Format(time.RFC3339),
	}
}

// accountPayload maps the provider account onto the wire shape.
func accountPayload(account *domain.ConversationAccount) *ConversationAccountPayload {
	if account == nil {
		return nil
	}
	state := account.AuthenticationState
	if state == "" {
		state = "unknown"
		if account.ReauthRequiredAt != nil {
			state = "required"
		}
	}
	return &ConversationAccountPayload{
		AuthenticationState:   state,
		AuthVerifiedAt:        optionalTimestamp(account.AuthVerifiedAt),
		LastAuthFailureAt:     optionalTimestamp(account.LastAuthFailureAt),
		LastAuthFailureReason: account.LastAuthFailureReason,
		AuthFailureID:         account.AuthFailureID,
		AuthMode:              account.AuthMode,
		PlanLabel:             account.PlanLabel,
		ReauthRequiredAt:      optionalTimestamp(account.ReauthRequiredAt),
		ReauthReason:          account.ReauthReason,
	}
}

// threadStatePayload maps the provider's thread lifecycle onto the wire shape.
// Callers pass only state that describes the current agent's thread; a report
// about a thread the conversation has since left is not this thread's state.
func threadStatePayload(state *domain.ConversationThreadState) *ConversationThreadStatePayload {
	if state == nil {
		return nil
	}
	return &ConversationThreadStatePayload{
		Status:     string(state.Status),
		WaitingOn:  state.WaitingOn,
		ArchivedAt: optionalTimestamp(state.ArchivedAt),
		ClosedAt:   optionalTimestamp(state.ClosedAt),
	}
}

// mcpServersPayload maps the tool servers onto the wire shape, preserving the order
// the daemon holds them in so a client's list does not reshuffle between polls.
func mcpServersPayload(servers []domain.ConversationMCPServer) []ConversationMCPServerPayload {
	if len(servers) == 0 {
		return nil
	}
	out := make([]ConversationMCPServerPayload, 0, len(servers))
	for _, server := range servers {
		out = append(out, ConversationMCPServerPayload{
			Name:          server.Name,
			Status:        server.Status,
			Error:         server.Error,
			FailureReason: server.FailureReason,
			Origin:        server.Origin,
		})
	}
	return out
}

// activityDetailPayload folds accumulated command output into the typed payload.
//
// The two output sources are not equivalent and the client is told which it has.
// The streamed accumulation exists while the command runs and survives a command
// that never completes; the provider's own aggregate only appears on completion.
// Neither is complete -- measured on codex-cli 0.146.0, a command printing
// tick-1..tick-8 lost tick-1 from the delta stream and from the aggregate alike --
// so outputMayBePartial stays set either way. `outputSource` exists so the UI can
// explain WHY it is partial instead of hedging identically about both.
func activityDetailPayload(activity domain.ConversationActivity) map[string]any {
	detail := decodeDetail(activity.Detail)
	if activity.CommandOutput != "" {
		if detail == nil {
			detail = map[string]any{}
		}
		// The stream wins over the separately capped aggregate, including its
		// own truncation state.
		detail["output"] = activity.CommandOutput
		detail["outputSource"] = "stream"
		detail["outputMayBePartial"] = true
		if activity.CommandOutputTruncated {
			detail["outputTruncated"] = true
		} else {
			delete(detail, "outputTruncated")
		}
	}
	if activity.StreamedText != "" {
		if detail == nil {
			detail = map[string]any{}
		}
		key, truncatedKey := streamedTextKeys(activity.Kind)
		detail[key] = activity.StreamedText
		if activity.StreamedTextTruncated {
			detail[truncatedKey] = true
		}
	}
	return detail
}

// streamedTextKeys names the accumulated provider prose for the kind of activity it
// belongs to.
//
// One column, several meanings, because each activity kind has exactly one such
// stream: a command's is the keystrokes the agent sent into its terminal, a
// reasoning item's is the model's own summary. Naming them apart on the wire is what
// keeps a client from having to guess which it is looking at -- and specifically
// keeps terminalInput out of `output`, which the PTY already echoes.
func streamedTextKeys(kind domain.ActivityKind) (key, truncatedKey string) {
	switch kind {
	case domain.ActivityKindReasoning:
		// The same key the settled summary lands under, so a client reads one field
		// whether the item is still streaming or already finished.
		return "text", "textTruncated"
	case domain.ActivityKindCommand:
		return "terminalInput", "terminalInputTruncated"
	case domain.ActivityKindMCPTool:
		return "progress", "progressTruncated"
	case domain.ActivityKindFileChange:
		return "patchOutput", "patchOutputTruncated"
	default:
		return "streamedText", "streamedTextTruncated"
	}
}

// decodeDetail turns the stored payload into a JSON object. A payload this build
// cannot parse is dropped rather than emitted as a string the client would have
// to guess at.
func decodeDetail(raw []byte) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var detail map[string]any
	if err := json.Unmarshal(raw, &detail); err != nil {
		return nil
	}
	return detail
}

func optionalTimestamp(t *time.Time) *string {
	if t == nil {
		return nil
	}
	formatted := t.UTC().Format(time.RFC3339)
	return &formatted
}

type sideChatConversationService interface {
	SideChatNumbers(string, map[domain.SessionID]int) map[domain.SessionID]int
	RenameSideChat(context.Context, domain.SessionID, string, string) error
	CancelQueuedSideQuestion(context.Context, domain.SessionID, string, string) error
	ListIndependentSideChats(context.Context, domain.SessionID) ([]domain.SideConversation, error)
	CreateIndependentSideChat(context.Context, domain.SessionID, chatsvc.SideCreateRequest) (domain.SideConversation, error)
	SideSnapshot(context.Context, domain.SessionID, string, time.Time, int) (domain.SideSnapshot, error)
	SendSideQuestion(context.Context, domain.SessionID, string, ports.ChatUserMessage) (domain.SideTurn, error)
	EditQueuedSideQuestion(context.Context, domain.SessionID, string, string, string) error
	RetrySideQuestion(context.Context, domain.SessionID, string, string) error
	RetrySideConnection(context.Context, domain.SessionID, string) error
	UpdateSideSettings(context.Context, domain.SessionID, string, string, string) error
	SaveSideDraft(context.Context, domain.SessionID, string, string) error
	SideDraft(context.Context, domain.SessionID, string) (string, error)
	InterruptSideQuestion(context.Context, domain.SessionID, string) error
	CompactSideChat(context.Context, domain.SessionID, string) (ports.ChatCompactionResult, error)
	ResolveSideApproval(context.Context, domain.SessionID, string, string, string) error
	ResolveSideInput(context.Context, domain.SessionID, string, string, ports.ChatInputResponse) error
	CloseIndependentSideChat(context.Context, domain.SessionID, string) error
	ClaimSideChatLaunch(context.Context, string) error
	ExportSideChatLaunch(context.Context, string) ([]chatsvc.SideRecoveryRecord, error)
	RecoverSideChatLaunch(context.Context, string, []chatsvc.SideRecoveryRecord) error
	RetireSideChatLaunch(context.Context, string) error
	WatchSideChat(context.Context, domain.SessionID, string) (string, <-chan struct{}, func(), error)
}

func (c *ConversationsController) createSideChat(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/conversation/side-chats")
		return
	}
	var req CreateConversationSideChatRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	svc, ok := c.sideService(w, r)
	if !ok {
		return
	}

	var ref *ports.ChatExcerptReference
	if req.Reference != nil {
		ref = &ports.ChatExcerptReference{ConversationID: req.Reference.ConversationID,
			MessageID: req.Reference.MessageID, Revision: req.Reference.Revision, Text: req.Reference.Text}
	}
	side, err := svc.CreateIndependentSideChat(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		chatsvc.SideCreateRequest{IdempotencyKey: req.IdempotencyKey, ForceNew: req.ForceNew, Label: req.Label, Reference: ref})
	if err != nil {
		writeSideChatError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, CreateConversationSideChatResponse{Side: side})
}

// rollbackPendingDetails names the turn a pending rollback is for: its id for
// a client to act on, and how it begins for a person. Both are empty when AO
// could not find it.
func rollbackPendingDetails(err error) (map[string]any, string) {
	var pending *chatsvc.RollbackPendingError
	if !errors.As(err, &pending) || pending.TurnID == "" {
		return nil, ""
	}
	details := map[string]any{"turnId": pending.TurnID}
	text := strings.Join(strings.Fields(pending.Text), " ")
	if text == "" {
		return details, ""
	}
	if runes := []rune(text); len(runes) > 60 {
		text = string(runes[:60]) + "…"
	}
	return details, "the turn that begins \u201c" + text + "\u201d"
}

func orSame(turn string) string {
	if turn == "" {
		return "the same turn"
	}
	return turn
}

// orEarlier names the pending turn as the latest a rollback may go back to.
func orEarlier(turn, fallback string) string {
	if turn == "" {
		return fallback
	}
	return turn + " or an earlier one"
}

func messageSenderHost(host domain.SenderHost) *MessageSenderHost {
	if host.HostID == "" {
		return nil
	}
	return &MessageSenderHost{HostID: host.HostID, SessionID: host.SessionID, ProjectID: host.ProjectID}
}
