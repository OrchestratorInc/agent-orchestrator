package agenttools

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// maxSnippetChars bounds a search hit's snippet in a result.
const maxSnippetChars = 600

func (t *toolset) sessionSearch(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Query   string `json:"query"`
		Project string `json:"project"`
		Agent   string `json:"agent"`
		Status  string `json:"status"`
		From    string `json:"from"`
		To      string `json:"to"`
		Group   string `json:"group"`
		Limit   int    `json:"limit"`
		Offset  int    `json:"offset"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if args.Limit <= 0 || args.Limit > 50 {
		args.Limit = 20
	}
	if args.Offset < 0 {
		return mcprpc.ErrorResult("offset must be 0 or more")
	}
	q := url.Values{"limit": {strconv.Itoa(args.Limit)}, "offset": {strconv.Itoa(args.Offset)}}
	for key, value := range map[string]string{
		"q": args.Query, "projectId": args.Project, "harness": args.Agent, "status": args.Status,
		"from": args.From, "to": args.To, "group": args.Group,
	} {
		if v := strings.TrimSpace(value); v != "" {
			q.Set(key, v)
		}
	}
	var got struct {
		Results []struct {
			SessionID      string    `json:"sessionId"`
			ProjectID      string    `json:"projectId"`
			Harness        string    `json:"harness"`
			Kind           string    `json:"kind"`
			Title          string    `json:"title"`
			Snippet        string    `json:"snippet"`
			CreatedAt      time.Time `json:"createdAt"`
			SessionName    string    `json:"sessionName"`
			ProjectName    string    `json:"projectName"`
			SessionState   string    `json:"sessionState"`
			SessionMatches int       `json:"sessionMatches"`
		} `json:"results"`
		Total    int `json:"total"`
		Coverage struct {
			State string `json:"state"`
		} `json:"coverage"`
	}
	if err := t.get(ctx, "search/sessions?"+q.Encode(), &got); err != nil {
		return failure(err)
	}
	type hit struct {
		Session     string    `json:"session"`
		Project     string    `json:"project"`
		Link        string    `json:"link,omitempty"`
		Name        string    `json:"name,omitempty"`
		ProjectName string    `json:"projectName,omitempty"`
		Agent       string    `json:"agent,omitempty"`
		State       string    `json:"state,omitempty"`
		MatchedIn   string    `json:"matchedIn"`
		Snippet     string    `json:"snippet"`
		MoreMatches int       `json:"moreMatches,omitempty"`
		At          time.Time `json:"at"`
	}
	hits := make([]hit, 0, len(got.Results))
	for _, r := range got.Results {
		name := r.SessionName
		if name == "" {
			name = r.Title
		}
		hits = append(hits, hit{
			Session: r.SessionID, Project: r.ProjectID, Link: sessionLink(r.ProjectID, r.SessionID), Name: name,
			ProjectName: r.ProjectName, Agent: r.Harness, State: r.SessionState, MatchedIn: r.Kind,
			Snippet: clip(r.Snippet, maxSnippetChars), MoreMatches: r.SessionMatches, At: r.CreatedAt,
		})
	}
	return result(map[string]any{"host": host, "results": hits, "total": got.Total, "offset": args.Offset, "index": got.Coverage.State})
}

func (t *toolset) sessionRename(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Session string `json:"session"`
		Name    string `json:"name"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("session", args.Session); err != nil {
		return failure(err)
	}
	if err := required("name", args.Name); err != nil {
		return failure(err)
	}
	var renamed struct {
		DisplayName string `json:"displayName"`
	}
	if err := t.patch(ctx, sessionPath(args.Session), map[string]string{"displayName": strings.TrimSpace(args.Name)}, &renamed); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "session": args.Session, "name": renamed.DisplayName, "result": "renamed"})
}

func (t *toolset) sessionFork(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	id, err := sessionArg(raw)
	if err != nil {
		return failure(err)
	}
	var forked struct {
		SessionID   string `json:"sessionId"`
		DisplayName string `json:"displayName"`
	}
	// A fresh request id, as `ao session fork` sends: each call is a new fork.
	if err := t.post(ctx, sessionPath(id)+"/fork", map[string]string{"clientRequestId": uuid.NewString()}, &forked); err != nil {
		return failure(err)
	}
	out := map[string]any{"host": host, "forkedFrom": id}
	var got sessionResponseDTO
	if err := t.get(ctx, sessionPath(forked.SessionID), &got); err != nil {
		out["session"] = map[string]string{"id": forked.SessionID, "name": forked.DisplayName}
		return result(out)
	}
	out["session"] = viewSession(got.Session)
	return result(out)
}

func (t *toolset) sessionClaimPR(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Session       string `json:"session"`
		PR            string `json:"pr"`
		AllowTakeover bool   `json:"allow_takeover"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("session", args.Session); err != nil {
		return failure(err)
	}
	if err := required("pr", args.PR); err != nil {
		return failure(err)
	}
	var claimed struct {
		PRs           []prDTO  `json:"prs"`
		BranchChanged bool     `json:"branchChanged"`
		TakenOverFrom []string `json:"takenOverFrom"`
	}
	body := map[string]any{"pr": strings.TrimSpace(args.PR), "allowTakeover": args.AllowTakeover}
	if err := t.post(ctx, sessionPath(args.Session)+"/pr/claim", body, &claimed); err != nil {
		return failure(err)
	}
	out := map[string]any{"host": host, "session": args.Session, "prs": claimed.PRs, "branchChanged": claimed.BranchChanged}
	if len(claimed.TakenOverFrom) > 0 {
		out["takenOverFrom"] = claimed.TakenOverFrom
	}
	return result(out)
}

// triggerReviewRequest mirrors what `ao review trigger` sends (cli/review.go).
type triggerReviewRequest struct {
	Harness            string            `json:"harness,omitempty"`
	AgentConfig        map[string]string `json:"agentConfig,omitempty"`
	PRURL              string            `json:"prUrl,omitempty"`
	RejectReviewedHead bool              `json:"rejectReviewedHead,omitempty"`
	Rerun              bool              `json:"rerun,omitempty"`
	EnableAutoInject   bool              `json:"enableAutoInject,omitempty"`
}

func (t *toolset) reviewTrigger(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Session string `json:"session"`
		PR      string `json:"pr"`
		Agent   string `json:"agent"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Rerun   bool   `json:"rerun"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("session", args.Session); err != nil {
		return failure(err)
	}
	req := triggerReviewRequest{
		Harness: strings.TrimSpace(args.Agent), PRURL: strings.TrimSpace(args.PR),
		RejectReviewedHead: !args.Rerun, Rerun: args.Rerun, EnableAutoInject: true,
	}
	if model, effort := strings.TrimSpace(args.Model), strings.TrimSpace(args.Effort); model != "" || effort != "" {
		req.AgentConfig = map[string]string{}
		if model != "" {
			req.AgentConfig["model"] = model
		}
		if effort != "" {
			req.AgentConfig["effort"] = effort
		}
	}
	var triggered struct {
		Created bool `json:"created"`
		Runs    []struct {
			ID        string `json:"id"`
			Harness   string `json:"harness"`
			PRURL     string `json:"prUrl"`
			TargetSHA string `json:"targetSha"`
			Status    string `json:"status"`
		} `json:"runs"`
	}
	if err := t.post(ctx, sessionPath(args.Session)+"/reviews/trigger", req, &triggered); err != nil {
		return failure(err)
	}
	status := "started"
	if !triggered.Created {
		status = "reused"
	}
	return result(map[string]any{
		"host": host, "session": args.Session, "result": status, "runs": triggered.Runs,
		"hint": "the reviewer's comments reach the session; follow with wait_for_event (types=[review_run_updated]) and review_list",
	})
}

func (t *toolset) reviewCancel(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	id, err := sessionArg(raw)
	if err != nil {
		return failure(err)
	}
	if err := t.post(ctx, sessionPath(id)+"/reviews/cancel", nil, nil); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "session": id, "result": "cancelled"})
}

func (t *toolset) agentList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	if err := decodeArgs(raw, &struct{}{}); err != nil {
		return failure(err)
	}
	var readiness struct {
		Agents []struct {
			ID           string `json:"id"`
			Label        string `json:"label"`
			Installation struct {
				State string `json:"state"`
			} `json:"installation"`
			Authentication struct {
				State string `json:"state"`
			} `json:"authentication"`
			EffectiveReadiness string `json:"effectiveReadiness"`
		} `json:"agents"`
	}
	if err := t.get(ctx, "agents/readiness", &readiness); err != nil {
		return failure(err)
	}
	type agentView struct {
		ID        string `json:"id"`
		Name      string `json:"name"`
		Ready     string `json:"ready"`
		Installed string `json:"installed"`
		SignedIn  string `json:"signedIn"`
	}
	out := make([]agentView, 0, len(readiness.Agents))
	for _, a := range readiness.Agents {
		out = append(out, agentView{ID: a.ID, Name: a.Label, Ready: a.EffectiveReadiness, Installed: a.Installation.State, SignedIn: a.Authentication.State})
	}
	return result(map[string]any{"host": host, "agents": out, "hint": "pass an id as agent to worker_spawn, automation_create or review_trigger"})
}

// accountList returns which agent accounts exist and whether they can run.
// Emails and API key hints stay on this machine.
func (t *toolset) accountList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	if err := decodeArgs(raw, &struct{}{}); err != nil {
		return failure(err)
	}
	var accounts struct {
		Accounts []struct {
			ID          string `json:"id"`
			Provider    string `json:"provider"`
			Device      bool   `json:"device"`
			Kind        string `json:"kind"`
			Name        string `json:"name"`
			Plan        string `json:"plan"`
			Default     bool   `json:"default"`
			LoggedIn    bool   `json:"loggedIn"`
			ProblemKind string `json:"problemKind"`
		} `json:"accounts"`
	}
	if err := t.get(ctx, "agents/accounts", &accounts); err != nil {
		return failure(err)
	}
	type accountView struct {
		ID       string `json:"id"`
		Provider string `json:"provider"`
		Name     string `json:"name,omitempty"`
		Kind     string `json:"kind"`
		Plan     string `json:"plan,omitempty"`
		Device   bool   `json:"thisComputersLogin"`
		Default  bool   `json:"default"`
		LoggedIn bool   `json:"loggedIn"`
		Problem  string `json:"problem,omitempty"`
	}
	out := make([]accountView, 0, len(accounts.Accounts))
	for _, a := range accounts.Accounts {
		out = append(out, accountView{ID: a.ID, Provider: a.Provider, Name: a.Name, Kind: a.Kind, Plan: a.Plan, Device: a.Device, Default: a.Default, LoggedIn: a.LoggedIn, Problem: a.ProblemKind})
	}
	return result(map[string]any{"host": host, "accounts": out})
}

func (t *toolset) projectAdd(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Path string `json:"path"`
		Name string `json:"name"`
		ID   string `json:"id"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("path", args.Path); err != nil {
		return failure(err)
	}
	body := map[string]any{"path": strings.TrimSpace(args.Path)}
	if name := strings.TrimSpace(args.Name); name != "" {
		body["name"] = name
	}
	if id := strings.TrimSpace(args.ID); id != "" {
		body["projectId"] = id
	}
	var added struct {
		Project projectDTO `json:"project"`
	}
	if err := t.post(ctx, "projects", body, &added); err != nil {
		return failure(err)
	}
	p := added.Project
	return result(map[string]any{"host": host, "project": map[string]any{
		"id": p.ID, "name": p.Name, "kind": p.Kind, "path": p.Path, "repo": p.Repo, "defaultBranch": p.DefaultBranch,
	}})
}
