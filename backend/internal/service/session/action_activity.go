package session

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/reqid"
)

// Neutral action names stored on an ao_action activity. Chat maps these. It
// does not infer them from shell text, MCP tool names, or result prose.
const (
	actionSessionSpawned       = "session.spawned"
	actionSessionTerminated    = "session.terminated"
	actionSessionRenamed       = "session.renamed"
	actionSessionRestored      = "session.restored"
	actionSessionAgentSwitched = "session.agent_switched"
	actionPullRequestClaimed   = "pull_request.claimed"
	// actionPullRequestCreated is a pull request the session's own command
	// opened, as ClaimCreatedPRs attaches it.
	actionPullRequestCreated = "pull_request.created"
)

const actionTextCap = 160

// conversationActionWriter attaches one confirmed product outcome to the
// session whose chat should show it. Session stores that only implement the
// read model skip the write.
type conversationActionWriter interface {
	ConversationForSession(ctx context.Context, id domain.SessionID) (domain.ConversationRecord, error)
	UpsertActivity(ctx context.Context, conversationID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error
}

type actionDetail struct {
	Action              string `json:"action"`
	OperationID         string `json:"operationId"`
	SourceSessionID     string `json:"sourceSessionId,omitempty"`
	TargetSessionID     string `json:"targetSessionId,omitempty"`
	DisplayName         string `json:"displayName,omitempty"`
	PreviousDisplayName string `json:"previousDisplayName,omitempty"`
	Harness             string `json:"harness,omitempty"`
	Subagent            bool   `json:"subagent,omitempty"`
	// Routine marks a hidden worker started for a routine run.
	Routine         bool   `json:"routine,omitempty"`
	PreviousHarness string `json:"previousHarness,omitempty"`
	Href            string `json:"href,omitempty"`
	PRNumber        int    `json:"prNumber,omitempty"`
	PRTitle         string `json:"prTitle,omitempty"`
	Error           string `json:"error,omitempty"`

	// itemID is the row to write when it is not the action's own.
	itemID string
}

func actionItemID(action, operationID string) string {
	return "ao-action:" + action + ":" + operationID
}

func (s *Service) recordAction(ctx context.Context, audience domain.SessionID, detail actionDetail, status domain.ActivityStatus) {
	if s == nil || s.store == nil || audience == "" || detail.Action == "" || detail.OperationID == "" {
		return
	}
	ctx = context.WithoutCancel(ctx)
	writer, ok := s.store.(conversationActionWriter)
	if !ok {
		return
	}
	conversation, err := writer.ConversationForSession(ctx, audience)
	if err != nil {
		if !errors.Is(err, domain.ErrNoConversation) && s.logger != nil {
			s.logger.Warn("action activity: conversation lookup failed", "session", audience, "action", detail.Action, "err", err)
		}
		return
	}
	detail.SourceSessionID = string(audience)
	detail.DisplayName = capActionText(detail.DisplayName)
	detail.PreviousDisplayName = capActionText(detail.PreviousDisplayName)
	detail.Harness = capActionText(detail.Harness)
	detail.PreviousHarness = capActionText(detail.PreviousHarness)
	detail.PRTitle = capActionText(detail.PRTitle)
	detail.Error = capActionText(detail.Error)
	detail.Href = safeActionHref(detail.Href)
	encoded, err := json.Marshal(detail)
	if err != nil {
		return
	}
	providerItemID := detail.itemID
	if providerItemID == "" {
		providerItemID = actionItemID(detail.Action, detail.OperationID)
	}
	activity := domain.ConversationActivity{
		ID:             providerItemID,
		Kind:           domain.ActivityKindAOAction,
		Status:         status,
		Summary:        actionSummary(detail.Action),
		Detail:         encoded,
		ProviderItemID: providerItemID,
	}
	if err := writer.UpsertActivity(ctx, conversation.ID, s.callerTurn(ctx, audience, conversation.ID), activity, s.now()); err != nil && s.logger != nil {
		s.logger.Warn("action activity: write failed", "session", audience, "action", detail.Action, "err", err)
	}
}

type runningTurnLister interface {
	ListVisibleRunningTurnProviderIDs(ctx context.Context, conversationID string) ([]string, error)
}

// callerTurn names the turn an action belongs to: the audience's one running
// turn, when the audience itself ran the command (its shell sent the caller
// header). A click in the desktop, another session's command, or an ambiguous
// set of running turns leaves the action turn-less, shown on its own. Work the
// daemon carries on in the background names its turn with withActionTurn.
func (s *Service) callerTurn(ctx context.Context, audience domain.SessionID, conversationID string) string {
	if turn, ok := ctx.Value(actionTurnKey{}).(string); ok {
		return turn
	}
	if caller.From(ctx) != string(audience) {
		return ""
	}
	return s.runningTurn(ctx, conversationID)
}

type actionTurnKey struct{}

func withActionTurn(ctx context.Context, providerTurnID string) context.Context {
	return context.WithValue(ctx, actionTurnKey{}, providerTurnID)
}

// sessionRunningTurn is the session's one running turn, or "" when it has no
// chat, no running turn, or several.
func (s *Service) sessionRunningTurn(ctx context.Context, id domain.SessionID) string {
	reader, ok := s.store.(conversationActionWriter)
	if !ok {
		return ""
	}
	conversation, err := reader.ConversationForSession(ctx, id)
	if err != nil {
		return ""
	}
	return s.runningTurn(ctx, conversation.ID)
}

func (s *Service) runningTurn(ctx context.Context, conversationID string) string {
	lister, ok := s.store.(runningTurnLister)
	if !ok {
		return ""
	}
	turns, err := lister.ListVisibleRunningTurnProviderIDs(ctx, conversationID)
	if err != nil || len(turns) != 1 {
		return ""
	}
	return turns[0]
}

func actionSummary(action string) string {
	switch action {
	case actionSessionSpawned:
		return "Spawned an agent"
	case actionSessionTerminated:
		return "Terminated an agent"
	case actionSessionRenamed:
		return "Renamed a session"
	case actionSessionRestored:
		return "Restored a session"
	case actionSessionAgentSwitched:
		return "Switched the agent"
	case actionPullRequestClaimed:
		return "Claimed a pull request"
	case actionPullRequestCreated:
		return "Created a pull request"
	default:
		return "Orchestrator action"
	}
}

func actionStatusForError(err error) domain.ActivityStatus {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return domain.ActivityStatusCancelled
	}
	return domain.ActivityStatusFailed
}

func actionErrorText(err error) string {
	if err == nil {
		return ""
	}
	err = toAPIError(err)
	var api *apierr.Error
	if errors.As(err, &api) && api.Message != "" {
		return api.Message
	}
	return err.Error()
}

func (s *Service) recordSpawnOutcome(ctx context.Context, cfg ports.SpawnConfig, child domain.SessionRecord, status domain.ActivityStatus, err error) {
	audience := cfg.ParentSessionID
	// A chat the user opens in a tab is not the parent's action.
	if audience == "" || cfg.OpensTabChat() && caller.From(ctx) == "" {
		return
	}
	operationID := string(child.ID)
	if operationID == "" && cfg.ClientRequestID != "" {
		operationID = "failed:" + cfg.ClientRequestID
	}
	if operationID == "" {
		operationID = failureOperationID(ctx, "spawn")
	}
	if operationID == "" {
		return
	}
	detail := actionDetail{
		Action:          actionSessionSpawned,
		OperationID:     operationID,
		TargetSessionID: string(child.ID),
		DisplayName:     child.DisplayName,
		Harness:         string(child.Harness),
		Subagent:        cfg.Kind == domain.KindSubagent,
		Routine:         cfg.RequestedOutput == domain.RequestedOutputRoutine,
		Href:            sessionActionHref(child.ProjectID, child.ID),
		Error:           actionErrorText(err),
	}
	s.recordAction(ctx, audience, detail, status)
}

func (s *Service) recordTerminated(ctx context.Context, id domain.SessionID, status domain.ActivityStatus, err error) {
	ctx = context.WithoutCancel(ctx)
	rec := s.lookupActionSession(ctx, id)
	operationID := string(id) + ":generation:" + itoa(rec.CleanupGeneration)
	if status != domain.ActivityStatusCompleted {
		failed := failureOperationID(ctx, "terminate")
		if failed == "" {
			return
		}
		operationID = failed
	}
	// The spawn parent's chat shows only terminations it asked for. A child the
	// user or another session archived is not the parent's action, and would
	// otherwise land beside whatever the parent is running at that moment.
	audience := id
	if parent, ok := s.spawnParent(ctx, id); ok && actionCaller(ctx) == parent {
		audience = parent
	}
	s.recordAction(ctx, audience, actionDetail{
		Action:          actionSessionTerminated,
		OperationID:     operationID,
		TargetSessionID: string(id),
		DisplayName:     rec.DisplayName,
		Harness:         string(rec.Harness),
		Href:            sessionActionHref(rec.ProjectID, id),
		Error:           actionErrorText(err),
	}, status)
}

func (s *Service) recordRenamed(ctx context.Context, id domain.SessionID, previous, next string, status domain.ActivityStatus, err error) {
	// Only record renames initiated by the session itself or its spawn parent.
	// Human renames from the UI, mobile, or shell terminal carry no caller
	// session, and comparing against resolved sessions upholds caller's
	// untrusted-header boundary.
	callerID := domain.SessionID(caller.From(ctx))
	if callerID == "" {
		return
	}
	ctx = context.WithoutCancel(ctx)
	audience := id
	if callerID != id {
		parent, ok := s.spawnParent(ctx, id)
		if !ok || callerID != parent {
			return
		}
		audience = parent
	}
	if status == domain.ActivityStatusCompleted && previous == next {
		return
	}
	rec := s.lookupActionSession(ctx, id)
	// A successful rename is its own operation. The uuid keeps a later rename
	// between the same names from settling the earlier row. Replay of one
	// rename request is not deduped.
	operationID := string(id) + ":" + previous + "->" + next + ":" + uuid.NewString()
	if status != domain.ActivityStatusCompleted {
		failed := failureOperationID(ctx, "rename")
		if failed == "" {
			return
		}
		operationID = failed
	}
	// Only include a session link when the caller renamed a different session;
	// linking to the conversation the reader is already viewing is redundant.
	href := ""
	if audience != id {
		href = sessionActionHref(rec.ProjectID, id)
	}
	s.recordAction(ctx, audience, actionDetail{
		Action:              actionSessionRenamed,
		OperationID:         operationID,
		TargetSessionID:     string(id),
		DisplayName:         next,
		PreviousDisplayName: previous,
		Href:                href,
		Error:               actionErrorText(err),
	}, status)
}

func (s *Service) recordRestored(ctx context.Context, id domain.SessionID, rec domain.SessionRecord, status domain.ActivityStatus, err error) {
	if rec.ID == "" {
		loaded := s.lookupActionSession(ctx, id)
		rec = loaded
	}
	operationID := string(id) + ":generation:" + itoa(rec.CleanupGeneration)
	if status != domain.ActivityStatusCompleted {
		failed := failureOperationID(ctx, "restore")
		if failed == "" {
			return
		}
		operationID = failed
	}
	s.recordAction(ctx, id, actionDetail{
		Action:          actionSessionRestored,
		OperationID:     operationID,
		TargetSessionID: string(id),
		DisplayName:     rec.DisplayName,
		Harness:         string(rec.Harness),
		Href:            sessionActionHref(rec.ProjectID, id),
		Error:           actionErrorText(err),
	}, status)
}

func (s *Service) recordClaimed(ctx context.Context, id domain.SessionID, pr domain.PullRequest, status domain.ActivityStatus, err error) {
	// Only a completed claim keys on the PR. A failed re-claim of the same PR
	// (closed, merged, SCM error) is its own operation, so it cannot settle an
	// earlier confirmed claim as failed.
	operationID := string(id) + ":" + pr.URL
	if status != domain.ActivityStatusCompleted || pr.URL == "" {
		operationID = failureOperationID(ctx, "claim")
	}
	if operationID == "" {
		return
	}
	s.prActionMu.Lock()
	defer s.prActionMu.Unlock()
	// The chat already shows this PR as claimed or created: a repeat adds nothing
	// and must not relabel a created one.
	if status == domain.ActivityStatusCompleted &&
		(s.showsAction(ctx, id, actionPullRequestCreated, operationID) || s.showsAction(ctx, id, actionPullRequestClaimed, operationID)) {
		return
	}
	s.recordPullRequest(ctx, id, actionPullRequestClaimed, operationID, "", pr, status, err)
}

type actionStatusReader interface {
	ActivityStatusByProviderItem(ctx context.Context, conversationID, providerItemID string) (domain.ActivityStatus, bool, error)
}

// showsAction reports whether the session's chat already has this action's row.
func (s *Service) showsAction(ctx context.Context, id domain.SessionID, action, operationID string) bool {
	conversations, ok := s.store.(conversationActionWriter)
	if !ok {
		return false
	}
	statuses, ok := s.store.(actionStatusReader)
	if !ok {
		return false
	}
	conversation, err := conversations.ConversationForSession(ctx, id)
	if err != nil {
		return false
	}
	_, found, err := statuses.ActivityStatusByProviderItem(ctx, conversation.ID, actionItemID(action, operationID))
	return err == nil && found
}

func (s *Service) recordCreated(ctx context.Context, id domain.SessionID, pr domain.PullRequest) {
	operationID := string(id) + ":" + pr.URL
	itemID := ""
	s.prActionMu.Lock()
	defer s.prActionMu.Unlock()
	// The agent claimed it before this background claim ran: its row becomes the created one.
	if s.showsAction(ctx, id, actionPullRequestClaimed, operationID) {
		itemID = actionItemID(actionPullRequestClaimed, operationID)
	}
	s.recordPullRequest(ctx, id, actionPullRequestCreated, operationID, itemID, pr, domain.ActivityStatusCompleted, nil)
}

func (s *Service) recordPullRequest(ctx context.Context, id domain.SessionID, action, operationID, itemID string, pr domain.PullRequest, status domain.ActivityStatus, err error) {
	rec := s.lookupActionSession(ctx, id)
	s.recordAction(ctx, id, actionDetail{
		Action:          action,
		OperationID:     operationID,
		TargetSessionID: string(id),
		DisplayName:     rec.DisplayName,
		Href:            pr.URL,
		PRNumber:        pr.Number,
		PRTitle:         pr.Title,
		Error:           actionErrorText(err),
		itemID:          itemID,
	}, status)
}

type spawnParentReader interface {
	SessionForActivityProviderItem(ctx context.Context, providerItemID string) (domain.SessionID, bool, error)
}

func (s *Service) spawnParent(ctx context.Context, id domain.SessionID) (domain.SessionID, bool) {
	reader, ok := s.store.(spawnParentReader)
	if !ok || id == "" {
		return "", false
	}
	parent, found, err := reader.SessionForActivityProviderItem(ctx, "ao-action:"+actionSessionSpawned+":"+string(id))
	if err != nil || !found || parent == "" || parent == id {
		return "", false
	}
	return parent, true
}

type actionCallerKey struct{}

// WithActionCaller records which AO session issued the request, so an action
// is shown in the chat of the session that asked for it.
func WithActionCaller(ctx context.Context, session domain.SessionID) context.Context {
	session = domain.SessionID(strings.TrimSpace(string(session)))
	if session == "" {
		return ctx
	}
	return context.WithValue(ctx, actionCallerKey{}, session)
}

func actionCaller(ctx context.Context) domain.SessionID {
	session, _ := ctx.Value(actionCallerKey{}).(domain.SessionID)
	return session
}

func (s *Service) lookupActionSession(ctx context.Context, id domain.SessionID) domain.SessionRecord {
	if s == nil || s.store == nil || id == "" {
		return domain.SessionRecord{}
	}
	rec, _, _ := s.store.GetSession(ctx, id)
	return rec
}

func failureOperationID(ctx context.Context, kind string) string {
	requestID := strings.TrimSpace(reqid.FromContext(ctx))
	if requestID == "" {
		return ""
	}
	return "failed:" + kind + ":" + requestID
}

func sessionActionHref(project domain.ProjectID, id domain.SessionID) string {
	if id == "" {
		return ""
	}
	if project == "" {
		project = domain.StandaloneLinkProject
	}
	return "ao://sessions/" + url.PathEscape(string(project)) + "/" + url.PathEscape(string(id))
}

func safeActionHref(raw string) string {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "ao://sessions/") {
		remainder := strings.TrimPrefix(raw, "ao://sessions/")
		parts := strings.Split(remainder, "/")
		if len(parts) != 2 || parts[0] == "" || parts[1] == "" || strings.Contains(raw, "?") || strings.Contains(raw, "#") {
			return ""
		}
		return raw
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil {
		return ""
	}
	return parsed.String()
}

func capActionText(value string) string {
	value = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(value))
	if utf8.RuneCountInString(value) <= actionTextCap {
		return value
	}
	runes := []rune(value)
	return string(runes[:actionTextCap])
}

func itoa(value int64) string {
	return strconv.FormatInt(value, 10)
}
