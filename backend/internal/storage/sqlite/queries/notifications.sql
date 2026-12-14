-- name: CreateNotification :one
INSERT INTO notifications (
    id, session_id, project_id, pr_url, type, title, body, status, created_at, source_key
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetNotificationBySourceKey :one
SELECT * FROM notifications WHERE source_key = ? AND source_key <> '' LIMIT 1;

-- name: ListUnreadNotificationsPage :many
SELECT *
FROM notifications
WHERE status = 'unread'
  AND dismissed_at IS NULL
  AND (
    CAST(sqlc.arg(before_id) AS TEXT) = ''
    OR created_at < sqlc.arg(before_created_at)
    OR (created_at = sqlc.arg(before_created_at) AND id < CAST(sqlc.arg(before_id) AS TEXT))
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit);

-- Unresolved is the still-actionable set: the underlying issue has not gone
-- away yet (an agent waiting on input or an approval, a PR waiting on a
-- merge). Terminal facts (pr_merged, pr_closed_unmerged) describe something
-- that already happened, so they are unseen-only and never listed here.
-- name: ListUnresolvedNotificationsPage :many
SELECT *
FROM notifications
WHERE resolved_at IS NULL
  AND dismissed_at IS NULL
  AND type IN ('needs_input', 'ready_to_merge', 'browser_approval')
  AND (
    CAST(sqlc.arg(before_id) AS TEXT) = ''
    OR created_at < sqlc.arg(before_created_at)
    OR (created_at = sqlc.arg(before_created_at) AND id < CAST(sqlc.arg(before_id) AS TEXT))
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit);

-- name: ListNotificationsPage :many
SELECT *
FROM notifications
WHERE dismissed_at IS NULL
  AND (
    CAST(sqlc.arg(before_id) AS TEXT) = ''
    OR created_at < sqlc.arg(before_created_at)
    OR (created_at = sqlc.arg(before_created_at) AND id < CAST(sqlc.arg(before_id) AS TEXT))
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit);

-- name: CountUnreadNotifications :one
SELECT COUNT(*)
FROM notifications
WHERE status = 'unread'
  AND dismissed_at IS NULL;

-- name: CountUnresolvedNotifications :one
SELECT COUNT(*)
FROM notifications
WHERE resolved_at IS NULL
  AND dismissed_at IS NULL
  AND type IN ('needs_input', 'ready_to_merge', 'browser_approval');

-- name: MarkNotificationRead :one
UPDATE notifications
SET status = 'read'
WHERE id = ?
  AND status = 'unread'
  AND dismissed_at IS NULL
RETURNING *;

-- name: MarkAllNotificationsRead :execrows
UPDATE notifications
SET status = 'read'
WHERE status = 'unread'
  AND dismissed_at IS NULL;

-- Resolving a notification also reads it: once the session got its input or
-- the PR stopped waiting there is nothing left to see, so it leaves the badge.
-- name: ResolveSessionNotificationsByType :many
UPDATE notifications
SET resolved_at = sqlc.arg(resolved_at),
    status = 'read'
WHERE session_id = sqlc.arg(session_id)
  AND type = sqlc.arg(type)
  AND resolved_at IS NULL
  AND dismissed_at IS NULL
RETURNING *;

-- Dismissed rows are dedupe tombstones, not visible history. Once the issue
-- resolves they have no remaining purpose and must not emit resolved events.
-- name: DeleteDismissedSessionNotificationsByType :execrows
DELETE FROM notifications
WHERE session_id = sqlc.arg(session_id)
  AND type = sqlc.arg(type)
  AND resolved_at IS NULL
  AND dismissed_at IS NOT NULL;

-- name: ResolvePRNotificationsByType :many
UPDATE notifications
SET resolved_at = sqlc.arg(resolved_at),
    status = 'read'
WHERE pr_url = sqlc.arg(pr_url)
  AND type = sqlc.arg(type)
  AND resolved_at IS NULL
  AND dismissed_at IS NULL
RETURNING *;

-- name: DeleteDismissedPRNotificationsByType :execrows
DELETE FROM notifications
WHERE pr_url = sqlc.arg(pr_url)
  AND type = sqlc.arg(type)
  AND resolved_at IS NULL
  AND dismissed_at IS NOT NULL;

-- Readiness is more than open/closed: draft, CI, review decision, unresolved
-- human comments, and mergeability all block a merge. Rather than restate that
-- rule in SQL and let it drift from the live path, this returns the open rows
-- and lets domain.MergeReadiness judge them against the stored PR facts.
-- name: ListOpenReadyToMergeNotifications :many
SELECT *
FROM notifications
WHERE type = 'ready_to_merge'
  AND resolved_at IS NULL;

-- name: ListAnsweredNeedsInputSessions :many
-- Sessions with an open needs-input notification that nothing waits on. A chat's
-- notification also stands for its subagents.
WITH RECURSIVE waiting(id) AS (
    SELECT id FROM sessions
    WHERE is_terminated = FALSE AND activity_state IN ('waiting_input', 'blocked')
    UNION
    SELECT child.parent_session_id FROM sessions child
    JOIN waiting ON waiting.id = child.id
    WHERE child.kind = 'subagent' AND child.parent_session_id IS NOT NULL
)
SELECT DISTINCT n.session_id FROM notifications n
WHERE n.type = 'needs_input' AND n.resolved_at IS NULL
  AND n.session_id NOT IN (SELECT id FROM waiting);

-- A browser approval resolves on its own: one session can hold several, each
-- keyed by its approval id.
-- name: ResolveNotificationBySourceKey :many
UPDATE notifications
SET resolved_at = sqlc.arg(resolved_at),
    status = 'read'
WHERE source_key = sqlc.arg(source_key)
  AND resolved_at IS NULL
  AND dismissed_at IS NULL
RETURNING *;

-- name: DeleteDismissedNotificationBySourceKey :execrows
DELETE FROM notifications
WHERE source_key = sqlc.arg(source_key)
  AND resolved_at IS NULL
  AND dismissed_at IS NOT NULL;

-- Pending approvals live in the daemon's memory, so none survives a restart:
-- startup closes every approval row still open.
-- name: ResolveOpenBrowserApprovalNotifications :many
UPDATE notifications
SET resolved_at = sqlc.arg(resolved_at),
    status = 'read'
WHERE type = 'browser_approval'
  AND resolved_at IS NULL
  AND dismissed_at IS NULL
RETURNING *;

-- name: DeleteOpenDismissedBrowserApprovalNotifications :execrows
DELETE FROM notifications
WHERE type = 'browser_approval'
  AND resolved_at IS NULL
  AND dismissed_at IS NOT NULL;

-- name: GetOpenNotificationByDedupe :one
SELECT *
FROM notifications
WHERE session_id = ?
  AND type = ?
  AND pr_url = ?
  AND (status = 'unread' OR resolved_at IS NULL)
LIMIT 1;

-- name: ClearAllNotifications :execrows
UPDATE notifications
SET dismissed_at = CURRENT_TIMESTAMP,
    status = 'read'
WHERE dismissed_at IS NULL;

-- Resolved notifications no longer carry a live dedupe fact. Remove them in
-- the same transaction that dismisses visible history so only open tombstones
-- remain.
-- name: DeleteResolvedDismissedNotifications :execrows
DELETE FROM notifications
WHERE dismissed_at IS NOT NULL
  AND resolved_at IS NOT NULL;

-- Read before dismissal so the delete response and live event keep the row's
-- original unread state. Clients use that state to decrement their badge.
-- name: GetNotificationForDismissal :one
SELECT *
FROM notifications
WHERE id = ?
  AND dismissed_at IS NULL;

-- name: DismissNotification :execrows
UPDATE notifications
SET dismissed_at = CURRENT_TIMESTAMP,
    status = 'read'
WHERE id = ?
  AND dismissed_at IS NULL;
