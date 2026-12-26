package hermesacp

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// The rows below are what Hermes wrote to state.db for one delegated child in
// a capture against a local fake model, trimmed to the columns AO reads.

const dispatchResult = `{"status": "dispatched", "mode": "background", "count": 1, "delegation_id": "deleg_1", "subagent_ids": ["sa-0-a"]}`

func stateDB(t *testing.T) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "state.db")
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	for _, statement := range []string{
		`CREATE TABLE resumable_subagents (subagent_id TEXT PRIMARY KEY, state TEXT NOT NULL, record_json TEXT NOT NULL)`,
		`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT,
			tool_call_id TEXT, tool_calls TEXT, tool_name TEXT)`,
		`CREATE TABLE async_delegations (delegation_id TEXT PRIMARY KEY, result_json TEXT, updated_at REAL NOT NULL)`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	return path, db
}

func run(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

func TestChildRowsFileUnderTheirLaunchAndEndInItsSummary(t *testing.T) {
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'running', '{"session_id": "child-1", "subagent_id": "sa-0-a"}')`)
	run(t, db, `INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'user', 'List the files.')`)
	run(t, db, `INSERT INTO messages (session_id, role, tool_calls) VALUES ('child-1', 'assistant',
		'[{"id": "call_12", "type": "function", "function": {"name": "terminal", "arguments": "{\"command\": \"ls\"}"}}]')`)
	reader := newStateReader(path)
	launch := []acpdriver.FollowedLaunch{{ID: "call_6", Result: dispatchResult}}

	first, done := reader.Read(context.Background(), launch)
	if len(done) != 0 || len(first) != 1 || first[0].Update == nil || first[0].Update.ToolCall == nil {
		t.Fatalf("first read = %+v, done %v; want the running child's tool call", first, done)
	}
	call := first[0].Update.ToolCall
	if first[0].Launch != "call_6" || first[0].Child != "sa-0-a" || call.ToolCallId != "call_12" || call.Title != "ls" || call.Kind != acpsdk.ToolKindExecute {
		t.Fatalf("child call = %+v %+v", first[0], call)
	}

	run(t, db, `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name) VALUES ('child-1', 'tool',
		'{"output": "README.md", "exit_code": 0, "error": null}', 'call_12', 'terminal')`)
	run(t, db, `INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'assistant', 'The folder holds README.md.')`)
	run(t, db, `UPDATE resumable_subagents SET state = 'completed'`)
	run(t, db, `INSERT INTO async_delegations VALUES ('deleg_1', '{"results": [{"task_index": 0, "status": "completed", "summary": "Only README.md.", "subagent_id": "sa-0-a"}]}', 1)`)
	second, done := reader.Read(context.Background(), launch)
	if len(second) != 3 {
		t.Fatalf("second read = %d updates, want result, reply, end", len(second))
	}
	if result := second[0].Update.ToolCallUpdate; result == nil || *result.Status != acpsdk.ToolCallStatusCompleted || result.RawOutput != "README.md" {
		t.Fatalf("result = %+v", second[0].Update)
	}
	if reply := second[1].Update.AgentMessageChunk; reply == nil || reply.Content.Text.Text != "The folder holds README.md." || reply.MessageId == nil {
		t.Fatalf("reply = %+v", second[1].Update)
	}
	if end := second[2].End; end == nil || end.Status != domain.ActivityStatusCompleted || end.Report != "Only README.md." {
		t.Fatalf("end = %+v; want the delegation's summary", second[2].End)
	}
	if len(done) != 1 || done[0] != "call_6" {
		t.Fatalf("done = %v; the launch's only child ended", done)
	}
	if again, _ := reader.Read(context.Background(), launch); len(again) != 0 {
		t.Fatalf("an ended child must not report again, got %+v", again)
	}
}

func noSummaryWait(t *testing.T) {
	t.Helper()
	saved := summaryWait
	summaryWait = 0
	t.Cleanup(func() { summaryWait = saved })
}

func TestStoppedChildReportsWhy(t *testing.T) {
	noSummaryWait(t)
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'stopped', '{"session_id": "child-1", "failure_reason": "Stopped by the parent."}')`)
	reader := newStateReader(path)
	reader.Read(context.Background(), []acpdriver.FollowedLaunch{{ID: "call_6", Result: dispatchResult}})
	updates, done := reader.Read(context.Background(), []acpdriver.FollowedLaunch{{ID: "call_6", Result: dispatchResult}})
	if len(updates) != 1 || updates[0].End == nil || updates[0].End.Status != domain.ActivityStatusCancelled || updates[0].End.Report != "Stopped by the parent." || len(done) != 1 {
		t.Fatalf("updates = %+v, done %v", updates, done)
	}
}

func TestAResultThatDispatchedNothingIsNotFollowed(t *testing.T) {
	path, _ := stateDB(t)
	reader := newStateReader(path)
	_, done := reader.Read(context.Background(), []acpdriver.FollowedLaunch{{ID: "call_7", Result: `{"error": "Unknown subagent"}`}})
	if len(done) != 1 || done[0] != "call_7" {
		t.Fatalf("done = %v; a launch that dispatched nothing ends at once", done)
	}
}

func TestDelegationsThatSpawnAreLaunches(t *testing.T) {
	for _, test := range []struct {
		call acpdriver.StoredCall
		want bool
	}{
		{acpdriver.StoredCall{Title: "delegate_task: 1 tasks: List the files", Text: "Delegating 1 tasks\n\n1. List the files"}, true},
		{acpdriver.StoredCall{Title: "delegate_task: List the files", Text: "Delegating task: List the files"}, true},
		{acpdriver.StoredCall{Title: "delegate_task: 1 tasks: List the files", Text: dispatchResult}, true},
		{acpdriver.StoredCall{Title: "delegate_task", Text: "Delegating task"}, false},
		{acpdriver.StoredCall{Title: "terminal: ls", Text: "$ ls"}, false},
	} {
		launch, ok := subagentLaunch(test.call)
		if ok != test.want || (ok && launch.ToolName != "Task") {
			t.Errorf("%+v = %+v %v, want %v", test.call, launch, ok, test.want)
		}
	}
	launch, _ := subagentLaunch(acpdriver.StoredCall{Title: "delegate_task: List the files", Text: "Delegating task: List the files"})
	if launch.Title != "List the files" || launch.Prompt != "List the files" || launch.Batch {
		t.Fatalf("launch = %+v", launch)
	}
	single, _ := subagentLaunch(acpdriver.StoredCall{Title: "delegate_task: 1 tasks: List the files", Text: dispatchResult})
	if single.Batch || len(single.Children) != 1 || single.Children[0] != "sa-0-a" {
		t.Fatalf("single dispatch = %+v; want its one child, not a batch", single)
	}
}

func TestADelegationOfSeveralTasksIsABatchOfItsChildren(t *testing.T) {
	start, ok := subagentLaunch(acpdriver.StoredCall{Title: "delegate_task: 2 tasks: Read A | Read B", Text: "Delegating 2 tasks\n\n1. Read A\n2. Read B"})
	if !ok || !start.Batch || len(start.Tasks) != 2 || start.Tasks[0] != "Read A" || start.Tasks[1] != "Read B" {
		t.Fatalf("start = %+v %v; want a batch with each task's goal", start, ok)
	}
	result, ok := subagentLaunch(acpdriver.StoredCall{Title: "delegate_task: 2 tasks: Read A | Read B",
		Text: `{"status": "dispatched", "delegation_id": "deleg_2", "subagent_ids": ["sa-0-a", "sa-1-b"]}`})
	if !ok || !result.Batch || len(result.Children) != 2 || result.Children[1] != "sa-1-b" {
		t.Fatalf("result = %+v %v; want a batch naming both children in order", result, ok)
	}
}

var launch6 = []acpdriver.FollowedLaunch{{ID: "call_6", Result: dispatchResult}}

func ends(updates []acpdriver.StoredUpdate) []*acpdriver.StoredEnd {
	var out []*acpdriver.StoredEnd
	for _, update := range updates {
		if update.End != nil {
			out = append(out, update.End)
		}
	}
	return out
}

func TestAFailedRunKeptResumableReportsAsFailed(t *testing.T) {
	noSummaryWait(t)
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'resumable', '{"session_id": "child-1", "outcome": "failed", "failure_reason": "rate_limit"}')`)
	reader := newStateReader(path)
	reader.Read(context.Background(), launch6)
	updates, done := reader.Read(context.Background(), launch6)
	if got := ends(updates); len(got) != 1 || got[0].Status != domain.ActivityStatusFailed || got[0].Report != "rate_limit" || len(done) != 1 {
		t.Fatalf("ends = %+v, done %v; want a failed report", got, done)
	}
	for _, state := range []string{"running", "claimed"} {
		if _, ended := endStatus(state, "failed"); ended {
			t.Errorf("a %s child must stay pending", state)
		}
	}
}

func TestAnEndedChildWaitsForItsSummary(t *testing.T) {
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'completed', '{"session_id": "child-1"}')`)
	run(t, db, `INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'assistant', 'Draft answer.')`)
	reader := newStateReader(path)
	first, done := reader.Read(context.Background(), launch6)
	if len(ends(first)) != 0 || len(done) != 0 {
		t.Fatalf("first = %+v; an ended child with no summary yet must wait", first)
	}
	// The reply was read already; the summary, written later, is the report.
	run(t, db, `INSERT INTO async_delegations VALUES ('deleg_1', '{"results": [{"summary": "Final answer.", "subagent_id": "sa-0-a"}]}', 1)`)
	second, done := reader.Read(context.Background(), launch6)
	if got := ends(second); len(got) != 1 || got[0].Report != "Final answer." || len(done) != 1 {
		t.Fatalf("ends = %+v; want the summary Hermes wrote after the child ended", got)
	}
}

func TestAReplyKeepsItsCodeIndentation(t *testing.T) {
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'running', '{"session_id": "child-1"}')`)
	run(t, db, `INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'assistant', '    print(42)'), ('child-1', 'assistant', '  ')`)
	updates, _ := newStateReader(path).Read(context.Background(), launch6)
	if len(updates) != 1 {
		t.Fatalf("updates = %+v; want only the nonblank reply", updates)
	}
	if reply := updates[0].Update.AgentMessageChunk; reply == nil || reply.Content.Text.Text != "    print(42)" {
		t.Fatalf("reply = %+v; want the indented code line as written", updates[0].Update)
	}
}

func TestWithNoSummaryTheLastReplyFromAnEarlierReadIsTheReport(t *testing.T) {
	path, db := stateDB(t)
	saved := summaryWait
	summaryWait = 10 * time.Millisecond
	t.Cleanup(func() { summaryWait = saved })
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'running', '{"session_id": "child-1"}')`)
	run(t, db, `INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'assistant', 'Only README.md.')`)
	reader := newStateReader(path)
	reader.Read(context.Background(), launch6)
	run(t, db, `UPDATE resumable_subagents SET state = 'completed'`)
	reader.Read(context.Background(), launch6)
	time.Sleep(20 * time.Millisecond)
	updates, _ := reader.Read(context.Background(), launch6)
	if got := ends(updates); len(got) != 1 || got[0].Report != "Only README.md." {
		t.Fatalf("ends = %+v; want the reply an earlier read took", got)
	}
}

func TestAChildReportsOnlyAfterEveryRowIsRead(t *testing.T) {
	noSummaryWait(t)
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'completed', '{"session_id": "child-1"}')`)
	rows := messagePage*maxMessagePages + 3
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := range rows {
		if _, err := tx.Exec(`INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'assistant', ?)`, fmt.Sprintf("step %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	reader := newStateReader(path)
	first, done := reader.Read(context.Background(), launch6)
	if len(first) != messagePage*maxMessagePages || len(ends(first)) != 0 || len(done) != 0 {
		t.Fatalf("first read = %d updates, %d ends, done %v; want full pages and no report", len(first), len(ends(first)), done)
	}
	// The rest of the backlog comes next, in order, still with no report.
	rest, done := reader.Read(context.Background(), launch6)
	if len(rest) != 3 || len(ends(rest)) != 0 || len(done) != 0 {
		t.Fatalf("second read = %d updates, %d ends, done %v; want the last three rows and no report", len(rest), len(ends(rest)), done)
	}
	for i, update := range rest {
		want := fmt.Sprintf("step %d", messagePage*maxMessagePages+i)
		if chunk := update.Update.AgentMessageChunk; chunk == nil || chunk.Content.Text.Text != want {
			t.Fatalf("row %d = %+v; want %q", i, update.Update, want)
		}
	}
	updates, done := reader.Read(context.Background(), launch6)
	if got := ends(updates); len(updates) != 1 || len(got) != 1 || got[0].Report != fmt.Sprintf("step %d", rows-1) || len(done) != 1 {
		t.Fatalf("ends = %+v, done %v; want only the report, the final reply, once the backlog is read", got, done)
	}
}

func TestAFailedExitIsAFailedStepAndAMeaningfulOneIsNot(t *testing.T) {
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'running', '{"session_id": "child-1"}')`)
	for _, row := range [][2]string{
		{"call_1", `{"output": "no such file", "exit_code": 2, "error": null}`},
		{"call_2", `{"output": "", "exit_code": 1, "exit_code_meaning": "No matches found", "error": null}`},
		{"call_3", `{"output": "ok", "exit_code": 0, "error": null}`},
	} {
		run(t, db, `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name) VALUES ('child-1', 'tool', ?, ?, 'terminal')`, row[1], row[0])
	}
	updates, _ := newStateReader(path).Read(context.Background(), launch6)
	if len(updates) != 3 {
		t.Fatalf("updates = %+v", updates)
	}
	failed := updates[0].Update.ToolCallUpdate
	if *failed.Status != acpsdk.ToolCallStatusFailed || failed.RawOutput != "no such file" {
		t.Fatalf("failed exit = %+v; want Failed with its output", failed)
	}
	if exit, _ := failed.Meta["terminal_exit"].(map[string]any); exit["exit_code"] != float64(2) {
		t.Fatalf("failed exit meta = %v; want its exit code kept", failed.Meta)
	}
	for _, update := range updates[1:] {
		if call := update.Update.ToolCallUpdate; *call.Status != acpsdk.ToolCallStatusCompleted || call.Meta != nil {
			t.Fatalf("%s = %+v; want Completed", call.ToolCallId, call)
		}
	}
}

func TestTheSummaryIsTheChildsDelegationsEvenUnderNewerMentions(t *testing.T) {
	noSummaryWait(t)
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'completed', '{"session_id": "child-1"}')`)
	run(t, db, `INSERT INTO async_delegations VALUES ('deleg_1', '{"results": [{"summary": "Mine.", "subagent_id": "sa-0-a"}]}', 1)`)
	for i := range 5 {
		run(t, db, `INSERT INTO async_delegations VALUES (?, '{"results": [{"summary": "About sa-0-a.", "subagent_id": "sa-9-z"}]}', ?)`,
			fmt.Sprintf("deleg_later_%d", i), 10+i)
	}
	for _, launch := range [][]acpdriver.FollowedLaunch{
		launch6,
		// A dispatch with no delegation id still finds the result listing the child.
		{{ID: "call_7", Result: `{"status": "dispatched", "subagent_ids": ["sa-0-a"]}`}},
	} {
		reader := newStateReader(path)
		updates, _ := reader.Read(context.Background(), launch)
		if got := ends(updates); len(got) != 1 || got[0].Report != "Mine." {
			t.Fatalf("%s ends = %+v; want the child's own summary", launch[0].ID, got)
		}
	}
}

func TestCloseReleasesStateDBAndReadOpensItAgain(t *testing.T) {
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'running', '{"session_id": "child-1"}')`)
	reader := newStateReader(path)
	reader.Read(context.Background(), launch6)
	if reader.db == nil {
		t.Fatal("a read must open state.db")
	}
	if err := reader.Close(); err != nil || reader.db != nil {
		t.Fatalf("close = %v, db %v", err, reader.db)
	}
	run(t, db, `INSERT INTO messages (session_id, role, content) VALUES ('child-1', 'assistant', 'Hi.')`)
	if updates, _ := reader.Read(context.Background(), launch6); len(updates) != 1 {
		t.Fatalf("after close, read = %+v; want it to open state.db again", updates)
	}
}
