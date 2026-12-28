-- +goose Up
-- When a client last had the session on screen. Workers already here start with
-- now, so one open during the update is not archived before its client is back.
ALTER TABLE session_reads ADD COLUMN viewed_at TIMESTAMP;
UPDATE session_reads SET viewed_at = strftime('%Y-%m-%d %H:%M:%S+00:00', 'now');

-- +goose Down
ALTER TABLE session_reads DROP COLUMN viewed_at;
