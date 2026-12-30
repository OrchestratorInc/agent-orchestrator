-- name: InsertSessionInterfaceTransition :one
INSERT INTO session_interface_transitions (
    id, session_id, source_mode, target_mode, policy, history_policy, phase,
    native_conversation_id, degraded_kind, error_code, error_detail,
    created_at, updated_at, completed_at, notice_acknowledged_at,
    source_account_id, target_account_id, resume_turn_id, resume_harness
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, NULL, NULL, ?, ?, ?, ?)
RETURNING id, session_id, source_mode, target_mode, policy, phase,
          native_conversation_id, degraded_kind, error_code, error_detail,
          created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness;

-- name: GetSessionInterfaceTransition :one
SELECT id, session_id, source_mode, target_mode, policy, phase,
       native_conversation_id, degraded_kind, error_code, error_detail,
       created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness
FROM session_interface_transitions
WHERE id = ?;

-- name: GetActiveSessionInterfaceTransition :one
SELECT id, session_id, source_mode, target_mode, policy, phase,
       native_conversation_id, degraded_kind, error_code, error_detail,
       created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness
FROM session_interface_transitions
WHERE session_id = ?
  AND phase NOT IN ('completed', 'failed', 'cancelled', 'recovery_required')
ORDER BY created_at DESC
LIMIT 1;

-- name: GetLatestSessionInterfaceTransition :one
SELECT id, session_id, source_mode, target_mode, policy, phase,
       native_conversation_id, degraded_kind, error_code, error_detail,
       created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness
FROM session_interface_transitions
WHERE session_id = ?
-- Tests and injected clocks can assign multiple sagas the same timestamp.
-- This rowid table is append-only for a surviving session, so descending rowid
-- is the unique insertion-order tie-break that identifies the newer saga.
ORDER BY created_at DESC, rowid DESC
LIMIT 1;

-- name: ListActiveSessionInterfaceTransitions :many
SELECT id, session_id, source_mode, target_mode, policy, phase,
       native_conversation_id, degraded_kind, error_code, error_detail,
       created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness
FROM session_interface_transitions
WHERE phase NOT IN ('completed', 'failed', 'cancelled', 'recovery_required')
ORDER BY created_at;

-- name: ListDeliverableSessionInterfaceTransitions :many
SELECT t.id, t.session_id, t.source_mode, t.target_mode, t.policy, t.phase,
       t.native_conversation_id, t.degraded_kind, t.error_code, t.error_detail,
       t.created_at, t.updated_at, t.completed_at, t.notice_acknowledged_at, t.history_policy,
       t.source_account_id, t.target_account_id, t.resume_turn_id, t.resume_harness
FROM session_interface_transitions AS t
WHERE t.phase IN ('completed', 'failed', 'cancelled', 'recovery_required')
  AND EXISTS (
      SELECT 1
      FROM session_interface_transition_messages AS m
      WHERE m.transition_id = t.id AND m.delivered_at IS NULL
  )
ORDER BY t.updated_at, t.id;

-- name: ListSessionInterfaceTransitionsAwaitingResume :many
SELECT id, session_id, source_mode, target_mode, policy, phase,
       native_conversation_id, degraded_kind, error_code, error_detail,
       created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness
FROM session_interface_transitions
WHERE resume_turn_id <> ''
ORDER BY created_at, rowid;

-- name: FinishSessionInterfaceTransitionResume :exec
UPDATE session_interface_transitions
SET resume_turn_id = '', resume_harness = ''
WHERE id = ?;

-- name: ConversationAwaitsMoveResume :one
SELECT EXISTS (
    SELECT 1
    FROM conversations
    JOIN sessions ON sessions.id = conversations.current_session_id
    JOIN session_interface_transitions AS move ON move.id = (
        SELECT latest.id
        FROM session_interface_transitions AS latest
        WHERE latest.session_id = sessions.id
        ORDER BY latest.created_at DESC, latest.rowid DESC
        LIMIT 1
    )
    WHERE conversations.id = sqlc.arg(conversation_id)
      AND move.resume_turn_id <> ''
      AND move.resume_harness = sessions.harness
      AND move.phase NOT IN ('failed', 'cancelled')
);

-- name: AdvanceSessionInterfaceTransition :execrows
UPDATE session_interface_transitions
SET phase = ?, native_conversation_id = ?, error_code = ?, error_detail = ?,
    updated_at = ?, completed_at = ?
WHERE id = ? AND phase = ?;

-- name: AcknowledgeSessionInterfaceTransitionNotice :one
UPDATE session_interface_transitions
SET notice_acknowledged_at = COALESCE(
    notice_acknowledged_at,
    sqlc.arg(notice_acknowledged_at)
)
WHERE id = sqlc.arg(id)
  AND session_id = sqlc.arg(session_id)
  AND phase IN ('failed', 'recovery_required')
RETURNING id, session_id, source_mode, target_mode, policy, phase,
          native_conversation_id, degraded_kind, error_code, error_detail,
          created_at, updated_at, completed_at, notice_acknowledged_at, history_policy,
       source_account_id, target_account_id, resume_turn_id, resume_harness;

-- name: EnqueueSessionInterfaceTransitionMessage :exec
INSERT INTO session_interface_transition_messages (
    transition_id, client_message_id, message, created_at, sender_session_id, authored_by_user, sender_name,
    sender_host_id, sender_host_session_id, sender_host_project_id
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListPendingSessionInterfaceTransitionMessages :many
SELECT id, transition_id, client_message_id, message, created_at, delivered_at, sender_session_id, authored_by_user, sender_name,
       sender_host_id, sender_host_session_id, sender_host_project_id
FROM session_interface_transition_messages
WHERE transition_id = ? AND delivered_at IS NULL
ORDER BY id;

-- name: MarkSessionInterfaceTransitionMessageDelivered :execrows
UPDATE session_interface_transition_messages
SET delivered_at = ?
WHERE id = ? AND delivered_at IS NULL;
