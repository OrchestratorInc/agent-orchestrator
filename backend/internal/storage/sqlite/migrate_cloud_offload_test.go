//go:build !race

package sqlite

import (
	"database/sql"
	"fmt"
	"testing"
)

// The old default wrote 2 for everyone, so only another number is known to be
// the person's choice: that one stays, and a 2 becomes no limit of their own.
func TestCloudOffloadOldDefaultBecomesThePlansLimit(t *testing.T) {
	const old, current = 20261224100449762, 20261224203705066
	for stored, want := range map[int]sql.NullInt64{2: {}, 1: {Int64: 1, Valid: true}, 7: {Int64: 7, Valid: true}} {
		db := openMigratedDatabaseCopy(t, old)
		mustExec(t, db, fmt.Sprintf(`UPDATE app_settings SET cloud_offload = 1, cloud_offload_max_workers = %d`, stored))
		upTo(t, db, current)
		var on bool
		var limit sql.NullInt64
		if err := db.QueryRow(`SELECT cloud_offload, cloud_offload_worker_limit FROM app_settings WHERE id = 1`).Scan(&on, &limit); err != nil || !on || limit != want {
			t.Fatalf("stored %d: on=%v limit=%+v err=%v, want on with %+v", stored, on, limit, err, want)
		}
	}
}
