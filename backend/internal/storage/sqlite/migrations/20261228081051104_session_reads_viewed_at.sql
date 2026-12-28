-- +goose Up
-- When a client last had the session on screen. Workers already here start with
-- now, so one open during the update is not archived before its client is back.
ALTER TABLE session_reads ADD COLUMN viewed_at TIMESTAMP;
INSERT INTO session_reads (session_id, viewed_at)
SELECT id, strftime('%Y-%m-%d %H:%M:%S+00:00', 'now') FROM sessions WHERE is_terminated = 0
ON CONFLICT(session_id) DO UPDATE SET viewed_at = excluded.viewed_at;

-- +goose Down
ALTER TABLE session_reads DROP COLUMN viewed_at;
