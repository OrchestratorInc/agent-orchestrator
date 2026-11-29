package hermesacp

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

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
	reader := &stateReader{path: path, seen: map[string]int64{}, ended: map[string]bool{}}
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

func TestStoppedChildReportsWhy(t *testing.T) {
	path, db := stateDB(t)
	run(t, db, `INSERT INTO resumable_subagents VALUES ('sa-0-a', 'stopped', '{"session_id": "child-1", "failure_reason": "Stopped by the parent."}')`)
	reader := &stateReader{path: path, seen: map[string]int64{}, ended: map[string]bool{}}
	updates, done := reader.Read(context.Background(), []acpdriver.FollowedLaunch{{ID: "call_6", Result: dispatchResult}})
	if len(updates) != 1 || updates[0].End == nil || updates[0].End.Status != domain.ActivityStatusCancelled || updates[0].End.Report != "Stopped by the parent." || len(done) != 1 {
		t.Fatalf("updates = %+v, done %v", updates, done)
	}
}

func TestAResultThatDispatchedNothingIsNotFollowed(t *testing.T) {
	path, _ := stateDB(t)
	reader := &stateReader{path: path, seen: map[string]int64{}, ended: map[string]bool{}}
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
	if launch.Title != "List the files" || launch.Prompt != "List the files" {
		t.Fatalf("launch = %+v", launch)
	}
}
