package store

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// ForeignKeyViolation counts one table's rows whose foreign key names a missing parent.
type ForeignKeyViolation struct {
	Table  string
	Parent string
	Rows   int64
}

// ForeignKeyScope says which tables a foreign key check reads.
type ForeignKeyScope struct {
	// All checks every table that has a foreign key.
	All bool
	// Tables are checked when All is false.
	Tables []string
}

// ForeignKeyViolations checks every foreign key in the database. Migrations
// cannot assert this themselves: PRAGMA foreign_key_check returns violations as
// rows and never fails. Each table gets its own statement so no read snapshot
// holds back WAL checkpoints for the whole check.
func (s *Store) ForeignKeyViolations(ctx context.Context) ([]ForeignKeyViolation, error) {
	return s.foreignKeyViolations(ctx, ForeignKeyScope{All: true})
}

func (s *Store) foreignKeyViolations(ctx context.Context, scope ForeignKeyScope) ([]ForeignKeyViolation, error) {
	tables := scope.Tables
	if scope.All {
		var err error
		if tables, err = s.tablesWithForeignKeys(ctx); err != nil {
			return nil, err
		}
	}
	var found []ForeignKeyViolation
	for _, table := range tables {
		violations, err := s.foreignKeyViolationsIn(ctx, table)
		if err != nil {
			return nil, err
		}
		found = append(found, violations...)
	}
	return found, nil
}

func (s *Store) tablesWithForeignKeys(ctx context.Context) ([]string, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT m.name FROM sqlite_master AS m
WHERE m.type = 'table' AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name))
ORDER BY m.name`)
	if err != nil {
		return nil, fmt.Errorf("list tables with foreign keys: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var tables []string
	for rows.Next() {
		var table string
		if err := rows.Scan(&table); err != nil {
			return nil, fmt.Errorf("scan table with foreign keys: %w", err)
		}
		tables = append(tables, table)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list tables with foreign keys: %w", err)
	}
	return tables, nil
}

func (s *Store) foreignKeyViolationsIn(ctx context.Context, table string) ([]ForeignKeyViolation, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT parent, COUNT(*) FROM pragma_foreign_key_check(?) GROUP BY parent ORDER BY parent`, table)
	if err != nil {
		return nil, fmt.Errorf("check foreign keys of %s: %w", table, err)
	}
	defer func() { _ = rows.Close() }()
	var found []ForeignKeyViolation
	for rows.Next() {
		v := ForeignKeyViolation{Table: table}
		if err := rows.Scan(&v.Parent, &v.Rows); err != nil {
			return nil, fmt.Errorf("scan foreign key check of %s: %w", table, err)
		}
		found = append(found, v)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("check foreign keys of %s: %w", table, err)
	}
	return found, nil
}

type foreignKeyCheck struct {
	mu       sync.Mutex
	finished bool
	found    []ForeignKeyViolation
	observe  func([]ForeignKeyViolation)
	stop     func()
}

// StartForeignKeyCheck checks scope in the background, since a whole large
// database takes over half a minute. Violations are logged and passed to the
// observer; the store stays usable.
func (s *Store) StartForeignKeyCheck(scope ForeignKeyScope) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.foreignKeys.mu.Lock()
	s.foreignKeys.stop = func() { cancel(); <-done }
	s.foreignKeys.mu.Unlock()
	go func() {
		defer close(done)
		start := time.Now()
		found, err := s.foreignKeyViolations(ctx, scope)
		if err != nil {
			if ctx.Err() == nil {
				slog.Warn("foreign key check after migrations failed", "error", err)
			}
			return
		}
		for _, v := range found {
			slog.Error("migrations left rows that point at missing parents", "table", v.Table, "parent", v.Parent, "rows", v.Rows)
		}
		if len(found) == 0 {
			slog.Info("foreign key check after migrations passed", "all_tables", scope.All, "tables", len(scope.Tables), "duration", time.Since(start))
		}
		s.foreignKeys.mu.Lock()
		s.foreignKeys.finished, s.foreignKeys.found = true, found
		observe := s.foreignKeys.observe
		s.foreignKeys.mu.Unlock()
		if observe != nil && len(found) > 0 {
			observe(found)
		}
	}()
}

// SetForeignKeyViolationObserver receives the check's violations at most once
// per open, immediately if the check already finished.
func (s *Store) SetForeignKeyViolationObserver(observe func([]ForeignKeyViolation)) {
	s.foreignKeys.mu.Lock()
	s.foreignKeys.observe = observe
	finished, found := s.foreignKeys.finished, s.foreignKeys.found
	s.foreignKeys.mu.Unlock()
	if finished && observe != nil && len(found) > 0 {
		observe(found)
	}
}

// stopForeignKeyCheck cancels a running check and waits for it, so Close never
// blocks behind a full-database read.
func (s *Store) stopForeignKeyCheck() {
	s.foreignKeys.mu.Lock()
	stop := s.foreignKeys.stop
	s.foreignKeys.mu.Unlock()
	if stop != nil {
		stop()
	}
}
