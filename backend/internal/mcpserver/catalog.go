package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	maxToolResultChars = 48_000
	maxTurnTextChars   = 6_000
	fullAccessMode     = "bypass-permissions"
)

type catalogTool struct {
	name, title, desc                  string
	act, ungated, notSelf, destructive bool
	// alwaysLoad keeps Claude Code from hiding the tool until the agent searches for it.
	alwaysLoad       bool
	session, noToken bool
	// backgroundCI lists the tool only while Background CI is on.
	backgroundCI bool
	// ownSubagent lets the tool act on a subagent this session started, in any permission mode but plan.
	ownSubagent func(args map[string]any) bool
	// projectWorker lets an orchestrator do the same to a worker of its project.
	projectWorker bool
	gate          func(*server, context.Context) error
	props         map[string]any
	required      []string
	preserveEmpty []string
	call          func(ctx context.Context, s *server, args map[string]any) (any, error)
	route         *routeTool
}

type routeTool struct {
	method, path string
	query        []string
	rename       map[string]string
	defaults     map[string]any
	body         func(caller string, args map[string]any) map[string]any
	pick         func(map[string]any) any
}

func (t catalogTool) definition() *mcp.Tool {
	props := t.props
	if props == nil {
		props = map[string]any{}
	}
	schema := map[string]any{"type": "object", "properties": props}
	if len(t.required) > 0 {
		schema["required"] = t.required
	}
	tool := &mcp.Tool{
		Name: t.name, Title: t.title, Description: t.desc, InputSchema: schema,
		Annotations: &mcp.ToolAnnotations{
			Title: t.title, ReadOnlyHint: !t.act, DestructiveHint: &t.destructive, OpenWorldHint: new(false),
		},
	}
	if t.alwaysLoad {
		tool.Meta = mcp.Meta{"anthropic/alwaysLoad": true}
	}
	if output, ok := toolOutputs[t.name]; ok {
		tool.OutputSchema = output
	}
	return tool
}

// addCatalogTools lists the catalog tools. The SDK passes their arguments
// through unchecked; callCatalog validates them against props itself.
func (s *server) addCatalogTools() {
	inSession, withToken := s.cfg.callerSession() != "", s.cfg.agentToken() != ""
	for _, t := range catalog {
		if t.session && !inSession || t.noToken && withToken || t.backgroundCI && !s.cfg.BackgroundCI {
			continue
		}
		s.mcp.AddTool(t.definition(), func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return s.callCatalog(ctx, t, req.Params.Arguments), nil
		})
	}
}

func isCatalogTool(name string) bool {
	return slices.ContainsFunc(catalog, func(t catalogTool) bool { return t.name == name })
}

func (s *server) callCatalog(ctx context.Context, t catalogTool, raw json.RawMessage) *mcp.CallToolResult {
	args := map[string]any{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &args); err != nil {
			return mcpToolError(errors.Errorf("invalid arguments: %w", err))
		}
	}
	if args == nil {
		args = map[string]any{}
	}
	var unsupported string
	switch t.name {
	case "session_spawn", "subagent_start", "session_switch", "session_restore", "review_trigger", "automation_create", "automation_update":
		for _, name := range []string{"agent", "harness", "model", "effort", "reasoningEffort", "account", "accountId", "agentAccountId"} {
			if value := args[name]; value != nil && value != "" && t.props[name] == nil {
				unsupported = name
				break
			}
		}
	}
	for name, value := range args {
		prop, declared := t.props[name].(map[string]any)
		if !declared || value == nil {
			delete(args, name)
			continue
		}
		kind, _ := prop["type"].(string)
		valid := true
		switch kind {
		case "string":
			var text string
			if text, valid = value.(string); valid && strings.TrimSpace(text) == "" && !slices.Contains(t.preserveEmpty, name) {
				delete(args, name)
				continue
			}
			if allowed, ok := prop["enum"].([]string); ok && valid && !slices.Contains(allowed, text) {
				return mcpToolError(errors.Errorf("%s must be one of: %s", name, strings.Join(allowed, ", ")))
			}
		case "integer":
			var number float64
			number, valid = value.(float64)
			valid = valid && number == math.Trunc(number)
			minimum, _ := prop["minimum"].(int)
			maximum, _ := prop["maximum"].(int)
			if valid && (number < float64(minimum) || number > float64(maximum)) {
				return mcpToolError(errors.Errorf("%s must be %d to %d", name, minimum, maximum))
			}
		case "boolean":
			_, valid = value.(bool)
		case "array":
			_, valid = value.([]any)
		case "object":
			_, valid = value.(map[string]any)
		}
		if !valid {
			return mcpToolError(errors.Errorf("%s must be of type %s", name, kind))
		}
	}
	for _, name := range t.required {
		if _, ok := args[name]; !ok {
			return mcpToolError(errors.Errorf("%s is required", name))
		}
	}
	if t.notSelf && args["sessionId"] == s.cfg.callerSession() {
		return mcpToolError(errors.New("sessionId is this session; this tool acts on another session"))
	}
	if unsupported != "" {
		return mcpToolError(errors.Errorf("%s does not take %s. Check the tool's input fields before retrying", t.name, unsupported))
	}
	if t.act && !t.ungated {
		gate := (*server).requireFullAccess
		if t.gate != nil {
			gate = t.gate
		}
		err := gate(s, ctx)
		if err != nil && s.actsOnOwnSubagent(ctx, t, args) {
			err = s.requireSpawn(ctx)
		}
		if err != nil {
			return mcpToolError(err)
		}
	}
	result, err := t.call(ctx, s, args)
	if err != nil {
		return mcpToolError(err)
	}
	write := t.act
	if read, ok := result.(readOnly); ok {
		result, write = read.result, false
	}
	encoded, err := encodeResult(result)
	if err != nil {
		return mcpToolError(err)
	}
	if len(encoded) > maxToolResultChars && write {
		encoded = fitWrite(encoded)
	}
	if len(encoded) > maxToolResultChars {
		text := strings.ToValidUTF8(string(encoded[:maxToolResultChars]), "") + fmt.Sprintf("\n[cut: %d of %d bytes shown, so this is not complete JSON; narrow the request]", maxToolResultChars, len(encoded))
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{mcpText(text)}}
	}
	out := &mcp.CallToolResult{Content: []mcp.Content{mcpText(string(encoded))}}
	if bytes.HasPrefix(encoded, []byte("{")) {
		out.StructuredContent = json.RawMessage(encoded)
	}
	return out
}

func (s *server) actsOnOwnSubagent(ctx context.Context, t catalogTool, args map[string]any) bool {
	id, caller := stringArg(args, "sessionId"), s.cfg.callerSession()
	if t.ownSubagent == nil || !t.ownSubagent(args) || id == "" || caller == "" {
		return false
	}
	var target struct {
		Session struct {
			Kind            string `json:"kind"`
			ParentSessionID string `json:"parentSessionId"`
			StartedByUser   bool   `json:"startedByUser"`
			ProjectID       string `json:"projectId"`
		} `json:"session"`
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(id, ""), nil, &target); err != nil {
		return false
	}
	if t.projectWorker && target.Session.Kind == string(domain.KindWorker) && target.Session.ProjectID != "" {
		worker := target.Session
		err := s.daemon.DoJSON(ctx, http.MethodGet, sessionPath(caller, ""), nil, &target)
		return err == nil && target.Session.Kind == string(domain.KindOrchestrator) && target.Session.ProjectID == worker.ProjectID
	}
	return target.Session.Kind == string(domain.KindSubagent) && target.Session.ParentSessionID == caller && !target.Session.StartedByUser
}

type callerSettings struct {
	Harness  string `json:"harness"`
	Settings struct {
		ApprovalMode string `json:"approvalMode"`
		PlanMode     bool   `json:"planMode"`
	} `json:"settings"`
}

func (s *server) callerSettings(ctx context.Context) (settings callerSettings, session bool, err error) {
	caller := s.cfg.callerSession()
	if caller == "" {
		if s.cfg.agentToken() != "" {
			return callerSettings{}, false, nil
		}
		return callerSettings{}, false, errors.New("this tool must run inside an Orchestrator session, or with an agent token in " + agentTokenEnv)
	}
	if err := s.daemon.DoJSON(ctx, http.MethodGet, "sessions/"+url.PathEscape(caller)+"/conversation?limit=1", nil, &settings); err != nil {
		return callerSettings{}, false, errors.Errorf("could not read this session's permission mode: %w", err)
	}
	return settings, true, nil
}

// requireSpawn lets any session that is not planning start another: the daemon holds the new one to this one's permission mode.
func (s *server) requireSpawn(ctx context.Context) error {
	conversation, session, err := s.callerSettings(ctx)
	if err == nil && session && conversation.Settings.PlanMode {
		return errPlanMode
	}
	return err
}

var errPlanMode = errors.New("this session is in plan mode. Tools that start or change sessions do not run while it plans")

func (s *server) requireFullAccess(ctx context.Context) error {
	conversation, session, err := s.callerSettings(ctx)
	if err != nil || !session {
		return err
	}
	harness := domain.AgentHarness(conversation.Harness)
	mode := conversation.Settings.ApprovalMode
	// Codex's default is full access, and agy chats run ACP yolo for auto.
	fullAccess := string(domain.PortablePermissionMode(harness, domain.PermissionMode(mode))) == fullAccessMode ||
		(harness == domain.HarnessAgy && domain.PermissionMode(mode) == domain.PermissionModeAuto)
	if !fullAccess {
		if mode == "" {
			mode = "not set"
		}
		return errors.Errorf("this session's permission mode is %q. Tools that start or change sessions need full access (%s). "+
			"Ask the user to set this session to full access in its mode picker, or to do this step in Orchestrator", mode, fullAccessMode)
	}
	if conversation.Settings.PlanMode {
		return errPlanMode
	}
	return nil
}

func (r routeTool) call(ctx context.Context, s *server, args map[string]any) (any, error) {
	caller := s.cfg.callerSession()
	path := r.path
	for _, name := range []string{"sessionId", "requestId", "automationId", "agent", "subscriptionId"} {
		placeholder := "{" + name + "}"
		if !strings.Contains(path, placeholder) {
			continue
		}
		value, _ := args[name].(string)
		if _, given := args[name]; !given && name == "sessionId" {
			value = caller
		}
		if value == "" {
			return nil, errors.Errorf("%s is required", name)
		}
		path = strings.ReplaceAll(path, placeholder, url.PathEscape(value))
		delete(args, name)
	}
	for name, value := range r.defaults {
		if _, given := args[name]; !given {
			args[name] = value
		}
	}
	query := url.Values{}
	for _, name := range r.query {
		if value, ok := args[name]; ok && value != nil && value != "" {
			key := name
			if renamed := r.rename[name]; renamed != "" {
				key = renamed
			}
			query.Set(key, fmt.Sprint(value))
		}
		delete(args, name)
	}
	if encoded := query.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var body any
	if r.method != http.MethodGet {
		for from, to := range r.rename {
			if value, ok := args[from]; ok {
				args[to] = value
				delete(args, from)
			}
		}
		if r.body != nil {
			for key, value := range r.body(caller, args) {
				args[key] = value
			}
		}
		body = args
	}
	var out json.RawMessage
	if err := s.daemon.DoJSON(ctx, r.method, path, body, &out); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return map[string]any{"ok": true}, nil
	}
	if r.pick == nil {
		return out, nil
	}
	var picked any = out
	var decoded map[string]any
	if json.Unmarshal(out, &decoded) == nil {
		picked = r.pick(decoded)
	}
	return picked, nil
}

func keep(source map[string]any, keys ...string) map[string]any {
	out := make(map[string]any, len(keys))
	for _, key := range keys {
		if value, ok := source[key]; ok && value != nil && value != "" {
			out[key] = value
		}
	}
	return out
}

func each(value any, pick func(map[string]any) map[string]any) []any {
	items, _ := value.([]any)
	out := make([]any, 0, len(items))
	for _, item := range items {
		if object, ok := item.(map[string]any); ok {
			out = append(out, pick(object))
		}
	}
	return out
}

func sessionSummary(session map[string]any) map[string]any {
	out := keep(session, "id", "url", "displayName", "status", "kind", "harness", "mode", "model", "modelPending", "effort", "projectId", "branch",
		"isTerminated", "provisionState", "provisionError", "lastTurnError", "lastEventAt")
	if readiness, _ := session["statusReadiness"].(string); readiness != "" && readiness != "ready" {
		out["statusReadiness"] = readiness
	}
	if activity, ok := session["activity"].(map[string]any); ok {
		if state, _ := activity["state"].(string); state != "" {
			out["activity"] = state
		}
	}
	return out
}

func clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return strings.ToValidUTF8(text[:limit], "") + fmt.Sprintf(" [cut: %d more bytes]", len(text)-limit)
}

type readOnly struct{ result any }

func fitWrite(encoded []byte) []byte {
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	var value any
	if decoder.Decode(&value) != nil {
		return encoded
	}
	note := fmt.Sprintf("The action completed. Its %d-byte result is cut to fit.", len(encoded))
	for limit := maxTurnTextChars; limit >= 64 && len(encoded) > maxToolResultChars; limit /= 2 {
		encoded = encodeCut(clipStrings(value, limit), note)
	}
	if len(encoded) > maxToolResultChars {
		encoded = encodeCut(acknowledgement(value), note)
	}
	if len(encoded) > maxToolResultChars {
		encoded = encodeCut(map[string]any{}, note)
	}
	return encoded
}

func encodeCut(value any, note string) []byte {
	if object, ok := value.(map[string]any); ok {
		object["cut"] = note
	}
	encoded, _ := encodeResult(value)
	return encoded
}

func clipStrings(value any, limit int) any {
	switch v := value.(type) {
	case string:
		return clip(v, limit)
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = clipStrings(item, limit)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, item := range v {
			if isID(key) {
				out[key] = item
			} else {
				out[key] = clipStrings(item, limit)
			}
		}
		return out
	}
	return value
}

func isID(key string) bool {
	return key == "id" || strings.HasSuffix(key, "Id")
}

func acknowledgement(value any) map[string]any {
	ack := map[string]any{}
	object, _ := value.(map[string]any)
	for key, item := range object {
		switch v := item.(type) {
		case string:
			if !isID(key) {
				v = clip(v, 64)
			}
			ack[key] = v
		case json.Number, bool:
			ack[key] = v
		case map[string]any:
			if id, ok := v["id"].(string); ok {
				ack[key] = map[string]any{"id": id}
			}
		}
	}
	return ack
}

func stringProp(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

func intProp(desc string, minimum, maximum int) map[string]any {
	return map[string]any{"type": "integer", "minimum": minimum, "maximum": maximum, "description": desc}
}

func enumProp(desc string, values ...string) map[string]any {
	return map[string]any{"type": "string", "enum": values, "description": desc}
}

var (
	sessionProp      = stringProp("Session id. Defaults to this session.")
	otherSessionProp = stringProp("Session id, from session_list or session_spawn.")
	requestIDProp    = stringProp("A stable id for this request. A retry with the same id returns the same result instead of doing the work twice.")
)

func routed(name, title, desc string, act bool, props map[string]any, required []string, r routeTool) catalogTool {
	return catalogTool{name: name, title: title, desc: desc, act: act, props: props, required: required, call: r.call, route: &r}
}

func ownSession(t catalogTool) catalogTool {
	t.ungated, t.session = true, true
	return t
}

func whileBackgroundCI(t catalogTool) catalogTool {
	t.alwaysLoad, t.backgroundCI = true, true
	return t
}

func otherSession(t catalogTool) catalogTool {
	t.notSelf = true
	return t
}

func onSubagents(t catalogTool) catalogTool {
	t.ownSubagent = func(map[string]any) bool { return true }
	return t
}

func destructive(t catalogTool) catalogTool {
	t.destructive = true
	return t
}

func encodeResult(result any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(result); err != nil {
		return nil, err
	}
	return bytes.TrimSpace(buffer.Bytes()), nil
}

func sessionSendBody(caller string, args map[string]any) map[string]any {
	// This route adds no header, so a typed one is all that names the sender to a terminal agent: keep exactly one.
	message, _ := args["message"].(string)
	if rest := domain.WithoutSenderHeader(message, caller); rest != message {
		args["message"] = "[from " + caller + "] " + rest
	}
	return map[string]any{"senderSessionId": caller}
}

func reviewTriggerBody(caller string, args map[string]any) map[string]any {
	rerun, _ := args["rerun"].(bool)
	body := map[string]any{"requesterSessionId": caller, "source": "agent", "rejectReviewedHead": !rerun, "enableAutoInject": true}
	config := map[string]any{}
	for _, key := range []string{"model", "effort"} {
		if value, ok := args[key]; ok {
			config[key] = value
			delete(args, key)
		}
	}
	if len(config) > 0 {
		body["agentConfig"] = config
	}
	if agent, ok := args["agent"]; ok {
		body["harness"] = agent
		delete(args, "agent")
	}
	return body
}

var catalog = []catalogTool{
	{
		name: "capabilities", title: "List agents and accounts",
		desc: "Lists the coding agents installed on this computer, whether each is signed in, and the subscription accounts. " +
			"Call it before session_spawn when you choose an agent or model.",
		call: callCapabilities,
	},
	routed("agent_models", "List an agent's models", "Lists the models one coding agent offers.", false,
		map[string]any{"agent": stringProp("Agent id from capabilities, for example claude-code or codex."), "projectId": stringProp("Project id.")},
		[]string{"agent"},
		routeTool{method: http.MethodGet, path: "agents/{agent}/models", query: []string{"projectId"},
			pick: func(m map[string]any) any { return keep(m, "agentId", "models", "allowCustom") }}),
	routed("project_list", "List projects", "Lists the registered projects with their ids and paths.", false, nil, nil,
		routeTool{method: http.MethodGet, path: "projects", pick: func(m map[string]any) any {
			return map[string]any{"projects": each(m["projects"], func(p map[string]any) map[string]any {
				return keep(p, "id", "name", "path", "kind", "orchestratorAgent")
			})}
		}}),
	{
		name: "project_instructions_get", title: "Get project instructions",
		desc: "Reads a project's standing worker and orchestrator instructions (also referred to as project rules, worker rules, or orchestrator rules). " +
			"Read these before making a partial edit.",
		props: map[string]any{
			"projectId": stringProp("Project id. Defaults to this session's project."),
		},
		call: callProjectInstructionsGet,
	},
	{
		name: "project_instructions_update", title: "Update project instructions", act: true,
		desc: "Updates a project's standing worker and/or orchestrator instructions (also referred to as project rules, worker rules, or orchestrator rules) while preserving all other project settings. " +
			"Each provided field replaces its full text; omit a field to leave it unchanged, or pass an empty string to clear it.",
		props: map[string]any{
			"projectId":                stringProp("Project id. Defaults to this session's project."),
			"workerInstructions":       stringProp("New standing instructions (rules) for worker sessions. Omit to leave unchanged; pass \"\" to clear."),
			"orchestratorInstructions": stringProp("New standing instructions (rules) for orchestrator sessions. Omit to leave unchanged; pass \"\" to clear."),
		},
		preserveEmpty: []string{"workerInstructions", "orchestratorInstructions"},
		call:          callProjectInstructionsUpdate,
	},
	routed("session_list", "List sessions",
		"Lists sessions with status, agent, branch and project. Read it before you start new work, so you do not duplicate a session that exists.", false,
		map[string]any{
			"projectId": stringProp("Only sessions of this project."),
			"active":    map[string]any{"type": "boolean", "description": "true: only sessions that are not terminated. false: only terminated sessions. Omit it for all."},
			"kind":      enumProp("Only this kind. Subagents are listed only with subagent.", "worker", "orchestrator", "subagent"),
			"limit":     intProp("Sessions per page. Defaults to 50.", 1, 100),
			"cursor":    stringProp("nextCursor from the previous page."),
		}, nil,
		routeTool{method: http.MethodGet, path: "sessions", query: []string{"projectId", "active", "kind", "limit", "cursor"},
			rename: map[string]string{"projectId": "project"}, defaults: map[string]any{"limit": 50},
			pick: func(m map[string]any) any {
				out := keep(m, "nextCursor", "total")
				out["sessions"] = each(m["sessions"], func(session map[string]any) map[string]any {
					row := sessionSummary(session)
					if row["isTerminated"] == true {
						delete(row, "lastTurnError")
						delete(row, "provisionError")
					}
					return row
				})
				return out
			}}),
	routed("session_get", "Get a session", "Returns one session's status, activity, agent, model and branch.", false,
		map[string]any{"sessionId": sessionProp}, nil,
		routeTool{method: http.MethodGet, path: "sessions/{sessionId}", pick: func(m map[string]any) any {
			session, _ := m["session"].(map[string]any)
			return sessionSummary(session)
		}}),
	{
		name: "session_read", title: "Read a session's turns",
		desc: "Returns a session's turns, newest first: what was asked and what the agent answered. Use it to read a worker's result. With limit 1 it returns the whole answer, up to the result size limit; more turns are shortened.",
		props: map[string]any{
			"sessionId": otherSessionProp,
			"limit":     intProp("Turns to return. Defaults to 5.", 1, 50),
			"offset":    intProp("Turns to skip from the newest.", 0, 100_000),
		},
		required: []string{"sessionId"},
		call:     callSessionRead,
	},
	routed("session_search", "Search past sessions", "Searches past sessions by title, message, tool output and touched files.", false,
		map[string]any{
			"query":     stringProp("Words to find."),
			"projectId": stringProp("Only sessions of this project."),
			"limit":     intProp("Results to return.", 1, 50),
		}, []string{"query"},
		routeTool{method: http.MethodGet, path: "search/sessions", query: []string{"query", "projectId", "limit"}, rename: map[string]string{"query": "q"},
			pick: func(m map[string]any) any {
				out := keep(m, "total")
				out["results"] = each(m["results"], func(hit map[string]any) map[string]any {
					fields := []string{"sessionId", "sessionName", "projectId", "harness", "sessionState", "snippet", "createdAt", "reviewId"}
					if hit["reviewId"] != nil {
						fields = append(fields, "messageId")
					}
					return keep(hit, fields...)
				})
				if coverage, ok := m["coverage"].(map[string]any); ok && (coverage["state"] != "ready" || coverage["unsupportedSources"] != 0.0 || coverage["unavailableSources"] != 0.0) {
					out["coverage"] = coverage
				}
				return out
			}}),
	{
		name: "session_wait", title: "Wait for sessions",
		desc: "Waits until every listed session stops working: it is idle, needs input, has exited, or failed to start. " +
			"Use it instead of polling session_list. A timeout does not stop the sessions: timedOut is true and you can call it again. " +
			"It follows a Chat session's turns exactly; for a Terminal session it reads activity, so check the result with session_read. " +
			"A session that needs input is in the answer with status needs_input: read pending_list for it. " +
			"Use until \"done\" after you give a Chat session a task, to wait until the task is really finished: its turn, the workers it started, " +
			"their reports to it and its answers to them, and background tasks. Each session then has taskStatus (done, failed or needs_input when the wait ends), " +
			"reason, fix, and reply: the session's final answer when done.",
		props: map[string]any{
			"sessionIds": map[string]any{"type": "array", "minItems": 1, "maxItems": maxWaitSessions, "items": map[string]any{"type": "string"},
				"description": "Sessions to wait for."},
			"timeoutSec": intProp("Seconds to wait. Defaults to 50; 110 is the most one call can wait.", 1, maxWaitSeconds),
			"until":      enumProp("settled (default): the session stops working. done: its latest task and the workers it started are finished, failed or need input.", "settled", "done"),
		},
		required: []string{"sessionIds"},
		call:     callSessionWait,
	},
	{
		name: "pending_list", title: "List pending requests",
		desc:     "Lists the approvals and questions a Chat session waits on. Each has a requestId, and an approval lists the decisions it offers.",
		props:    map[string]any{"sessionId": otherSessionProp},
		required: []string{"sessionId"},
		call:     callPendingList,
	},
	routed("pr_status", "Get a session's pull requests", "Returns the pull requests a session owns, with state, CI and review.", false,
		map[string]any{"sessionId": sessionProp}, nil,
		routeTool{method: http.MethodGet, path: "sessions/{sessionId}/pr", pick: func(m map[string]any) any {
			return map[string]any{"prs": each(m["prs"], func(pr map[string]any) map[string]any {
				return keep(pr, "number", "title", "state", "htmlUrl", "sourceBranch", "targetBranch", "headSha", "mergeability", "ci", "review")
			})}
		}}),
	routed("review_list", "List a session's reviews", "Lists Orchestrator's code reviews of a worker session's pull request.", false,
		map[string]any{"sessionId": sessionProp}, nil,
		routeTool{method: http.MethodGet, path: "sessions/{sessionId}/reviews", pick: func(m map[string]any) any { return keep(m, "reviews", "runs", "reviewerHarness") }}),
	routed("automation_list", "List automations", "Lists the recurring session automations.", false,
		map[string]any{"projectId": stringProp("Only automations of this project.")}, nil,
		routeTool{method: http.MethodGet, path: "automations", query: []string{"projectId"}}),
	routed("automation_runs", "List an automation's runs", "Lists the run history of one automation.", false,
		map[string]any{"automationId": stringProp("Automation id from automation_list."), "limit": intProp("Runs to return.", 1, 100)},
		[]string{"automationId"},
		routeTool{method: http.MethodGet, path: "automations/{automationId}/runs", query: []string{"limit"}}),

	{
		name: "subagent_start", title: "Start a subagent", act: true, alwaysLoad: true, gate: (*server).requireSpawn,
		desc: "Starts a subagent on any installed agent or model, for one session. It works in that session's folder, sees uncommitted changes, and knows only the task: write a complete brief. " +
			"It returns at once. Inside a session you are woken with the subagent's final message, so do not wait or poll: finish other work and end your turn. " +
			"Outside one, call session_wait and then session_read for it. Use session_send to follow up with a subagent and session_interrupt to stop it.",
		props: map[string]any{
			"task":      stringProp("The task, as a complete brief."),
			"sessionId": stringProp("Outside a session: the session it works for, from session_list or session_spawn. Inside one, leave it out."),
			"agent":     stringProp("Agent id from capabilities, for example claude-code or codex. Defaults to the session's agent."),
			"model":     stringProp("Model id from agent_models."),
			"effort":    stringProp("Reasoning effort, when the agent has one."),
			"title":     stringProp("A few words that name the task."),
			"isolation": enumProp("shared (the default) works in the session's folder. worktree gives it its own checkout at that folder's commit, without uncommitted changes.", "shared", "worktree"),
			"requestId": requestIDProp,
		},
		required: []string{"task"},
		call:     callSubagentStart,
	},
	{
		name: "session_spawn", title: "Start a session", act: true, gate: (*server).requireSpawn,
		desc: "Starts a new session with its own worktree and sends it the prompt. It returns as soon as the session exists; " +
			"call session_wait, then session_read, to get the result. The new session knows only the prompt: write a complete brief. " +
			"Pass requestId, so that a retry of this call does not start a second session. " +
			"The project, agent and model default to this session's project and that project's settings.",
		props: map[string]any{
			"prompt":           stringProp("The task, as a complete brief."),
			"projectId":        stringProp("Project id. Defaults to this session's project."),
			"kind":             enumProp("Defaults to worker.", "worker", "orchestrator"),
			"harness":          stringProp("Agent id from capabilities. Defaults to the project's agent for the kind."),
			"model":            stringProp("Model id from agent_models."),
			"effort":           stringProp("Reasoning effort, when the agent has one."),
			"mode":             enumProp("Interface. Defaults to the project's setting.", "chat", "tui"),
			"branch":           stringProp("Branch name for the session."),
			"baseBranch":       stringProp("Branch to start from. Defaults to the project's default branch."),
			"displayName":      stringProp("Name shown in the sidebar."),
			"folder":           stringProp("A worker's sidebar folder, by name or id, from ao folder list. A new name makes the folder."),
			"browserTemporary": map[string]any{"type": "boolean", "description": "true starts its browser signed out and separate from every other session, for example to test as a second customer. Omit it when the task needs the user's sign-ins."},
			"requestId":        requestIDProp,
		},
		required: []string{"prompt"},
		call:     callSessionSpawn,
	},
	onSubagents(otherSession(routed("session_send", "Send a message to a session", "Sends a message to another session's agent on this machine. The agent reads it as its next instruction. For a session on another of the user's machines, run ao send --host instead.", true,
		map[string]any{"sessionId": otherSessionProp, "message": stringProp("The message, at most 4096 bytes.")},
		[]string{"sessionId", "message"},
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/send",
			body: sessionSendBody}))),
	destructive(onSubagents(otherSession(routed("session_interrupt", "Interrupt a session's turn", "Stops the turn a session runs now. The session stays, and a later message starts it again.", true,
		map[string]any{"sessionId": otherSessionProp}, []string{"sessionId"},
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/stop-turn"})))),
	destructive(onSubagents(otherSession(routed("session_stop", "Stop a session", "Terminates a session. Its worktree and history stay, and session_restore brings it back.", true,
		map[string]any{"sessionId": otherSessionProp}, []string{"sessionId"},
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/kill",
			body: func(caller string, _ map[string]any) map[string]any { return map[string]any{"callerSessionId": caller} }})))),
	{
		name: "session_restore", title: "Restore a session", act: true, notSelf: true,
		desc:     "Restores a terminated session, or resumes an agent that exited.",
		props:    map[string]any{"sessionId": otherSessionProp},
		required: []string{"sessionId"},
		call:     callSessionRestore,
	},
	ownSession(routed("session_rename", "Rename this session", "Sets the name this session shows in the sidebar.", true,
		map[string]any{"displayName": stringProp("The new name.")}, []string{"displayName"},
		routeTool{method: http.MethodPatch, path: "sessions/{sessionId}"})),
	{
		name: "session_fork", title: "Fork a session", act: true,
		desc:     "Copies a session into a new one that continues from the same conversation.",
		props:    map[string]any{"sessionId": otherSessionProp, "requestId": requestIDProp},
		required: []string{"sessionId"},
		call:     callSessionFork,
	},
	{
		name: "session_switch", title: "Switch a session's agent", act: true, notSelf: true,
		desc: "Moves a session to another coding agent. The conversation continues there.",
		props: map[string]any{
			"sessionId": otherSessionProp,
			"harness":   stringProp("Agent id to switch to. It must differ from the session's current agent."),
			"model":     stringProp("Model id for the new agent."),
			"effort":    stringProp("Reasoning effort for the new agent."),
		},
		required: []string{"sessionId", "harness"},
		call:     callSessionSwitch,
	},
	{
		name: "pending_respond", title: "Answer a pending request", act: true, notSelf: true,
		desc: "Answers an approval or a question from pending_list. For an approval, give one of its decision ids. " +
			"For a question, give action accept with content, or decline. Only the user answers whether to review a pull request.",
		props: map[string]any{
			"sessionId":  otherSessionProp,
			"requestId":  stringProp("requestId from pending_list."),
			"decisionId": stringProp("For an approval: the id of one offered decision."),
			"action":     enumProp("For a question.", "accept", "decline", "cancel"),
			"content":    map[string]any{"type": "object", "description": "For a question with action accept: the answer, in the shape its schema asks for."},
		},
		required:      []string{"sessionId", "requestId"},
		projectWorker: true,
		// Approvals keep needing full access.
		ownSubagent: func(args map[string]any) bool { return stringArg(args, "decisionId") == "" },
		call:        callPendingRespond,
	},
	ownSession(routed("session_move", "Ask to move this session to another computer",
		"Asks the user to move THIS session to another of their computers, with its branch, uncommitted work and conversation. "+
			"The user picks the computer in a card and accepts; nothing moves until then, and the move waits for your turn to end. "+
			"Call this instead of asking in chat, then end your turn. When the user is leaving, stop at a safe point first. "+
			"To run a task on another computer and report back here, do not move: start a session there with ao task start --host.", true,
		map[string]any{
			"host":   stringProp("The computer the user named, if any."),
			"reason": stringProp("One line the user reads on the card."),
		}, nil,
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/move-request",
			pick: func(map[string]any) any { return map[string]any{"state": "proposed"} }})),
	ownSession(routed("pr_claim", "Attach a pull request to this session", "Attaches an existing pull request to this session, by number or URL. It changes ownership only and checks out nothing. "+
		"It does not take a pull request from a session that owns it; use ao session claim-pr for that.", true,
		map[string]any{"pr": stringProp("Pull request number or URL.")}, []string{"pr"},
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/pr/claim",
			body: func(string, map[string]any) map[string]any { return map[string]any{"allowTakeover": false} },
			pick: func(m map[string]any) any { return keep(m, "ok", "sessionId", "branchChanged", "takenOverFrom") }})),
	whileBackgroundCI(ownSession(routed("pr_watch", "Watch a pull request for events",
		"Subscribes this session to Orchestrator's background PR watcher for one or more events, then returns immediately. "+
			"Do not poll, sleep, or run gh pr checks --watch: call this and end your turn, and Orchestrator will wake you when the event occurs. "+
			"Prefer ci_finished when waiting on CI so you wake on pass, fail, or no checks. "+
			"Events: ci_finished, ci_passed, ci_failed, approved, changes_requested, review_comment, merge_conflict, ready_to_merge, new_commits, merged, closed.", true,
		map[string]any{
			"events": map[string]any{
				"type":     "array",
				"minItems": 1,
				"items": map[string]any{
					"type": "string",
					"enum": []string{
						"ci_passed", "ci_failed", "ci_finished",
						"approved", "changes_requested", "review_comment",
						"merge_conflict", "ready_to_merge", "new_commits",
						"merged", "closed",
					},
				},
				"description": "One or more PR events that should wake this session.",
			},
			"pr":      stringProp("Pull request number or URL. Defaults to this session's only open PR."),
			"note":    stringProp("Short reminder of what to do when woken (e.g. \"Report green CI to the user\" or \"Merge once green\")."),
			"headSha": stringProp("Commit SHA to wait for on CI/readiness events. Auto-detected from the pushed branch when omitted."),
		}, []string{"events"},
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/pr/subscriptions"}))),
	ownSession(routed("pr_watch_list", "List pull request event watches",
		"Lists this session's PR event subscriptions on Orchestrator's background watcher.", false,
		map[string]any{"all": map[string]any{"type": "boolean", "description": "Include fired and canceled watches."}}, nil,
		routeTool{method: http.MethodGet, path: "sessions/{sessionId}/pr/subscriptions", query: []string{"all"}})),
	ownSession(routed("pr_watch_cancel", "Cancel a pull request event watch",
		"Cancels an active PR event subscription for this session.", true,
		map[string]any{"subscriptionId": stringProp("Subscription id from pr_watch or pr_watch_list.")}, []string{"subscriptionId"},
		routeTool{method: http.MethodDelete, path: "sessions/{sessionId}/pr/subscriptions/{subscriptionId}"})),
	routed("review_trigger", "Start a code review", "Starts Orchestrator's code reviewer on a worker session's pull request.", true,
		map[string]any{
			"sessionId":    sessionProp,
			"rerun":        map[string]any{"type": "boolean", "description": "Review the same commit again."},
			"prUrl":        stringProp("URL of the one pull request to review. Without it, every open pull request of the session is reviewed."),
			"agent":        stringProp("Reviewer agent for this review only, for example codex."),
			"model":        stringProp("Model id from agent_models, for this review only. It is used exactly or the call fails."),
			"effort":       stringProp("Reasoning effort for this review only."),
			"instructions": stringProp("What this review should focus on. The reviewer answers each area with a conclusion or says it could not verify it."),
		}, nil,
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/reviews/trigger", body: reviewTriggerBody,
			pick: func(m map[string]any) any { return keep(m, "created", "reviews", "runs") }}),
	destructive(routed("review_cancel", "Cancel code reviews", "Cancels every running review of a worker session's pull request.", true,
		map[string]any{"sessionId": sessionProp}, nil,
		routeTool{method: http.MethodPost, path: "sessions/{sessionId}/reviews/cancel", pick: func(m map[string]any) any { return keep(m, "reviews") }})),
	routed("session_set_blockers", "Say what a session waits on",
		"Replaces the open pull requests and live sessions a session waits on, so its card says Waiting on them and theirs say Blocks it, "+
			"and Orchestrator does not follow up its pull requests meanwhile. Use this instead of writing \"waiting on #N\" in a report. "+
			"Each clears itself when its pull request merges or closes, or its session ends. Pass empty lists to clear them all. "+
			"Orchestrator keeps them in memory only: after it restarts, set them again if the session still waits.", true,
		map[string]any{
			"sessionId": sessionProp,
			"prs":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Pull requests it waits on to merge: URLs, or #N in the repository of the session's own pull request."},
			"sessions":  map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Ids of live sessions it waits on."},
		}, nil,
		routeTool{method: http.MethodPut, path: "sessions/{sessionId}/blockers"}),
	routed("automation_create", "Create an automation", "Creates a recurring automation that starts a session on a schedule.", true,
		map[string]any{
			"projectId":   stringProp("Project id."),
			"displayName": stringProp("Name."),
			"prompt":      stringProp("What each run does."),
			"kind":        enumProp("Session kind for each run.", "worker", "orchestrator"),
			"timezone":    stringProp("IANA time zone, for example Asia/Kolkata."),
			"cron":        stringProp("Cron schedule. Give cron or rrule."),
			"rrule":       stringProp("RRULE schedule. Give cron or rrule."),
			"harness":     stringProp("Agent id."),
			"model":       stringProp("Model id."),
			"enabled":     map[string]any{"type": "boolean", "description": "Defaults to true."},
		}, []string{"projectId", "displayName", "prompt", "kind", "timezone"},
		routeTool{method: http.MethodPost, path: "automations"}),
	destructive(routed("automation_update", "Update an automation", "Changes an automation. Send only the fields that change; enabled false pauses it.", true,
		map[string]any{
			"automationId": stringProp("Automation id from automation_list."),
			"displayName":  stringProp("Name."),
			"prompt":       stringProp("What each run does."),
			"cron":         stringProp("Cron schedule."),
			"rrule":        stringProp("RRULE schedule."),
			"timezone":     stringProp("IANA time zone."),
			"harness":      stringProp("Agent id."),
			"model":        stringProp("Model id."),
			"enabled":      map[string]any{"type": "boolean", "description": "false pauses the automation."},
		}, []string{"automationId"},
		routeTool{method: http.MethodPatch, path: "automations/{automationId}"})),
	{
		name: "report", title: "Report progress", act: true, ungated: true, session: true,
		desc: "Records a report for this worker's orchestrator. Under Orchestrator V2 use done (finished), blocked (a question, or cannot proceed) " +
			"or waiting (idle on purpose, such as for CI), each with a note; checkpoints and free-form messages are refused there. " +
			"Elsewhere checkpoint, needs_input, stuck and done also work.",
		props: map[string]any{
			"state":      enumProp("What kind of report this is.", "done", "blocked", "waiting", "checkpoint", "needs_input", "stuck"),
			"note":       stringProp("What happened, in one or two sentences. A needs_input note asks a question, with its question mark."),
			"message":    stringProp("A free-form message for the orchestrator. Not taken under Orchestrator V2."),
			"waitingFor": stringProp("With waiting under Orchestrator V2: how long the wait should take, such as 30m (1m to 24h)."),
			"followUpId": stringProp("Id of the orchestrator's follow-up this report answers; the report closes it."),
			"for":        enumProp("Who a needs_input, stuck or blocked report asks. Omitted: the project's orchestrator, unless the note names the user.", "user", "orchestrator"),
		},
		required: []string{"state"},
		call:     callReport,
	},
	connectorTools[0],
	connectorTools[1],
	actionTools[0],
	actionTools[1],
}
