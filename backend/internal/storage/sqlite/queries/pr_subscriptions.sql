-- name: CreatePRSubscription :one
INSERT INTO pr_subscriptions (
    id, session_id, pr_url, pr_number, events_json, note, head_sha, baseline_json,
    status, fired_event, fired_summary, created_at, closed_at
) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, 'active', '', '', ?, NULL
)
RETURNING *;

-- name: GetPRSubscription :one
SELECT * FROM pr_subscriptions WHERE id = ?;

-- name: ListPRSubscriptionsBySession :many
SELECT * FROM pr_subscriptions
WHERE session_id = ?
ORDER BY created_at DESC, id DESC;

-- name: ListActivePRSubscriptionsBySession :many
SELECT * FROM pr_subscriptions
WHERE session_id = ? AND status = 'active'
ORDER BY created_at DESC, id DESC;

-- name: ListActivePRSubscriptionsByPR :many
SELECT * FROM pr_subscriptions
WHERE pr_url = ? AND status = 'active'
ORDER BY created_at ASC, id ASC;

-- name: ListActiveSubscribedPRURLs :many
SELECT DISTINCT pr_url FROM pr_subscriptions
WHERE status = 'active';

-- name: HasActivePRSubscriptionsForPR :one
SELECT EXISTS (
    SELECT 1 FROM pr_subscriptions
    WHERE pr_url = ? AND status = 'active'
) AS has_active;

-- name: UpdatePRSubscriptionBaseline :exec
UPDATE pr_subscriptions
SET baseline_json = ?
WHERE id = ? AND status = 'active';

-- name: ClosePRSubscription :execrows
UPDATE pr_subscriptions
SET status = ?, fired_event = ?, fired_summary = ?, closed_at = ?
WHERE id = ? AND status = 'active';

-- name: CancelActivePRSubscriptionsBySession :execrows
UPDATE pr_subscriptions
SET status = 'canceled', closed_at = ?
WHERE session_id = ? AND status = 'active';
