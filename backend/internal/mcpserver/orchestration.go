package mcpserver

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

const (
	maxWaitSessions    = 20
	maxWaitSeconds     = 110
	defaultWaitSeconds = 50
	sessionReadBudget  = 20_000
)

var (
	waitPollInterval   = 2 * time.Second
	waitStreamFallback = 10 * time.Second
	quietAfterWork     = 2 * time.Second
	quietNeverWorked   = 8 * time.Second
)

func sessionPath(id, rest string) string { return "sessions/" + url.PathEscape(id) + rest }

func stringArg(args map[string]any, name string) string {
	value, _ := args[name].(string)
	return value
}

func intArg(args map[string]any, name string, fallback int) int {
	if value, ok := args[name].(float64); ok {
		return int(value)
	}
	return fallback
}

func newRequestID() string {
	buffer := make([]byte, 16)
	_, _ = rand.Read(buffer)
	return "mcp-" + hex.EncodeToString(buffer)
}

func callCapabilities(ctx context.Context, s *server, _ map[string]any) (any, error) {
	var agents, accounts map[string]any
	if err := s.daemon.DoJSON(ctx, http.MethodGet, "agents", nil, &agents); err != nil {
		return nil, err
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, "agents/accounts", nil, &accounts); err != nil {
		return nil, err
	}
	return map[string]any{
		"agents": each(agents["installed"], func(agent map[string]any) map[string]any {
			return keep(agent, "id", "label", "authStatus")
		}),
		"accounts": each(accounts["accounts"], func(account map[string]any) map[string]any {
			return keep(account, "id", "provider", "plan", "default", "signedIn")
		}),
	}, nil
}

func callSessionRead(ctx context.Context, s *server, args map[string]any) (any, error) {
	query := url.Values{"limit": {fmt.Sprint(intArg(args, "limit", 5))}, "offset": {fmt.Sprint(intArg(args, "offset", 0))}}
	var history struct {
		Offset int              `json:"offset"`
		Total  int              `json:"total"`
		Turns  []map[string]any `json:"turns"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(stringArg(args, "sessionId"), "/history?"+query.Encode()), nil, &history); err != nil {
		return nil, err
	}
	full := make([]map[string]string, len(history.Turns))
	for i, turn := range history.Turns {
		full[i] = map[string]string{}
		for _, key := range []string{"userRequest", "agentResponse"} {
			if text, ok := turn[key].(string); ok {
				full[i][key] = text
			}
		}
	}
	perText := min(maxTurnTextChars, sessionReadBudget/(2*max(len(history.Turns), 1)))
	if len(history.Turns) == 1 {
		perText = maxToolResultChars
	}
	for ; ; perText /= 2 {
		for i, turn := range history.Turns {
			for key, text := range full[i] {
				turn[key] = clip(text, perText)
			}
		}
		encoded, err := encodeResult(history)
		if err != nil {
			return nil, err
		}
		if len(encoded) <= maxToolResultChars || perText < 64 {
			return history, nil
		}
	}
}

func sessionSettled(session map[string]any) bool {
	if terminated, _ := session["isTerminated"].(bool); terminated {
		return true
	}
	switch session["provisionState"] {
	case "failed":
		return true
	case "provisioning":
		return false
	}
	return session["activity"] != "active" && session["statusReadiness"] != "checking"
}

func (s *server) chatTurnInFlight(ctx context.Context, id string) (bool, error) {
	var conversation struct {
		Turns []struct {
			State string `json:"state"`
		} `json:"turns"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(id, "/conversation?limit=1"), nil, &conversation); err != nil {
		return false, err
	}
	for _, turn := range conversation.Turns {
		if turn.State == "queued" || turn.State == "running" {
			return true, nil
		}
	}
	return false, nil
}

func notFound(err error) bool {
	var status daemonStatusError
	return errors.As(err, &status) && status.status == http.StatusNotFound
}

func waitSessionIDs(caller string, args map[string]any) ([]string, error) {
	raw, _ := args["sessionIds"].([]any)
	ids := make([]string, 0, len(raw))
	for _, value := range raw {
		id, ok := value.(string)
		if id = strings.TrimSpace(id); !ok || id == "" {
			return nil, errors.New("sessionIds must contain only non-empty session ids")
		}
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 || len(ids) > maxWaitSessions {
		return nil, errors.Errorf("sessionIds must list 1 to %d sessions", maxWaitSessions)
	}
	if caller != "" && slices.Contains(ids, caller) {
		return nil, errors.Errorf("sessionIds lists this session (%s), which works for as long as this call runs; list only other sessions", caller)
	}
	return ids, nil
}

func callSessionWait(ctx context.Context, s *server, args map[string]any) (any, error) {
	ids, err := waitSessionIDs(s.cfg.callerSession(), args)
	if err != nil {
		return nil, err
	}
	timeout := min(max(intArg(args, "timeoutSec", defaultWaitSeconds), 1), maxWaitSeconds)
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeout)*time.Second)
	defer cancel()
	if stringArg(args, "until") == "done" {
		return waitTasksDone(ctx, s, ids)
	}

	recheck := waitPollInterval
	wake := cdc.OpenSessionWakes(ctx, ids, func(ctx context.Context) (io.ReadCloser, error) {
		return s.daemon.Stream(ctx, "events?after=latest")
	})
	if wake != nil {
		recheck = waitStreamFallback
	}
	quietSince, worked := map[string]time.Time{}, map[string]bool{}
	var lastRound []map[string]any
	for {
		round := make([]map[string]any, 0, len(ids))
		done, next := true, recheck
		for _, id := range ids {
			var response struct {
				Session map[string]any `json:"session"`
			}
			if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(id, ""), nil, &response); err != nil {
				if ctx.Err() != nil {
					break
				}
				round = append(round, map[string]any{"id": id, "error": err.Error()})
				if !notFound(err) {
					delete(quietSince, id)
					done, next = false, min(next, waitPollInterval)
				}
				continue
			}
			summary := sessionSummary(response.Session)
			round = append(round, summary)
			busy, exact := !sessionSettled(summary), false
			activity := summary["activity"]
			if activity == "active" {
				worked[id] = true
			}
			switch {
			case busy:
			case activity == "waiting_input" || activity == "blocked" || activity == "exited" || summary["provisionState"] == "failed":
				exact = true
			case summary["mode"] == "chat" && summary["isTerminated"] != true:
				inFlight, err := s.chatTurnInFlight(ctx, id)
				switch {
				case err == nil:
					busy, exact = inFlight, true
				case !notFound(err):
					busy = true
				}
				if inFlight {
					worked[id] = true
				}
			}
			if busy {
				if activity != "active" && summary["provisionState"] != "provisioning" {
					next = min(next, waitPollInterval)
				}
				delete(quietSince, id)
				done = false
				continue
			}
			now := time.Now()
			if quietSince[id].IsZero() {
				quietSince[id] = now
			}
			needed := quietNeverWorked
			if exact || worked[id] || summary["isTerminated"] == true || summary["provisionState"] == "failed" {
				needed = quietAfterWork
			}
			if left := quietSince[id].Add(needed).Sub(now); left > 0 {
				done, next = false, min(next, left)
			}
		}
		if len(round) == len(ids) {
			lastRound = round
		}
		if ctx.Err() != nil {
			if lastRound == nil {
				lastRound = round
			}
			return map[string]any{"timedOut": true, "sessions": lastRound}, nil
		}
		if done {
			return map[string]any{"timedOut": false, "sessions": lastRound}, nil
		}
		select {
		case <-ctx.Done():
			return map[string]any{"timedOut": true, "sessions": lastRound}, nil
		case _, open := <-wake:
			if !open {
				wake, recheck = nil, waitPollInterval
			}
		case <-time.After(next):
		}
	}
}

type taskStatusReply struct {
	Status     string   `json:"status"`
	TaskID     string   `json:"taskId"`
	SessionIDs []string `json:"sessionIds"`
	Reason     string   `json:"reason"`
	Fix        string   `json:"fix"`
	Reply      string   `json:"reply"`
}

func waitTasksDone(ctx context.Context, s *server, ids []string) (any, error) {
	open := func(ctx context.Context) (io.ReadCloser, error) { return s.daemon.Stream(ctx, "events?after=latest") }
	var (
		wake        <-chan struct{}
		watched     []string
		streamDown  bool
		stopStream  = func() {}
		last        []map[string]any
		replyBudget = min(maxTurnTextChars, sessionReadBudget/len(ids))
	)
	streams, stopStreams := context.WithCancel(ctx)
	defer stopStreams()
	for {
		round := make([]map[string]any, 0, len(ids))
		settled, watch := true, slices.Clone(ids)
		for _, id := range ids {
			var st taskStatusReply
			err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(id, "/task"), nil, &st)
			if ctx.Err() != nil {
				break
			}
			if err != nil {
				var status daemonStatusError
				answered := errors.As(err, &status)
				if answered && status.status == http.StatusNotFound && strings.Contains(status.text, "has no handler") {
					err = errors.New(`the Orchestrator on this machine is too old for until "done"; update it, or call session_wait without until`)
				}
				round = append(round, map[string]any{"id": id, "error": err.Error()})
				if !answered || status.status >= 500 && status.status != http.StatusNotImplemented {
					settled = false
				}
				continue
			}
			round = append(round, map[string]any{
				"id": id, "taskStatus": st.Status, "taskId": st.TaskID, "sessionIds": st.SessionIDs,
				"reason": st.Reason, "fix": st.Fix, "reply": st.Reply,
			})
			if st.Status != "done" && st.Status != "failed" && st.Status != "needs_input" {
				settled = false
			}
			for _, w := range st.SessionIDs {
				if !slices.Contains(watch, w) {
					watch = append(watch, w)
				}
			}
		}
		if len(round) == len(ids) {
			last = round
		}
		if ctx.Err() != nil {
			if last == nil {
				last = round
			}
			return fitTaskReplies(true, last, replyBudget), nil
		}
		if settled {
			return fitTaskReplies(false, last, replyBudget), nil
		}
		if !streamDown && (wake == nil || slices.ContainsFunc(watch, func(id string) bool { return !slices.Contains(watched, id) })) {
			stopStream()
			streamCtx, stop := context.WithCancel(streams)
			stopStream = stop
			wake, watched = cdc.OpenSessionWakes(streamCtx, watch, open), watch
			streamDown = wake == nil
		}
		recheck := waitPollInterval
		if wake != nil {
			recheck = waitStreamFallback
		}
		select {
		case <-ctx.Done():
			return fitTaskReplies(true, last, replyBudget), nil
		case _, ok := <-wake:
			if !ok {
				wake, streamDown = nil, true
			}
		case <-time.After(recheck):
		}
	}
}

func fitTaskReplies(timedOut bool, sessions []map[string]any, budget int) map[string]any {
	out := map[string]any{"timedOut": timedOut, "sessions": sessions}
	full := make([]string, len(sessions))
	for i, session := range sessions {
		full[i], _ = session["reply"].(string)
	}
	for ; ; budget /= 2 {
		for i, session := range sessions {
			if full[i] != "" {
				session["reply"] = clip(full[i], budget)
			}
		}
		if encoded, err := encodeResult(out); err != nil || len(encoded) <= maxToolResultChars || budget < 64 {
			return out
		}
	}
}

func callPendingList(ctx context.Context, s *server, args map[string]any) (any, error) {
	var conversation struct {
		Activities []map[string]any `json:"activities"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(stringArg(args, "sessionId"), "/conversation"), nil, &conversation); err != nil {
		return nil, err
	}
	pending := []any{}
	for _, activity := range conversation.Activities {
		kind := activity["activityKind"]
		if activity["status"] == "pending" && (kind == "approval" || kind == "user_input") {
			pending = append(pending, keep(activity, "requestId", "activityKind", "summary", "detail", "createdAt"))
		}
	}
	return map[string]any{"pending": pending}, nil
}

func callPendingRespond(ctx context.Context, s *server, args map[string]any) (any, error) {
	base := sessionPath(stringArg(args, "sessionId"), "/conversation/")
	request := url.PathEscape(stringArg(args, "requestId"))
	var out json.RawMessage
	if decision := stringArg(args, "decisionId"); decision != "" {
		err := s.daemon.DoJSON(ctx, http.MethodPost, base+"approvals/"+request+"/resolve", map[string]any{"decisionId": decision}, &out)
		return map[string]any{"ok": err == nil}, err
	}
	action := stringArg(args, "action")
	if action == "" {
		return nil, errors.New("give decisionId for an approval, or action for a question")
	}
	body := map[string]any{"action": action}
	if content, ok := args["content"]; ok && content != nil {
		body["content"] = content
	}
	err := s.daemon.DoJSON(ctx, http.MethodPost, base+"inputs/"+request+"/resolve", body, &out)
	return map[string]any{"ok": err == nil}, err
}

func resolveProjectID(ctx context.Context, s *server, args map[string]any) (string, error) {
	if id := strings.TrimSpace(stringArg(args, "projectId")); id != "" {
		return id, nil
	}
	caller := s.cfg.callerSession()
	if caller == "" {
		return "", errors.New("projectId is required outside an Orchestrator session")
	}
	var own struct {
		Session struct {
			ProjectID string `json:"projectId"`
		} `json:"session"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(caller, ""), nil, &own); err != nil {
		return "", errors.Errorf("could not resolve this session's project; pass projectId: %w", err)
	}
	if own.Session.ProjectID == "" {
		return "", errors.New("this session has no project; pass projectId")
	}
	return own.Session.ProjectID, nil
}

func projectInstructionsPayload(projectID string, cfg map[string]any) map[string]any {
	worker, _ := cfg["agentRules"].(string)
	orchestrator, _ := cfg["orchestratorRules"].(string)
	return map[string]any{
		"projectId":                projectID,
		"workerInstructions":       worker,
		"orchestratorInstructions": orchestrator,
	}
}

func fetchProjectConfig(ctx context.Context, s *server, projectID string) (map[string]any, error) {
	var resp struct {
		Status  string `json:"status"`
		Project struct {
			Config       map[string]any `json:"config"`
			ResolveError string         `json:"resolveError"`
		} `json:"project"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, "projects/"+url.PathEscape(projectID), nil, &resp); err != nil {
		return nil, err
	}
	if resp.Status != "ok" {
		if msg := strings.TrimSpace(resp.Project.ResolveError); msg != "" {
			return nil, errors.Errorf("project %q is %s: %s", projectID, resp.Status, msg)
		}
		return nil, errors.Errorf("project %q is %s; cannot read its instructions", projectID, resp.Status)
	}
	return resp.Project.Config, nil
}

func callProjectInstructionsGet(ctx context.Context, s *server, args map[string]any) (any, error) {
	projectID, err := resolveProjectID(ctx, s, args)
	if err != nil {
		return nil, err
	}
	cfg, err := fetchProjectConfig(ctx, s, projectID)
	if err != nil {
		return nil, err
	}
	return projectInstructionsPayload(projectID, cfg), nil
}

func callProjectInstructionsUpdate(ctx context.Context, s *server, args map[string]any) (any, error) {
	workerText, hasWorker := args["workerInstructions"].(string)
	orchText, hasOrch := args["orchestratorInstructions"].(string)
	if !hasWorker && !hasOrch {
		return nil, errors.New("provide workerInstructions and/or orchestratorInstructions")
	}
	projectID, err := resolveProjectID(ctx, s, args)
	if err != nil {
		return nil, err
	}
	body := map[string]any{}
	if hasWorker {
		body["agentRules"] = workerText
	}
	if hasOrch {
		body["orchestratorRules"] = orchText
	}
	var updated struct {
		Project struct {
			Config map[string]any `json:"config"`
		} `json:"project"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodPatch, "projects/"+url.PathEscape(projectID)+"/instructions", body, &updated); err != nil {
		return nil, err
	}
	return projectInstructionsPayload(projectID, updated.Project.Config), nil
}

func callSubagentStart(ctx context.Context, s *server, args map[string]any) (any, error) {
	caller, parent := s.cfg.callerSession(), stringArg(args, "sessionId")
	body := map[string]any{"senderSessionId": caller, "kind": string(domain.KindSubagent)}
	switch {
	case caller != "" && parent != "" && parent != caller:
		return nil, errors.New("inside a session a subagent works for that session: leave sessionId out")
	case caller != "":
		parent = caller
	case parent == "":
		return nil, errors.New("sessionId is required outside a session: a subagent works for one. Use session_list, or start one with session_spawn")
	default:
		var target struct {
			Session struct {
				ProjectID string `json:"projectId"`
			} `json:"session"`
		}
		if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(parent, ""), nil, &target); err != nil {
			return nil, err
		}
		// A token limited to projects has to name the one it reaches.
		body["projectId"] = target.Session.ProjectID
	}
	body["parentSessionId"] = parent
	for name, field := range map[string]string{
		"task": "prompt", "agent": "harness", "model": "model", "effort": "effort", "isolation": "isolation", "requestId": "clientRequestId",
	} {
		if value := stringArg(args, name); value != "" {
			body[field] = value
		}
	}
	if title := stringArg(args, "title"); title != "" {
		body["displayName"], body["displayNameExplicit"] = title, true
	}
	session, err := s.startSession(ctx, body)
	if err != nil {
		return nil, err
	}
	out := keep(session, "id", "harness", "model", "modelPending", "effort")
	out["title"], out["status"] = session["displayName"], "starting"
	out["next"] = "You will be woken with its result. Do not wait or poll. Finish other work and end your turn."
	if caller == "" {
		out["next"] = "Call session_wait with its id, then session_read with limit 1, for its result."
	}
	return out, nil
}

func callSessionSpawn(ctx context.Context, s *server, args map[string]any) (any, error) {
	caller := s.cfg.callerSession()
	body := map[string]any{"parentSessionId": caller, "senderSessionId": caller, "async": true}
	for _, name := range []string{"prompt", "projectId", "kind", "harness", "model", "effort", "mode", "branch", "baseBranch", "folder"} {
		if value := stringArg(args, name); value != "" {
			body[name] = value
		}
	}
	if name := stringArg(args, "displayName"); name != "" {
		body["displayName"], body["displayNameExplicit"] = name, true
	}
	if args["browserTemporary"] == true {
		body["browserTemporary"] = true
	}
	if id := stringArg(args, "requestId"); id != "" {
		body["clientRequestId"] = id
	}
	if body["projectId"] == nil {
		projectID, err := resolveProjectID(ctx, s, args)
		if err != nil {
			return nil, err
		}
		body["projectId"] = projectID
	}
	session, err := s.startSession(ctx, body)
	if err != nil {
		return nil, err
	}
	return sessionSummary(session), nil
}

func (s *server) startSession(ctx context.Context, body map[string]any) (map[string]any, error) {
	var response struct {
		Session map[string]any `json:"session"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodPost, "sessions", body, &response); err != nil {
		return nil, err
	}
	return response.Session, checkSessionStart(response.Session, "")
}

func checkSessionStart(session map[string]any, expected string) error {
	id := strings.TrimSpace(stringArg(session, "id"))
	switch {
	case expected != "" && id != expected:
		return errors.Errorf("could not confirm start of session %s. Check session_get before retrying", expected)
	case id == "":
		return errors.New("the daemon returned no session id. Check session_list before retrying")
	case session["isTerminated"] == true:
		return errors.Errorf("session %s was archived before it started", id)
	case session["provisionState"] == "failed":
		reason := strings.TrimSpace(stringArg(session, "provisionError"))
		if reason == "" {
			reason = "unknown error"
		}
		return errors.Errorf("session %s failed to start: %s", id, reason)
	}
	return nil
}

func callSessionSwitch(ctx context.Context, s *server, args map[string]any) (any, error) {
	id := stringArg(args, "sessionId")
	body := keep(args, "model", "effort")
	body["targetHarness"] = stringArg(args, "harness")
	var response map[string]any
	if err := s.daemon.DoJSON(ctx, http.MethodPost, sessionPath(id, "/provider-switch"), body, &response); err != nil {
		return nil, err
	}
	if response["status"] != "ok" || response["switchPending"] == true {
		return nil, errors.Errorf("switch of session %s was not confirmed. Check session_get before retrying", id)
	}
	return keep(response, "status", "warnings", "settingsUpdated", "stoppedTurn"), nil
}

func callSessionReload(ctx context.Context, s *server, args map[string]any) (any, error) {
	if id := stringArg(args, "sessionId"); id != "" && id != s.cfg.callerSession() {
		if err := s.requireFullAccess(ctx); err != nil {
			return nil, err
		}
	}
	return routeTool{method: http.MethodPost, path: "sessions/{sessionId}/reload"}.call(ctx, s, args)
}

func callSessionRestore(ctx context.Context, s *server, args map[string]any) (any, error) {
	id := stringArg(args, "sessionId")
	var current struct {
		Session struct {
			IsTerminated   bool   `json:"isTerminated"`
			ProvisionState string `json:"provisionState"`
			Activity       struct {
				State string `json:"state"`
			} `json:"activity"`
		} `json:"session"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(id, ""), nil, &current); err != nil {
		return nil, err
	}
	sess := current.Session
	route, mode := "/restore", "restoreMode"
	if !sess.IsTerminated && (sess.Activity.State == "exited" || sess.ProvisionState == "failed") {
		route, mode = "/resume-agent", "resumeMode"
	}
	var res map[string]any
	if err := s.daemon.DoJSON(ctx, http.MethodPost, sessionPath(id, route), map[string]any{}, &res); err != nil {
		return nil, err
	}
	if res["ok"] != true || res["sessionId"] != id {
		return nil, errors.Errorf("could not confirm restore of session %s. Check session_get before retrying", id)
	}
	session, _ := res["session"].(map[string]any)
	if err := checkSessionStart(session, id); err != nil {
		return nil, err
	}
	if session["provisionState"] == "provisioning" {
		settled, err := s.awaitSessionStart(ctx, id)
		if err != nil {
			return nil, err
		}
		session = settled
	}
	out := keep(res, "ok", "sessionId")
	if value, ok := res[mode]; ok {
		out["restoreMode"] = value
	}
	out["session"] = sessionSummary(session)
	return out, nil
}

func (s *server) awaitSessionStart(ctx context.Context, id string) (map[string]any, error) {
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(waitPollInterval):
		}
		var current struct {
			Session map[string]any `json:"session"`
		}
		if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(id, ""), nil, &current); err != nil {
			return nil, errors.Errorf("session %s: wait for start: %w", id, err)
		}
		if err := checkSessionStart(current.Session, id); err != nil {
			return nil, err
		}
		if current.Session["provisionState"] != "provisioning" {
			return current.Session, nil
		}
	}
}

func callSessionFork(ctx context.Context, s *server, args map[string]any) (any, error) {
	id := stringArg(args, "requestId")
	if id == "" {
		id = newRequestID()
	}
	var out json.RawMessage
	err := s.daemon.DoJSON(ctx, http.MethodPost, sessionPath(stringArg(args, "sessionId"), "/fork"), map[string]any{"clientRequestId": id}, &out)
	return out, err
}

func callReport(ctx context.Context, s *server, args map[string]any) (any, error) {
	caller := s.cfg.callerSession()
	if caller == "" {
		return nil, errors.New("report must run inside an Orchestrator session (AO_SESSION_ID is not set)")
	}
	body := map[string]any{"sessionId": caller, "state": stringArg(args, "state")}
	for _, name := range []string{"note", "message", "waitingFor", "followUpId"} {
		if value := stringArg(args, name); value != "" {
			body[name] = value
		}
	}
	var out json.RawMessage
	err := s.daemon.DoJSON(ctx, http.MethodPost, "reports", body, &out)
	if err != nil || body["state"] != string(domain.ReportDone) {
		return out, err
	}
	reminder := s.unregisteredArtifactsReminder(ctx, caller)
	if reminder == "" {
		return out, nil
	}
	var report struct {
		ID       string `json:"id"`
		Reminder string `json:"reminder"`
	}
	if err := json.Unmarshal(out, &report); err != nil {
		return nil, err
	}
	report.Reminder = reminder
	return report, nil
}

// unregisteredArtifactsReminder is best effort: the report is already recorded.
func (s *server) unregisteredArtifactsReminder(ctx context.Context, sessionID string) string {
	var res struct {
		Session struct {
			ArtifactFiles []domain.SessionArtifactFile `json:"artifactFiles"`
		} `json:"session"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, "sessions/"+url.PathEscape(sessionID), nil, &res); err != nil {
		return ""
	}
	return sessionartifacts.UnregisteredReminder(res.Session.ArtifactFiles)
}
