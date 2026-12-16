-- name: CreateOrchestratorSubscription :one
INSERT INTO orchestrator_subscriptions (
    id, project_id, connector, delivery, target_kind, target, changes, poll_interval_seconds,
    status, last_polled_at, last_error, baseline_done, created_by, created_by_session_id, objective_id, created_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetOrchestratorSubscription :one
SELECT * FROM orchestrator_subscriptions WHERE id = ?;

-- name: GetOpenOrchestratorSubscriptionByTarget :one
SELECT * FROM orchestrator_subscriptions
WHERE project_id = ? AND connector = ? AND target_kind = ? AND target = ? AND status <> 'canceled';

-- name: ListOrchestratorSubscriptionsByProject :many
SELECT * FROM orchestrator_subscriptions
WHERE project_id = ?
ORDER BY created_at, id;

-- name: ListOpenOrchestratorSubscriptions :many
SELECT * FROM orchestrator_subscriptions
WHERE status <> 'canceled'
ORDER BY created_at, id;

-- name: CountOpenOrchestratorSubscriptions :one
SELECT COUNT(*) FROM orchestrator_subscriptions
WHERE project_id = ? AND status <> 'canceled';

-- name: CancelOrchestratorSubscription :execrows
UPDATE orchestrator_subscriptions
SET status = 'canceled', closed_at = sqlc.arg(closed_at)
WHERE id = sqlc.arg(id) AND status <> 'canceled';

-- name: SetOrchestratorSubscriptionPolled :execrows
UPDATE orchestrator_subscriptions
SET last_polled_at = sqlc.arg(last_polled_at), last_error = sqlc.arg(last_error), status = sqlc.arg(status),
    baseline_done = sqlc.arg(baseline_done)
WHERE id = sqlc.arg(id) AND status <> 'canceled';

-- name: CountSubscriptionItemsByProject :many
SELECT i.subscription_id, COUNT(*) AS items
FROM orchestrator_subscription_items i
JOIN orchestrator_subscriptions s ON s.id = i.subscription_id
WHERE s.project_id = ? AND i.in_query = 1
GROUP BY i.subscription_id;

-- name: ListSubscriptionItems :many
SELECT * FROM orchestrator_subscription_items
WHERE subscription_id = ?
ORDER BY first_seen_at, subject;

-- name: ListSubscriptionItemsBySubject :many
SELECT * FROM orchestrator_subscription_items
WHERE subject = ?
ORDER BY last_seen_at DESC;

-- name: UpsertSubscriptionItem :exec
INSERT INTO orchestrator_subscription_items (subscription_id, subject, snapshot, in_query, first_seen_at, last_seen_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (subscription_id, subject) DO UPDATE SET
    snapshot = excluded.snapshot,
    in_query = excluded.in_query,
    last_seen_at = excluded.last_seen_at;

-- name: DeleteSubscriptionItem :exec
DELETE FROM orchestrator_subscription_items WHERE subscription_id = ? AND subject = ?;

-- name: DeleteSubscriptionItems :exec
DELETE FROM orchestrator_subscription_items WHERE subscription_id = ?;

-- name: InsertExternalEvent :execrows
INSERT INTO orchestrator_external_events (
    id, project_id, adapter, connector, subscription_id, kind, subject, about_viewer, session_id,
    owner_handles, ends_subject, dedupe_key, summary, payload, occurred_at, received_at, catch_up, available_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (project_id, dedupe_key) DO NOTHING;

-- name: GetExternalEvent :one
SELECT * FROM orchestrator_external_events WHERE id = ?;

-- name: ListPendingExternalEventsByProject :many
SELECT * FROM orchestrator_external_events
WHERE project_id = ? AND delivered_at IS NULL AND retired_at IS NULL
ORDER BY received_at, id;

-- name: ListHeldExternalEvents :many
SELECT * FROM orchestrator_external_events
WHERE delivered_at IS NULL AND retired_at IS NULL AND filter_reason = sqlc.arg(held_reason)
ORDER BY project_id, received_at, id;

-- name: SetExternalEventDecision :execrows
UPDATE orchestrator_external_events
SET filter_decision = sqlc.arg(filter_decision), filter_reason = sqlc.arg(filter_reason), available_at = sqlc.arg(available_at)
WHERE id = sqlc.arg(id) AND delivered_at IS NULL AND retired_at IS NULL;

-- name: RetireExternalEvent :execrows
UPDATE orchestrator_external_events
SET filter_decision = sqlc.arg(filter_decision), filter_reason = sqlc.arg(filter_reason), retired_at = sqlc.arg(retired_at)
WHERE id = sqlc.arg(id) AND delivered_at IS NULL AND retired_at IS NULL;

-- name: MarkExternalEventsDelivered :execrows
UPDATE orchestrator_external_events
SET delivered_at = sqlc.arg(delivered_at)
WHERE id IN (sqlc.slice(ids)) AND delivered_at IS NULL AND retired_at IS NULL;

-- name: SetExternalEventsWakeKey :exec
UPDATE orchestrator_external_events
SET wake_key = sqlc.arg(wake_key)
WHERE id IN (sqlc.slice(ids));

-- name: CountExternalEventsBySubscriptionSince :one
SELECT COUNT(*) FROM orchestrator_external_events
WHERE subscription_id = sqlc.arg(subscription_id) AND received_at >= sqlc.arg(since) AND id <> sqlc.arg(excluded_id);

-- name: ListDueExternalWakeProjects :many
SELECT DISTINCT project_id FROM orchestrator_external_events
WHERE filter_decision = 'wake' AND delivered_at IS NULL AND retired_at IS NULL AND available_at <= ?;

-- name: NextExternalWakeAt :one
SELECT available_at FROM orchestrator_external_events
WHERE filter_decision = 'wake' AND delivered_at IS NULL AND retired_at IS NULL
ORDER BY available_at
LIMIT 1;

-- name: ReleaseHeldExternalEvents :execrows
UPDATE orchestrator_external_events
SET filter_decision = 'wake', filter_reason = sqlc.arg(filter_reason), available_at = sqlc.arg(available_at)
WHERE project_id = sqlc.arg(project_id) AND delivered_at IS NULL AND retired_at IS NULL AND filter_reason = sqlc.arg(held_reason);

-- name: HoldPendingProjectExternalEvents :execrows
UPDATE orchestrator_external_events
SET filter_decision = 'hold', filter_reason = sqlc.arg(held_reason), available_at = sqlc.arg(available_at)
WHERE project_id = sqlc.arg(project_id) AND delivered_at IS NULL AND retired_at IS NULL AND filter_decision = 'wake';

-- name: ListRetainableExternalEventIDs :many
SELECT id FROM orchestrator_external_events
WHERE project_id = sqlc.arg(project_id) AND received_at < sqlc.arg(cutoff)
  AND (delivered_at IS NOT NULL OR retired_at IS NOT NULL)
ORDER BY received_at, id
LIMIT sqlc.arg(row_limit);

-- name: DeleteExternalEvents :execrows
DELETE FROM orchestrator_external_events
WHERE id IN (sqlc.slice(ids)) AND (delivered_at IS NOT NULL OR retired_at IS NOT NULL);

-- name: GetPRSubjectOwner :one
SELECT pr.session_id, pr.auto_inject_ci, sessions.auto_inject_review, sessions.is_terminated, sessions.kind, sessions.project_id
FROM pr
JOIN sessions ON sessions.id = pr.session_id
WHERE pr.url = COALESCE(
    (SELECT canonical_url FROM pr_url_alias WHERE alias_url = sqlc.arg(url)),
    sqlc.arg(url)
);
