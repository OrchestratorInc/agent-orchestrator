package agenttools

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// toolset holds the dependencies every tool closes over.
type toolset struct {
	deps Deps
	// asks holds one single-slot channel per orchestrator session, so asks
	// to the same orchestrator run one at a time and each gets its own reply.
	asks sync.Map
}

func (t *toolset) get(ctx context.Context, path string, out any) error {
	return t.deps.API.Do(ctx, http.MethodGet, path, nil, out)
}

func (t *toolset) post(ctx context.Context, path string, body, out any) error {
	if body == nil {
		body = struct{}{}
	}
	return t.deps.API.Do(ctx, http.MethodPost, path, body, out)
}

func sessionPath(id string) string { return "sessions/" + url.PathEscape(id) }

func required(name, value string) error {
	if strings.TrimSpace(value) == "" {
		return errors.New(name + " is required")
	}
	return nil
}

func (t *toolset) status(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	if err := decodeArgs(raw, &struct{}{}); err != nil {
		return failure(err)
	}
	caller, _ := mcpauth.CallerFrom(ctx)
	return result(map[string]any{
		"host":    host,
		"daemon":  "running",
		"version": t.deps.Version,
		"app":     caller.App,
		"access":  caller.Scope,
		"events":  t.deps.Changes != nil && t.deps.Live != nil,
	})
}

func (t *toolset) projectList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	if err := decodeArgs(raw, &struct{}{}); err != nil {
		return failure(err)
	}
	var projects struct {
		Projects []projectSummaryDTO `json:"projects"`
	}
	if err := t.get(ctx, "projects", &projects); err != nil {
		return failure(err)
	}
	var orchestrators, workers sessionListDTO
	if err := t.get(ctx, "orchestrators", &orchestrators); err != nil {
		return failure(err)
	}
	if err := t.get(ctx, "sessions?active=true&kind=worker", &workers); err != nil {
		return failure(err)
	}
	orchestratorOf := map[string]sessionDTO{}
	for _, o := range orchestrators.Sessions {
		if !o.IsTerminated {
			orchestratorOf[o.ProjectID] = o
		}
	}
	liveWorkers := map[string]int{}
	for _, w := range workers.Sessions {
		liveWorkers[w.ProjectID]++
	}
	type projectView struct {
		ID           string `json:"id"`
		Name         string `json:"name"`
		Kind         string `json:"kind"`
		Path         string `json:"path"`
		Orchestrator string `json:"orchestrator,omitempty"`
		Link         string `json:"orchestratorLink,omitempty"`
		LiveWorkers  int    `json:"liveWorkers"`
		Problem      string `json:"problem,omitempty"`
	}
	out := make([]projectView, 0, len(projects.Projects))
	for _, p := range projects.Projects {
		view := projectView{ID: p.ID, Name: p.Name, Kind: p.Kind, Path: p.Path, Orchestrator: orchestratorOf[p.ID].ID, Link: sessionLink(p.ID, orchestratorOf[p.ID].ID), LiveWorkers: liveWorkers[p.ID], Problem: p.ResolveError}
		if p.FolderMissing {
			view.Problem = "the project folder is missing"
		}
		out = append(out, view)
	}
	return result(map[string]any{"host": host, "projects": out})
}

func (t *toolset) projectGet(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("project", args.Project); err != nil {
		return failure(err)
	}
	var got struct {
		Status  string     `json:"status"`
		Project projectDTO `json:"project"`
	}
	if err := t.get(ctx, "projects/"+url.PathEscape(args.Project), &got); err != nil {
		return failure(err)
	}
	q := url.Values{"project": {got.Project.ID}, "active": {"true"}}
	var orchestrators, workers sessionListDTO
	if err := t.get(ctx, "orchestrators", &orchestrators); err != nil {
		return failure(err)
	}
	q.Set("kind", "worker")
	if err := t.get(ctx, "sessions?"+q.Encode(), &workers); err != nil {
		return failure(err)
	}
	var orchestrator *sessionView
	for _, o := range orchestrators.Sessions {
		if o.ProjectID == got.Project.ID && !o.IsTerminated {
			v := viewSession(o)
			orchestrator = &v
			break
		}
	}
	project := map[string]any{
		"id": got.Project.ID, "name": got.Project.Name, "kind": got.Project.Kind, "path": got.Project.Path,
		"repo": got.Project.Repo, "defaultBranch": got.Project.DefaultBranch, "folderMissing": got.Project.FolderMissing,
	}
	if cfg := got.Project.Config; cfg != nil {
		project["workerAgent"] = cfg.Worker.Agent
		project["orchestratorAgent"] = cfg.Orchestrator.Agent
	}
	return result(map[string]any{
		"host": host, "status": got.Status, "project": project,
		"orchestrator": orchestrator, "liveWorkers": viewSessions(workers.Sessions),
	})
}

func (t *toolset) sessionList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project     string `json:"project"`
		Kind        string `json:"kind"`
		IncludeDone bool   `json:"include_done"`
		Limit       int    `json:"limit"`
		Cursor      string `json:"cursor"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if args.Kind != "" && args.Kind != string(domain.KindWorker) && args.Kind != string(domain.KindOrchestrator) {
		return mcprpc.ErrorResult("kind must be worker or orchestrator")
	}
	if args.Limit <= 0 || args.Limit > 100 {
		args.Limit = 50
	}
	q := url.Values{"limit": {strconv.Itoa(args.Limit)}}
	if args.Project != "" {
		q.Set("project", args.Project)
	}
	if args.Kind != "" {
		q.Set("kind", args.Kind)
	}
	if !args.IncludeDone {
		q.Set("active", "true")
	}
	if args.Cursor != "" {
		q.Set("cursor", args.Cursor)
	}
	var list sessionListDTO
	if err := t.get(ctx, "sessions?"+q.Encode(), &list); err != nil {
		return failure(err)
	}
	out := map[string]any{"host": host, "sessions": viewSessions(list.Sessions)}
	if list.NextCursor != "" {
		out["nextCursor"] = list.NextCursor
	}
	return result(out)
}

func (t *toolset) sessionGet(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	id, err := sessionArg(raw)
	if err != nil {
		return failure(err)
	}
	var got sessionResponseDTO
	if err := t.get(ctx, sessionPath(id), &got); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "session": viewSession(got.Session)})
}

func sessionArg(raw json.RawMessage) (string, error) {
	var args struct {
		Session string `json:"session"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return "", err
	}
	return args.Session, required("session", args.Session)
}

// maxTurnChars bounds each side of a history turn in a result.
const maxTurnChars = 4000

func (t *toolset) sessionHistory(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Session string `json:"session"`
		Limit   int    `json:"limit"`
		Offset  int    `json:"offset"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("session", args.Session); err != nil {
		return failure(err)
	}
	if args.Limit <= 0 || args.Limit > 50 {
		args.Limit = 10
	}
	if args.Offset < 0 {
		return mcprpc.ErrorResult("offset must be 0 or more")
	}
	history, err := t.history(ctx, args.Session, args.Limit, args.Offset)
	if err != nil {
		return failure(err)
	}
	type turn struct {
		At            time.Time `json:"at"`
		UserRequest   string    `json:"userRequest"`
		AgentResponse string    `json:"agentResponse"`
	}
	turns := make([]turn, 0, len(history.Turns))
	for _, tt := range history.Turns {
		turns = append(turns, turn{At: tt.At, UserRequest: clip(tt.UserRequest, maxTurnChars), AgentResponse: clip(tt.AgentResponse, maxTurnChars)})
	}
	return result(map[string]any{"host": host, "session": args.Session, "order": "newest first", "turns": turns, "total": history.Total, "offset": history.Offset})
}

func (t *toolset) history(ctx context.Context, session string, limit, offset int) (historyDTO, error) {
	var h historyDTO
	q := url.Values{"limit": {strconv.Itoa(limit)}, "offset": {strconv.Itoa(offset)}}
	err := t.get(ctx, sessionPath(session)+"/history?"+q.Encode(), &h)
	return h, err
}

func (t *toolset) reviewList(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	id, err := sessionArg(raw)
	if err != nil {
		return failure(err)
	}
	var reviews json.RawMessage
	if err := t.get(ctx, sessionPath(id)+"/reviews", &reviews); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "session": id, "reviews": reviews})
}
