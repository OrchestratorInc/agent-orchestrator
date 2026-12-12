package hermesacp

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hermes"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"

	// The pure-Go sqlite driver, registered as "sqlite", that reads state.db.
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
			return newStateReader(filepath.Join(home, "state.db"))
		},
	}
}

// subagentLaunch tells a delegation that spawns children from delegate_task's
// control actions (list, steer, stop), which spawn nothing. A delegation of
// several tasks is a batch: each child it dispatched shows on its own.
func subagentLaunch(call acpdriver.StoredCall) (acpdriver.StoredLaunch, bool) {
	if !strings.HasPrefix(call.Title, delegateTool) {
		return acpdriver.StoredLaunch{}, false
	}
	text := strings.TrimSpace(call.Text)
	launch := acpdriver.StoredLaunch{ToolName: launchTool, Title: titleFrom(call.Title)}
	switch {
	case strings.HasPrefix(text, "Delegating task:"):
		launch.Prompt = strings.TrimSpace(strings.TrimPrefix(text, "Delegating task:"))
	case strings.HasPrefix(text, "Delegating ") && strings.Contains(firstLine(text), " tasks"):
		// "Delegating N tasks", then each task's goal on a numbered line.
		launch.Prompt = text
		count, _ := strconv.Atoi(strings.Fields(firstLine(text))[1])
		launch.Tasks = numberedLines(text)
		launch.Batch = count > 1 || len(launch.Tasks) > 1
	case strings.Contains(text, `"subagent_ids"`) && strings.Contains(text, `"dispatched"`):
		// The result replaced the start text: still the launch it was.
		var result dispatched
		if json.Unmarshal([]byte(text), &result) == nil && result.Status == "dispatched" {
			launch.Children = result.SubagentIDs
			launch.Batch = len(result.SubagentIDs) > 1
		}
	default:
		return acpdriver.StoredLaunch{}, false
	}
	return launch, true
}

// numberedLines are the "1. …" lines of a delegation's start text, in order.
func numberedLines(text string) []string {
	var lines []string
	for _, line := range strings.Split(text, "\n") {
		number, rest, ok := strings.Cut(strings.TrimSpace(line), ". ")
		if !ok || number == "" || strings.Trim(number, "0123456789") != "" {
			continue
		}
		lines = append(lines, strings.TrimSpace(rest))
	}
	return lines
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

// stateReader reads Hermes's state.db. Read and Close are called from one
// goroutine at a time.
type stateReader struct {
	path string
	db   *sql.DB
	// seen is the last message row read, by child session; ended names the
	// children reported.
	seen  map[string]int64
	ended map[string]bool
	// said is each child's last reply, whichever read it came in.
	said map[string]string
	// endedAt is when a child was first seen ended with no summary yet.
	endedAt map[string]time.Time
}

func newStateReader(path string) *stateReader {
	return &stateReader{path: path, seen: map[string]int64{}, ended: map[string]bool{},
		said: map[string]string{}, endedAt: map[string]time.Time{}}
}

const (
	// messagePage is how many of a child's rows one query reads.
	messagePage = 500
	// maxMessagePages bounds the pages one Read takes of a child.
	maxMessagePages = 20
)

// summaryWait is how long an ended child waits for Hermes to write its
// summary before it reports without one.
var summaryWait = 30 * time.Second

type dispatched struct {
	Status       string   `json:"status"`
	DelegationID string   `json:"delegation_id"`
	SubagentIDs  []string `json:"subagent_ids"`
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

// Close closes state.db, which the next Read opens again.
func (r *stateReader) Close() error {
	if r.db == nil {
		return nil
	}
	err := r.db.Close()
	r.db = nil
	return err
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
			childUpdates, ended := r.readChild(ctx, db, launch.ID, result.DelegationID, subagent)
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
// ended and been reported. A child reports only once every row it wrote has
// been read, and once Hermes has written its summary, or summaryWait has
// passed without one.
func (r *stateReader) readChild(ctx context.Context, db *sql.DB, launch, delegation, subagent string) ([]acpdriver.StoredUpdate, bool) {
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
	updates := make([]acpdriver.StoredUpdate, 0, 1)
	caughtUp := true
	if info.SessionID != "" {
		updates, caughtUp = r.readMessages(ctx, db, launch, subagent, info.SessionID)
	}
	status, ended := endStatus(state, info.Outcome)
	if !ended || !caughtUp {
		return updates, false
	}
	report := r.summary(ctx, db, delegation, subagent)
	if report == "" {
		// Hermes writes the summary when it delivers the delegation's result,
		// which can come after the child's record ends.
		first, waiting := r.endedAt[subagent]
		if !waiting {
			r.endedAt[subagent] = time.Now()
			return updates, false
		}
		if time.Since(first) < summaryWait {
			return updates, false
		}
		report = r.said[subagent]
	}
	if report == "" && status != domain.ActivityStatusCompleted {
		report = strings.TrimSpace(info.Failure)
		if report == "" {
			report = "The subagent " + cmpOr(info.Outcome, state) + "."
		}
	}
	r.ended[subagent] = true
	delete(r.endedAt, subagent)
	delete(r.said, subagent)
	return append(updates, acpdriver.StoredUpdate{Launch: launch, Child: subagent,
		End: &acpdriver.StoredEnd{Run: subagent, Status: status, Report: report}}), true
}

func cmpOr(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// readMessages turns the child's new rows into updates, a page at a time, and
// reports whether it read them all: false after a failed query or scan, which
// the next read retries from the row it reached, or when rows are left past
// maxMessagePages.
func (r *stateReader) readMessages(ctx context.Context, db *sql.DB, launch, subagent, session string) ([]acpdriver.StoredUpdate, bool) {
	var out []acpdriver.StoredUpdate
	for range maxMessagePages {
		page, read, ok := r.readMessagePage(ctx, db, launch, subagent, session)
		out = append(out, page...)
		if !ok {
			return out, false
		}
		if read < messagePage {
			return out, true
		}
	}
	return out, false
}

// readMessagePage reads one page of the child's rows past its cursor: the
// updates, how many rows it read, and whether the query and every scan
// succeeded.
func (r *stateReader) readMessagePage(ctx context.Context, db *sql.DB, launch, subagent, session string) ([]acpdriver.StoredUpdate, int, bool) {
	rows, err := db.QueryContext(ctx, `SELECT id, role, COALESCE(content, ''), COALESCE(tool_call_id, ''), COALESCE(tool_calls, ''), COALESCE(tool_name, '')
		FROM messages WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?`, session, r.seen[session], messagePage)
	if err != nil {
		return nil, 0, false
	}
	defer func() { _ = rows.Close() }()
	var out []acpdriver.StoredUpdate
	read := 0
	add := func(update acpsdk.SessionUpdate) {
		out = append(out, acpdriver.StoredUpdate{Launch: launch, Child: subagent, Update: &update})
	}
	for rows.Next() {
		var id int64
		var role, content, toolCallID, toolCalls, toolName string
		if rows.Scan(&id, &role, &content, &toolCallID, &toolCalls, &toolName) != nil {
			return out, read, false
		}
		read++
		r.seen[session] = id
		switch role {
		case "assistant":
			if text := strings.TrimSpace(content); text != "" {
				r.said[subagent] = text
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
			var exit *float64
			if json.Unmarshal([]byte(content), &result) == nil && result["error"] != nil {
				status = acpsdk.ToolCallStatusFailed
			} else if code, failed := failedExit(result); failed {
				status, exit = acpsdk.ToolCallStatusFailed, &code
			}
			output := content
			if text, ok := result["output"].(string); ok {
				output = text
			}
			update := acpsdk.UpdateToolCall(acpsdk.ToolCallId(toolCallID), acpsdk.WithUpdateStatus(status),
				acpsdk.WithUpdateRawOutput(output),
				acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(output))}))
			if exit != nil {
				// The exit code the output text leaves out, as hermes acp reports
				// a terminal's.
				update.ToolCallUpdate.Meta = map[string]any{"terminal_exit": map[string]any{"exit_code": *exit}}
			}
			add(update)
		}
	}
	return out, read, rows.Err() == nil
}

// failedExit is a tool result's exit code, and whether it is a failure: a
// nonzero exit Hermes gives no meaning for. A meaning marks an exit that is not
// a failure, such as grep finding nothing.
func failedExit(result map[string]any) (float64, bool) {
	code, ok := result["exit_code"].(float64)
	if !ok || code == 0 {
		return 0, false
	}
	meaning, _ := result["exit_code_meaning"].(string)
	return code, strings.TrimSpace(meaning) == ""
}

// summary is the child's summary from its delegation's result, if it has one.
// The dispatch names the delegation; without that name, only results that
// list the child are candidates.
func (r *stateReader) summary(ctx context.Context, db *sql.DB, delegation, subagent string) string {
	query, arg := `SELECT COALESCE(result_json, '') FROM async_delegations WHERE delegation_id = ?`, delegation
	if delegation == "" {
		query, arg = `SELECT COALESCE(result_json, '') FROM async_delegations
			WHERE json_valid(result_json) AND EXISTS (
				SELECT 1 FROM json_each(result_json, '$.results') AS item WHERE json_extract(item.value, '$.subagent_id') = ?)
			ORDER BY updated_at DESC LIMIT 4`, subagent
	}
	rows, err := db.QueryContext(ctx, query, arg)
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
	_ = rows.Err() // a failed read finds no summary, as one not yet written
	return ""
}

// endStatus is how a child's run ended, from its record's state and outcome,
// and whether it has. Hermes keeps a run that ended in an error resumable
// (state "resumable", the error in outcome), so a resumable record's outcome
// says how its run ended; a live one ("running", "claimed") has not.
func endStatus(state, outcome string) (domain.ActivityStatus, bool) {
	switch state {
	case "running", "claimed":
		return "", false
	case "completed":
		return domain.ActivityStatusCompleted, true
	case "failed", "error":
		return domain.ActivityStatusFailed, true
	case "stopped", "cancelled", "interrupted", "superseded", "expired":
		return domain.ActivityStatusCancelled, true
	case "resumable":
		switch outcome {
		case "completed":
			return domain.ActivityStatusCompleted, true
		case "interrupted", "cancelled", "stopped":
			return domain.ActivityStatusCancelled, true
		}
		return domain.ActivityStatusFailed, true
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
