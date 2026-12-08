-- name: InsertTaskAssignment :exec
INSERT INTO task_assignments (parent_turn_id, worker_session_id, parent_session_id, assigned_at)
VALUES (?, ?, ?, ?)
ON CONFLICT DO NOTHING;

-- name: ListTaskAssignmentsByParent :many
SELECT * FROM task_assignments
WHERE parent_session_id = ? AND assigned_at >= ?
ORDER BY assigned_at, worker_session_id;

-- name: ListTaskAssignmentsByWorkers :many
SELECT * FROM task_assignments
WHERE worker_session_id IN (sqlc.slice('workers'))
ORDER BY assigned_at, worker_session_id;

-- name: ListTaskTurnsSince :many
SELECT id, state, error_message, failure_code, requested_at, started_at, completed_at,
       COALESCE(retry_of_turn_id, '') AS retry_of_turn_id,
       COALESCE(promoted_to_turn_id, '') AS promoted_to_turn_id
FROM conversation_turns
WHERE conversation_id = ? AND requested_at >= ? AND rolled_back_at IS NULL
ORDER BY requested_at, rowid;

-- name: ListTaskTurnsOpenSince :many
SELECT id, state, error_message, failure_code, requested_at,
       COALESCE(retry_of_turn_id, '') AS retry_of_turn_id,
       COALESCE(promoted_to_turn_id, '') AS promoted_to_turn_id
FROM conversation_turns
WHERE conversation_id = sqlc.arg(conversation_id) AND rolled_back_at IS NULL
  AND (requested_at >= sqlc.arg(since) OR state IN ('queued', 'running') OR completed_at >= sqlc.arg(since))
ORDER BY requested_at, rowid;

-- name: ListTaskTurnSenders :many
SELECT turn_id, origin, authored_by_user, sender_session_id, client_message_id
FROM conversation_messages
WHERE conversation_id = ? AND role = 'user' AND turn_id IN (sqlc.slice('turns'));

-- name: ListPendingTurnRequests :many
SELECT DISTINCT turn_id FROM conversation_activities
WHERE conversation_id = ? AND kind IN ('approval', 'user_input') AND status = 'pending'
  AND turn_id IS NOT NULL;

-- name: LatestTurnReply :one
SELECT text FROM conversation_messages
WHERE turn_id = ? AND role = 'assistant'
ORDER BY sequence DESC
LIMIT 1;

-- name: ListReportsBySessionsSince :many
SELECT * FROM reports
WHERE session_id IN (sqlc.slice('sessions')) AND created_at >= sqlc.arg(since)
ORDER BY created_at, id;

-- name: ListTurnIDsActiveAt :many
SELECT id FROM conversation_turns
WHERE conversation_id = sqlc.arg(conversation_id) AND rolled_back_at IS NULL AND promoted_to_turn_id IS NULL
  AND started_at <= sqlc.arg(at) AND (state = 'running' OR completed_at > sqlc.arg(at));

-- name: SelectTaskTurnStart :one
SELECT requested_at, COALESCE(promoted_to_turn_id, '') AS promoted_to_turn_id FROM conversation_turns
WHERE conversation_id = ? AND id = ? AND rolled_back_at IS NULL;

-- name: ListRecentTaskTurnStarts :many
SELECT id, requested_at FROM conversation_turns
WHERE conversation_id = ? AND rolled_back_at IS NULL
ORDER BY requested_at DESC, rowid DESC
LIMIT ?;

-- name: ListReportsDeliveredToTurns :many
SELECT * FROM reports
WHERE project_id = sqlc.arg(project_id) AND delivered_turn_id IN (sqlc.slice('turns'))
ORDER BY created_at, id;
