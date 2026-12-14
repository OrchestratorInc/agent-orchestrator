-- +goose Up
-- Resolving a notification now also reads it. Read the rows that resolved
-- before that, so a session whose input was answered long ago stops counting
-- toward the bell and the Dock badge.
UPDATE notifications
SET status = 'read'
WHERE status = 'unread'
  AND resolved_at IS NOT NULL;

-- +goose Down
-- Which rows were read by hand is not recorded, so nothing is restored.
SELECT 1;
