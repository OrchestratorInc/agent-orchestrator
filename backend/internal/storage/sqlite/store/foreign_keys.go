package store

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// ForeignKeyViolation counts the rows of one table whose foreign key names a
// parent row that does not exist.
type ForeignKeyViolation struct {
	Table  string
	Parent string
	Rows   int64
}

// ForeignKeyViolations runs SQLite's foreign key check over the whole
// database. A migration cannot assert this itself: PRAGMA foreign_key_check
// reports violations as result rows and never fails the statement that runs it.
func (s *Store) ForeignKeyViolations(ctx context.Context) ([]ForeignKeyViolation, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT "table", parent, COUNT(*) FROM pragma_foreign_key_check GROUP BY "table", parent ORDER BY "table", parent`)
	if err != nil {
		return nil, fmt.Errorf("check foreign keys: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var found []ForeignKeyViolation
	for rows.Next() {
		var v ForeignKeyViolation
		if err := rows.Scan(&v.Table, &v.Parent, &v.Rows); err != nil {
			return nil, fmt.Errorf("scan foreign key check: %w", err)
		}
		found = append(found, v)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("check foreign keys: %w", err)
	}
	return found, nil
}

// foreignKeyCheck is the outcome of the check an open runs after it applied
// migrations.
type foreignKeyCheck struct {
	mu       sync.Mutex
	finished bool
	found    []ForeignKeyViolation
	observe  func([]ForeignKeyViolation)
	stop     func()
}

// StartForeignKeyCheck runs ForeignKeyViolations in the background. The check
// reads every row that has a foreign key, which takes about a minute on a
// large database, so an open does not wait for it. Violations are logged and
// handed to the observer; the store stays usable either way.
func (s *Store) StartForeignKeyCheck() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.foreignKeys.mu.Lock()
	s.foreignKeys.stop = func() { cancel(); <-done }
	s.foreignKeys.mu.Unlock()
	go func() {
		defer close(done)
		start := time.Now()
		found, err := s.ForeignKeyViolations(ctx)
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
			slog.Info("foreign key check after migrations passed", "duration", time.Since(start))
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

// SetForeignKeyViolationObserver receives the violations the background check
// finds, at most once per open. A check that already finished is reported at
// once.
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
