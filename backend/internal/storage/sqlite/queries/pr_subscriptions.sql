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
WHERE session_id = ? AND status IN ('active', 'pending')
ORDER BY created_at DESC, id DESC;

-- name: ListActivePRSubscriptionsByPR :many
SELECT * FROM pr_subscriptions
WHERE pr_url = ? AND status IN ('active', 'pending')
ORDER BY created_at ASC, id ASC;

-- name: ListActiveSubscribedPRURLs :many
SELECT DISTINCT pr_url FROM pr_subscriptions
WHERE status IN ('active', 'pending');

-- name: HasActivePRSubscriptionsForPR :one
SELECT EXISTS (
    SELECT 1 FROM pr_subscriptions
    WHERE pr_url = ? AND status IN ('active', 'pending')
) AS has_active;

-- name: UpdatePRSubscriptionBaseline :exec
UPDATE pr_subscriptions
SET baseline_json = ?
WHERE id = ? AND status = 'active';

-- name: ClosePRSubscription :execrows
UPDATE pr_subscriptions
SET status = ?, fired_event = ?, fired_summary = ?, closed_at = ?
WHERE id = ? AND status IN ('active', 'pending');

-- name: CancelActivePRSubscriptionsBySession :execrows
UPDATE pr_subscriptions
SET status = 'canceled', closed_at = ?
WHERE session_id = ? AND status IN ('active', 'pending');

-- name: MovePRAliasSubscriptions :exec
UPDATE pr_subscriptions SET pr_url = sqlc.arg(canonical_url) WHERE pr_url = sqlc.arg(previous_url);

-- name: ReservePRSubscription :execrows
UPDATE pr_subscriptions
SET status = 'pending', delivery_id = ?, delivery_head = ?, delivery_ci = ?, fired_event = ?, fired_summary = ?
WHERE id = ? AND session_id = ? AND pr_url = ? AND status = 'active';

-- name: ListPRSubscriptionDelivery :many
SELECT * FROM pr_subscriptions WHERE delivery_id = ? AND delivery_id <> '';

-- name: AckPRSubscriptionDelivery :execrows
UPDATE pr_subscriptions SET status = 'fired', closed_at = ?
WHERE delivery_id = ? AND session_id = ? AND status = 'pending';

-- name: ReleasePRSubscriptionDelivery :execrows
UPDATE pr_subscriptions SET status = 'active', fired_event = '', fired_summary = '',
    delivery_id = '', delivery_head = '', delivery_ci = ''
WHERE delivery_id = ? AND session_id = ? AND status = 'pending';
