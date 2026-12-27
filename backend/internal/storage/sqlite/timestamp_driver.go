package sqlite

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"io"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/timestamps"
)

// Read legacy times while the bounded repair catches up. Keep the driver's
// declared column metadata: timestamp-looking TEXT and BLOB values stay text.
func init() {
	db, err := sql.Open("sqlite", "")
	if err != nil {
		panic(err)
	}
	sql.Register("ao-sqlite", timestampDriver{db.Driver()})
	_ = db.Close()
}

type timestampDriver struct{ driver.Driver }

func (d timestampDriver) Open(name string) (driver.Conn, error) {
	c, err := d.Driver.Open(name)
	if err != nil {
		return nil, err
	}
	if conn, ok := c.(sqliteConn); ok {
		return &timestampConn{sqliteConn: conn, statements: map[string]*cachedStatement{}}, nil
	}
	_ = c.Close()
	return nil, errors.Errorf("sqlite driver lacks required connection interfaces")
}

// Preserve modernc's context cancellation, transactions and pool validation.
type sqliteConn interface {
	driver.Conn
	driver.ConnBeginTx
	driver.ConnPrepareContext
	driver.ExecerContext
	driver.QueryerContext
	driver.Pinger
	driver.SessionResetter
	driver.Validator
}
type timestampConn struct {
	sqliteConn
	statements map[string]*cachedStatement
	uses       uint64
}

// Without this every call parses and plans its SQL again, triggers included.
const (
	statementCacheLimit  = 256
	statementCacheMaxSQL = 16 << 10
)

type cachedStatement struct {
	sqliteStmt
	inUse    bool
	lastUsed uint64
}

func (c *timestampConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	s, err := c.statement(ctx, q)
	if err != nil {
		return nil, err
	}
	if s == nil {
		return c.sqliteConn.ExecContext(ctx, q, args)
	}
	res, err := s.ExecContext(ctx, args)
	c.release(q, s, err == nil)
	return res, err
}
func (c *timestampConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	s, err := c.statement(ctx, q)
	if err != nil {
		return nil, err
	}
	if s == nil {
		r, err := c.sqliteConn.QueryContext(ctx, q, args)
		return timestampResult(r, err)
	}
	r, err := s.QueryContext(ctx, args)
	converted, err := timestampResult(r, err)
	rows, ok := converted.(sqliteRows)
	if !ok {
		c.release(q, s, false)
		return nil, err
	}
	return &cachedRows{sqliteRows: rows, release: func(ok bool) { c.release(q, s, ok) }}, nil
}

// Nil means run it uncached: the SQL is not cacheable or its rows are still open.
func (c *timestampConn) statement(ctx context.Context, q string) (*cachedStatement, error) {
	c.uses++
	if s := c.statements[q]; s != nil {
		if s.inUse {
			return nil, nil
		}
		s.inUse, s.lastUsed = true, c.uses
		return s, nil
	}
	if c.statements == nil || len(q) > statementCacheMaxSQL || !cacheableStatement(q) {
		return nil, nil
	}
	if len(c.statements) >= statementCacheLimit && !c.evictStatement() {
		return nil, nil
	}
	prepared, err := c.sqliteConn.PrepareContext(ctx, q)
	if err != nil {
		return nil, err
	}
	stmt, ok := prepared.(sqliteStmt)
	if !ok {
		_ = prepared.Close()
		return nil, errors.Errorf("sqlite driver lacks required statement interfaces")
	}
	s := &cachedStatement{sqliteStmt: stmt, inUse: true, lastUsed: c.uses}
	c.statements[q] = s
	return s, nil
}

func (c *timestampConn) evictStatement() bool {
	var oldestSQL string
	var oldest *cachedStatement
	for q, s := range c.statements {
		if !s.inUse && (oldest == nil || s.lastUsed < oldest.lastUsed) {
			oldestSQL, oldest = q, s
		}
	}
	if oldest == nil {
		return false
	}
	delete(c.statements, oldestSQL)
	_ = oldest.Close()
	return true
}

func (c *timestampConn) release(q string, s *cachedStatement, ok bool) {
	s.inUse = false
	if c.statements[q] != s {
		_ = s.Close()
		return
	}
	if !ok {
		delete(c.statements, q)
		_ = s.Close()
	}
}

func (c *timestampConn) Close() error {
	for _, s := range c.statements {
		if !s.inUse {
			_ = s.Close()
		}
	}
	c.statements = nil
	return c.sqliteConn.Close()
}

func cacheableStatement(q string) bool {
	for {
		q = strings.TrimLeft(q, " \t\r\n")
		if !strings.HasPrefix(q, "--") {
			break
		}
		_, q, _ = strings.Cut(q, "\n")
	}
	for _, verb := range [...]string{"SELECT", "INSERT", "UPDATE", "DELETE", "WITH", "REPLACE"} {
		if len(q) >= len(verb) && strings.EqualFold(q[:len(verb)], verb) {
			return true
		}
	}
	return false
}

type cachedRows struct {
	sqliteRows
	release func(ok bool)
	failed  bool
}

func (r *cachedRows) Next(dest []driver.Value) error {
	err := r.sqliteRows.Next(dest)
	if err != nil && !errors.Is(err, io.EOF) {
		r.failed = true
	}
	return err
}
func (r *cachedRows) Close() error {
	if r.release == nil {
		return nil
	}
	err := r.sqliteRows.Close()
	r.release(err == nil && !r.failed)
	r.release = nil
	return err
}

func (c *timestampConn) Prepare(q string) (driver.Stmt, error) {
	return c.PrepareContext(context.Background(), q)
}
func (c *timestampConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	s, err := c.sqliteConn.PrepareContext(ctx, q)
	if err != nil {
		return nil, err
	}
	if stmt, ok := s.(sqliteStmt); ok {
		return timestampStmt{stmt}, nil
	}
	_ = s.Close()
	return nil, errors.Errorf("sqlite driver lacks required statement interfaces")
}

type sqliteStmt interface {
	driver.Stmt
	driver.StmtExecContext
	driver.StmtQueryContext
}
type timestampStmt struct{ sqliteStmt }

func (s timestampStmt) Query(args []driver.Value) (driver.Rows, error) {
	r, err := s.sqliteStmt.Query(args)
	return timestampResult(r, err)
}
func (s timestampStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	r, err := s.sqliteStmt.QueryContext(ctx, args)
	return timestampResult(r, err)
}

type sqliteRows interface {
	driver.Rows
	driver.RowsColumnTypeDatabaseTypeName
	driver.RowsColumnTypeLength
	driver.RowsColumnTypeNullable
	driver.RowsColumnTypePrecisionScale
	driver.RowsColumnTypeScanType
}
type timestampRows struct {
	sqliteRows
	times []int
}

func timestampResult(r driver.Rows, err error) (driver.Rows, error) {
	if err != nil {
		return nil, err
	}
	if rows, ok := r.(sqliteRows); ok {
		out := timestampRows{sqliteRows: rows}
		for i := range rows.Columns() {
			switch rows.ColumnTypeDatabaseTypeName(i) {
			case "TIMESTAMP", "DATETIME", "DATE":
				out.times = append(out.times, i)
			}
		}
		return out, nil
	}
	_ = r.Close()
	return nil, errors.Errorf("sqlite driver lacks required column metadata")
}
func (r timestampRows) Next(dest []driver.Value) error {
	if err := r.sqliteRows.Next(dest); err != nil {
		return err
	}
	for _, i := range r.times {
		if s, ok := dest[i].(string); ok {
			if at, ok := timestamps.ParseLegacy(s); ok {
				dest[i] = at
			}
		}
	}
	return nil
}
