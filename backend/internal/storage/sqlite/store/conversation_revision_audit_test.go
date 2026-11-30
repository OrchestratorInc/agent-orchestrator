package store_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A client keeps the conversation rows it already holds and asks the daemon to
// leave out the settled ones when its copies match the daemon's by id, sequence
// and revision (the tail's settledThrough). That is only sound while every
// change to a stored message or activity raises its revision. These tests hold
// the write paths to it.

var (
	rowUpdate     = regexp.MustCompile(`(?is)\bUPDATE\s+(conversation_messages|conversation_activities)\b(.*?)(;|\z)`)
	revisionBump  = regexp.MustCompile(`(?i)\brevision\s*=\s*revision\s*\+\s*1\b`)
	rowReplace    = regexp.MustCompile(`(?is)\bINSERT\s+OR\s+REPLACE\s+INTO\s+(conversation_messages|conversation_activities)\b`)
	rowUpsert     = regexp.MustCompile(`(?is)\bINSERT\s+INTO\s+(conversation_messages|conversation_activities)\b[^;]*\bON\s+CONFLICT\b[^;]*\bDO\s+UPDATE\b[^;]*`)
	goRawSQL      = regexp.MustCompile("`[^`]*`")
	queryNameLine = regexp.MustCompile(`(?m)^-- name: (\w+)`)
)

// Statements that change a row without raising its revision, and why a client
// still cannot keep a stale copy of it.
var rowUpdatesWithoutRevision = map[string]string{
	// While a session adopts its provisioning queue, rows that move get a new
	// conversation and new sequences. A message of a turn left behind (its prompt
	// already reached the target) keeps its coordinates, but its conversation is
	// detached from the session in the same transaction: the session's chat is
	// read from the adopting conversation from then on, so a client that held the
	// row sees another conversation id and reads the whole page.
	"SetConversationMessageDeliveryContent":  "retargets excerpts while a session adopts its provisioning queue; rows that stay behind are in a conversation detached from the session in the same transaction",
	"MoveConversationMessages":               "moves rows to another conversation at new sequences, so a client holding them holds another conversation",
	"MoveConversationActivities":             "moves rows to another conversation at new sequences, so a client holding them holds another conversation",
	"MoveUndispatchedTurnMessagesToBranch":   "changes only branch_id, together with the conversation's active branch, which every tail merge compares",
	"MoveUndispatchedTurnActivitiesToBranch": "changes only branch_id, together with the conversation's active branch, which every tail merge compares",
}

// Migrations with statements that change rows without raising their revision,
// and how many. A migration runs once, while the daemon upgrades and before it
// serves; every client re-reads its conversations in full when it reconnects.
// The branch triggers fill branch_id on a row in the statement that inserts it.
var migrationRowUpdatesWithoutRevision = map[string]int{
	"0087_conversation_branches.sql":                      4, // branch_id backfill, and the insert triggers that fill it
	"0107_recovered_conversation_turns.sql":               1, // the activity insert trigger, recreated
	"0149_reviewer_chat_conversations.sql":                2, // the insert triggers, recreated
	"20261103094403671_backfill_spanning_plan_copies.sql": 2, // one-time spansTurns/superseded backfill
}

func TestConversationRowUpdatesRaiseRevision(t *testing.T) {
	queries, err := filepath.Glob(filepath.Join("..", "queries", "*.sql"))
	if err != nil || len(queries) == 0 {
		t.Fatalf("no query files: %v", err)
	}
	seen := map[string]bool{}
	for _, path := range queries {
		text := readAuditFile(t, path)
		checkNoRowUpserts(t, path, text)
		names := queryNameLine.FindAllStringSubmatchIndex(text, -1)
		for i, match := range names {
			end := len(text)
			if i+1 < len(names) {
				end = names[i+1][0]
			}
			name := text[match[2]:match[3]]
			for _, statement := range rowUpdate.FindAllString(text[match[0]:end], -1) {
				if revisionBump.MatchString(statement) {
					continue
				}
				if _, ok := rowUpdatesWithoutRevision[name]; !ok {
					t.Errorf("%s: query %s changes a conversation row without raising its revision:\n%s", path, name, statement)
				}
				seen[name] = true
			}
		}
	}
	for name := range rowUpdatesWithoutRevision {
		if !seen[name] {
			t.Errorf("allowlisted query %s no longer changes rows without a revision; remove it from the list", name)
		}
	}

	sources, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range sources {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		for _, literal := range goRawSQL.FindAllString(readAuditFile(t, path), -1) {
			checkNoRowUpserts(t, path, literal)
			for _, statement := range rowUpdate.FindAllString(literal, -1) {
				if !revisionBump.MatchString(statement) {
					t.Errorf("%s: raw SQL changes a conversation row without raising its revision:\n%s", path, statement)
				}
			}
		}
	}

	migrations, err := filepath.Glob(filepath.Join("..", "migrations", "*.sql"))
	if err != nil || len(migrations) == 0 {
		t.Fatalf("no migrations: %v", err)
	}
	counts := map[string]int{}
	for _, path := range migrations {
		text := readAuditFile(t, path)
		checkNoRowUpserts(t, path, text)
		for _, statement := range rowUpdate.FindAllString(text, -1) {
			if !revisionBump.MatchString(statement) {
				counts[filepath.Base(path)]++
			}
		}
	}
	for name, count := range counts {
		if want := migrationRowUpdatesWithoutRevision[name]; count != want {
			t.Errorf("migration %s has %d statements that change conversation rows without raising their revision, want %d: raise the revision, or explain here why a client cannot keep a stale copy", name, count, want)
		}
	}
	for name := range migrationRowUpdatesWithoutRevision {
		if counts[name] == 0 {
			t.Errorf("allowlisted migration %s has no such statement any more; remove it from the list", name)
		}
	}
}

func checkNoRowUpserts(t *testing.T, path, text string) {
	t.Helper()
	if rowReplace.MatchString(text) {
		t.Errorf("%s: INSERT OR REPLACE on a conversation row would rewrite it without raising its revision", path)
	}
	for _, statement := range rowUpsert.FindAllString(text, -1) {
		if !revisionBump.MatchString(statement) {
			t.Errorf("%s: an upsert changes a conversation row without raising its revision:\n%s", path, statement)
		}
	}
}

func readAuditFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// installRowRevisionGuard makes the database at dbPath refuse any update that
// changes a stored message or activity while keeping its revision. Moving a row
// to another conversation or sequence is left alone (allowlisted above), and so
// are its update time and its branch. Every store test built on
// conversationFixture runs under it, so a write path that forgets the bump
// fails there with the statement that did it.
func installRowRevisionGuard(t testing.TB, dbPath string) {
	t.Helper()
	if _, err := os.Stat(dbPath); err != nil {
		t.Fatalf("the store's database is not at %s: %v", dbPath, err)
	}
	db, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open %s for the revision guard: %v", dbPath, err)
	}
	defer func() { _ = db.Close() }()
	ctx := context.Background()
	for _, table := range []string{"conversation_messages", "conversation_activities"} {
		columns, err := tableColumns(ctx, db, table)
		if err != nil {
			t.Fatalf("columns of %s: %v", table, err)
		}
		var changed []string
		for _, column := range columns {
			switch column {
			case "revision", "updated_at", "branch_id", "sequence", "conversation_id":
				continue
			}
			changed = append(changed, fmt.Sprintf("NEW.%[1]s IS NOT OLD.%[1]s", column))
		}
		if len(changed) == 0 {
			t.Fatalf("%s has no columns in %s", table, dbPath)
		}
		sort.Strings(changed)
		trigger := fmt.Sprintf(`CREATE TRIGGER test_%[1]s_revision_guard BEFORE UPDATE ON %[1]s
WHEN NEW.revision = OLD.revision AND NEW.sequence = OLD.sequence AND NEW.conversation_id = OLD.conversation_id
  AND (%[2]s)
BEGIN SELECT RAISE(ABORT, '%[1]s row changed without a revision bump'); END`, table, strings.Join(changed, " OR "))
		if _, err := db.ExecContext(ctx, trigger); err != nil {
			t.Fatalf("install the %s revision guard: %v", table, err)
		}
	}
}

func tableColumns(ctx context.Context, db *sql.DB, table string) ([]string, error) {
	rows, err := db.QueryContext(ctx, `SELECT name FROM pragma_table_info(?)`, table)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var columns []string
	for rows.Next() {
		var column string
		if err := rows.Scan(&column); err != nil {
			return nil, err
		}
		columns = append(columns, column)
	}
	return columns, rows.Err()
}

// The guard itself: a change without a bump is refused, the same change with
// one goes through.
func TestRowRevisionGuardRefusesAChangeWithoutABump(t *testing.T) {
	s, session, conversation, dbPath := guardedConversationFixture(t)
	ctx := context.Background()
	if created, err := s.AppendUserMessage(ctx, conversation, session, "gen-1",
		domain.ConversationMessage{ID: "guarded", Origin: domain.MessageOriginHuman, Text: "before"}, "turn-guard", histClock); err != nil || !created {
		t.Fatalf("append message: created=%v err=%v", created, err)
	}
	db, err := sql.Open("sqlite", "file:"+dbPath+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.ExecContext(ctx, `UPDATE conversation_messages SET text = 'after' WHERE id = 'guarded'`); err == nil || !strings.Contains(err.Error(), "without a revision bump") {
		t.Fatalf("a change without a revision bump was not refused: %v", err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE conversation_messages SET text = 'after', revision = revision + 1 WHERE id = 'guarded'`); err != nil {
		t.Fatalf("a change with a revision bump was refused: %v", err)
	}
}
