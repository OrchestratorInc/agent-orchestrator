package agenttools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// The request bodies mirror what the `ao` CLI sends (cli/spawn.go,
// cli/send.go) so both front doors make the same daemon request.

type spawnRequest struct {
	ProjectID           string `json:"projectId"`
	Kind                string `json:"kind"`
	Harness             string `json:"harness,omitempty"`
	Branch              string `json:"branch,omitempty"`
	BaseBranch          string `json:"baseBranch,omitempty"`
	Prompt              string `json:"prompt"`
	Model               string `json:"model,omitempty"`
	Effort              string `json:"effort,omitempty"`
	DisplayName         string `json:"displayName"`
	DisplayNameExplicit bool   `json:"displayNameExplicit,omitempty"`
	// Async returns as soon as the session exists; Setup continues in the
	// background, as for `ao spawn`.
	Async bool `json:"async"`
}

type sendRequest struct {
	Message      string `json:"message"`
	UserAuthored bool   `json:"userAuthored"`
}

type orchestratorResponse struct {
	Orchestrator struct {
		ID          string `json:"id"`
		ProjectID   string `json:"projectId"`
		ProjectName string `json:"projectName"`
	} `json:"orchestrator"`
}

// transitionRetries and transitionBackoff mirror `ao send`, which retries
// while a chat session switches interface. The backoff is a var so tests
// need not wait it out.
const transitionRetries = 5

var transitionBackoff = time.Second

func (t *toolset) orchestratorEnsure(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("project", args.Project); err != nil {
		return failure(err)
	}
	session, err := t.ensureOrchestrator(ctx, args.Project)
	if err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "orchestrator": viewSession(session)})
}

// ensureOrchestrator starts the project's orchestrator if it has none, and
// returns its current state.
func (t *toolset) ensureOrchestrator(ctx context.Context, project string) (sessionDTO, error) {
	var created orchestratorResponse
	if err := t.post(ctx, "orchestrators", map[string]string{"projectId": project}, &created); err != nil {
		return sessionDTO{}, err
	}
	var got sessionResponseDTO
	if err := t.get(ctx, sessionPath(created.Orchestrator.ID), &got); err != nil {
		return sessionDTO{}, err
	}
	return got.Session, nil
}

func (t *toolset) send(ctx context.Context, session, message string) error {
	var err error
	for attempt := 0; attempt < transitionRetries; attempt++ {
		err = t.post(ctx, sessionPath(session)+"/send", sendRequest{Message: message, UserAuthored: true}, nil)
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Code != "CHAT_INTERFACE_TRANSITION" {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(transitionBackoff):
		}
	}
	return err
}

func (t *toolset) orchestratorAsk(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
		Message string `json:"message"`
		WaitS   *int   `json:"wait_s"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("project", args.Project); err != nil {
		return failure(err)
	}
	if err := required("message", args.Message); err != nil {
		return failure(err)
	}
	wait := 45 * time.Second
	if args.WaitS != nil {
		if *args.WaitS < 0 || *args.WaitS > int(maxWait/time.Second) {
			return mcprpc.ErrorResult("wait_s must be between 0 and 50")
		}
		wait = time.Duration(*args.WaitS) * time.Second
	}
	orchestrator, err := t.ensureOrchestrator(ctx, args.Project)
	if err != nil {
		return failure(err)
	}
	started := time.Now()
	unlock, err := t.lockAsk(ctx, orchestrator.ID, wait)
	if err != nil {
		return failure(err)
	}
	defer unlock()
	wait = max(0, wait-time.Since(started))
	before, err := t.history(ctx, orchestrator.ID, 1, 0)
	if err != nil {
		return failure(err)
	}
	cursor, cursorErr := t.latestSeq(ctx)
	if err := t.send(ctx, orchestrator.ID, args.Message); err != nil {
		return failure(err)
	}
	out := map[string]any{"host": host, "delivered": true, "orchestrator": orchestrator.ID, "orchestratorLink": sessionLink(args.Project, orchestrator.ID)}
	if wait == 0 || cursorErr != nil {
		out["status"] = "sent"
		return result(out)
	}
	reply, next, err := t.awaitReply(ctx, orchestrator.ID, before.Total, cursor, wait)
	if err != nil {
		return failure(err)
	}
	out["cursor"] = next
	if reply == "" {
		out["status"] = "still_working"
		out["hint"] = "call wait_for_event with this cursor and sessions=[orchestrator], then session_history"
		return result(out)
	}
	out["status"] = "replied"
	out["reply"] = clip(reply, maxTurnChars*2)
	return result(out)
}

// errAskBusy reports an orchestrator still answering another ask.
var errAskBusy = errors.New("another orchestrator_ask to this orchestrator is still waiting for its reply; try again shortly, or use session_send and wait_for_event")

// lockAsk waits up to wait for the orchestrator's ask slot. Asks are
// serialized because a reply is matched by turn order: two asks in flight
// could each read the other's answer.
func (t *toolset) lockAsk(ctx context.Context, orchestrator string, wait time.Duration) (func(), error) {
	v, _ := t.asks.LoadOrStore(orchestrator, make(chan struct{}, 1))
	slot, ok := v.(chan struct{})
	if !ok {
		return nil, errors.New("orchestrator ask slot has the wrong type")
	}
	unlock := func() { <-slot }
	select {
	case slot <- struct{}{}:
		return unlock, nil
	default:
	}
	if wait <= 0 {
		return nil, errAskBusy
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case slot <- struct{}{}:
		return unlock, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, errAskBusy
	}
}

// awaitReply waits for the orchestrator to finish a turn newer than the
// turnsBefore it had when the message was sent, and returns its answer.
func (t *toolset) awaitReply(ctx context.Context, session string, turnsBefore int, cursor int64, wait time.Duration) (string, int64, error) {
	deadline := time.Now().Add(wait)
	filter := eventFilter{sessions: []string{session}}
	for {
		var got sessionResponseDTO
		if err := t.get(ctx, sessionPath(session), &got); err != nil {
			return "", cursor, err
		}
		if got.Session.Activity.State != string(domain.ActivityActive) {
			h, err := t.history(ctx, session, 1, 0)
			if err != nil {
				return "", cursor, err
			}
			if h.Total > turnsBefore && len(h.Turns) > 0 && strings.TrimSpace(h.Turns[0].AgentResponse) != "" {
				return h.Turns[0].AgentResponse, cursor, nil
			}
		}
		left := time.Until(deadline)
		if left <= 0 {
			return "", cursor, nil
		}
		_, next, err := t.waitEvents(ctx, cursor, filter, left)
		if err != nil {
			return "", cursor, err
		}
		cursor = next
	}
}

func (t *toolset) workerSpawn(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Project string `json:"project"`
		Task    string `json:"task"`
		Agent   string `json:"agent"`
		Model   string `json:"model"`
		Effort  string `json:"effort"`
		Name    string `json:"name"`
		Branch  string `json:"branch"`
		Base    string `json:"base"`
		ClaimPR string `json:"claim_pr"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("project", args.Project); err != nil {
		return failure(err)
	}
	if err := required("task", args.Task); err != nil {
		return failure(err)
	}
	name := strings.TrimSpace(args.Name)
	req := spawnRequest{
		ProjectID: args.Project, Kind: string(domain.KindWorker), Harness: strings.TrimSpace(args.Agent),
		Branch: args.Branch, BaseBranch: strings.TrimSpace(args.Base), Prompt: args.Task,
		Model: strings.TrimSpace(args.Model), Effort: strings.TrimSpace(args.Effort),
		DisplayName: name, DisplayNameExplicit: name != "", Async: true,
	}
	var spawned sessionResponseDTO
	if err := t.post(ctx, "sessions", req, &spawned); err != nil {
		return failure(err)
	}
	out := map[string]any{"host": host, "session": viewSession(spawned.Session)}
	if claim := strings.TrimSpace(args.ClaimPR); claim != "" {
		allowTakeover := true
		err := t.post(ctx, sessionPath(spawned.Session.ID)+"/pr/claim", map[string]any{"pr": claim, "allowTakeover": allowTakeover}, nil)
		if err != nil {
			out["claimError"] = failure(err).Content[0].Text
		} else {
			out["claimedPR"] = claim
		}
	}
	return result(out)
}

func (t *toolset) sessionSend(ctx context.Context, raw json.RawMessage) mcprpc.Result {
	var args struct {
		Session string `json:"session"`
		Message string `json:"message"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return failure(err)
	}
	if err := required("session", args.Session); err != nil {
		return failure(err)
	}
	if err := required("message", args.Message); err != nil {
		return failure(err)
	}
	if err := t.send(ctx, args.Session, args.Message); err != nil {
		return failure(err)
	}
	return result(map[string]any{"host": host, "session": args.Session, "delivered": true})
}

// sessionAction posts an empty body to one of a session's action routes.
func (t *toolset) sessionAction(action, done string) func(context.Context, json.RawMessage) mcprpc.Result {
	return func(ctx context.Context, raw json.RawMessage) mcprpc.Result {
		id, err := sessionArg(raw)
		if err != nil {
			return failure(err)
		}
		if err := t.post(ctx, sessionPath(id)+"/"+action, nil, nil); err != nil {
			return failure(err)
		}
		return result(map[string]any{"host": host, "session": id, "result": done})
	}
}
