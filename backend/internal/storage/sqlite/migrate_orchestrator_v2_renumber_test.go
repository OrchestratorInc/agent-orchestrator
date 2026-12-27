//go:build !race

package sqlite

import "testing"

// A database a branch build of Orchestrator V2 migrated records the V2
// migrations under the versions they had before they were renumbered after
// main's. Opening it with the shipped build moves those receipts instead of
// applying the migrations again, which would fail on their existing columns.
func TestRenumberedOrchestratorV2MigrationsAreNotAppliedTwice(t *testing.T) {
	const reposVersion, identityVersion = 20261214200000000, 20261214200100000
	for _, tc := range []struct {
		name          string
		reposOld      int64
		identityOld   int64
		identityTaken bool
	}{
		{name: "second numbers", reposOld: 20261208214058723, identityOld: 20261212114600000, identityTaken: true},
		{name: "first number, before the identity migration", reposOld: 20261208144840232},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := openMigratedDatabaseCopy(t, identityVersion)
			if tc.identityTaken {
				mustExec(t, db, `UPDATE goose_db_version SET version_id = ? WHERE version_id = ?`, tc.identityOld, identityVersion)
			} else {
				downTo(t, db, reposVersion)
			}
			mustExec(t, db, `UPDATE goose_db_version SET version_id = ? WHERE version_id = ?`, tc.reposOld, reposVersion)

			if err := migrate(db); err != nil {
				t.Fatalf("migrate a branch build's database: %v", err)
			}
			for _, version := range []int64{reposVersion, identityVersion} {
				var applied int
				if err := db.QueryRow(`SELECT COUNT(*) FROM goose_db_version WHERE version_id = ? AND is_applied = 1`, version).Scan(&applied); err != nil || applied != 1 {
					t.Fatalf("receipts for %d = %d, %v; want one", version, applied, err)
				}
			}
			var stale int
			if err := db.QueryRow(`SELECT COUNT(*) FROM goose_db_version WHERE version_id IN (20261208144840232, 20261208214058723, 20261212114600000)`).Scan(&stale); err != nil || stale != 0 {
				t.Fatalf("old receipts left = %d, %v", stale, err)
			}
			var columns int
			if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name IN ('root_managed', 'orchestrator_id')`).Scan(&columns); err != nil || columns != 2 {
				t.Fatalf("V2 project columns = %d, %v; want both", columns, err)
			}
		})
	}
}
