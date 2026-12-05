package main

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Nudge is one pending next-day nudge. An install has at most one.
type Nudge struct {
	InstallID string
	Token     string
	SendAt    time.Time
	Title     string
	Body      string
	Link      string
	Attempts  int
}

type Store struct{ db *sql.DB }

func (s *Store) Migrate(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS nudges (
	install_id TEXT PRIMARY KEY,
	apns_token TEXT NOT NULL,
	send_at    INTEGER NOT NULL,
	title      TEXT NOT NULL,
	body       TEXT NOT NULL,
	link       TEXT NOT NULL DEFAULT '',
	attempts   INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS nudges_send_at ON nudges(send_at);`)
	return err
}

// Put replaces the install's nudge.
func (s *Store) Put(ctx context.Context, n Nudge, now time.Time) error {
	_, err := s.db.ExecContext(ctx, `
INSERT INTO nudges (install_id, apns_token, send_at, title, body, link, attempts, updated_at)
VALUES (?, ?, ?, ?, ?, ?, 0, ?)
ON CONFLICT(install_id) DO UPDATE SET
	apns_token = excluded.apns_token, send_at = excluded.send_at, title = excluded.title,
	body = excluded.body, link = excluded.link, attempts = 0, updated_at = excluded.updated_at`,
		n.InstallID, n.Token, n.SendAt.Unix(), n.Title, n.Body, n.Link, now.Unix())
	return err
}

// Cancel deletes the install's nudge if the token matches; it reports whether one was removed.
func (s *Store) Cancel(ctx context.Context, installID, token string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM nudges WHERE install_id = ? AND apns_token = ?`, installID, token)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

func (s *Store) Due(ctx context.Context, now time.Time, limit int) ([]Nudge, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT install_id, apns_token, send_at, title, body, link, attempts
FROM nudges WHERE send_at <= ? ORDER BY send_at LIMIT ?`, now.Unix(), limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []Nudge
	for rows.Next() {
		var n Nudge
		var sendAt int64
		if err := rows.Scan(&n.InstallID, &n.Token, &sendAt, &n.Title, &n.Body, &n.Link, &n.Attempts); err != nil {
			return nil, err
		}
		n.SendAt = time.Unix(sendAt, 0)
		out = append(out, n)
	}
	return out, rows.Err()
}

// Pending reports whether the exact row that was read is still queued, so a
// nudge canceled or replaced after Due is not pushed.
func (s *Store) Pending(ctx context.Context, n Nudge) (bool, error) {
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM nudges WHERE install_id = ? AND apns_token = ? AND send_at = ? AND title = ? AND body = ? AND link = ?`, n.InstallID, n.Token, n.SendAt.Unix(), n.Title, n.Body, n.Link).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// Done removes a nudge that was sent or can never be sent. It only removes the
// exact row that was read (same token, time and text), so a re-registration
// in between survives.
func (s *Store) Done(ctx context.Context, n Nudge) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM nudges WHERE install_id = ? AND apns_token = ? AND send_at = ? AND title = ? AND body = ? AND link = ?`, n.InstallID, n.Token, n.SendAt.Unix(), n.Title, n.Body, n.Link)
	return err
}

// Retry pushes a failed nudge back by backoff.
func (s *Store) Retry(ctx context.Context, n Nudge, next time.Time) error {
	_, err := s.db.ExecContext(ctx, `UPDATE nudges SET attempts = attempts + 1, send_at = ? WHERE install_id = ? AND apns_token = ? AND send_at = ? AND title = ? AND body = ? AND link = ?`,
		next.Unix(), n.InstallID, n.Token, n.SendAt.Unix(), n.Title, n.Body, n.Link)
	return err
}
