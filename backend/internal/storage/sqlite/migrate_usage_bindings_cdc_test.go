package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

func TestUsageBindingsCDCUpdateOnlyOnStateOrErrorChange(t *testing.T) {
	ctx := context.Background()
	db := openMigratedTestDB(t)
	if _, err := db.Exec(`
INSERT INTO projects (id, path, display_name, registered_at)
VALUES ('cdc-project', '/tmp/cdc-project', 'cdc-project', CURRENT_TIMESTAMP);
INSERT INTO sessions (id, project_id, num, harness, activity_last_at, workspace_path, branch, created_at, updated_at)
VALUES ('cdc-session', 'cdc-project', 1, 'codex', CURRENT_TIMESTAMP, '/tmp/cdc-session', 'test', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`); err != nil {
		t.Fatal(err)
	}
	q := gen.New(db)
	now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	tick := func() time.Time { now = now.Add(time.Second); return now }
	upsert := func(state domain.UsageBindingState, errCode string) gen.UsageBinding {
		t.Helper()
		b, err := q.UpsertUsageBinding(ctx, gen.UpsertUsageBindingParams{
			SessionID: "cdc-session", Harness: "codex", NativeRootID: "root",
			State: state, LastErrorCode: errCode, UpdatedAt: tick(),
		})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	var id int64
	update := func(state domain.UsageBindingState, errCode string) {
		t.Helper()
		n, err := q.UpdateUsageBinding(ctx, gen.UpdateUsageBindingParams{
			State: string(state), LastErrorCode: errCode, UpdatedAt: tick(), ID: id,
		})
		if err != nil || n != 1 {
			t.Fatalf("update to %s/%q: rows=%d err=%v", state, errCode, n, err)
		}
	}
	noise := func(state domain.UsageBindingState, errCode string) {
		t.Helper()
		for range 50 {
			if err := q.TouchUsageBinding(ctx, gen.TouchUsageBindingParams{UpdatedAt: tick(), ID: id}); err != nil {
				t.Fatal(err)
			}
			upsert(state, errCode)
		}
	}
	events := func() int {
		t.Helper()
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM change_log WHERE session_id = 'cdc-session' AND event_type = 'session_updated'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	step := func(name string, want int, write func()) {
		t.Helper()
		before := events()
		write()
		if got := events() - before; got != want {
			t.Fatalf("%s: %d session_updated rows, want %d", name, got, want)
		}
	}

	step("insert discovering", 1, func() { id = upsert(domain.UsageBindingDiscovering, "").ID })
	step("touch and same-value upsert while discovering", 0, func() { noise(domain.UsageBindingDiscovering, "") })
	step("discovering -> active", 1, func() { upsert(domain.UsageBindingActive, "") })
	step("touch and same-value upsert while active", 0, func() { noise(domain.UsageBindingActive, "") })
	step("error '' -> rate_limited", 1, func() { update("", "rate_limited") })
	step("touch and same-value upsert while rate_limited", 0, func() { noise(domain.UsageBindingActive, "rate_limited") })
	step("error rate_limited -> ''", 1, func() { update("", "") })
	step("active -> finalizing", 1, func() { update(domain.UsageBindingFinalizing, "") })
	step("finalizing -> complete", 1, func() { update(domain.UsageBindingComplete, "") })
	step("touch after complete", 0, func() {
		if err := q.TouchUsageBinding(ctx, gen.TouchUsageBindingParams{UpdatedAt: tick(), ID: id}); err != nil {
			t.Fatal(err)
		}
	})
}
