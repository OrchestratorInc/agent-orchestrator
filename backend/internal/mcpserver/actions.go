package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
)

var actionTools = []catalogTool{
	{
		name: "actions", title: "List the action catalog",
		desc: "Lists every action the call tool can run, with its level and whether your grant allows it. " +
			"With action, it shows that action's path and query parameters and its JSON body schema.",
		props: map[string]any{"action": stringProp("Action id, for example session.spawn. Leave it out to list every action.")},
		call:  callActions,
	},
	{
		name: "call", title: "Run a catalog action", act: true, ungated: true,
		desc: "Runs one action from the actions tool. In input, a key that names a path or query parameter goes there, and the other keys form the JSON body. " +
			"Use a named tool when one does the job; this tool reaches the actions that have none.",
		props: map[string]any{
			"action": stringProp("Action id from the actions tool, for example session.rename."),
			"input":  map[string]any{"type": "object", "description": "The action's input as one JSON object. The actions tool shows its shape."},
		},
		required: []string{"action"},
		call:     callAction,
	},
}

func callActions(ctx context.Context, s *server, args map[string]any) (any, error) {
	path := "access/actions"
	if id := stringArg(args, "action"); id != "" {
		path += "/" + url.PathEscape(id)
	}
	var out json.RawMessage
	if err := s.daemon.DoJSON(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func callAction(ctx context.Context, s *server, args map[string]any) (any, error) {
	var detail struct {
		Action struct {
			ID         string           `json:"id"`
			Level      string           `json:"level"`
			Method     string           `json:"method"`
			Path       string           `json:"path"`
			Parameters []map[string]any `json:"parameters"`
			Body       map[string]any   `json:"body"`
		} `json:"action"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, "access/actions/"+url.PathEscape(stringArg(args, "action")), nil, &detail); err != nil {
		return nil, err
	}
	action := detail.Action
	if action.Level != access.LevelRead {
		if err := s.requireFullAccess(ctx); err != nil {
			return nil, err
		}
	}
	input := map[string]any{}
	if given, ok := args["input"].(map[string]any); ok {
		raw, err := json.Marshal(given)
		if err != nil {
			return nil, err
		}
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decoder.Decode(&input); err != nil {
			return nil, err
		}
	}
	call := access.ActionCall{ID: action.ID, Method: action.Method, Path: action.Path, Parameters: action.Parameters, HasBody: action.Body != nil}
	path, body, err := call.Request(input)
	if err != nil {
		return nil, err
	}
	path, inAPI := strings.CutPrefix(path, "/api/v1/")
	if !inAPI {
		return nil, errors.Errorf("%s: the catalog path %s is outside the API", action.ID, action.Path)
	}
	var out json.RawMessage
	if err := s.daemon.DoJSON(ctx, action.Method, path, body, &out); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return map[string]any{"ok": true}, nil
	}
	if action.Level == access.LevelRead {
		return readOnly{out}, nil
	}
	return out, nil
}
