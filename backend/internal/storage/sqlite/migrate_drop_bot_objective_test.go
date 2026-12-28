//go:build !race

package sqlite

import (
	"database/sql"
	"testing"
)

// Dropping bots.objective keeps every bot and its change events; the Down
// puts the column back, empty, with the trigger that watches it.
func TestDropBotObjectiveUpAndDown(t *testing.T) {
	const (
		before = 20261204100000000
		drop   = 20261204100002889
	)
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO bots (id, name, color, objective, created_at, updated_at) VALUES ('bot-1', 'Ops', 'blue', 'Ship it', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)

	upTo(t, db, drop)
	if botHasObjective(t, db) {
		t.Fatal("bots.objective is still there after Up")
	}
	var name string
	if err := db.QueryRow(`SELECT name FROM bots WHERE id = 'bot-1'`).Scan(&name); err != nil || name != "Ops" {
		t.Fatalf("bot after Up: name=%q err=%v", name, err)
	}
	if got := botUpdatedEvents(t, db, `UPDATE bots SET color = 'red' WHERE id = 'bot-1'`); got != 1 {
		t.Fatalf("bot_updated events after a color change = %d, want 1", got)
	}

	downTo(t, db, before)
	if !botHasObjective(t, db) {
		t.Fatal("bots.objective is missing after Down")
	}
	var objective string
	if err := db.QueryRow(`SELECT objective FROM bots WHERE id = 'bot-1'`).Scan(&objective); err != nil || objective != "" {
		t.Fatalf("objective after Down = %q, err=%v", objective, err)
	}
	if got := botUpdatedEvents(t, db, `UPDATE bots SET objective = 'Again' WHERE id = 'bot-1'`); got != 1 {
		t.Fatalf("bot_updated events after an objective change = %d, want 1", got)
	}
}

func botHasObjective(t *testing.T, db *sql.DB) bool {
	t.Helper()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('bots') WHERE name = 'objective'`).Scan(&n); err != nil {
		t.Fatalf("read bots columns: %v", err)
	}
	return n == 1
}

// botUpdatedEvents runs update and counts the bot_updated events it logged.
func botUpdatedEvents(t *testing.T, db *sql.DB, update string) int {
	t.Helper()
	count := func() int {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM change_log WHERE event_type = 'bot_updated'`).Scan(&n); err != nil {
			t.Fatalf("count bot_updated: %v", err)
		}
		return n
	}
	start := count()
	mustExec(t, db, update)
	return count() - start
}
