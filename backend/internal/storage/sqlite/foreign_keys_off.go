package sqlite

import (
	"database/sql"
	"fmt"
)

// foreignKeysOffMigrations are the migrations that turn foreign keys off, or
// defer them, to rebuild tables. With enforcement on, SQLite rejects or
// cascades any change that would orphan a row, so only these can leave one.
// TestForeignKeysOffMigrationsAreListed fails when a new one is missing.
var foreignKeysOffMigrations = map[int64]bool{
	28: true, 52: true, 74: true, 75: true, 77: true, 80: true, 94: true, 101: true,
	102: true, 107: true, 115: true, 117: true, 118: true, 146: true, 149: true,
	20261103030401452: true,
}

// appliedForeignKeysOffMigration reports whether migrate() recorded one of
// foreignKeysOffMigrations after receiptsBefore.
func appliedForeignKeysOffMigration(db *sql.DB, receiptsBefore int64) (bool, error) {
	rows, err := db.Query(`SELECT version_id FROM goose_db_version WHERE id > ? AND is_applied = 1`, receiptsBefore)
	if err != nil {
		return false, fmt.Errorf("list applied migrations: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var version int64
		if err := rows.Scan(&version); err != nil {
			return false, fmt.Errorf("scan applied migration: %w", err)
		}
		if foreignKeysOffMigrations[version] {
			return true, nil
		}
	}
	return false, rows.Err()
}
