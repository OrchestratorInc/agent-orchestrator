package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"
)

type cloudSubagentWire struct {
	ID             string    `json:"id"`
	SessionID      string    `json:"sessionId"`
	ParentID       string    `json:"parentId"`
	Name           string    `json:"name"`
	Agent          string    `json:"agent"`
	Model          string    `json:"model"`
	Effort         string    `json:"effort"`
	State          string    `json:"state"`
	Result         string    `json:"result"`
	Ended          bool      `json:"ended"`
	WorktreeBranch string    `json:"worktreeBranch"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

func (s cloudSubagentWire) dto() sessionDTO {
	dto := sessionDTO{
		ID: s.ID, Kind: "subagent", ParentSessionID: cmp.Or(s.ParentID, s.SessionID), Harness: s.Agent, Model: s.Model, Effort: s.Effort,
		DisplayName: s.Name, Activity: sessionActivity{State: "idle", LastActivityAt: s.UpdatedAt}, IsTerminated: s.Ended,
		CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt, Branch: s.WorktreeBranch, Mode: "chat", ProvisionState: "ready",
	}
	switch s.state() {
	case "working":
		dto.Activity.State = "active"
	case "needs_input":
		dto.Activity.State = "waiting_input"
	case "stopped":
		dto.DisplayStatus = "Interrupted"
	case "failed":
		dto.LastTurnError = cmp.Or(s.Result, "unknown error")
	}
	return dto
}

func (s cloudSubagentWire) state() string {
	switch s.State {
	case "working", "needs_input", "done", "stopped":
		return s.State
	}
	return "failed"
}

func cloudNotFound(err error) bool {
	var refused apiResponseError
	return errors.As(err, &refused) && (refused.StatusCode == http.StatusNotFound || refused.StatusCode == http.StatusBadRequest)
}

func (c *commandContext) cloudSubagent(ctx context.Context, id string) (cloudSubagentWire, error) {
	var res struct {
		Subagent cloudSubagentWire `json:"subagent"`
	}
	err := c.cloudCall(ctx, http.MethodGet, "/subagents/"+url.PathEscape(id), nil, "", &res)
	return res.Subagent, err
}

func cloudSubagentPath(subagent cloudSubagentWire, rest string) string {
	return "/sessions/" + url.PathEscape(subagent.SessionID) + "/side-chats/" + url.PathEscape(subagent.ID) + rest
}

var cloudSubagentModes = map[string]string{"": "", "default": "standard", "accept-edits": "standard", "auto": "trusted", "bypass-permissions": "trusted"}

func (c *commandContext) cloudStartSubagent(ctx context.Context, payload []byte) (any, error) {
	var req subagentStartRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	mode, ok := cloudSubagentModes[req.ApprovalMode]
	if !ok {
		return nil, usageError{fmt.Errorf("--permission %s is not available on Orchestrator Cloud: use default, accept-edits, auto or bypass-permissions", req.ApprovalMode)}
	}
	body := map[string]any{"brief": req.Prompt, "agent": req.Harness, "model": req.Model, "effort": req.Effort, "mode": mode}
	maps.DeleteFunc(body, func(_ string, value any) bool { return value == "" })
	if req.Isolation != "" {
		body["worktree"] = true
	}
	if req.DisplayNameExplicit {
		body["name"] = req.DisplayName
	}
	var res struct {
		Subagent cloudSubagentWire `json:"subagent"`
	}
	err := c.cloudCall(ctx, http.MethodPost, "/sessions/"+url.PathEscape(req.ParentSessionID)+"/subagents", body, "", &res)
	if cloudNotFound(err) {
		parent, findErr := c.cloudSubagent(ctx, req.ParentSessionID)
		if findErr != nil {
			return nil, err
		}
		body["parentId"] = parent.ID
		err = c.cloudCall(ctx, http.MethodPost, "/sessions/"+url.PathEscape(parent.SessionID)+"/subagents", body, "", &res)
	}
	if err != nil {
		return nil, err
	}
	return sessionResponse{Session: res.Subagent.dto()}, nil
}

func (c *commandContext) cloudSubagentResult(ctx context.Context, id string) (any, error) {
	subagent, err := c.cloudSubagent(ctx, id)
	if err != nil {
		return nil, err
	}
	return subagentResult{SessionID: subagent.ID, ParentSessionID: cmp.Or(subagent.ParentID, subagent.SessionID), Name: subagent.Name,
		Agent: subagent.Agent, State: subagent.state(), Result: subagent.Result}, nil
}

func (c *commandContext) cloudSessionCall(ctx context.Context, method, id, action string, body any) error {
	return c.cloudSessionRequest(ctx, method, id, action, body, uuid.NewString(), nil)
}

func (c *commandContext) cloudSessionRequest(ctx context.Context, method, id, action string, body any, key string, out any) error {
	err := c.cloudCall(ctx, method, "/sessions/"+url.PathEscape(id)+action, body, key, out)
	if !cloudNotFound(err) {
		return err
	}
	subagent, findErr := c.cloudSubagent(ctx, id)
	if findErr != nil {
		return err
	}
	return c.cloudCall(ctx, method, cloudSubagentPath(subagent, action), body, key, out)
}

func (c *commandContext) cloudSubagentsOf(ctx context.Context, sessionID string) ([]cloudSubagentWire, error) {
	var res struct {
		Subagents []cloudSubagentWire `json:"subagents"`
	}
	err := c.cloudCall(ctx, http.MethodGet, "/sessions/"+url.PathEscape(sessionID)+"/subagents", nil, "", &res)
	return res.Subagents, err
}

func (c *commandContext) cloudSubagents(ctx context.Context, query url.Values) (sessionListResponse, error) {
	out := sessionListResponse{Sessions: []sessionDTO{}}
	parent := query.Get("parentSessionId")
	scope := cmp.Or(parent, query.Get("session"))
	var sessionIDs []string
	switch {
	case scope != "":
		sessionIDs = []string{scope}
		if subagent, err := c.cloudSubagent(ctx, scope); err == nil {
			sessionIDs = []string{subagent.SessionID}
		}
	default:
		parents := url.Values{"project": {query.Get("project")}}
		if query.Get("includeTerminated") == "" {
			parents.Set("active", "true")
		}
		open, err := c.cloudSessions(ctx, parents)
		if err != nil {
			return out, err
		}
		for _, session := range open.Sessions {
			sessionIDs = append(sessionIDs, session.ID)
		}
	}
	lists := make([][]cloudSubagentWire, len(sessionIDs))
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(8)
	for i, sessionID := range sessionIDs {
		group.Go(func() error {
			var err error
			lists[i], err = c.cloudSubagentsOf(groupCtx, sessionID)
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return out, err
	}
	for _, list := range lists {
		for _, subagent := range list {
			dto := subagent.dto()
			if parent != "" && dto.ParentSessionID != parent || query.Get("active") == "true" && dto.IsTerminated {
				continue
			}
			out.Sessions = append(out.Sessions, dto)
		}
	}
	return out, nil
}

func (c *commandContext) cloudSubagentEvents(ctx context.Context, subagent cloudSubagentWire, query url.Values) (cloudEventPage, error) {
	after, _ := strconv.ParseInt(query.Get("after"), 10, 64)
	before, _ := strconv.ParseInt(query.Get("before"), 10, 64)
	var all []cloudEvent
	for next := after; ; {
		var page struct {
			Events    []cloudEvent `json:"events"`
			HasMore   bool         `json:"hasMore"`
			NextAfter int64        `json:"nextAfter"`
		}
		rel := cloudSubagentPath(subagent, "/events?"+url.Values{"after": {strconv.FormatInt(next, 10)}, "limit": {cloudEventPageLimit}}.Encode())
		if err := c.cloudCall(ctx, http.MethodGet, rel, nil, "", &page); err != nil {
			return cloudEventPage{}, err
		}
		all = append(all, page.Events...)
		if !page.HasMore || page.NextAfter <= next {
			break
		}
		next = page.NextAfter
	}
	types := map[string]bool{}
	for _, name := range strings.Split(query.Get("types"), ",") {
		if name != "" {
			types[name] = true
		}
	}
	page := cloudEventPage{Events: []cloudEvent{}}
	for _, e := range all {
		e.Type = "chat." + strings.TrimPrefix(e.Type, "side_chat.")
		var payload map[string]json.RawMessage
		if json.Unmarshal(e.Payload, &payload) == nil && payload["sideTurnId"] != nil {
			payload["turnId"] = payload["sideTurnId"]
			e.Payload, _ = json.Marshal(payload)
		}
		if len(types) > 0 && !types[e.Type] || e.Sequence <= after || before > 0 && e.Sequence >= before {
			continue
		}
		page.Events = append(page.Events, e)
	}
	if n := len(page.Events); n > 0 {
		page.NextAfter = page.Events[n-1].Sequence
	}
	return page, nil
}
