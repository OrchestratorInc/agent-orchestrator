package hermesacp

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hermes"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"

	_ "modernc.org/sqlite"
)

// Hermes subagents, filed the way the chat reads Claude's.
//
// `hermes acp` sends a delegation as one delegate_task tool call, titled
// "delegate_task: …" with text "Delegating task: <goal>" or "Delegating N
// tasks", that completes at once with JSON naming the children it dispatched:
// {"status": "dispatched", "delegation_id", "subagent_ids": [...]}. Top-level
// delegations always run in the background: the turn ends, and Hermes delivers
// the result later as a turn of its own. Hermes's ACP adapter forwards none of
// the children's own events. It records them in $HERMES_HOME/state.db:
//
//   - resumable_subagents: subagent_id, state, and record_json with the
//     child's session_id;
//   - messages: the child session's rows, assistant tool_calls, tool results
//     and replies;
//   - async_delegations.result_json: each child's summary, by subagent_id.
//
// The reader opens state.db read-only and turns each child's rows into steps
// under its launch, and its end into a report.

const (
	delegateTool = "delegate_task"
	// launchTool is the name the renderer lists as a launch.
	launchTool = "Task"
)

func storedSubagents() *acpdriver.StoredSubagents {
	return &acpdriver.StoredSubagents{
		Launch: subagentLaunch,
		Open: func(cfg acpdriver.LaunchConfig, session string) acpdriver.StoredSubagentReader {
			home, err := hermes.ResolveHome(cfg.Env)
			if err != nil || home == "" {
				return nil
			}
			return &stateReader{path: filepath.Join(home, "state.db"), seen: map[string]int64{}, ended: map[string]bool{}}
		},
	}
}

// subagentLaunch tells a delegation that spawns children from delegate_task's
// control actions (list, steer, stop), which spawn nothing.
func subagentLaunch(call acpdriver.StoredCall) (acpdriver.StoredLaunch, bool) {
	if !strings.HasPrefix(call.Title, delegateTool) {
		return acpdriver.StoredLaunch{}, false
	}
	text := strings.TrimSpace(call.Text)
	var goal string
	switch {
	case strings.HasPrefix(text, "Delegating task:"):
		goal = strings.TrimSpace(strings.TrimPrefix(text, "Delegating task:"))
	case strings.HasPrefix(text, "Delegating ") && strings.Contains(firstLine(text), " tasks"):
		goal = text
	case strings.Contains(text, `"subagent_ids"`) && strings.Contains(text, `"dispatched"`):
		// The result replaced the start text: still the launch it was.
		return acpdriver.StoredLaunch{ToolName: launchTool, Title: titleFrom(call.Title)}, true
	default:
		return acpdriver.StoredLaunch{}, false
	}
	return acpdriver.StoredLaunch{ToolName: launchTool, Title: titleFrom(call.Title), Prompt: goal}, true
}

// titleFrom is the delegation's goal as Hermes titles it.
func titleFrom(title string) string {
	title = strings.TrimSpace(strings.TrimPrefix(title, delegateTool))
	return strings.TrimSpace(strings.TrimPrefix(title, ":"))
}

func firstLine(text string) string {
	line, _, _ := strings.Cut(text, "\n")
	return line
}

// stateReader reads Hermes's state.db. Read is called from one goroutine at a
// time.
type stateReader struct {
	path string
	db   *sql.DB
	// seen is the last message row read, by child session; ended names the
	// children reported.
	seen  map[string]int64
	ended map[string]bool
}

type dispatched struct {
	Status      string   `json:"status"`
	SubagentIDs []string `json:"subagent_ids"`
}

func (r *stateReader) open() *sql.DB {
	if r.db == nil {
		u := url.URL{Scheme: "file", Path: filepath.ToSlash(r.path)}
		db, err := sql.Open("sqlite", u.String()+"?mode=ro&_pragma=busy_timeout(1000)&_pragma=query_only(1)")
		if err != nil {
			return nil
		}
		db.SetMaxOpenConns(1)
		r.db = db
	}
	return r.db
}

func (r *stateReader) Read(ctx context.Context, launches []acpdriver.FollowedLaunch) ([]acpdriver.StoredUpdate, []string) {
	db := r.open()
	if db == nil {
		return nil, nil
	}
	var updates []acpdriver.StoredUpdate
	var done []string
	for _, launch := range launches {
		var result dispatched
		if json.Unmarshal([]byte(strings.TrimSpace(launch.Result)), &result) != nil || result.Status != "dispatched" || len(result.SubagentIDs) == 0 {
			// Not a dispatch (refused, or a control action): nothing to follow.
			done = append(done, launch.ID)
			continue
		}
		allEnded := true
		for _, subagent := range result.SubagentIDs {
			childUpdates, ended := r.readChild(ctx, db, launch.ID, subagent)
			updates = append(updates, childUpdates...)
			allEnded = allEnded && ended
		}
		if allEnded {
			done = append(done, launch.ID)
		}
	}
	return updates, done
}

// readChild returns what subagent did since the last read, and whether it has
// ended and been reported.
func (r *stateReader) readChild(ctx context.Context, db *sql.DB, launch, subagent string) ([]acpdriver.StoredUpdate, bool) {
	if r.ended[subagent] {
		return nil, true
	}
	var state, record string
	if db.QueryRowContext(ctx, `SELECT state, record_json FROM resumable_subagents WHERE subagent_id = ?`, subagent).Scan(&state, &record) != nil {
		return nil, false
	}
	var info struct {
		SessionID string `json:"session_id"`
		Outcome   string `json:"outcome"`
		Failure   string `json:"failure_reason"`
	}
	_ = json.Unmarshal([]byte(record), &info)
	var updates []acpdriver.StoredUpdate
	said := ""
	if info.SessionID != "" {
		var rows []acpdriver.StoredUpdate
		rows, said = r.readMessages(ctx, db, launch, subagent, info.SessionID)
		updates = append(updates, rows...)
	}
	status, ended := endStatus(state)
	if !ended {
		return updates, false
	}
	report := r.summary(ctx, db, subagent)
	if report == "" {
		report = said
	}
	if report == "" && status != domain.ActivityStatusCompleted {
		report = strings.TrimSpace(info.Failure)
		if report == "" {
			report = "The subagent " + state + "."
		}
	}
	r.ended[subagent] = true
	return append(updates, acpdriver.StoredUpdate{Launch: launch, Child: subagent,
		End: &acpdriver.StoredEnd{Run: subagent, Status: status, Report: report}}), true
}

// readMessages turns the child's new rows into updates, and returns its last
// reply so far.
func (r *stateReader) readMessages(ctx context.Context, db *sql.DB, launch, subagent, session string) ([]acpdriver.StoredUpdate, string) {
	rows, err := db.QueryContext(ctx, `SELECT id, role, COALESCE(content, ''), COALESCE(tool_call_id, ''), COALESCE(tool_calls, ''), COALESCE(tool_name, '')
		FROM messages WHERE session_id = ? AND id > ? ORDER BY id LIMIT 500`, session, r.seen[session])
	if err != nil {
		return nil, ""
	}
	defer func() { _ = rows.Close() }()
	var out []acpdriver.StoredUpdate
	said := ""
	add := func(update acpsdk.SessionUpdate) {
		out = append(out, acpdriver.StoredUpdate{Launch: launch, Child: subagent, Update: &update})
	}
	for rows.Next() {
		var id int64
		var role, content, toolCallID, toolCalls, toolName string
		if rows.Scan(&id, &role, &content, &toolCallID, &toolCalls, &toolName) != nil {
			break
		}
		r.seen[session] = id
		switch role {
		case "assistant":
			if text := strings.TrimSpace(content); text != "" {
				said = text
				update := acpsdk.UpdateAgentMessageText(text)
				messageID := "m" + strconv.FormatInt(id, 10)
				update.AgentMessageChunk.MessageId = &messageID
				add(update)
			}
			var calls []struct {
				ID       string `json:"id"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			}
			if toolCalls != "" && json.Unmarshal([]byte(toolCalls), &calls) == nil {
				for _, call := range calls {
					if call.ID == "" {
						continue
					}
					var args map[string]any
					_ = json.Unmarshal([]byte(call.Function.Arguments), &args)
					add(acpsdk.StartToolCall(acpsdk.ToolCallId(call.ID), toolTitle(call.Function.Name, args),
						acpsdk.WithStartKind(toolKind(call.Function.Name)), acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress),
						acpsdk.WithStartRawInput(args)))
				}
			}
		case "tool":
			if toolCallID == "" {
				continue
			}
			status := acpsdk.ToolCallStatusCompleted
			var result map[string]any
			if json.Unmarshal([]byte(content), &result) == nil && result["error"] != nil {
				status = acpsdk.ToolCallStatusFailed
			}
			output := content
			if text, ok := result["output"].(string); ok {
				output = text
			}
			add(acpsdk.UpdateToolCall(acpsdk.ToolCallId(toolCallID), acpsdk.WithUpdateStatus(status),
				acpsdk.WithUpdateRawOutput(output),
				acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(output))})))
		}
	}
	return out, said
}

// summary is the child's summary from its delegation's result, if it has one.
func (r *stateReader) summary(ctx context.Context, db *sql.DB, subagent string) string {
	rows, err := db.QueryContext(ctx, `SELECT COALESCE(result_json, '') FROM async_delegations WHERE result_json LIKE ? ORDER BY updated_at DESC LIMIT 4`,
		"%"+subagent+"%")
	if err != nil {
		return ""
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) != nil {
			return ""
		}
		var result struct {
			Results []struct {
				SubagentID string `json:"subagent_id"`
				Summary    string `json:"summary"`
			} `json:"results"`
		}
		if json.Unmarshal([]byte(raw), &result) != nil {
			continue
		}
		for _, item := range result.Results {
			if item.SubagentID == subagent && strings.TrimSpace(item.Summary) != "" {
				return strings.TrimSpace(item.Summary)
			}
		}
	}
	return ""
}

func endStatus(state string) (domain.ActivityStatus, bool) {
	switch state {
	case "completed":
		return domain.ActivityStatusCompleted, true
	case "failed", "error":
		return domain.ActivityStatusFailed, true
	case "stopped", "cancelled", "interrupted":
		return domain.ActivityStatusCancelled, true
	}
	return "", false
}

func toolTitle(name string, args map[string]any) string {
	if command, _ := args["command"].(string); command != "" {
		return command
	}
	if path, _ := args["path"].(string); path != "" {
		return name + " " + path
	}
	return name
}

// toolKind matches the kind hermes acp gives the same tool.
func toolKind(name string) acpsdk.ToolKind {
	switch name {
	case "terminal", "execute_code", "process":
		return acpsdk.ToolKindExecute
	case "read_file", "search_files":
		return acpsdk.ToolKindRead
	case "write_file", "patch":
		return acpsdk.ToolKindEdit
	case "web_search", "web_extract":
		return acpsdk.ToolKindFetch
	}
	return acpsdk.ToolKindOther
}
