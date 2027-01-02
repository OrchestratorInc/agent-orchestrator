-- +goose Up
UPDATE notifications
SET status = 'read'
WHERE status = 'unread'
  AND resolved_at IS NOT NULL;

-- +goose Down
-- Which rows were read by hand is not recorded, so nothing is restored.
SELECT 1;
