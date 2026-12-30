package cli

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	cloudMaxSequence    = "9007199254740991"
	cloudEventPageLimit = "500"
	codexStdinNotice    = "Reading additional input from stdin..."
)

var (
	cloudTurnEnds = map[string]string{
		"chat.turn_completed":   "completed",
		"chat.turn_interrupted": "interrupted",
		"chat.turn_aborted":     "failed",
	}
	cloudBusyTurns         = map[string]bool{"queued": true, "provisioning": true, "running": true, "cancel_requested": true}
	cloudWorkerStartupErrs = map[string]bool{
		"repository_checkout_failed": true, "working_directory_unusable": true, "working_directory_occupied": true,
		"project_setup_failed": true, "agent_start_failed": true, "conversation_restore_failed": true,
	}
	cloudHarnessPriority = []string{"codex", "claude-code", "cursor", "opencode"}
	cloudActivityKinds   = map[string]bool{"command": true, "file_change": true, "reasoning": true, "plan": true, "mcp_tool": true, "ao_action": true}
)

type cloudAccount struct {
	root, token, orgID string
	orgs               []cloudOrg
}

func (c *commandContext) onCloud() bool {
	return strings.EqualFold(strings.TrimSpace(c.host), "cloud")
}

func (c *commandContext) hostFlags() string {
	switch {
	case c.onCloud() && c.cloud != nil:
		return " --host cloud --org " + c.cloud.orgID
	case c.onCloud() && strings.TrimSpace(c.org) != "":
		return " --host cloud --org " + shellQuote(strings.TrimSpace(c.org))
	case c.onCloud():
		return " --host cloud"
	case c.hostID != "":
		return " --host " + c.hostID
	}
	return ""
}

func cloudRefusal(message string) error {
	return apiResponseError{StatusCode: http.StatusBadRequest, ErrorBody: apiError{Message: message}}
}

func (c *commandContext) cloudLogin(ctx context.Context, fresh bool) (*cloudAccount, error) {
	c.hostMu.Lock()
	defer c.hostMu.Unlock()
	if c.cloud != nil && !fresh {
		return c.cloud, nil
	}
	account, err := c.cloudCredentials(ctx)
	if err != nil {
		return nil, err
	}
	if c.cloud != nil {
		account.orgID, account.orgs = c.cloud.orgID, c.cloud.orgs
		c.cloud = account
		return account, nil
	}
	var me struct {
		Organizations        []cloudOrg `json:"organizations"`
		ActiveOrganizationID string     `json:"activeOrganizationId"`
	}
	if err := c.cloudDo(ctx, account, http.MethodGet, "/me", nil, "", &me); err != nil {
		return nil, fmt.Errorf("read your Orchestrator Cloud account: %w", err)
	}
	orgs := me.Organizations
	if len(orgs) == 0 {
		return nil, errors.New("your account has no Orchestrator Cloud organization")
	}
	pick := slices.IndexFunc(orgs, func(o cloudOrg) bool { return o.ID == me.ActiveOrganizationID })
	if pick < 0 {
		pick = max(slices.IndexFunc(orgs, func(o cloudOrg) bool { return o.Offering.Kind == "b2b" || o.Offering.Kind == "both" }), 0)
	}
	if want := strings.TrimSpace(c.org); want != "" {
		pick = slices.IndexFunc(orgs, func(o cloudOrg) bool { return o.ID == want })
		if pick < 0 {
			pick = slices.IndexFunc(orgs, func(o cloudOrg) bool { return strings.EqualFold(o.Slug, want) })
		}
		if pick < 0 {
			pick = slices.IndexFunc(orgs, func(o cloudOrg) bool { return strings.EqualFold(o.DisplayName, want) })
		}
	}
	if pick < 0 {
		var list strings.Builder
		for _, o := range orgs {
			fmt.Fprintf(&list, "\n  %s (%s)", cmp.Or(o.DisplayName, o.Slug), o.ID)
		}
		return nil, fmt.Errorf("no Orchestrator Cloud organization matches --org %q; your organizations:%s", c.org, list.String())
	}
	account.orgID, account.orgs = orgs[pick].ID, orgs
	c.cloud = account
	return account, nil
}

func (c *commandContext) cloudCredentials(ctx context.Context) (*cloudAccount, error) {
	if key, set := os.LookupEnv(cloudKeyEnv); set {
		if key = strings.TrimSpace(key); key == "" {
			return nil, usageError{fmt.Errorf("%s is set but empty; set it to an API key, or unset it to use your `ao login`", cloudKeyEnv)}
		}
		root, err := cloudKeyRoot()
		if err != nil {
			return nil, err
		}
		return &cloudAccount{root: root, token: key}, nil
	}
	login, session, err := c.accountSession(ctx)
	if err != nil {
		return nil, err
	}
	return &cloudAccount{root: strings.TrimRight(login.CloudURL, "/"), token: session.AccessToken}, nil
}

func cloudKeyRoot() (string, error) {
	if strings.TrimSpace(os.Getenv("AO_CLOUD_CONTROL_PLANE_URL")) == "" {
		login, err := readCLILogin()
		if err != nil {
			return "", err
		}
		if login != nil {
			return strings.TrimRight(login.CloudURL, "/"), nil
		}
	}
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	return strings.TrimRight(cfg.CloudControlPlaneURL, "/"), nil
}

type cloudOrg struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	DisplayName string `json:"displayName"`
	Offering    struct {
		Kind string `json:"kind"`
	} `json:"offering"`
}

func (c *commandContext) cloudSessionFailure(ctx context.Context, id string, err error) error {
	var refused apiResponseError
	if !errors.As(err, &refused) || refused.ErrorBody.Code != "not_found" && refused.ErrorBody.Code != "conflict" {
		return err
	}
	var res struct {
		Session cloudSessionWire `json:"session"`
	}
	readErr := c.cloudCall(ctx, http.MethodGet, "/sessions/"+url.PathEscape(id), nil, "", &res)
	var missing apiResponseError
	switch {
	case readErr == nil && res.Session.IsTerminated:
		refused.ErrorBody.Message = c.onHost(fmt.Sprintf("session %s has ended; list the running ones with `ao session ls --all`", id))
	case errors.As(readErr, &missing) && missing.StatusCode == http.StatusNotFound:
		if _, err := c.cloudSubagent(ctx, id); err == nil {
			return refused
		}
		var others []string
		for _, o := range c.cloud.orgs {
			if o.ID != c.cloud.orgID {
				others = append(others, fmt.Sprintf("%s (%s)", cmp.Or(o.DisplayName, o.Slug), o.ID))
			}
		}
		refused.ErrorBody.Message = c.onHost(fmt.Sprintf("session %s was not found in this Orchestrator Cloud organization; list its sessions with `ao session ls --all --include-terminated`", id))
		if len(others) > 0 {
			refused.ErrorBody.Message += ", or pass --org for another of your organizations: " + strings.Join(others, ", ")
		}
	default:
		return err
	}
	return refused
}

func (c *commandContext) cloudCall(ctx context.Context, method, rel string, body any, idempotencyKey string, out any) error {
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return err
	}
	err = c.cloudDo(ctx, account, method, rel, body, idempotencyKey, out)
	var refused apiResponseError
	if !errors.As(err, &refused) || refused.StatusCode != http.StatusUnauthorized {
		return err
	}
	if account, err = c.cloudLogin(ctx, true); err != nil {
		return err
	}
	return c.cloudDo(ctx, account, method, rel, body, idempotencyKey, out)
}

func (c *commandContext) cloudDo(ctx context.Context, account *cloudAccount, method, rel string, body any, idempotencyKey string, out any) error {
	target := account.root + "/api/cloud/v1"
	if rel != "/me" && !strings.HasPrefix(rel, "/me/") {
		target += "/orgs/" + url.PathEscape(account.orgID)
	}
	return cloudFailure(cloudJSON(ctx, c.cloudClient(), method, target+rel, account.token, idempotencyKey, body, out))
}

func (c *commandContext) cloudClient() *http.Client {
	client := *c.deps.HTTPClient
	client.Timeout = commandTimeout
	return &client
}

func cloudFailure(err error) error {
	var refused *cloudError
	if errors.As(err, &refused) {
		message := cmp.Or(refused.message, fmt.Sprintf("Orchestrator Cloud answered HTTP %d", refused.status))
		return apiResponseError{StatusCode: refused.status, ErrorBody: apiError{Message: message, Code: refused.code}}
	}
	var unreachable *url.Error
	if errors.As(err, &unreachable) {
		return daemonUnavailableError{message: "reach Orchestrator Cloud: " + unreachable.Err.Error(), cause: unreachable.Err}
	}
	return err
}

func (c *commandContext) sendToCloud(ctx context.Context, method, path string, payload []byte, _ map[string]string, _ time.Duration) (*http.Response, error) {
	route, rawQuery, _ := strings.Cut(strings.TrimPrefix(path, "/api/v1/"), "?")
	query, err := url.ParseQuery(rawQuery)
	if err != nil {
		return nil, err
	}
	parts := strings.Split(route, "/")
	for i, part := range parts {
		if parts[i], err = url.PathUnescape(part); err != nil {
			return nil, err
		}
	}
	session := len(parts) >= 2 && parts[0] == "sessions"
	var out any
	switch {
	case method == http.MethodGet && (route == "sessions" || route == "orchestrators"):
		out, err = c.cloudSessions(ctx, query)
	case method == http.MethodGet && session && len(parts) == 2:
		out, err = c.cloudSession(ctx, parts[1])
	case method == http.MethodGet && session && len(parts) == 3 && parts[2] == "conversation":
		out, err = c.cloudConversation(ctx, parts[1], query)
	case method == http.MethodGet && session && len(parts) == 3 && parts[2] == "history":
		out, err = c.cloudHistory(ctx, parts[1], query)
	case method == http.MethodGet && session && len(parts) >= 4 && parts[2] == "artifact-files":
		return c.cloudArtifactFile(ctx, parts[1], strings.Join(parts[3:], "/"))
	case method == http.MethodPost && session && (len(parts) == 3 && parts[2] == "send" ||
		len(parts) == 4 && parts[2] == "conversation" && (parts[3] == "steer-or-send" || parts[3] == "messages")):
		out, err = c.cloudMessage(ctx, parts[1], payload, parts[len(parts)-1] == "steer-or-send")
	case method == http.MethodPost && route == "sessions":
		out, err = c.cloudStartSession(ctx, payload)
	case method == http.MethodGet && route == "session-folders":
		out, err = c.cloudFolders(ctx, query.Get("project"))
	case len(parts) >= 3 && parts[0] == "projects" && parts[2] == "session-folders":
		out, err = c.cloudFolderChange(ctx, method, parts[1], parts[3:], payload)
	case method == http.MethodGet && session && len(parts) == 3 && parts[2] == "subagent-result":
		out, err = c.cloudSubagentResult(ctx, parts[1])
	case method == http.MethodPost && session && len(parts) == 6 && parts[2] == "conversation" && (parts[3] == "approvals" || parts[3] == "inputs") && parts[5] == "resolve":
		verb := map[string]string{"approvals": "/decide", "inputs": "/resolve"}[parts[3]]
		out, err = struct{}{}, c.cloudSessionCall(ctx, http.MethodPost, parts[1], "/"+parts[3]+"/"+url.PathEscape(parts[4])+verb, json.RawMessage(payload))
	case method == http.MethodPost && session && len(parts) == 3 && parts[2] == "stop-turn":
		out, err = struct{}{}, c.cloudSessionCall(ctx, http.MethodPost, parts[1], "/interrupt", nil)
	case method == http.MethodPost && session && len(parts) == 3 && parts[2] == "kill":
		out, err = killSessionResponse{SessionID: parts[1], Freed: true}, c.cloudSessionCall(ctx, http.MethodDelete, parts[1], "", nil)
	case method == http.MethodPost && route == "orchestrators/delegate":
		out, err = c.cloudDelegate(ctx, payload)
	case method == http.MethodPost && route == "orchestrators":
		out, err = c.cloudOrchestrator(ctx, payload)
	case method == http.MethodGet && route == "projects":
		out, err = c.cloudProjects(ctx)
	case method == http.MethodGet && len(parts) == 2 && parts[0] == "projects":
		out, err = c.cloudProjectGet(ctx, parts[1])
	default:
		return nil, cloudRefusal(fmt.Sprintf("this command is not available on Orchestrator Cloud yet (%s %s)", method, route))
	}
	if session {
		err = c.cloudSessionFailure(ctx, parts[1], err)
	}
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(bytes.NewReader(body))}, nil
}

func cloudPages[T any](ctx context.Context, c *commandContext, rel string, params url.Values) ([]T, error) {
	params.Set("limit", "100")
	var all []T
	for {
		var page struct {
			Items []T `json:"items"`
			Page  struct {
				HasMore    bool   `json:"hasMore"`
				NextCursor string `json:"nextCursor"`
			} `json:"page"`
		}
		if err := c.cloudCall(ctx, http.MethodGet, rel+"?"+params.Encode(), nil, "", &page); err != nil {
			return nil, err
		}
		all = append(all, page.Items...)
		if !page.Page.HasMore || page.Page.NextCursor == "" {
			return all, nil
		}
		params.Set("cursor", page.Page.NextCursor)
	}
}

type cloudSessionWire struct {
	ID                     string  `json:"id"`
	ProjectID              string  `json:"projectId"`
	Kind                   string  `json:"kind"`
	Harness                string  `json:"harness"`
	DisplayName            string  `json:"displayName"`
	Branch                 string  `json:"branch"`
	Model                  string  `json:"model"`
	CurrentModel           *string `json:"currentModel"`
	CurrentReasoningEffort string  `json:"currentReasoningEffort"`
	InterfaceMode          string  `json:"interfaceMode"`
	ActivityState          string  `json:"activityState"`
	Status                 string  `json:"status"`
	RuntimeConnected       bool    `json:"runtimeConnected"`
	RuntimeState           string  `json:"runtimeState"`
	ObservedState          string  `json:"observedState"`
	StartupError           *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"startupError"`
	ActiveTurn *struct {
		State string `json:"state"`
	} `json:"activeTurn"`
	IsTerminated  bool                 `json:"isTerminated"`
	ArtifactFiles []sessionArtifactDTO `json:"artifactFiles"`
	PRs           []sessionPRDTO       `json:"prs"`
	CreatedAt     time.Time            `json:"createdAt"`
	UpdatedAt     time.Time            `json:"updatedAt"`
}

func (s cloudSessionWire) dto(org string) sessionDTO {
	activity := s.ActivityState
	if activity == "idle" && s.ActiveTurn != nil && cloudBusyTurns[s.ActiveTurn.State] {
		activity = "active"
	}
	model := s.Model
	if s.CurrentModel != nil {
		model = *s.CurrentModel
	}
	dto := sessionDTO{
		ID: s.ID, ProjectID: s.ProjectID, Kind: s.Kind, Harness: s.Harness, Model: model, Effort: s.CurrentReasoningEffort,
		URL:         "https://orchestrator.inc/open/session/" + url.PathEscape(s.ProjectID) + "/" + url.PathEscape(s.ID) + "?" + url.Values{"host": {"cloud"}, "org": {org}}.Encode(),
		DisplayName: s.DisplayName, Activity: sessionActivity{State: activity, LastActivityAt: s.UpdatedAt},
		IsTerminated: s.IsTerminated, CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt, Status: s.Status, Branch: s.Branch,
		PRs: append([]sessionPRDTO{}, s.PRs...), Mode: s.InterfaceMode, ArtifactFiles: s.ArtifactFiles, ProvisionState: "ready",
	}
	if s.StartupError == nil || strings.TrimSpace(s.StartupError.Message) == "" {
		return dto
	}
	switch {
	case cloudWorkerStartupErrs[s.StartupError.Code] || cmp.Or(s.RuntimeState, s.ObservedState) == "terminated":
		dto.ProvisionState, dto.ProvisionError = "failed", strings.TrimSpace(s.StartupError.Message)
	case !s.RuntimeConnected:
		dto.ProvisionState = "provisioning"
	}
	return dto
}

func (c *commandContext) cloudSessions(ctx context.Context, query url.Values) (sessionListResponse, error) {
	if query.Get("kind") == "subagent" {
		return c.cloudSubagents(ctx, query)
	}
	out := sessionListResponse{Sessions: []sessionDTO{}}
	if query.Get("parentSessionId") != "" {
		return out, nil
	}
	params := url.Values{}
	if project := query.Get("project"); project != "" {
		params.Set("projectId", project)
	}
	sessions, err := cloudPages[cloudSessionWire](ctx, c, "/sessions", params)
	if err != nil {
		return out, err
	}
	active := query.Get("active")
	for _, s := range sessions {
		if active != "" && (active == "true") == s.IsTerminated {
			continue
		}
		out.Sessions = append(out.Sessions, s.dto(c.cloud.orgID))
	}
	return out, nil
}

func (c *commandContext) cloudSession(ctx context.Context, id string) (sessionResponse, error) {
	var res struct {
		Session cloudSessionWire `json:"session"`
	}
	rel := "/sessions/" + url.PathEscape(id)
	if err := c.cloudCall(ctx, http.MethodGet, rel, nil, "", &res); err != nil {
		if cloudNotFound(err) {
			if subagent, findErr := c.cloudSubagent(ctx, id); findErr == nil {
				return sessionResponse{Session: subagent.dto()}, nil
			}
		}
		return sessionResponse{}, err
	}
	dto := res.Session.dto(c.cloud.orgID)
	query := url.Values{"before": {cloudMaxSequence}, "limit": {"20"},
		"types": {"chat.turn_started,chat.turn_completed,chat.turn_interrupted,chat.turn_aborted,chat.approval_requested"}}
	for {
		var page cloudEventPage
		if c.cloudCall(ctx, http.MethodGet, rel+"/chat-events?"+query.Encode(), nil, "", &page) != nil || len(page.Events) == 0 || page.NextBefore <= 0 && page.HasMore {
			break
		}
		for _, e := range slices.Backward(page.Events) {
			if !e.withdrawn() {
				dto.Activity.LastActivityAt = e.CreatedAt
				if e.Type == "chat.turn_aborted" && dto.Mode == "chat" {
					dto.LastTurnError = cmp.Or(e.payload().Error, "unknown error")
				}
				return sessionResponse{Session: dto}, nil
			}
		}
		if sent, _ := strconv.ParseInt(query.Get("before"), 10, 64); !page.HasOlder || page.NextBefore >= sent {
			break
		}
		query.Set("before", strconv.FormatInt(page.NextBefore, 10))
	}
	return sessionResponse{Session: dto}, nil
}

type cloudEvent struct {
	Sequence  int64           `json:"sequence"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt time.Time       `json:"createdAt"`
}

type cloudEventPayload struct {
	TurnID            string            `json:"turnId"`
	ItemID            string            `json:"itemId"`
	Text              string            `json:"text"`
	DisplayText       *string           `json:"displayText"`
	Origin            string            `json:"origin"`
	SenderSessionID   string            `json:"senderSessionId"`
	SenderDisplayName string            `json:"senderDisplayName"`
	RequestID         string            `json:"requestId"`
	Summary           string            `json:"summary"`
	Message           string            `json:"message"`
	URL               string            `json:"url"`
	Async             bool              `json:"async"`
	Schema            json.RawMessage   `json:"schema"`
	Error             string            `json:"error"`
	QueuedTurnID      string            `json:"queuedTurnId"`
	Reason            string            `json:"reason"`
	Content           []json.RawMessage `json:"content"`
	Decisions         []pendingDecision `json:"decisions"`
	Activity          *struct {
		ID      string         `json:"id"`
		Kind    string         `json:"kind"`
		Status  string         `json:"status"`
		Summary string         `json:"summary"`
		Detail  map[string]any `json:"detail"`
	} `json:"activity"`
}

func (e cloudEvent) withdrawn() bool {
	reason := e.payload().Reason
	return e.Type == "chat.turn_interrupted" && (reason == "deleted" || reason == "steered")
}

func (e cloudEvent) payload() cloudEventPayload {
	var p cloudEventPayload
	_ = json.Unmarshal(e.Payload, &p)
	return p
}

func (p cloudEventPayload) userText() string {
	if p.DisplayText != nil {
		return *p.DisplayText
	}
	if p.Origin != "automation" && p.Content != nil {
		return ""
	}
	return p.Text
}

type cloudEventPage struct {
	Events     []cloudEvent `json:"events"`
	HasMore    bool         `json:"hasMore"`
	NextAfter  int64        `json:"nextAfter"`
	HasOlder   bool         `json:"hasOlder"`
	NextBefore int64        `json:"nextBefore"`
}

func (c *commandContext) cloudEvents(ctx context.Context, id string, query url.Values) (cloudEventPage, error) {
	query.Set("limit", cloudEventPageLimit)
	var page cloudEventPage
	err := c.cloudCall(ctx, http.MethodGet, "/sessions/"+url.PathEscape(id)+"/chat-events?"+query.Encode(), nil, "", &page)
	if cloudNotFound(err) {
		if subagent, findErr := c.cloudSubagent(ctx, id); findErr == nil {
			return c.cloudSubagentEvents(ctx, subagent, query)
		}
	}
	return page, err
}

type cloudEntry struct {
	Kind              string         `json:"kind"`
	ID                string         `json:"id"`
	TurnID            string         `json:"turnId,omitempty"`
	Sequence          int64          `json:"sequence"`
	Revision          int64          `json:"revision"`
	Role              string         `json:"role,omitempty"`
	Origin            string         `json:"origin,omitempty"`
	Text              string         `json:"text,omitempty"`
	SenderSessionID   string         `json:"senderSessionId,omitempty"`
	SenderDisplayName string         `json:"senderDisplayName,omitempty"`
	Streaming         bool           `json:"streaming,omitempty"`
	ActivityKind      string         `json:"activityKind,omitempty"`
	Status            string         `json:"status,omitempty"`
	Summary           string         `json:"summary,omitempty"`
	RequestID         string         `json:"requestId,omitempty"`
	Detail            map[string]any `json:"detail,omitempty"`
	CreatedAt         time.Time      `json:"createdAt"`
}

type cloudTurn struct {
	ID           string     `json:"id"`
	State        string     `json:"state"`
	ErrorMessage string     `json:"errorMessage,omitempty"`
	RequestedAt  time.Time  `json:"requestedAt"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	CompletedAt  *time.Time `json:"completedAt,omitempty"`
}

func cloudConversationOf(events []cloudEvent) ([]*cloudEntry, []*cloudTurn, []taskBatchedDelivery) {
	var entries []*cloudEntry
	var turns []*cloudTurn
	var batched []taskBatchedDelivery
	byTurn := map[string]*cloudTurn{}
	approvals := map[string]*cloudEntry{}
	replies := map[string]*cloudEntry{}
	activities := map[string]*cloudEntry{}
	withdrawn := map[string]bool{}
	outlivesTurn := map[string]bool{}
	for _, e := range events {
		p := e.payload()
		turn := byTurn[p.TurnID]
		if turn == nil && p.TurnID != "" {
			turn = &cloudTurn{ID: p.TurnID, State: "running", RequestedAt: e.CreatedAt}
			if e.Type == "chat.user_message" {
				turn.State = "queued"
			}
			byTurn[p.TurnID] = turn
			turns = append(turns, turn)
		}
		at := e.CreatedAt
		switch e.Type {
		case "chat.turn_started":
			if turn != nil {
				turn.State, turn.StartedAt = "running", &at
			}
		case "chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted":
			if turn != nil {
				turn.State, turn.CompletedAt, turn.ErrorMessage = cloudTurnEnds[e.Type], &at, p.Error
				if e.withdrawn() {
					turn.State, withdrawn[turn.ID] = "cancelled", true
				}
			}
		case "chat.turn_steered":
			if p.QueuedTurnID != "" && p.TurnID != "" {
				batched = append(batched, taskBatchedDelivery{TurnID: p.QueuedTurnID, DeliveredWithTurnID: p.TurnID})
			}
			if text := p.userText(); text != "" && p.TurnID != "" {
				entries = append(entries, &cloudEntry{Kind: "activity", ID: fmt.Sprintf("cloud-event-%d", e.Sequence), TurnID: p.TurnID, Sequence: e.Sequence, Revision: 1,
					ActivityKind: "system", Status: "completed", Summary: text, CreatedAt: at})
			}
		case "chat.activity":
			a := p.Activity
			if a == nil || a.ID == "" || !cloudActivityKinds[a.Kind] || p.TurnID == "" && a.Kind != "ao_action" {
				continue
			}
			key := p.TurnID + ":" + a.ID
			entry := activities[key]
			if entry == nil {
				entry = &cloudEntry{Kind: "activity", ID: "cloud-activity-" + key, TurnID: p.TurnID, ActivityKind: a.Kind, Summary: a.Kind, Detail: map[string]any{}, CreatedAt: at}
				activities[key] = entry
				entries = append(entries, entry)
			}
			text, _ := entry.Detail["text"].(string)
			output, _ := entry.Detail["output"].(string)
			maps.Copy(entry.Detail, a.Detail)
			if delta, ok := a.Detail["textDelta"].(string); ok {
				entry.Detail["text"] = text + delta
			}
			if delta, ok := a.Detail["outputDelta"].(string); ok {
				entry.Detail["output"] = output + delta
			}
			delete(entry.Detail, "textDelta")
			delete(entry.Detail, "outputDelta")
			entry.Status = "running"
			if a.Status == "completed" || a.Status == "failed" {
				entry.Status = a.Status
			}
			entry.Sequence, entry.Summary = e.Sequence, cmp.Or(a.Summary, entry.Summary)
			entry.Revision++
		case "chat.approval_requested":
			if p.RequestID == "" {
				continue
			}
			approval := &cloudEntry{Kind: "activity", ID: "cloud-approval-" + p.RequestID, TurnID: p.TurnID, Sequence: e.Sequence, Revision: 1,
				ActivityKind: "approval", Status: "pending", Summary: cmp.Or(p.Summary, "Permission required"), RequestID: p.RequestID, CreatedAt: at}
			if len(p.Decisions) > 0 {
				approval.Detail = map[string]any{"decisions": p.Decisions}
			}
			approvals[p.RequestID] = approval
			entries = append(entries, approval)
		case "chat.input_requested":
			if p.RequestID == "" {
				continue
			}
			question := &cloudEntry{Kind: "activity", ID: "cloud-input-" + p.RequestID, TurnID: p.TurnID, Sequence: e.Sequence, Revision: 1,
				ActivityKind: "user_input", Status: "pending", Summary: cmp.Or(p.Message, "Agent needs input"), RequestID: p.RequestID, CreatedAt: at,
				Detail: map[string]any{"message": p.Message}}
			if len(p.Schema) > 0 {
				question.Detail["schema"] = p.Schema
			}
			if p.URL != "" {
				question.Detail["url"] = p.URL
			}
			approvals[p.RequestID], outlivesTurn[p.RequestID] = question, p.Async
			entries = append(entries, question)
		case "chat.approval_decided", "chat.input_resolved":
			if approval := approvals[p.RequestID]; approval != nil {
				approval.Status = "completed"
				approval.Revision++
			}
		case "chat.user_message":
			message := &cloudEntry{Kind: "message", ID: fmt.Sprintf("cloud-event-%d", e.Sequence), TurnID: p.TurnID, Sequence: e.Sequence, Revision: 1,
				Role: "user", Origin: "human", Text: p.userText(), CreatedAt: at}
			if p.Origin == "automation" {
				message.Origin, message.SenderSessionID, message.SenderDisplayName = "automation", p.SenderSessionID, p.SenderDisplayName
			}
			entries = append(entries, message)
		case "chat.assistant_delta":
			if p.Text == "" || strings.TrimSpace(p.Text) == codexStdinNotice {
				continue
			}
			key := cmp.Or(p.TurnID, fmt.Sprintf("event-%d", e.Sequence)) + ":" + cmp.Or(p.ItemID, "reply")
			if reply := replies[key]; reply != nil {
				reply.Text += p.Text
				reply.Sequence = e.Sequence
				reply.Revision++
				continue
			}
			reply := &cloudEntry{Kind: "message", ID: "cloud-assistant-" + key, TurnID: p.TurnID, Sequence: e.Sequence, Revision: 1,
				Role: "assistant", Origin: "provider", Text: p.Text, CreatedAt: at}
			replies[key] = reply
			entries = append(entries, reply)
		}
	}
	for _, reply := range replies {
		reply.Streaming = byTurn[reply.TurnID] != nil && byTurn[reply.TurnID].State == "running"
	}
	for _, approval := range approvals {
		if turn := byTurn[approval.TurnID]; approval.Status == "pending" && !outlivesTurn[approval.RequestID] && turn != nil && cloudTurnEnded(turn.State) {
			approval.Status = "cancelled"
			approval.Revision++
		}
	}
	for _, activity := range activities {
		if turn := byTurn[activity.TurnID]; activity.Status == "running" && turn != nil && cloudTurnEnded(turn.State) {
			activity.Status = "recovered"
			if turn.State == "interrupted" {
				activity.Status = "cancelled"
			}
			activity.Revision++
		}
	}
	entries = slices.DeleteFunc(entries, func(entry *cloudEntry) bool { return withdrawn[entry.TurnID] })
	return entries, turns, batched
}

func cloudTurnEnded(state string) bool {
	return state == "completed" || state == "interrupted" || state == "failed"
}

func (c *commandContext) cloudConversation(ctx context.Context, id string, query url.Values) (any, error) {
	limit, err := strconv.Atoi(query.Get("limit"))
	if err != nil || limit < 1 {
		limit = transcriptLimitMax
	}
	page, err := c.cloudEvents(ctx, id, url.Values{
		"before": {cmp.Or(query.Get("beforeSequence"), cloudMaxSequence)},
		"types": {"chat.user_message,chat.assistant_delta,chat.turn_started,chat.turn_completed,chat.turn_interrupted," +
			"chat.turn_aborted,chat.approval_requested,chat.approval_decided,chat.input_requested,chat.input_resolved,chat.activity,chat.turn_steered"},
	})
	if err != nil {
		return nil, err
	}
	events := page.Events
	if n := len(events); n > 0 && query.Get("beforeSequence") != "" {
		later, err := c.cloudEvents(ctx, id, url.Values{"after": {strconv.FormatInt(events[n-1].Sequence, 10)}, "types": {"chat.turn_completed,chat.turn_interrupted,chat.turn_aborted,chat.approval_decided,chat.input_resolved"}})
		if err != nil {
			return nil, err
		}
		onPage := map[string]bool{}
		for _, e := range events {
			onPage[e.payload().TurnID] = true
		}
		for _, e := range later.Events {
			if onPage[e.payload().TurnID] {
				events = append(events, e)
			}
		}
	}
	entries, turns, batched := cloudConversationOf(events)
	slices.SortStableFunc(entries, func(a, b *cloudEntry) int { return cmp.Compare(a.Sequence, b.Sequence) })
	hasMore, oldest := page.HasOlder, page.NextBefore
	if len(entries) > limit {
		hasMore, oldest = true, entries[len(entries)-limit-1].Sequence+1
		entries = entries[len(entries)-limit:]
	}
	var latest int64
	if n := len(page.Events); n > 0 {
		latest = page.Events[n-1].Sequence
		oldest = cmp.Or(oldest, page.Events[0].Sequence)
	}
	messages, activities := []*cloudEntry{}, []*cloudEntry{}
	for _, entry := range entries {
		if entry.Kind == "activity" {
			activities = append(activities, entry)
		} else {
			messages = append(messages, entry)
		}
	}
	return struct {
		ConversationID    string                `json:"conversationId"`
		LatestSequence    int64                 `json:"latestSequence"`
		OldestSequence    int64                 `json:"oldestSequence"`
		HasMoreBefore     bool                  `json:"hasMoreBefore"`
		Turns             []*cloudTurn          `json:"turns"`
		BatchedDeliveries []taskBatchedDelivery `json:"batchedDeliveries"`
		Messages          []*cloudEntry         `json:"messages"`
		Activities        []*cloudEntry         `json:"activities"`
	}{id, latest, oldest, hasMore, turns, batched, messages, activities}, nil
}

func (c *commandContext) cloudHistory(ctx context.Context, id string, query url.Values) (sessionHistoryResponse, error) {
	offset, _ := strconv.Atoi(query.Get("offset"))
	offset = max(offset, 0)
	limit, err := strconv.Atoi(query.Get("limit"))
	if err != nil || limit < 1 {
		limit = 10
	}
	limit = min(limit, 50)
	var ends []cloudEvent
	endIndex := map[string]int{}
	for after := int64(0); ; {
		page, err := c.cloudEvents(ctx, id, url.Values{"after": {strconv.FormatInt(after, 10)}, "types": {"chat.turn_completed,chat.turn_interrupted,chat.turn_aborted"}})
		if err != nil {
			return sessionHistoryResponse{}, err
		}
		for _, e := range page.Events {
			turn := e.payload().TurnID
			if cloudTurnEnds[e.Type] == "" || turn == "" || e.withdrawn() {
				continue
			}
			if i, seen := endIndex[turn]; seen {
				ends[i] = e
				continue
			}
			endIndex[turn] = len(ends)
			ends = append(ends, e)
		}
		if !page.HasMore || page.NextAfter <= after {
			break
		}
		after = page.NextAfter
	}
	res := sessionHistoryResponse{Turns: []domain.HandoffTurn{}, Total: len(ends), Offset: offset}
	var picked []cloudEvent
	for i := len(ends) - 1 - offset; i >= 0 && len(picked) < limit; i-- {
		picked = append(picked, ends[i])
	}
	if len(picked) == 0 {
		return res, nil
	}
	users := map[string]cloudEvent{}
	deltas := map[string][]cloudEvent{}
	steers := map[string][]cloudEvent{}
	seen := map[int64]bool{}
	var newest int64
	for _, end := range picked {
		users[end.payload().TurnID] = cloudEvent{}
		newest = max(newest, end.Sequence)
	}
	for before := newest + 1; ; {
		page, err := c.cloudEvents(ctx, id, url.Values{"before": {strconv.FormatInt(before, 10)}, "types": {"chat.user_message,chat.assistant_delta,chat.turn_steered"}})
		if err != nil {
			return sessionHistoryResponse{}, err
		}
		for _, e := range page.Events {
			turn := e.payload().TurnID
			first, wanted := users[turn]
			if !wanted || seen[e.Sequence] {
				continue
			}
			seen[e.Sequence] = true
			switch {
			case e.Type == "chat.user_message" && (first.Sequence == 0 || e.Sequence < first.Sequence):
				users[turn] = e
			case e.Type == "chat.assistant_delta":
				deltas[turn] = append(deltas[turn], e)
			case e.Type == "chat.turn_steered" && e.payload().userText() != "":
				steers[turn] = append(steers[turn], e)
			}
		}
		missing := slices.ContainsFunc(picked, func(end cloudEvent) bool { return users[end.payload().TurnID].Sequence == 0 })
		if !missing || !page.HasOlder || page.NextBefore <= 0 || page.NextBefore >= before {
			break
		}
		before = page.NextBefore
	}
	for _, end := range picked {
		p := end.payload()
		user := users[p.TurnID]
		steered := steers[p.TurnID]
		slices.SortFunc(steered, func(a, b cloudEvent) int { return cmp.Compare(a.Sequence, b.Sequence) })
		request := user.payload().userText()
		for _, steer := range steered {
			request += "\n\n" + steer.payload().userText()
		}
		turn := domain.HandoffTurn{UserRequest: strings.TrimSpace(request), AgentResponse: cloudReply(deltas[p.TurnID], len(steered) > 0), At: user.CreatedAt, Unfinished: end.Type != "chat.turn_completed"}
		if end.Type == "chat.turn_aborted" {
			turn.AgentResponse = strings.TrimLeft(turn.AgentResponse+"\n\n(turn failed: "+cmp.Or(p.Error, "unknown error")+")", "\n")
		}
		res.Turns = append(res.Turns, turn)
	}
	return res, nil
}

func cloudReply(deltas []cloudEvent, whole bool) string {
	deltas = slices.DeleteFunc(deltas, func(e cloudEvent) bool { return strings.TrimSpace(e.payload().Text) == codexStdinNotice })
	if len(deltas) == 0 {
		return ""
	}
	slices.SortFunc(deltas, func(a, b cloudEvent) int { return cmp.Compare(a.Sequence, b.Sequence) })
	last := deltas[len(deltas)-1].payload().ItemID
	item := deltas[0].payload().ItemID
	var reply strings.Builder
	for _, delta := range deltas {
		p := delta.payload()
		if !whole && p.ItemID != last {
			continue
		}
		if whole && p.ItemID != item {
			reply.WriteString("\n\n")
		}
		item = p.ItemID
		reply.WriteString(p.Text)
	}
	return reply.String()
}

func (c *commandContext) cloudOpenQuestions(ctx context.Context, id string) ([]*cloudEntry, error) {
	page, err := c.cloudEvents(ctx, id, url.Values{"before": {cloudMaxSequence}, "types": {"chat.input_requested,chat.input_resolved"}})
	if err != nil {
		return nil, c.cloudSessionFailure(ctx, id, err)
	}
	entries, _, _ := cloudConversationOf(slices.DeleteFunc(page.Events, func(e cloudEvent) bool {
		return e.Type != "chat.input_resolved" && (e.Type != "chat.input_requested" || !e.payload().Async)
	}))
	return slices.DeleteFunc(entries, func(entry *cloudEntry) bool { return entry.Status != "pending" }), nil
}

func (c *commandContext) refuseOverOpenQuestion(ctx context.Context, id, retried string) error {
	if !c.onCloud() || c.daemonHosted() {
		return nil
	}
	if open, err := c.cloudOpenQuestions(ctx, id); err != nil || len(open) == 0 {
		return err
	}
	if session, err := c.cloudSession(ctx, id); err != nil || session.Session.IsTerminated {
		return err
	}
	sent := "The message was not sent"
	if retried != "" {
		sent = "This attempt was not sent, but an earlier one may have arrived: keep --client-message-id " + retried + " if you send it again"
	}
	return exitError{code: exitNeedsInput, err: errors.New(c.onHost(fmt.Sprintf(
		"%[1]s has an open question for its user, and a message can close it. %[2]s; `ao session answer %[1]s` shows the question and takes the answer", id, sent)))}
}

func (c *commandContext) cloudMessage(ctx context.Context, id string, payload []byte, steer bool) (any, error) {
	var req struct {
		conversationMessageAPIRequest
		Message string `json:"message"`
	}
	if err := json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	if req.RecoverOnly {
		return nil, cloudRefusal("--recover-only is not available on Orchestrator Cloud; send the message again with the same --client-message-id, which cannot deliver it twice")
	}
	var res struct {
		Event struct {
			Payload struct {
				TurnID string `json:"turnId"`
			} `json:"payload"`
		} `json:"event"`
	}
	body := map[string]string{"text": cmp.Or(req.Text, req.Message)}
	if err := c.cloudSessionRequest(ctx, http.MethodPost, id, "/messages", body, cmp.Or(req.ClientMessageID, uuid.NewString()), &res); err != nil {
		return nil, err
	}
	turn, outcome := res.Event.Payload.TurnID, "accepted"
	if steer {
		current, err := c.cloudSession(ctx, id)
		if err != nil {
			return nil, errors.New("the message was sent, but reading the session failed: " + err.Error())
		}
		if current.Session.Activity.State == "active" {
			if outcome, err = c.cloudSteerQueued(ctx, id, turn); err != nil {
				return nil, err
			}
		}
	}
	return map[string]string{"turnId": turn, "outcome": outcome}, nil
}

func (c *commandContext) cloudSteerQueued(ctx context.Context, id, turn string) (string, error) {
	var asked struct {
		Event cloudEvent `json:"event"`
	}
	err := c.cloudSessionRequest(ctx, http.MethodPost, id, "/turns/"+url.PathEscape(turn)+"/steer-queued", nil, uuid.NewString(), &asked)
	var refused apiResponseError
	switch {
	case errors.As(err, &refused) && (refused.ErrorBody.Code == "TURN_NOT_QUEUED" || refused.ErrorBody.Code == "STEER_IN_PROGRESS"):
		return "accepted", nil
	case errors.As(err, &refused) && refused.StatusCode < 500:
		return "queued", nil
	case err != nil:
		return "", err
	}
	for range 50 {
		page, err := c.cloudEvents(ctx, id, url.Values{"after": {strconv.FormatInt(asked.Event.Sequence, 10)}, "types": {"chat.turn_steered,chat.turn_steer_failed"}})
		if err != nil {
			return "", errors.New("the message was sent, but reading whether the agent took it failed: " + err.Error())
		}
		for _, e := range page.Events {
			if e.payload().QueuedTurnID != turn {
				continue
			}
			if e.Type == "chat.turn_steer_failed" {
				return "queued", nil
			}
			return "accepted", nil
		}
		c.deps.Sleep(time.Second)
	}
	return "accepted", nil
}

type cloudProjectWire struct {
	ID            string `json:"id"`
	DisplayName   string `json:"displayName"`
	RepositoryURL string `json:"repositoryUrl"`
	DefaultBranch string `json:"defaultBranch"`
	Config        struct {
		SessionPrefix string       `json:"sessionPrefix"`
		Worker        roleOverride `json:"worker"`
		Orchestrator  roleOverride `json:"orchestrator"`
	} `json:"config"`
}

func (c *commandContext) cloudProject(ctx context.Context, id string) (cloudProjectWire, error) {
	var res struct {
		Project cloudProjectWire `json:"project"`
	}
	err := c.cloudCall(ctx, http.MethodGet, "/projects/"+url.PathEscape(id), nil, "", &res)
	return res.Project, err
}

func (c *commandContext) cloudProjects(ctx context.Context) (projectListResult, error) {
	projects, err := cloudPages[cloudProjectWire](ctx, c, "/projects", url.Values{})
	out := projectListResult{Projects: []projectSummary{}}
	for _, p := range projects {
		out.Projects = append(out.Projects, projectSummary{ID: p.ID, Name: p.DisplayName, SessionPrefix: p.Config.SessionPrefix})
	}
	return out, err
}

func (c *commandContext) cloudProjectGet(ctx context.Context, id string) (projectGetResult, error) {
	p, err := c.cloudProject(ctx, id)
	return projectGetResult{Status: "ok", Project: projectDetails{
		ID: p.ID, Name: p.DisplayName, Repo: p.RepositoryURL, DefaultBranch: p.DefaultBranch,
		Config: &projectConfig{SessionPrefix: p.Config.SessionPrefix, Worker: p.Config.Worker, Orchestrator: p.Config.Orchestrator},
	}}, err
}

func (c *commandContext) cloudHarness(ctx context.Context, preferred string) (string, error) {
	if agent := strings.TrimSpace(preferred); agent != "" {
		return agent, nil
	}
	var res struct {
		ProviderConnections []struct {
			Provider        string `json:"provider"`
			Label           string `json:"label"`
			ValidationState string `json:"validationState"`
		} `json:"providerConnections"`
	}
	if err := c.cloudCall(ctx, http.MethodGet, "/me/providers", nil, "", &res); err != nil {
		return "", err
	}
	connected := map[string]bool{}
	for _, p := range res.ProviderConnections {
		connected[p.Provider] = connected[p.Provider] || p.Label == "default" && p.ValidationState == "valid"
	}
	for _, harness := range cloudHarnessPriority {
		if connected[harness] {
			return harness, nil
		}
	}
	return "", cloudRefusal("choose an agent in the project settings or connect a coding agent in Orchestrator Cloud with a valid default connection (" + strings.Join(cloudHarnessPriority, ", ") + ")")
}

func (c *commandContext) cloudCreateSession(ctx context.Context, body map[string]string, key string) (cloudSessionWire, error) {
	body["interfaceMode"] = cmp.Or(body["interfaceMode"], "chat")
	var res struct {
		Session cloudSessionWire `json:"session"`
	}
	err := c.cloudCall(ctx, http.MethodPost, "/sessions", body, key, &res)
	return res.Session, err
}

func (c *commandContext) cloudStartSession(ctx context.Context, payload []byte) (any, error) {
	var req spawnRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	if req.Kind == "subagent" {
		return c.cloudStartSubagent(ctx, payload)
	}
	mode, ok := cloudSubagentModes[req.ApprovalMode]
	switch {
	case !ok:
		return nil, usageError{fmt.Errorf("--permission %s is not available on Orchestrator Cloud: use default, accept-edits, auto or bypass-permissions", req.ApprovalMode)}
	case req.Kind != "" && req.Kind != "worker":
		return nil, cloudRefusal("ao spawn starts only workers on Orchestrator Cloud; ao task start starts the project's orchestrator")
	case req.ProjectID == "":
		return nil, cloudRefusal("--standalone is not available on Orchestrator Cloud")
	case req.BaseBranch != "":
		return nil, cloudRefusal("--base is not available on Orchestrator Cloud; continue an existing branch with --branch")
	case req.AccountID != "":
		return nil, cloudRefusal("--account is not available on Orchestrator Cloud")
	case req.IssueID != "":
		return nil, cloudRefusal("--issue is not available on Orchestrator Cloud; put the issue's link in --prompt")
	case req.BrowserTemporary:
		return nil, cloudRefusal("--temporary-browser is not available on Orchestrator Cloud")
	case req.ApprovalMode == "auto" && req.Mode == "tui":
		return nil, usageError{errors.New("--permission auto needs --mode chat on Orchestrator Cloud")}
	case req.Folder != "" && c.fromSession != "":
		return nil, errCloudFolderAgent
	}
	harness, err := c.cloudHarness(ctx, req.Harness)
	if err != nil {
		return nil, err
	}
	body := map[string]string{
		"projectId": req.ProjectID, "kind": "worker", "harness": harness, "displayName": req.DisplayName, "prompt": req.Prompt,
	}
	for key, value := range map[string]string{
		"mode": mode, "interfaceMode": req.Mode, "branch": req.Branch, "model": req.Model, "reasoningEffort": req.Effort,
		"requestedOutput": req.RequestedOutput, "folder": req.Folder, "approvalMode": req.ApprovalMode,
	} {
		if value != "" {
			body[key] = value
		}
	}
	session, err := c.cloudCreateSession(ctx, body, cmp.Or(req.ClientRequestID, uuid.NewString()))
	if err != nil {
		return nil, err
	}
	dto := session.dto(c.cloud.orgID)
	return spawnResult{Session: spawnedSession{ID: dto.ID, URL: dto.URL, Harness: dto.Harness, Model: dto.Model, Effort: dto.Effort,
		Status: dto.Status, DisplayName: dto.DisplayName, ProvisionState: dto.ProvisionState, ProvisionError: dto.ProvisionError, IsTerminated: dto.IsTerminated}}, nil
}

var errCloudFolderAgent = cloudRefusal("an agent can change only the folders of its own project; ask that Cloud project's orchestrator, or change them in the app")

func cloudHasNoFolders(err error) bool {
	var refused apiResponseError
	return errors.As(err, &refused) && refused.StatusCode == http.StatusNotFound && refused.ErrorBody.Code == ""
}

func (c *commandContext) cloudFolders(ctx context.Context, projectID string) (sessionFolderList, error) {
	folders := sessionFolderList{Folders: []sessionFolderDTO{}}
	err := c.cloudCall(ctx, http.MethodGet, "/session-folders?"+url.Values{"projectId": {projectID}}.Encode(), nil, "", &folders)
	if cloudHasNoFolders(err) {
		err = nil
	}
	return folders, err
}

func (c *commandContext) cloudFolderChange(ctx context.Context, method, projectID string, rest []string, payload []byte) (any, error) {
	if c.fromSession != "" {
		return nil, errCloudFolderAgent
	}
	rel := "/projects/" + url.PathEscape(projectID) + "/session-folders"
	for _, part := range rest {
		rel += "/" + url.PathEscape(part)
	}
	var body any
	if len(payload) > 0 {
		body = json.RawMessage(payload)
	}
	answer := json.RawMessage("{}")
	err := c.cloudCall(ctx, method, rel, body, "", &answer)
	if cloudHasNoFolders(err) {
		err = cloudRefusal("this Orchestrator Cloud does not have session folders yet")
	}
	return answer, err
}

func (c *commandContext) cloudDelegate(ctx context.Context, payload []byte) (any, error) {
	var req struct {
		ClientRequestID string `json:"clientRequestId"`
		ProjectID       string `json:"projectId"`
		Brief           string `json:"brief"`
		Agent           string `json:"agent"`
	}
	if err := json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	if req.Agent == "" {
		return nil, cloudRefusal("a cloud worker needs an agent: pass --worker --agent <agent>")
	}
	name := []rune(oneLine(req.Brief))
	name = name[:min(len(name), 100)]
	session, err := c.cloudCreateSession(ctx, map[string]string{
		"projectId": req.ProjectID, "kind": "worker", "harness": req.Agent,
		"displayName": cmp.Or(strings.TrimSpace(string(name)), req.Agent), "prompt": req.Brief,
	}, req.ClientRequestID)
	return map[string]string{"workerId": session.ID}, err
}

func (c *commandContext) cloudOrchestrator(ctx context.Context, payload []byte) (any, error) {
	var req spawnOrchestratorAPIRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	reply := func(id string) any { return map[string]map[string]string{"orchestrator": {"id": id}} }
	sessions, err := cloudPages[cloudSessionWire](ctx, c, "/sessions", url.Values{"projectId": {req.ProjectID}})
	if err != nil {
		return nil, err
	}
	var live []cloudSessionWire
	for _, s := range sessions {
		if s.Kind == "orchestrator" && !s.IsTerminated && s.Status != "terminated" && s.ProjectID == req.ProjectID {
			live = append(live, s)
		}
	}
	if len(live) > 0 {
		return reply(slices.MaxFunc(live, func(a, b cloudSessionWire) int {
			return cmp.Or(a.CreatedAt.Compare(b.CreatedAt), strings.Compare(a.ID, b.ID))
		}).ID), nil
	}
	project, err := c.cloudProject(ctx, req.ProjectID)
	if err != nil {
		return nil, err
	}
	harness, err := c.cloudHarness(ctx, project.Config.Orchestrator.Agent)
	if err != nil {
		return nil, err
	}
	session, err := c.cloudCreateSession(ctx, map[string]string{
		"projectId": req.ProjectID, "kind": "orchestrator", "harness": harness, "displayName": "Orchestrator", "prompt": "",
		"defaultInterfaceMode": "chat",
	}, uuid.NewString())
	return reply(session.ID), err
}

func (c *commandContext) cloudArtifactFile(ctx context.Context, id, path string) (*http.Response, error) {
	var access struct {
		FilesPrefix string `json:"filesPrefix"`
	}
	if err := c.cloudCall(ctx, http.MethodPost, "/sessions/"+url.PathEscape(id)+"/artifacts/access", nil, "", &access); err != nil {
		return nil, err
	}
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, account.root+access.FilesPrefix+(&url.URL{Path: path}).EscapedPath(), http.NoBody)
	if err != nil {
		return nil, errors.New("the artifact address from Orchestrator Cloud is unusable")
	}
	resp, err := c.cloudClient().Do(req) // #nosec G704 -- the files address Orchestrator Cloud issued for this session.
	if err != nil {
		return nil, cloudFailure(err)
	}
	if resp.StatusCode != http.StatusOK {
		defer func() { _ = resp.Body.Close() }()
		data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, cloudFailure(newCloudError(resp.StatusCode, data))
	}
	return resp, nil
}
