package sqlite

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestRepairPreservesSessionRevisionAndChangeLog(t *testing.T) {
	db := openMigratedTestDB(t)
	const legacy = "2026-10-21 09:00:00.123456789 +0530 IST"
	_, err := db.Exec(`INSERT INTO sessions(id,num,harness,activity_state,activity_last_at,is_terminated,created_at,updated_at,latest_user_prompt_at,latest_interaction_at)
VALUES('preserved',1,'aider','idle',?,0,?,?,?,?);`, legacy, legacy, legacy, legacy, legacy)
	if err != nil {
		t.Fatal(err)
	}
	state := func() [3]int64 {
		t.Helper()
		var values [3]int64
		if err := db.QueryRow(`SELECT revision,(SELECT count(*) FROM change_log),COALESCE((SELECT seq FROM sqlite_sequence WHERE name='change_log'),-1) FROM sessions WHERE id='preserved'`).Scan(&values[0], &values[1], &values[2]); err != nil {
			t.Fatal(err)
		}
		return values
	}
	for _, name := range []string{"normal", "missing sequence", "validation error", "cleanup error"} {
		t.Run(name, func(t *testing.T) {
			if _, err := db.Exec(`UPDATE sessions SET activity_last_at=?,created_at=?,updated_at=?,latest_user_prompt_at=?,latest_interaction_at=? WHERE id='preserved'`, legacy, legacy, legacy, legacy, legacy); err != nil {
				t.Fatal(err)
			}
			if name == "missing sequence" {
				if _, err := db.Exec(`DELETE FROM sqlite_sequence WHERE name='change_log'`); err != nil {
					t.Fatal(err)
				}
			}
			if name == "validation error" {
				if _, err := db.Exec(`CREATE TRIGGER keep_validation BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'validation retained'); END`); err != nil {
					t.Fatal(err)
				}
				defer func() {
					if _, err := db.Exec(`DROP TRIGGER keep_validation`); err != nil {
						t.Fatal(err)
					}
				}()
			}
			if name == "cleanup error" {
				if _, err := db.Exec(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON change_log BEGIN SELECT RAISE(ABORT,'cleanup retained'); END`); err != nil {
					t.Fatal(err)
				}
			}
			before := state()
			var beforeTime string
			if err := db.QueryRow(`SELECT CAST(updated_at AS TEXT) FROM sessions WHERE id='preserved'`).Scan(&beforeTime); err != nil {
				t.Fatal(err)
			}
			err = repairTimestamps(context.Background(), db)
			if strings.HasSuffix(name, "error") {
				want := strings.TrimSuffix(name, " error") + " retained"
				if err == nil || !strings.Contains(err.Error(), want) {
					t.Fatalf("%s was not retained: %v", name, err)
				}
				var afterTime string
				if err := db.QueryRow(`SELECT CAST(updated_at AS TEXT) FROM sessions WHERE id='preserved'`).Scan(&afterTime); err != nil || afterTime != beforeTime {
					t.Fatalf("failed repair changed timestamp from %q to %q: %v", beforeTime, afterTime, err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if after := state(); after != before {
				t.Fatalf("representation-only repair changed [session revision, change-log rows, change-log sequence] from %v to %v", before, after)
			}
		})
	}
}

func TestPointTimestampNormalizationPreservesNoOpFacts(t *testing.T) {
	dir := t.TempDir()
	db := openMigratedTestDBIn(t, dir)
	if _, err := db.Exec(`INSERT INTO sessions(id,num,harness,activity_state,activity_last_at,is_terminated,created_at,updated_at,latest_interaction_at) VALUES('ended',1,'aider','idle',CURRENT_TIMESTAMP,1,CURRENT_TIMESTAMP,'2026-10-21 09:00:00 +0530 IST','2026-10-21 09:00:00 +0530 IST')`); err != nil {
		t.Fatal(err)
	}
	columns, err := timestampColumns(context.Background(), db)
	if err != nil {
		t.Fatal(err)
	}
	if err := prepareTimestampProgress(context.Background(), db, columns); err != nil {
		t.Fatal(err)
	}
	s, err := OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	facts := func() string {
		var value string
		if err := db.QueryRow(`SELECT json_array(revision,(SELECT json_group_array(json_array(seq,event_type,payload,CAST(created_at AS TEXT))) FROM change_log)) FROM sessions WHERE id='ended'`).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	before := facts()
	if err := s.RecordSessionInteraction(context.Background(), "ended", "", time.Date(2026, 10, 21, 4, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	if after := facts(); after != before {
		t.Fatalf("no-op normalization published facts: %s -> %s", before, after)
	}
	var normalized string
	if err := db.QueryRow(`SELECT CAST(updated_at AS TEXT) FROM sessions WHERE id='ended'`).Scan(&normalized); err != nil || normalized != "2026-10-21 03:30:00 +0000 UTC" {
		t.Fatalf("point normalization did not run with progress triggers installed: %q %v", normalized, err)
	}
	var paused int
	if err := db.QueryRow(`SELECT paused FROM timestamp_repair_control WHERE id=1`).Scan(&paused); err != nil || paused != 0 {
		t.Fatalf("point normalization left progress tracking paused: paused=%d err=%v", paused, err)
	}
}

func TestUnexpectedTimestampTriggerWriteRollsBackAndBlocksStartup(t *testing.T) {
	dir := t.TempDir()
	db := openMigratedTestDBIn(t, dir)
	if _, err := db.Exec(`CREATE TABLE unrelated(value INTEGER);INSERT INTO unrelated VALUES(0);
 INSERT INTO sessions(id,num,harness,activity_state,activity_last_at,is_terminated,created_at,updated_at) VALUES('guarded',1,'aider','idle',CURRENT_TIMESTAMP,0,'2026-10-21 09:00:00 +0530 IST','2026-10-21 09:00:00 +0530 IST');
 CREATE TRIGGER unexpected_timestamp_write AFTER UPDATE ON sessions BEGIN UPDATE unrelated SET value=value+1;END;`); err != nil {
		t.Fatal(err)
	}
	if err := repairTimestamps(context.Background(), db); err == nil || !strings.Contains(err.Error(), "unexpected timestamp repair writes") {
		t.Fatalf("unexpected write accepted: %v", err)
	}
	s, err := Open(dir)
	if err == nil {
		_ = s.Close()
		t.Fatal("unexpected trigger effects published unrepaired readers")
	}
	var n int
	var raw string
	if err := db.QueryRow(`SELECT value FROM unrelated`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("unexpected fact escaped rollback: %d %v", n, err)
	}
	if err := db.QueryRow(`SELECT CAST(updated_at AS TEXT) FROM sessions`).Scan(&raw); err != nil || raw != "2026-10-21 09:00:00 +0530 IST" {
		t.Fatalf("failed batch changed bytes: %q %v", raw, err)
	}
	ro, err := OpenReadOnly(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	if _, ok, err := ro.GetSession(context.Background(), "guarded"); err != nil || !ok {
		t.Fatalf("fallback reader unavailable: %v %v", ok, err)
	}
}

// Normalizing a PR's legacy times must not fail on the PR summary's CDC
// triggers or leave an event behind.
func TestTimestampRepairOfPRRowsEmitsNoEvents(t *testing.T) {
	db := openMigratedTestDB(t)
	const legacy = "2026-10-21 09:00:00 +0530 IST"
	if _, err := db.Exec(`
INSERT INTO projects (id, path, display_name, registered_at) VALUES ('p1', '/tmp/p1', 'proj', CURRENT_TIMESTAMP);
INSERT INTO sessions(id,project_id,num,harness,activity_state,activity_last_at,is_terminated,created_at,updated_at) VALUES('s1','p1',1,'aider','idle',CURRENT_TIMESTAMP,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
INSERT INTO pr(url,session_id,updated_at,review_observed_at,observed_at) VALUES('https://github.com/acme/repo/pull/1','s1',?1,?1,?1);
INSERT INTO pr_details(pr_url,observed_at,provider_updated_at) VALUES('https://github.com/acme/repo/pull/1',?1,?1);
INSERT INTO pr_reviews(pr_url,review_id,submitted_at) VALUES('https://github.com/acme/repo/pull/1','rv-1',?1);
INSERT INTO pr_comment(pr_url,comment_id,created_at) VALUES('https://github.com/acme/repo/pull/1','c-1',?1);
DELETE FROM change_log;`, legacy); err != nil {
		t.Fatal(err)
	}
	if err := repairTimestamps(context.Background(), db); err != nil {
		t.Fatalf("repair: %v", err)
	}
	var events int
	var created string
	if err := db.QueryRow(`SELECT (SELECT count(*) FROM change_log), CAST(created_at AS TEXT) FROM pr_comment`).Scan(&events, &created); err != nil {
		t.Fatal(err)
	}
	if created != "2026-10-21 03:30:00 +0000 UTC" {
		t.Fatalf("pr_comment.created_at = %q, want it normalized", created)
	}
	if events != 0 {
		t.Fatalf("repair left %d change_log rows, want 0", events)
	}
}
