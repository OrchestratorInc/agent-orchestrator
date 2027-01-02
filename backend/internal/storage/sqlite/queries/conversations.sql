-- Chat conversation storage.
--
-- Ordering has a single writer: NextConversationSequence bumps and returns
-- latest_sequence, and callers use that value for the row they are about to
-- insert. Both statements run inside one store-level transaction so two
-- concurrent writers cannot mint the same position.

-- name: InsertConversation :exec
INSERT INTO conversations (
    id, scope, project_id, session_id, current_session_id, latest_sequence,
    active_branch_id, created_at, updated_at
)
VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?);

-- name: InsertReviewConversation :exec
INSERT INTO conversations (id, scope, project_id, review_id, current_review_id, latest_sequence, active_branch_id, created_at, updated_at)
VALUES (?, 'review', ?, ?, ?, 0, ?, ?, ?);

-- name: SelectConversationByReview :one
SELECT * FROM conversations WHERE current_review_id = ? LIMIT 1;

-- An orchestrator's first controller moves the prompts queued during provisioning
-- into the project row and detaches the session-scoped row in one transaction
-- (#6523). Migration 0197 detached the rows older builds left bound to both. If a
-- session is still bound to two rows, the project row is the live one.
-- name: SelectConversationBySession :one
SELECT * FROM conversations WHERE current_session_id = ?
ORDER BY scope = 'project' DESC, created_at DESC, id DESC
LIMIT 1;

-- Sessions in the batch whose latest Chat turn the person interrupted. The
-- conversation is the one SelectConversationBySession picks. A cancelled turn is
-- a queued prompt the user withdrew, so it never counts as the latest turn.
-- name: ListInterruptedSessions :many
WITH wanted_session AS (
    SELECT CAST(j.value AS TEXT) AS session_id
    FROM json_each(?) AS j
),
session_conversation AS (
    SELECT wanted_session.session_id, (
        SELECT conversations.id FROM conversations
        WHERE conversations.current_session_id = wanted_session.session_id
        ORDER BY conversations.scope = 'project' DESC, conversations.created_at DESC, conversations.id DESC
        LIMIT 1
    ) AS conversation_id
    FROM wanted_session
)
SELECT CAST(session_conversation.session_id AS TEXT) AS session_id
FROM session_conversation
WHERE (
    SELECT conversation_turns.state FROM conversation_turns
    WHERE conversation_turns.conversation_id = session_conversation.conversation_id
      AND conversation_turns.promoted_to_turn_id IS NULL
      AND conversation_turns.rolled_back_at IS NULL
      AND conversation_turns.state <> 'cancelled'
    ORDER BY conversation_turns.requested_at DESC, conversation_turns.rowid DESC
    LIMIT 1
) = 'interrupted';

-- Sessions in the batch whose latest Chat turn failed, with the provider's
-- error. The conversation is the one SelectConversationBySession picks, and the
-- latest turn is SelectLatestConversationTurn's: on the active branch lineage,
-- not rolled back or promoted. A withdrawn queued turn never counts, so any
-- newer real turn (completed, working, queued) clears the failure.
-- name: ListFailedLatestTurns :many
WITH RECURSIVE wanted_session AS (
    SELECT CAST(j.value AS TEXT) AS session_id
    FROM json_each(?) AS j
),
session_conversation AS (
    SELECT wanted_session.session_id, (
        SELECT conversations.id FROM conversations
        WHERE conversations.current_session_id = wanted_session.session_id
        ORDER BY conversations.scope = 'project' DESC, conversations.created_at DESC, conversations.id DESC
        LIMIT 1
    ) AS conversation_id
    FROM wanted_session
),
active_path(conversation_id, branch_id, max_sequence) AS (
    SELECT conversations.id, conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    JOIN session_conversation ON session_conversation.conversation_id = conversations.id
    UNION ALL
    SELECT path.conversation_id, branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT CAST(session_conversation.session_id AS TEXT) AS session_id,
       conversation_turns.error_message, conversation_turns.requested_at, conversation_turns.completed_at,
       conversation_turns.usage_limit_auto_resume
FROM session_conversation
JOIN conversation_turns ON conversation_turns.id = (
    SELECT latest.id FROM conversation_turns AS latest
    JOIN active_path AS path
      ON path.conversation_id = latest.conversation_id AND path.branch_id = latest.branch_id
    WHERE latest.conversation_id = session_conversation.conversation_id
      AND latest.promoted_to_turn_id IS NULL
      AND latest.rolled_back_at IS NULL
      AND latest.state <> 'cancelled'
      AND (path.max_sequence IS NULL OR EXISTS (
          SELECT 1 FROM conversation_messages AS lineage_message
          WHERE lineage_message.turn_id = latest.id
            AND lineage_message.conversation_id = latest.conversation_id
            AND lineage_message.sequence <= path.max_sequence
          UNION ALL
          SELECT 1 FROM conversation_activities AS lineage_activity
          WHERE lineage_activity.turn_id = latest.id
            AND lineage_activity.conversation_id = latest.conversation_id
            AND lineage_activity.sequence <= path.max_sequence
      ))
    ORDER BY latest.requested_at DESC, latest.rowid DESC
    LIMIT 1
)
WHERE conversation_turns.state = 'failed';

-- The session-scoped rows a session is bound to besides the given conversation:
-- where an orchestrator's provisioning-time prompts wait for its project row.
-- name: SelectProvisioningConversationsForSession :many
SELECT id, latest_sequence FROM conversations
WHERE current_session_id = ? AND scope = 'session' AND id <> ?
ORDER BY created_at, id;

-- Delivery content that may hold excerpt references to the conversation it is
-- moving out of.
-- name: SelectConversationDeliveryContent :many
SELECT id, delivery_content_json FROM conversation_messages
WHERE conversation_id = ? AND delivery_content_json <> '';

-- name: SetConversationMessageDeliveryContent :exec
UPDATE conversation_messages SET delivery_content_json = ? WHERE id = ?;

-- Move a provisioning row's turns into the conversation that adopts them. IDs and
-- requested_at stay, so queue order and every turn id a client holds still work.
-- A turn whose prompt already reached the target under the same client message id
-- stays behind: it would break the target's unique client id.
-- name: MoveConversationTurns :exec
UPDATE conversation_turns
SET conversation_id = sqlc.arg(target_id), branch_id = sqlc.arg(branch_id)
WHERE conversation_turns.conversation_id = sqlc.arg(source_id)
  AND conversation_turns.id NOT IN (
      SELECT moved.turn_id FROM conversation_messages AS moved
      JOIN conversation_messages AS delivered
        ON delivered.conversation_id = sqlc.arg(target_id)
       AND delivered.client_message_id = moved.client_message_id
      WHERE moved.conversation_id = sqlc.arg(source_id)
        AND moved.client_message_id <> ''
        AND moved.turn_id IS NOT NULL
  );

-- Messages and activities follow their turns. Offsetting every sequence by the
-- target's latest keeps their order and places them after the target's history.
-- name: MoveConversationMessages :exec
UPDATE conversation_messages
SET conversation_id = sqlc.arg(target_id), branch_id = sqlc.arg(branch_id),
    sequence = sequence + sqlc.arg(sequence_offset)
WHERE conversation_messages.conversation_id = sqlc.arg(source_id)
  AND (conversation_messages.turn_id IS NULL OR conversation_messages.turn_id IN (
      SELECT id FROM conversation_turns WHERE conversation_turns.conversation_id = sqlc.arg(target_id)
  ));

-- name: MoveConversationActivities :exec
UPDATE conversation_activities
SET conversation_id = sqlc.arg(target_id), branch_id = sqlc.arg(branch_id),
    sequence = sequence + sqlc.arg(sequence_offset)
WHERE conversation_activities.conversation_id = sqlc.arg(source_id)
  AND (conversation_activities.turn_id IS NULL OR conversation_activities.turn_id IN (
      SELECT id FROM conversation_turns WHERE conversation_turns.conversation_id = sqlc.arg(target_id)
  ));

-- Queued-edit receipts keep a retried edit idempotent after the move.
-- name: MoveConversationQueuedEditDeliveries :exec
UPDATE conversation_queued_edit_deliveries
SET conversation_id = sqlc.arg(target_id)
WHERE conversation_queued_edit_deliveries.conversation_id = sqlc.arg(source_id)
  AND conversation_queued_edit_deliveries.client_message_id NOT IN (
      SELECT existing.client_message_id FROM conversation_queued_edit_deliveries AS existing
      WHERE existing.conversation_id = sqlc.arg(target_id)
  );

-- name: AdvanceConversationSequence :exec
UPDATE conversations SET latest_sequence = latest_sequence + ?, updated_at = ?
WHERE id = ?;

-- name: DetachSessionConversation :exec
UPDATE conversations SET current_session_id = NULL, updated_at = ?
WHERE id = ? AND scope = 'session' AND current_session_id = ?;

-- name: SelectSessionForActivityProviderItem :one
SELECT current_session_id
FROM conversations
JOIN conversation_activities ON conversation_activities.conversation_id = conversations.id
WHERE conversation_activities.provider_item_id = ?
  AND conversation_activities.provider_item_id <> ''
  AND current_session_id IS NOT NULL
LIMIT 1;

-- name: SelectProjectConversation :one
SELECT * FROM conversations WHERE project_id = ? AND scope = 'project' LIMIT 1;

-- name: BindProjectConversationSession :exec
UPDATE conversations
SET queue_held_turn_id = CASE WHEN current_session_id IS sqlc.arg(current_session_id) THEN queue_held_turn_id END,
    current_session_id = sqlc.arg(current_session_id),
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id) AND scope = 'project';

-- name: SelectConversationByID :one
SELECT * FROM conversations WHERE id = ? LIMIT 1;

-- name: HasConversationTurns :one
SELECT EXISTS (SELECT 1 FROM conversation_turns WHERE conversation_id = ?);

-- Hibernation only needs the latest visible user prompt's outcome. Match the
-- active-branch and discarded-turn filters used by SelectConversationMessages
-- without loading the entire conversation timeline.
-- name: LatestVisibleUserTurnSettled :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
), latest_user AS (
    SELECT turn.handled_by_session_id, turn.state, turn.completed_at
    FROM conversation_messages AS message
    JOIN active_path AS path ON path.branch_id = message.branch_id
    LEFT JOIN conversation_turns AS turn ON turn.id = message.turn_id
    WHERE message.conversation_id = sqlc.arg(conversation_id)
      AND message.role = 'user'
      AND (path.max_sequence IS NULL OR message.sequence <= path.max_sequence)
      AND (message.turn_id IS NULL OR turn.id IS NULL OR (
          turn.rolled_back_at IS NULL AND turn.promoted_to_turn_id IS NULL AND turn.state <> 'cancelled'
      ))
    ORDER BY message.sequence DESC
    LIMIT 1
)
SELECT EXISTS (
    SELECT 1 FROM latest_user
    WHERE handled_by_session_id = sqlc.arg(session_id)
      AND completed_at IS NOT NULL
      AND state IN ('completed', 'failed', 'interrupted', 'recovered')
);

-- name: ReleaseUntouchedConversationProvider :execrows
-- The conversation's current session is the owner. A project conversation
-- (orchestrator) has no owning session_id, and its root branch's session_id
-- records the orchestrator that created it, not the one that holds it now.
UPDATE conversation_branches
SET provider_conversation_id = '', provider_scope_id = sqlc.arg(provider_scope_id)
WHERE parent_branch_id IS NULL
  AND conversation_branches.id = (
      SELECT c.active_branch_id FROM conversations AS c
      WHERE c.current_session_id = sqlc.arg(session_id)
        AND (c.session_id = sqlc.arg(session_id) OR (c.scope = 'project' AND c.session_id IS NULL))
        AND c.latest_sequence = 0
        AND NOT EXISTS (
            SELECT 1 FROM conversation_turns WHERE conversation_id = c.id
        )
  );

-- name: ReplaceUntouchedConversationProvider :execrows
-- Same proof as ReleaseUntouchedConversationProvider, but rebinds the empty
-- root to a fresh provider id and keeps its provider scope, which is part of
-- the persistent provider host's identity.
UPDATE conversation_branches
SET provider_conversation_id = sqlc.arg(provider_conversation_id)
WHERE parent_branch_id IS NULL
  AND conversation_branches.provider_conversation_id = sqlc.arg(expected_provider_conversation_id)
  AND conversation_branches.id = (
      SELECT c.active_branch_id FROM conversations AS c
      WHERE c.current_session_id = sqlc.arg(session_id)
        AND (c.session_id = sqlc.arg(session_id) OR (c.scope = 'project' AND c.session_id IS NULL))
        AND c.latest_sequence = 0
        AND NOT EXISTS (
            SELECT 1 FROM conversation_turns WHERE conversation_id = c.id
        )
  );

-- name: ReplaceConversationBranchProvider :exec
UPDATE conversation_branches
SET provider_conversation_id = sqlc.arg(provider_conversation_id)
WHERE conversation_branches.provider_conversation_id = sqlc.arg(expected_provider_conversation_id)
  AND conversation_id IN (SELECT c.id FROM conversations AS c WHERE c.current_session_id = sqlc.arg(session_id));

-- name: InsertConversationBranch :exec
INSERT INTO conversation_branches (
    id, conversation_id, session_id, provider_conversation_id,
    parent_branch_id, fork_after_turn_id, replaced_turn_id,
    replacement_turn_id, fork_after_sequence, strategy, replay_cutoff_sequence,
    replay_truncated, provider_scope_id, provider_ids_scoped, created_at, handoff_note
) VALUES (
    sqlc.arg(id), sqlc.arg(conversation_id), sqlc.narg(session_id),
    sqlc.arg(provider_conversation_id), sqlc.narg(parent_branch_id),
    sqlc.narg(fork_after_turn_id), sqlc.narg(replaced_turn_id),
    sqlc.narg(replacement_turn_id), sqlc.arg(fork_after_sequence), sqlc.arg(strategy),
    sqlc.arg(replay_cutoff_sequence), sqlc.arg(replay_truncated), sqlc.arg(provider_scope_id), sqlc.arg(provider_ids_scoped), sqlc.arg(created_at), sqlc.arg(handoff_note)
);

-- name: InsertReviewConversationBranch :exec
INSERT INTO conversation_branches (id, conversation_id, session_id, review_id, provider_conversation_id, parent_branch_id, fork_after_turn_id, replaced_turn_id, replacement_turn_id, fork_after_sequence, strategy, replay_cutoff_sequence, replay_truncated, provider_scope_id, provider_ids_scoped, created_at)
VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 'native', 0, 0, '', 0, ?);

-- name: SelectConversationBranch :one
WITH RECURSIVE lineage(id, parent_branch_id, replaced_turn_id, provider_scope_id, depth) AS (
    SELECT branch.id, branch.parent_branch_id, branch.replaced_turn_id,
           branch.provider_scope_id, 0
    FROM conversation_branches AS branch
    WHERE branch.conversation_id = sqlc.arg(conversation_id)
      AND branch.id = sqlc.arg(branch_id)
    UNION ALL
    SELECT parent.id, parent.parent_branch_id, parent.replaced_turn_id,
           parent.provider_scope_id, lineage.depth + 1
    FROM lineage
    JOIN conversation_branches AS parent ON parent.id = lineage.parent_branch_id
    WHERE parent.conversation_id = sqlc.arg(conversation_id)
)
SELECT b.*, b.id = c.active_branch_id AS active,
       CAST(COALESCE((
           SELECT lineage.provider_scope_id
           FROM lineage
           WHERE lineage.provider_scope_id <> ''
              OR lineage.parent_branch_id IS NULL
              OR lineage.replaced_turn_id IS NULL
           ORDER BY lineage.depth
           LIMIT 1
       ), '') AS TEXT) AS effective_provider_scope_id,
       CAST(COALESCE((
           SELECT lineage.id
           FROM lineage
           WHERE lineage.parent_branch_id IS NULL
              OR lineage.replaced_turn_id IS NULL
           ORDER BY lineage.depth
           LIMIT 1
       ), '') AS TEXT) AS provider_binding_id
FROM conversation_branches AS b
JOIN conversations AS c ON c.id = b.conversation_id
WHERE b.conversation_id = sqlc.arg(conversation_id)
  AND b.id = sqlc.arg(branch_id)
LIMIT 1;

-- name: SelectConversationBranches :many
WITH RECURSIVE lineages(branch_id, id, parent_branch_id, replaced_turn_id, provider_scope_id, depth) AS (
    SELECT branch.id, branch.id, branch.parent_branch_id, branch.replaced_turn_id,
           branch.provider_scope_id, 0
    FROM conversation_branches AS branch
    WHERE branch.conversation_id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT lineage.branch_id, parent.id, parent.parent_branch_id,
           parent.replaced_turn_id, parent.provider_scope_id, lineage.depth + 1
    FROM lineages AS lineage
    JOIN conversation_branches AS parent ON parent.id = lineage.parent_branch_id
    WHERE parent.conversation_id = sqlc.arg(conversation_id)
)
SELECT b.*, b.id = c.active_branch_id AS active,
       CAST(COALESCE((
           SELECT lineage.provider_scope_id
           FROM lineages AS lineage
           WHERE lineage.branch_id = b.id
             AND (lineage.provider_scope_id <> ''
                  OR lineage.parent_branch_id IS NULL
                  OR lineage.replaced_turn_id IS NULL)
           ORDER BY lineage.depth
           LIMIT 1
       ), '') AS TEXT) AS effective_provider_scope_id,
       CAST(COALESCE((
           SELECT lineage.id
           FROM lineages AS lineage
           WHERE lineage.branch_id = b.id
             AND (lineage.parent_branch_id IS NULL OR lineage.replaced_turn_id IS NULL)
           ORDER BY lineage.depth
           LIMIT 1
       ), '') AS TEXT) AS provider_binding_id
FROM conversation_branches AS b
JOIN conversations AS c ON c.id = b.conversation_id
WHERE b.conversation_id = sqlc.arg(conversation_id)
ORDER BY b.created_at, b.id;

-- The selected human prompt must belong to the active lineage. Its immutable
-- sequence determines one ancestry boundary for turns, messages, activities and
-- provider events. The previous provider turn is the fork target; it is empty for
-- the first prompt, which tells the service to start a fresh provider thread.
-- A provider boundary is the nearest ancestor that is either the root or has no
-- replaced turn. Agent switching creates the latter kind: older AO history stays
-- visible, but its provider turn ids can never be sent to the new driver.
-- name: SelectConversationEditAnchor :one
WITH RECURSIVE active_path(branch_id, max_sequence, depth) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER), 0
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END,
           path.depth + 1
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
), active_binding_floor AS (
    SELECT branch.id, branch.fork_after_sequence
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NULL
       OR branch.replaced_turn_id IS NULL
    ORDER BY path.depth
    LIMIT 1
), active_opaque_scope_floor AS (
    SELECT branch.id, branch.fork_after_sequence
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.provider_scope_id <> ''
       OR branch.parent_branch_id IS NULL
       OR branch.replaced_turn_id IS NULL
    ORDER BY path.depth
    LIMIT 1
), active_branch AS (
    SELECT branch.*
    FROM conversations AS conversation
    JOIN conversation_branches AS branch ON branch.id = conversation.active_branch_id
    WHERE conversation.id = sqlc.arg(conversation_id)
), selected_message AS (
    SELECT message.conversation_id,
           message.turn_id,
           message.sequence,
           message.delivery_content_json,
           active_binding_floor.fork_after_sequence AS replay_floor_sequence,
           active_opaque_scope_floor.fork_after_sequence AS opaque_scope_floor_sequence,
           active_branch.parent_branch_id IS NOT NULL
               AND active_branch.replaced_turn_id = message.turn_id
               AND active_branch.replacement_turn_id IS NULL AS retry_active_branch
    FROM conversation_messages AS message
    JOIN active_path AS path ON path.branch_id = message.branch_id
    CROSS JOIN active_branch
    CROSS JOIN active_binding_floor
    CROSS JOIN active_opaque_scope_floor
    WHERE message.conversation_id = sqlc.arg(conversation_id)
      AND message.turn_id = sqlc.arg(replaced_turn_id)
      AND message.role = 'user'
      AND message.origin = 'human'
      AND message.sequence > active_binding_floor.fork_after_sequence
      AND (
          path.max_sequence IS NULL
          OR message.sequence <= path.max_sequence
          OR (
              active_branch.replaced_turn_id = message.turn_id
              AND active_branch.replacement_turn_id IS NULL
          )
      )
    LIMIT 1
)
SELECT selected_message.conversation_id,
       conversation.active_branch_id AS source_branch_id,
       selected_message.turn_id AS replaced_turn_id,
       CAST(COALESCE((
           SELECT previous_turn.provider_turn_id
           FROM conversation_messages AS previous_message
           JOIN conversation_turns AS previous_turn
             ON previous_turn.id = previous_message.turn_id
           JOIN active_path AS previous_path
             ON previous_path.branch_id = previous_message.branch_id
           WHERE previous_message.conversation_id = selected_message.conversation_id
             AND previous_message.role = 'user'
             AND previous_message.sequence < selected_message.sequence
             AND previous_message.sequence > selected_message.opaque_scope_floor_sequence
             AND previous_turn.provider_turn_id <> ''
             AND previous_turn.rolled_back_at IS NULL
             AND (previous_path.max_sequence IS NULL
                  OR previous_message.sequence <= previous_path.max_sequence)
           ORDER BY previous_message.sequence DESC
           LIMIT 1
       ), '') AS TEXT) AS previous_provider_turn_id,
       selected_message.sequence - 1 AS fork_after_sequence,
       selected_message.replay_floor_sequence,
       EXISTS (
           SELECT 1
           FROM conversation_messages AS prior_message
           JOIN active_path AS prior_path ON prior_path.branch_id = prior_message.branch_id
           LEFT JOIN conversation_turns AS prior_turn ON prior_turn.id = prior_message.turn_id
           WHERE prior_message.conversation_id = selected_message.conversation_id
             AND prior_message.sequence > selected_message.replay_floor_sequence
             AND prior_message.sequence < selected_message.sequence
             AND TRIM(prior_message.text) <> ''
             AND (prior_message.turn_id IS NULL OR prior_turn.rolled_back_at IS NULL)
             AND (prior_path.max_sequence IS NULL OR prior_message.sequence <= prior_path.max_sequence)
           UNION ALL
           SELECT 1
           FROM conversation_activities AS prior_activity
           JOIN active_path AS prior_path ON prior_path.branch_id = prior_activity.branch_id
           LEFT JOIN conversation_turns AS prior_turn ON prior_turn.id = prior_activity.turn_id
           WHERE prior_activity.conversation_id = selected_message.conversation_id
             AND prior_activity.sequence > selected_message.replay_floor_sequence
             AND prior_activity.sequence < selected_message.sequence
             -- This row tells AO's UI that a fresh provider context began; it is
             -- not provider-visible context to reconstruct before the first prompt.
             AND prior_activity.provider_item_id NOT LIKE 'ao-context-reset:%'
             AND prior_activity.status <> 'cancelled'
             AND (prior_activity.turn_id IS NULL OR prior_turn.rolled_back_at IS NULL)
             AND (prior_path.max_sequence IS NULL OR prior_activity.sequence <= prior_path.max_sequence)
           LIMIT 1
       ) AS has_prior_context,
       selected_message.delivery_content_json AS original_delivery_content_json,
       selected_message.retry_active_branch
FROM selected_message
JOIN conversations AS conversation ON conversation.id = selected_message.conversation_id;

-- The renderer receives bounded history pages, so it cannot infer a native fork
-- anchor by scanning only the currently loaded turns. Return the first durable,
-- provider-backed human prompt in the active opaque provider scope; every later
-- prompt has a native anchor when the driver advertises fork.
-- name: SelectConversationNativeForkAvailableAfterSequence :one
WITH RECURSIVE active_path(branch_id, max_sequence, depth) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER), 0
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END,
           path.depth + 1
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
), active_opaque_scope_floor AS (
    SELECT branch.fork_after_sequence
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.provider_scope_id <> ''
       OR branch.parent_branch_id IS NULL
       OR branch.replaced_turn_id IS NULL
    ORDER BY path.depth
    LIMIT 1
)
SELECT CAST(COALESCE((
    SELECT message.sequence
    FROM conversation_messages AS message
    CROSS JOIN conversation_turns AS turn ON turn.id = message.turn_id
    CROSS JOIN active_path AS path ON path.branch_id = message.branch_id
    WHERE message.conversation_id = sqlc.arg(conversation_id)
      AND message.role = 'user'
      AND message.origin = 'human'
      AND message.sequence > (SELECT fork_after_sequence FROM active_opaque_scope_floor)
      AND turn.provider_turn_id <> ''
      AND turn.rolled_back_at IS NULL
      AND (path.max_sequence IS NULL OR message.sequence <= path.max_sequence)
    ORDER BY message.sequence
    LIMIT 1
), 0) AS INTEGER);

-- name: UpdateConversationBranchReplacement :execrows
UPDATE conversation_branches
SET replacement_turn_id = sqlc.arg(replacement_turn_id)
WHERE conversation_branches.id = sqlc.arg(branch_id)
  AND conversation_branches.conversation_id = (
      SELECT conversation_turns.conversation_id
      FROM conversation_turns
      WHERE conversation_turns.id = sqlc.arg(replacement_turn_id)
  );

-- An edit child is activated before its first prompt is sent so provider events
-- land on the right lineage. If AO stops between those durable steps, startup
-- uses the first human prompt actually written on that child as its replacement.
-- name: SelectFirstHumanTurnOnBranch :one
SELECT conversation_turns.id
FROM conversation_turns
JOIN conversation_messages
  ON conversation_messages.turn_id = conversation_turns.id
 AND conversation_messages.conversation_id = conversation_turns.conversation_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.branch_id = sqlc.arg(branch_id)
  AND conversation_messages.branch_id = sqlc.arg(branch_id)
  AND conversation_messages.role = 'user'
  AND conversation_messages.origin = 'human'
  AND conversation_turns.rolled_back_at IS NULL
ORDER BY conversation_messages.sequence, conversation_turns.id
LIMIT 1;

-- name: ActivateConversationBranch :execrows
UPDATE conversations
SET active_branch_id = ?, updated_at = ?
WHERE id = ?;

-- Intake a session queued before its fresh provider existed belongs to that
-- provider's scope, so native replay can correlate it after a restart. Rows
-- move with their turn; dispatched or rolled-back turns stay where they are.
-- name: MoveUndispatchedTurnMessagesToBranch :exec
UPDATE conversation_messages
SET branch_id = sqlc.arg(branch_id)
WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
  AND conversation_messages.branch_id = sqlc.arg(parent_branch_id)
  AND conversation_messages.turn_id IN (
      SELECT intake.id FROM conversation_turns AS intake
      WHERE intake.conversation_id = sqlc.arg(conversation_id)
        AND intake.branch_id = sqlc.arg(parent_branch_id)
        AND intake.handled_by_session_id = sqlc.arg(session_id)
        AND intake.state = 'queued' AND intake.provider_turn_id = '' AND intake.rolled_back_at IS NULL
  );

-- name: MoveUndispatchedTurnActivitiesToBranch :exec
UPDATE conversation_activities
SET branch_id = sqlc.arg(branch_id)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND conversation_activities.branch_id = sqlc.arg(parent_branch_id)
  AND conversation_activities.turn_id IN (
      SELECT intake.id FROM conversation_turns AS intake
      WHERE intake.conversation_id = sqlc.arg(conversation_id)
        AND intake.branch_id = sqlc.arg(parent_branch_id)
        AND intake.handled_by_session_id = sqlc.arg(session_id)
        AND intake.state = 'queued' AND intake.provider_turn_id = '' AND intake.rolled_back_at IS NULL
  );

-- name: MoveUndispatchedTurnsToBranch :exec
UPDATE conversation_turns
SET branch_id = sqlc.arg(branch_id)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND branch_id = sqlc.arg(parent_branch_id)
  AND handled_by_session_id = sqlc.arg(session_id)
  AND state = 'queued' AND provider_turn_id = '' AND rolled_back_at IS NULL;

-- The next turn's provider choices. Written only when the user picks something,
-- so NULL keeps meaning "use whatever the conversation was started with".
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- A changed approval mode also ends what Orchestrator V2 replaced.
-- name: UpdateConversationTurnSettings :exec
UPDATE conversations
SET model = sqlc.arg(model), reasoning_effort = sqlc.arg(reasoning_effort),
    replaced_approval_mode = CASE WHEN approval_mode IS sqlc.arg(approval_mode) THEN replaced_approval_mode END,
    approval_mode = sqlc.arg(approval_mode), opencode_mode = sqlc.arg(opencode_mode),
    auto_compact_window = sqlc.arg(auto_compact_window), updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id);

-- Fixes the approval mode and keeps the user's own ('' when never chosen) to restore later.
-- name: FixConversationApprovalMode :exec
UPDATE conversations
SET replaced_approval_mode = COALESCE(approval_mode, ''),
    approval_mode = sqlc.arg(approval_mode), updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id) AND approval_mode IS NOT sqlc.arg(approval_mode);

-- Token position for the conversation, latest wins.
--
-- The provider reports this after every tool call, so this UPDATE runs often and
-- deliberately overwrites: there is one current answer to "how full is this
-- conversation", and keeping the history of that answer is what buried the
-- timeline before. updated_at is deliberately NOT touched -- usage arriving is the
-- provider talking about the conversation, not the conversation changing, and
-- bumping it on every tool call would make every chat session look freshly active.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationUsage :exec
UPDATE conversations
SET context_used = ?,
    context_window = ?,
    usage_input_tokens = ?,
    usage_output_tokens = ?,
    usage_cached_tokens = ?,
    usage_total_tokens = ?,
    usage_cost = ?,
    usage_currency = ?
WHERE id = ?;

-- Account quota position, latest wins. Percentages in 0..100; the resets columns
-- are remaining seconds, not the absolute instant the provider sends.
-- name: UpdateConversationRateLimits :exec
UPDATE conversations
SET rate_limit_primary_percent = ?,
    rate_limit_secondary_percent = ?,
    rate_limit_primary_resets_in = ?,
    rate_limit_secondary_resets_in = ?,
    rate_limit_plan = ?
WHERE id = ?;

-- When the conversation's history was last summarized to reclaim context. Set
-- alongside the timeline row so the two cannot disagree about whether a
-- compaction happened.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: MarkConversationCompacted :exec
UPDATE conversations
SET compacted_at = ?, updated_at = ?
WHERE id = ?;

-- The thread title the provider reports for this conversation. Kept even when the
-- user has overridden the AO label, because it is the name the conversation has in
-- the provider's own history.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationProviderTitle :exec
UPDATE conversations
SET provider_title = ?, updated_at = ?
WHERE id = ?;

-- The last title AO pushed into sessions.display_name. It is the compare-and-set
-- witness that lets a later provider title replace a label AO wrote while never
-- replacing one a person chose.
-- name: UpdateConversationAppliedTitle :exec
UPDATE conversations
SET applied_title = ?, updated_at = ?
WHERE id = ?;

-- The provider answering with a model other than the one that was asked for.
-- Latest wins: there is one current answer to "which model is actually replying".
-- updated_at is bumped because unlike a usage report this IS a change to the
-- conversation, and a client that caches on updated_at has to see it.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationModelReroute :exec
UPDATE conversations
SET model_reroute_json = ?, updated_at = ?
WHERE id = ?;

-- The provider account this conversation runs under, including the moment it last
-- asked for credentials AO does not hold. Latest wins.
-- name: UpdateConversationAccount :exec
UPDATE conversations
SET account_json = ?, updated_at = ?
WHERE id = ?;

-- The provider's own lifecycle view of the thread. Latest wins.
--
-- updated_at is deliberately NOT touched here. Thread status flips to active and
-- back to idle on every turn, and bumping updated_at on each would make every chat
-- conversation look freshly modified twice per message. The same reasoning
-- UpdateConversationUsage documents.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationThreadState :exec
UPDATE conversations
SET thread_state_json = ?
WHERE id = ?;

-- Tool server startup state. Latest wins, and updated_at is left alone for the
-- same reason as thread state: every server re-reports on every turn.
-- name: UpdateConversationMcpServers :exec
UPDATE conversations
SET mcp_servers_json = ?
WHERE id = ?;

-- name: NextConversationSequence :one
UPDATE conversations
SET latest_sequence = latest_sequence + 1, updated_at = ?
WHERE id = ?
RETURNING latest_sequence;

-- name: InsertConversationTurn :exec
INSERT INTO conversation_turns (
    id, conversation_id, handled_by_session_id, provider_turn_id,
    controller_generation, retry_of_turn_id, state, requested_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: InsertReviewConversationTurn :exec
INSERT INTO conversation_turns (
    id, conversation_id, handled_by_session_id, handled_by_review_id,
    provider_turn_id, controller_generation, retry_of_turn_id, state, requested_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- A turn the PROVIDER started that AO never dispatched: a compaction runs as its
-- own turn, and so does work resumed inside the provider's own history. Without a
-- row every item it emits correlates to no turn, which silently unpicks the
-- timeline. INSERT OR IGNORE because the provider re-announces a turn on resume.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: AdoptProviderConversationTurn :exec
INSERT OR IGNORE INTO conversation_turns (
    id, conversation_id, handled_by_session_id, provider_turn_id,
    controller_generation, state, requested_at, started_at
) VALUES (?, ?, ?, ?, ?, 'running', ?, ?);

-- name: AdoptReviewProviderConversationTurn :exec
INSERT OR IGNORE INTO conversation_turns (
    id, conversation_id, handled_by_session_id, handled_by_review_id,
    provider_turn_id, controller_generation, state, requested_at, started_at
) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?);

-- Correlating a provider notification back to its turn happens on every streamed
-- event, so it is a keyed lookup rather than a scan.
-- name: SelectConversationTurnByProviderID :one
SELECT * FROM conversation_turns
WHERE conversation_id = ? AND provider_turn_id = ? AND provider_turn_id <> ''
LIMIT 1;

-- name: BindConversationTurnProviderID :execrows
UPDATE conversation_turns
SET provider_turn_id = ?, started_at = COALESCE(started_at, ?)
WHERE id = ? AND state IN ('queued', 'running');

-- name: MarkConversationTurnStarted :execrows
UPDATE conversation_turns
SET state = 'running', started_at = COALESCE(started_at, ?)
WHERE id = ? AND state IN ('queued', 'running');

-- name: SetConversationTurnDispatchedSettings :exec
UPDATE conversation_turns
SET model = ?, reasoning_effort = ?
WHERE id = ? AND conversation_id = ?;

-- name: SettleConversationTurn :exec
UPDATE conversation_turns
SET state = sqlc.arg(state), error_message = sqlc.arg(error_message), failure_code = sqlc.arg(failure_code),
    started_at = COALESCE(started_at, sqlc.narg(started_at)),
    completed_at = COALESCE(completed_at, sqlc.narg(completed_at)),
    usage_limit_resets_at = COALESCE(sqlc.narg(usage_limit_resets_at), usage_limit_resets_at)
WHERE id = sqlc.arg(id);

-- A streamed assistant item may not receive item/completed when steering causes
-- the provider to finish the turn without replaying it: the accumulated text is
-- still the durable answer, and the enclosing turn is the terminal boundary.
-- name: SettleStreamingConversationMessagesForTurn :exec
UPDATE conversation_messages
SET streaming = 0, revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND turn_id = sqlc.arg(turn_id)
  AND role = 'assistant'
  AND streaming = 1;

-- A provider can acknowledge an interrupted/failed turn without first emitting
-- item/completed for the command it killed. Settle those rows with the enclosing
-- turn so clients never show a permanent live spinner for work that has stopped.
-- name: SettleRunningConversationActivitiesForTurn :exec
UPDATE conversation_activities
SET status = sqlc.arg(status), revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND turn_id = sqlc.arg(turn_id)
  AND status = 'running';

-- Successful completion is the terminal fact for a plan even when the provider
-- omits its customary final plan notification. Keep the timeline copy identical
-- to the turn copy that SettleTurn finalizes from the same event. The plan fields
-- are patched in, so anything else on the row, such as the launch a subagent's
-- plan belongs to, stays.
-- name: FinalizeConversationPlanActivity :exec
UPDATE conversation_activities
SET status = 'completed',
    summary = sqlc.arg(summary),
    detail_json = json_patch(CASE WHEN json_valid(detail_json) THEN detail_json ELSE '{}' END, CAST(sqlc.arg(detail_json) AS TEXT)),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND turn_id = sqlc.arg(turn_id)
  AND kind = 'plan';

-- Settle rows on finished turns and idle compactions with no restored outcome.
-- name: SettleStrandedConversationActivities :exec
UPDATE conversation_activities
SET status = CASE WHEN turn_id IS NULL THEN 'failed'
    ELSE CASE (SELECT settled.state FROM conversation_turns AS settled WHERE settled.id = conversation_activities.turn_id)
        WHEN 'completed' THEN 'completed'
        WHEN 'recovered' THEN 'recovered'
        WHEN 'interrupted' THEN 'cancelled'
        ELSE 'failed'
    END END,
    detail_json = CASE WHEN turn_id IS NULL
        THEN json_set(detail_json, '$.error', 'No result reported')
        ELSE detail_json END,
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND status = 'running'
  -- An AO action runs on the daemon's clock, not the turn's: one recorded after
  -- its turn settled is still in flight, and its terminal update skips a row that
  -- is no longer running, so settling it here would lose the real outcome.
  AND kind <> 'ao_action'
  AND (turn_id IN (
      -- Every settled turn in the conversation, including turns an earlier
      -- session handled before a handoff kept them in this timeline.
      SELECT owner.id FROM conversation_turns AS owner
      WHERE owner.conversation_id = sqlc.arg(conversation_id)
        AND owner.state IN ('completed', 'recovered', 'interrupted', 'failed', 'cancelled')
  ) OR (
      turn_id IS NULL AND kind = 'system'
      AND json_extract(detail_json, '$.event') = 'compaction'
  ));

-- A background child's run (a SubagentRun row under its launch) carries no
-- turn, and so can its steps, since the child runs on its own clock: none of
-- the turn-based settles above reach them. Only the controller that saw the
-- child start can end them, from what it holds in memory. Once that controller
-- is gone, or a new one starts without the child's state, nothing will: settle
-- them as failed, as orphaned work is, rather than leave the launch reading as
-- working forever. Only a launch with a run is touched. Another driver's child
-- rows with no turn (Claude Code's, in a provider cycle) end through whichever
-- controller sees the child's next update, also one that reconnected live.
-- name: FailDetachedSubagentActivities :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND status = 'running'
  AND turn_id IS NULL
  AND kind <> 'ao_action'
  AND json_valid(detail_json)
  AND COALESCE(json_extract(detail_json, '$.parentProviderItemId'), '') <> ''
  AND EXISTS (
      SELECT 1 FROM conversation_activities AS run
      WHERE run.conversation_id = conversation_activities.conversation_id
        AND json_valid(run.detail_json)
        AND json_extract(run.detail_json, '$.providerToolName') = 'SubagentRun'
        AND json_extract(run.detail_json, '$.parentProviderItemId') =
            json_extract(conversation_activities.detail_json, '$.parentProviderItemId')
  );

-- The same invariant applies when startup discovers work abandoned by a dead
-- controller. This runs before SettleOrphanedConversationTurns while their turn
-- states still identify the affected rows.
-- name: FailOrphanedConversationActivities :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = sqlc.arg(updated_at),
    detail_json = CASE WHEN turn_id IS NULL AND kind = 'system'
        AND json_extract(detail_json, '$.event') = 'compaction'
        THEN json_set(detail_json, '$.error', 'No result reported')
        ELSE detail_json END
WHERE status = 'running'
  AND (
      turn_id IN (
          SELECT id FROM conversation_turns
          WHERE handled_by_session_id = sqlc.arg(handled_by_session_id)
            AND state IN ('queued', 'running')
      )
      -- A compaction the agent ran between prompts has no turn; only the dead
      -- controller's cycle would have settled it.
      OR (
          turn_id IS NULL
          AND kind = 'system'
          AND json_extract(detail_json, '$.event') = 'compaction'
          AND conversation_id IN (
              SELECT id FROM conversations
              WHERE current_session_id = sqlc.arg(handled_by_session_id)
          )
      )
  );

-- Restart reconciliation fails work left in flight. Intake held by a usage
-- limit can stay queued when the same conversation resumes its provider.
-- name: SettleOrphanedConversationTurns :exec
UPDATE conversation_turns
SET state = 'failed',
    error_message = 'controller ended before the turn completed',
    completed_at = sqlc.arg(completed_at)
WHERE handled_by_session_id = sqlc.arg(handled_by_session_id)
  AND state IN ('queued', 'running')
  AND NOT (state = 'queued' AND promotion_started_at IS NULL AND rolled_back_at IS NULL
           AND conversation_id = sqlc.arg(held_conversation_id)
           AND EXISTS (SELECT 1 FROM conversations
                       WHERE id = conversation_turns.conversation_id
                         AND current_session_id = conversation_turns.handled_by_session_id));

-- name: SettleStoppedControllerTurns :exec
UPDATE conversation_turns
SET state = 'failed',
    error_message = 'controller ended before the turn completed',
    completed_at = sqlc.arg(completed_at)
WHERE handled_by_session_id = sqlc.arg(handled_by_session_id)
  AND NOT (state = 'queued' AND promotion_started_at IS NULL AND rolled_back_at IS NULL
           AND conversation_id = sqlc.arg(held_conversation_id))
  AND (state = 'running' OR (state = 'queued' AND NOT EXISTS (
      SELECT 1 FROM conversations
      JOIN session_interface_transitions AS move
        ON move.session_id = conversation_turns.handled_by_session_id
      WHERE conversations.id = conversation_turns.conversation_id
        AND conversations.queue_held_turn_id IS NOT NULL
        AND move.target_account_id <> ''
        AND move.policy = 'drain'
        AND move.phase NOT IN ('completed', 'failed', 'cancelled', 'recovery_required'))));

-- Explicit desktop quit interrupts in-flight turns (including reserved queued
-- turns whose provider delivery may already be in flight, so their prompt stays
-- visible) and cancels unpromoted non-drain-held queued turns cleanly.
-- name: InterruptStoppedControllerTurns :exec
UPDATE conversation_turns
SET state = CASE WHEN state = 'queued' AND promotion_started_at IS NULL THEN 'cancelled' ELSE 'interrupted' END,
    error_message = '',
    completed_at = sqlc.arg(completed_at)
WHERE handled_by_session_id = sqlc.arg(handled_by_session_id)
  AND (state = 'running' OR (state = 'queued' AND NOT EXISTS (
      SELECT 1 FROM conversations
      JOIN session_interface_transitions AS move
        ON move.session_id = conversation_turns.handled_by_session_id
      WHERE conversations.id = conversation_turns.conversation_id
        AND conversations.queue_held_turn_id IS NOT NULL
        AND move.target_account_id <> ''
        AND move.policy = 'drain'
        AND move.phase NOT IN ('completed', 'failed', 'cancelled', 'recovery_required'))));

-- Reviewer Chat has its own controller generation on review, separate from
-- the worker session. Settle only turns owned by that review conversation.
-- name: FailOrphanedReviewActivities :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND status = 'running'
  AND conversation_activities.turn_id IN (
      SELECT conversation_turns.id FROM conversation_turns
      WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
        AND conversation_turns.handled_by_review_id = sqlc.arg(review_id)
        AND conversation_turns.state IN ('queued', 'running')
  );

-- name: SettleOrphanedReviewTurns :exec
UPDATE conversation_turns
SET state = 'failed',
    error_message = 'controller ended before the turn completed',
    completed_at = sqlc.arg(completed_at)
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.handled_by_review_id = sqlc.arg(review_id)
  AND conversation_turns.state IN ('queued', 'running');

-- The running turns visible on the active branch, in the same order as the
-- snapshot. Interrupt uses this exact projection when in-memory turn tracking
-- has lost what the UI is showing; nested provider turns mean more than one row
-- can legitimately be running at once, and Stop must not leave one behind.
-- name: ListVisibleRunningTurnsForConversation :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_turns.provider_turn_id FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = 'running'
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.conversation_id = conversation_turns.conversation_id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.conversation_id = conversation_turns.conversation_id
        AND lineage_activity.sequence <= path.max_sequence
  ))
ORDER BY conversation_turns.requested_at, conversation_turns.rowid;

-- Overwrite the turn's changed-file summary. The provider re-sends the whole diff
-- on every update, so the latest payload is the complete answer and there is
-- nothing to merge with what was there before.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationTurnDiff :execrows
UPDATE conversation_turns
SET diff_json = ?
WHERE conversation_id = ? AND provider_turn_id = ? AND provider_turn_id <> '';

-- Record the session artifacts a turn created or edited. AO computes the whole
-- list once, when the turn ends, so this replaces whatever was there.
-- execrows so the caller can tell "recorded" from "no such turn".
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationTurnArtifacts :execrows
UPDATE conversation_turns
SET artifacts_json = ?
WHERE conversation_id = ? AND provider_turn_id = ?;

-- Record the one-click replies offered with a turn's message, replacing earlier ones,
-- with where the conversation was: a later message of the user's makes them stale.
-- execrows so the caller can tell "recorded" from "no such turn".
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationTurnQuickReplies :execrows
UPDATE conversation_turns
SET quick_replies_json = json_set(CAST(sqlc.arg(quick_replies_json) AS TEXT), '$.sequence',
    (SELECT c.latest_sequence FROM conversations c WHERE c.id = conversation_turns.conversation_id))
WHERE conversation_id = sqlc.arg(conversation_id) AND provider_turn_id = sqlc.arg(provider_turn_id) AND provider_turn_id <> '';

-- Overwrite the turn's plan. The provider re-sends the whole plan on every change,
-- so the latest payload is the complete answer and there is nothing to merge.
--
-- execrows so the caller can tell "recorded" from "no such turn", which is a real
-- case after a restart: a plan can arrive for a provider turn AO never recorded.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: UpdateConversationTurnPlan :execrows
UPDATE conversation_turns
SET plan_json = ?
WHERE conversation_id = ? AND provider_turn_id = ? AND provider_turn_id <> '';

-- name: SelectConversationTurnByID :one
SELECT * FROM conversation_turns WHERE id = ? LIMIT 1;

-- Turns are read in full, rolled-back ones included. They carry rolled_back_at, so
-- a client can report how much an undo discarded instead of watching the timeline
-- silently shrink.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: SelectConversationTurns :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_turns.* FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.conversation_id = conversation_turns.conversation_id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.conversation_id = conversation_turns.conversation_id
        AND lineage_activity.sequence <= path.max_sequence
  ))
ORDER BY conversation_turns.requested_at, conversation_turns.rowid;

-- The latest non-discarded turn uses the same active lineage and ordering as
-- SelectConversationTurns, independently of where late timeline items occur.
-- name: SelectLatestConversationTurn :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_turns.* FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND conversation_turns.rolled_back_at IS NULL
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.conversation_id = conversation_turns.conversation_id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.conversation_id = conversation_turns.conversation_id
        AND lineage_activity.sequence <= path.max_sequence
  ))
ORDER BY conversation_turns.requested_at DESC, conversation_turns.rowid DESC
LIMIT 1;

-- The latest turn on the active branch lineage that ran or was meant to run:
-- not rolled back, not still queued, not cancelled. A failed one holds the
-- queue, whoever authored its prompt.
-- name: SelectLatestSettledConversationTurn :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_turns.* FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND conversation_turns.rolled_back_at IS NULL
  AND conversation_turns.state NOT IN ('queued', 'cancelled')
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.conversation_id = conversation_turns.conversation_id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.conversation_id = conversation_turns.conversation_id
        AND lineage_activity.sequence <= path.max_sequence
  ))
ORDER BY conversation_turns.requested_at DESC, conversation_turns.rowid DESC
LIMIT 1;

-- Whether the active branch lineage keeps a turn the provider accepted: one
-- not rolled back that it gave an id. A turn still queued, cancelled or failed
-- before reaching the provider has none, and is no history of the provider's.
-- name: HasDispatchedConversationTurn :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT EXISTS (
SELECT 1 FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND conversation_turns.rolled_back_at IS NULL
  AND conversation_turns.provider_turn_id != ''
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.conversation_id = conversation_turns.conversation_id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.conversation_id = conversation_turns.conversation_id
        AND lineage_activity.sequence <= path.max_sequence
  ))
) AS has_dispatched;

-- Turns represented by one bounded timeline page. Active turns are included
-- even before their first item arrives, so the live-turn controls never vanish.
-- name: SelectConversationTurnsPage :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
-- Resolve these facts only for returned turns, but across the whole
-- conversation: the prompt can be off-page and the retry on another branch.
SELECT sqlc.embed(conversation_turns),
       EXISTS (
           SELECT 1 FROM conversation_turns AS retry
           WHERE retry.conversation_id = conversation_turns.conversation_id
             AND retry.retry_of_turn_id = conversation_turns.id
       ) AS has_retry_attempt,
       EXISTS (
           SELECT 1 FROM conversation_messages AS human
           WHERE human.turn_id = conversation_turns.id
             AND human.conversation_id = conversation_turns.conversation_id
             AND human.role = 'user' AND human.origin = 'human'
       ) AS has_human_prompt,
       EXISTS (
           SELECT 1 FROM conversation_messages AS event
           WHERE event.turn_id = conversation_turns.id
             AND event.conversation_id = conversation_turns.conversation_id
             AND event.role = 'user' AND event.origin = 'automation'
       ) AS has_event_prompt,
       EXISTS (
           SELECT 1 FROM conversation_messages AS unauthored
           WHERE unauthored.turn_id = conversation_turns.id
             AND unauthored.conversation_id = conversation_turns.conversation_id
             AND unauthored.role = 'user' AND unauthored.origin = 'automation' AND unauthored.authored_by_user = 0
       ) AS has_unauthored_prompt
FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.conversation_id = conversation_turns.conversation_id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.conversation_id = conversation_turns.conversation_id
        AND lineage_activity.sequence <= path.max_sequence
  ))
  AND (
    conversation_turns.state IN ('queued', 'running')
    OR conversation_turns.id IN (
      SELECT turn_id FROM conversation_messages
      WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
        AND turn_id IS NOT NULL
        AND conversation_messages.sequence >= sqlc.arg(oldest_sequence)
        AND conversation_messages.sequence < sqlc.arg(before_sequence)
      UNION
      SELECT turn_id FROM conversation_activities
      WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
        AND turn_id IS NOT NULL
        AND conversation_activities.sequence >= sqlc.arg(oldest_sequence)
        AND conversation_activities.sequence < sqlc.arg(before_sequence)
    )
  )
ORDER BY conversation_turns.requested_at, conversation_turns.rowid;

-- Everything from the named turn to the end of the conversation, which is the range
-- an undo discards. Inclusive of the named turn: the state a person wants back is
-- the one from before they sent the message they pointed at.
--
-- The cut is on rowid rather than requested_at because rowid is assigned by the
-- insert and strictly increasing, so it orders turns recorded in the same clock tick
-- the same way SelectConversationTurns does. Two turns sharing a timestamp is
-- ordinary; two turns sharing a rowid is impossible.
-- name: MarkConversationTurnsRolledBack :execrows
UPDATE conversation_turns
SET rolled_back_at = ?
WHERE conversation_turns.conversation_id = ?
  AND conversation_turns.rolled_back_at IS NULL
  AND (
      conversation_turns.rowid >= (
          SELECT anchor.rowid FROM conversation_turns AS anchor WHERE anchor.id = sqlc.arg(anchor_turn_id)
      )
      OR conversation_turns.promoted_to_turn_id IN (
          SELECT target.id FROM conversation_turns AS target
          WHERE target.conversation_id = conversation_turns.conversation_id
            AND target.rowid >= (
                SELECT anchor.rowid FROM conversation_turns AS anchor WHERE anchor.id = sqlc.arg(anchor_turn_id)
            )
      )
  );

-- A rolled-back turn's rows give up their provider item ids. The provider has
-- forgotten those items, and one that names items by position (agy names a
-- reply after its step number) hands the same ids to the next replies. Left in
-- place, the unique (conversation_id, provider_item_id) lookups would fold those
-- replies into the hidden rows and the visible reply would stay blank. The id
-- is kept, suffixed with the row's own turn id, so each stays unique and the
-- archive still shows what it was. Rows already retired are left alone.
-- name: RetireRolledBackMessageProviderItems :exec
UPDATE conversation_messages
SET provider_item_id = provider_item_id || char(0) || 'rolled-back:' || conversation_messages.turn_id,
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
  AND conversation_messages.provider_item_id <> ''
  AND instr(conversation_messages.provider_item_id, char(0) || 'rolled-back:') = 0
  AND conversation_messages.turn_id IN (
      SELECT turns.id FROM conversation_turns AS turns
      WHERE turns.conversation_id = sqlc.arg(conversation_id) AND turns.rolled_back_at IS NOT NULL
  );

-- name: RetireRolledBackActivityProviderItems :exec
UPDATE conversation_activities
SET provider_item_id = provider_item_id || char(0) || 'rolled-back:' || conversation_activities.turn_id,
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND conversation_activities.provider_item_id <> ''
  -- An AO action's key names a durable AO operation, such as a child session
  -- spawned in the turn, which outlives the rollback and is looked up by it.
  AND conversation_activities.kind <> 'ao_action'
  AND instr(conversation_activities.provider_item_id, char(0) || 'rolled-back:') = 0
  AND conversation_activities.turn_id IN (
      SELECT turns.id FROM conversation_turns AS turns
      WHERE turns.conversation_id = sqlc.arg(conversation_id) AND turns.rolled_back_at IS NOT NULL
  );

-- A discarded turn that never reached the provider settles as interrupted rather
-- than staying queued forever. Nothing went wrong and nothing failed: the user
-- undid the conversation out from under a message that was still waiting, and
-- dispatching it later would send it against a history it was never written for.
-- name: InterruptRolledBackQueuedTurns :exec
UPDATE conversation_turns
SET state = 'interrupted', completed_at = ?
WHERE conversation_id = ?
  AND state IN ('queued', 'running')
  AND rolled_back_at IS NOT NULL;

-- Older AO builds stored compaction boundaries without their provider turn.
-- Correlate those at or after the rollback anchor so the normal rolled-back-turn
-- filter hides facts the provider has now forgotten.
-- name: AttachLegacyCompactionsToRollbackAnchor :exec
UPDATE conversation_activities
SET turn_id = sqlc.arg(anchor_turn_id),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(target_conversation_id)
  AND turn_id IS NULL
  AND kind = 'system'
  AND json_extract(detail_json, '$.event') = 'compaction'
  AND sequence >= COALESCE((
      SELECT MIN(sequence) FROM (
          SELECT sequence FROM conversation_messages WHERE turn_id = sqlc.arg(anchor_turn_id)
          UNION ALL
          SELECT sequence FROM conversation_activities WHERE turn_id = sqlc.arg(anchor_turn_id)
      )
  ), 0);

-- Conversation state must describe the latest compaction that still exists in
-- provider history after rollback, not the latest one AO ever observed.
-- name: RecomputeConversationCompactedAt :exec
UPDATE conversations
SET compacted_at = (
      SELECT MAX(activity.created_at)
      FROM conversation_activities AS activity
      WHERE activity.conversation_id = conversations.id
        AND activity.kind = 'system'
        AND json_extract(activity.detail_json, '$.event') = 'compaction'
        AND (activity.turn_id IS NULL OR activity.turn_id NOT IN (
            SELECT discarded.id FROM conversation_turns AS discarded
            WHERE discarded.conversation_id = conversations.id
              AND discarded.rolled_back_at IS NOT NULL
        ))
    ),
    updated_at = sqlc.arg(updated_at)
WHERE conversations.id = sqlc.arg(target_conversation_id);

-- An approval inside a discarded turn can never be answered: the provider call it
-- was blocking belongs to history the provider has dropped. A rollback is refused
-- while a turn runs, so in practice there is nothing here to close; the statement
-- exists so the invariant is enforced rather than argued.
-- name: FailRolledBackConversationApprovals :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = ?
WHERE conversation_activities.conversation_id = ?
  AND conversation_activities.kind = 'approval'
  AND conversation_activities.status = 'pending'
  AND conversation_activities.turn_id IN (
      SELECT discarded.id FROM conversation_turns AS discarded
      WHERE discarded.conversation_id = ? AND discarded.rolled_back_at IS NOT NULL
  );

-- The head of the send queue: the oldest message recorded while the agent was
-- busy. Joined to its own user message because dispatching needs the text, and
-- the queue is durable rows rather than controller memory, so a restart can see
-- what was never sent.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: SelectNextQueuedConversationTurn :one
SELECT conversation_turns.id,
       conversation_messages.text,
       conversation_messages.client_message_id,
       conversation_messages.origin,
       conversation_messages.delivery_content_json,
       conversation_messages.sender_session_id,
       conversation_messages.sender_project_id,
       conversation_messages.sender_display_name,
       conversation_messages.sender_host_id,
       conversation_messages.sender_host_session_id,
       conversation_messages.sender_host_project_id,
       conversation_messages.authored_by_user,
       conversation_turns.provider_switch_json
FROM conversation_turns
JOIN conversation_messages
    ON conversation_messages.turn_id = conversation_turns.id
    AND conversation_messages.role = 'user'
WHERE conversation_turns.conversation_id = ?
  AND conversation_turns.state = 'queued'
  AND conversation_turns.promotion_started_at IS NULL
ORDER BY conversation_turns.requested_at, conversation_turns.rowid
LIMIT 1;

-- name: HoldConversationQueueForTurn :exec
UPDATE conversations
SET queue_held_turn_id = sqlc.arg(turn_id)
WHERE conversations.id = sqlc.arg(conversation_id)
  AND EXISTS (
      SELECT 1 FROM conversation_messages
      JOIN conversation_turns AS member ON member.id = conversation_messages.turn_id
      JOIN conversation_turns AS turn ON turn.id = sqlc.arg(turn_id)
      WHERE (member.id = turn.id OR member.promoted_to_turn_id = turn.id OR member.id IN (sqlc.slice('follower_ids'))
             -- Hold an automated turn for a direct chat prompt already waiting
             -- behind it. Event and relay batches keep their normal delivery.
             OR (member.conversation_id = turn.conversation_id
                 AND member.handled_by_session_id = turn.handled_by_session_id
                 AND member.branch_id = conversations.active_branch_id AND turn.branch_id = member.branch_id
                 AND member.state = 'queued' AND member.promotion_started_at IS NULL AND member.rolled_back_at IS NULL
                 AND conversation_messages.origin = 'human' AND conversation_messages.sender_session_id = ''
                 AND EXISTS (SELECT 1 FROM conversation_messages AS prompt
                             WHERE prompt.turn_id = turn.id AND prompt.role = 'user')))
        AND conversation_messages.role = 'user'
        AND (conversation_messages.origin = 'human' OR conversation_messages.authored_by_user = 1)
        AND (conversations.scope <> 'project' OR turn.handled_by_session_id = conversations.current_session_id)
  );

-- name: ReleaseConversationQueue :exec
UPDATE conversations SET queue_held_turn_id = NULL
WHERE id = ? AND queue_held_turn_id IS NOT NULL;

-- name: MarkQueuedTurnsReleasedAfter :exec
-- A provider switch that keeps the queue: the queued turns run on the new agent,
-- after the switch row at sequence, though their prompts were recorded before it.
-- Each also gets its place in that queue (1 = first), in the order the queue runs.
UPDATE conversation_turns SET released_after_sequence = sqlc.arg(sequence),
    released_rank = (
        SELECT COUNT(*) FROM conversation_turns AS earlier
        WHERE earlier.conversation_id = conversation_turns.conversation_id
          AND earlier.state = 'queued' AND earlier.rolled_back_at IS NULL
          AND (earlier.requested_at < conversation_turns.requested_at
               OR (earlier.requested_at = conversation_turns.requested_at AND earlier.rowid <= conversation_turns.rowid))
    )
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = 'queued' AND conversation_turns.rolled_back_at IS NULL;

-- name: ReleaseConversationQueueHeldByTurn :exec
UPDATE conversations SET queue_held_turn_id = NULL
WHERE id = sqlc.arg(conversation_id) AND queue_held_turn_id = sqlc.arg(turn_id);

-- name: ReleaseConversationQueueAfterTurn :exec
UPDATE conversations SET queue_held_turn_id = NULL
WHERE conversations.id = sqlc.arg(conversation_id)
  AND conversations.queue_held_turn_id IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM conversation_turns AS held, conversation_turns AS settled
      WHERE held.id = conversations.queue_held_turn_id
        AND settled.id = sqlc.arg(turn_id)
        AND held.requested_at > settled.requested_at
  );

-- name: SelectConversationQueueHoldTurn :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_turns.* FROM conversation_turns
JOIN conversations ON conversations.queue_held_turn_id = conversation_turns.id
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversations.id = sqlc.arg(conversation_id)
  AND conversation_turns.rolled_back_at IS NULL
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.sequence <= path.max_sequence
  ));

-- name: SelectQueuedConversationBatch :many
SELECT conversation_turns.id,
       conversation_messages.text,
       conversation_messages.client_message_id,
       conversation_messages.origin,
       conversation_messages.delivery_content_json,
       conversation_messages.sender_session_id,
       conversation_messages.sender_project_id,
       conversation_messages.sender_display_name,
       conversation_messages.sender_host_id,
       conversation_messages.sender_host_session_id,
       conversation_messages.sender_host_project_id,
       conversation_turns.provider_switch_json,
       conversation_messages.authored_by_user
FROM conversation_turns
JOIN conversation_messages
    ON conversation_messages.turn_id = conversation_turns.id
    AND conversation_messages.role = 'user'
WHERE conversation_turns.conversation_id = ?
  AND conversation_turns.state = 'queued'
  AND conversation_turns.promotion_started_at IS NULL
ORDER BY conversation_turns.requested_at, conversation_turns.rowid;

-- A queued message sent to another agent carries that switch until it has run.
-- name: SetQueuedConversationTurnProviderSwitch :exec
UPDATE conversation_turns
SET provider_switch_json = sqlc.arg(provider_switch_json)
WHERE id = sqlc.arg(id)
  AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'queued';

-- name: SetQueuedComposerSwitch :execrows
UPDATE conversation_turns
SET provider_switch_json = sqlc.arg(provider_switch_json)
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND state = 'queued' AND promotion_started_at IS NULL
  AND CASE WHEN json_valid(provider_switch_json)
           THEN coalesce(json_extract(provider_switch_json, '$.resetContext'), 0) = 0
           ELSE provider_switch_json = '' END
  AND EXISTS (
      SELECT 1 FROM conversation_messages m
      WHERE m.turn_id = conversation_turns.id AND m.role = 'user' AND m.origin = 'human'
  );

-- name: ReleaseQueuedComposerSwitch :exec
UPDATE conversation_turns
SET provider_switch_json = ''
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = 'queued'
  AND conversation_turns.provider_switch_json = sqlc.arg(provider_switch_json)
  AND NOT EXISTS (
      SELECT 1 FROM conversation_turns AS boundary
      WHERE boundary.conversation_id = conversation_turns.conversation_id
        AND boundary.state = 'queued'
        AND boundary.provider_switch_json <> ''
        AND boundary.provider_switch_json <> sqlc.arg(provider_switch_json)
        AND (boundary.requested_at, boundary.rowid) < (conversation_turns.requested_at, conversation_turns.rowid)
  );

-- Claim one selected queue item before contacting the provider. execrows is the
-- compare-and-set result: zero means the turn is absent, settled, or already being
-- promoted, and the provider must not be called.
-- name: ReserveQueuedConversationTurnForPromotion :execrows
UPDATE conversation_turns
SET promotion_started_at = sqlc.arg(promotion_started_at)
WHERE id = sqlc.arg(id)
  AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'queued'
  AND promotion_started_at IS NULL;

-- The content is loaded after the compare-and-set, from AO's durable message
-- rather than from a client request that could be stale or substituted.
-- name: SelectReservedConversationTurnForPromotion :one
SELECT conversation_turns.id,
       conversation_messages.text,
       conversation_messages.client_message_id,
       conversation_messages.revision,
       conversation_messages.origin,
       conversation_messages.authored_by_user,
       conversation_messages.delivery_content_json,
       conversation_messages.sender_display_name,
       conversation_messages.sender_host_id,
       conversation_messages.sender_host_session_id,
       conversation_messages.sender_host_project_id,
       conversation_messages.continuation
FROM conversation_turns
JOIN conversation_messages
    ON conversation_messages.turn_id = conversation_turns.id
    AND conversation_messages.role = 'user'
WHERE conversation_turns.id = sqlc.arg(id)
  AND conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = 'queued'
  AND conversation_turns.promotion_started_at IS NOT NULL
LIMIT 1;

-- A provider refusal returns the item to exactly the queue position it already
-- owned; requested_at is deliberately untouched.
-- name: ReleaseQueuedConversationTurnPromotion :execrows
UPDATE conversation_turns
SET promotion_started_at = NULL
WHERE id = sqlc.arg(id)
  AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'queued'
  AND promotion_started_at IS NOT NULL;

-- name: MarkQueuedConversationBatchStarted :exec
UPDATE conversation_turns
SET started_at = COALESCE(started_at, sqlc.narg(started_at))
WHERE conversation_id = sqlc.arg(conversation_id)
  AND id IN (SELECT CAST(value AS TEXT) FROM json_each(CAST(sqlc.arg(turn_ids) AS TEXT)));

-- A detached controller may have crossed the provider boundary before its
-- batch receipt was recorded. Keep the source visible and fail closed on resume.
-- name: FailReservedQueuedConversationTurns :exec
UPDATE conversation_turns
SET state = 'failed',
    error_message = 'queued delivery outcome is uncertain after controller reconnect',
    completed_at = ?
WHERE conversation_id = ?
  AND state = 'queued'
  AND promotion_started_at IS NOT NULL;

-- The provider has accepted the guidance. Link the durable source to the AO turn
-- that absorbed it and take it out of the queue in the same transaction that
-- inserts the visible steer activity.
-- name: CompleteQueuedConversationTurnPromotion :execrows
UPDATE conversation_turns
SET state = 'completed',
    completed_at = sqlc.arg(completed_at),
    promotion_started_at = NULL,
    promoted_to_turn_id = sqlc.arg(promoted_to_turn_id)
WHERE id = sqlc.arg(id)
  AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'queued'
  AND promotion_started_at IS NOT NULL;

-- A batched source joins one provider input but remains its own visible message.
-- name: CompleteQueuedConversationBatchMember :execrows
UPDATE conversation_turns
SET state = 'completed',
    completed_at = sqlc.arg(completed_at),
    promotion_started_at = NULL,
    promoted_to_turn_id = sqlc.arg(promoted_to_turn_id),
    batched_input = 1,
    batch_delivery_kind = sqlc.arg(batch_delivery_kind),
    batch_delivery_steer_id = sqlc.arg(batch_delivery_steer_id)
WHERE id = sqlc.arg(id)
  AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'queued'
  AND promotion_started_at IS NOT NULL;

-- Remember the exact combined input so native history replay can identify it
-- without replacing the separate AO transcript messages.
-- name: SetConversationProviderInputText :execrows
UPDATE conversation_turns
SET provider_input_text = ?
WHERE id = ? AND (state = 'queued' OR (state IN ('running', 'completed') AND provider_input_text = ''));

-- name: CancelQueuedConversationTurns :exec
UPDATE conversation_turns
SET state = 'interrupted', completed_at = ?
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = 'queued'
  AND conversation_turns.requested_at <= sqlc.arg(requested_at)
  AND NOT EXISTS (
      SELECT 1 FROM conversation_turns AS handoff
      WHERE CAST(sqlc.arg(current_harness) AS TEXT) <> ''
        AND handoff.conversation_id = conversation_turns.conversation_id
        AND handoff.state = 'queued'
        AND (handoff.requested_at, handoff.rowid) <= (conversation_turns.requested_at, conversation_turns.rowid)
        AND CASE WHEN json_valid(handoff.provider_switch_json)
                 THEN json_extract(handoff.provider_switch_json, '$.targetHarness') <> CAST(sqlc.arg(current_harness) AS TEXT)
            END
  );

-- name: DropQueuedConversationTurns :execrows
UPDATE conversation_turns
SET state = 'cancelled', completed_at = ?
WHERE conversation_id = ? AND state = 'queued' AND requested_at <= ? AND promotion_started_at IS NULL;

-- An interrupt interface handoff closes intake under the controller's dispatch
-- lock before this runs. There can be no later accepted row to preserve, so the
-- correct operation is independent of wall-clock ordering and cancels the whole
-- durable queue.
-- name: CancelAllQueuedConversationTurns :execrows
UPDATE conversation_turns
SET state = 'interrupted', completed_at = ?
WHERE conversation_id = ? AND state = 'queued';

-- Remove one queued turn without disturbing the running turn or later queue items.
-- name: CancelQueuedConversationTurnByID :execrows
UPDATE conversation_turns
SET state = 'cancelled', completed_at = ?
WHERE id = ?
  AND conversation_id = ?
  AND state = 'queued'
  AND promotion_started_at IS NULL;

-- Read only an undispatched human prompt for editing.
-- name: SelectQueuedConversationMessage :one
SELECT conversation_messages.*
FROM conversation_messages
JOIN conversation_turns ON conversation_turns.id = conversation_messages.turn_id
WHERE conversation_messages.conversation_id = ?
  AND conversation_messages.turn_id = ?
  AND conversation_messages.role = 'user'
  AND conversation_messages.origin = 'human'
  AND conversation_turns.state = 'queued'
  AND conversation_turns.promotion_started_at IS NULL;

-- Rewrite text and content together, only if the edited revision is current.
-- name: UpdateQueuedConversationMessageText :execrows
UPDATE conversation_messages
SET text = ?,
    revision = revision + 1,
    delivery_content_json = ?,
    updated_at = ?
WHERE conversation_messages.conversation_id = ?
  AND conversation_messages.turn_id = ?
  AND conversation_messages.role = 'user'
  AND conversation_messages.revision = ?
  AND EXISTS (
      SELECT 1
      FROM conversation_turns
      WHERE conversation_turns.id = conversation_messages.turn_id
        AND conversation_turns.conversation_id = conversation_messages.conversation_id
        AND conversation_turns.state = 'queued'
        AND conversation_turns.promotion_started_at IS NULL
  );

-- Current queue order for reorder validation and timestamp permutation.
-- name: SelectQueuedConversationTurnOrder :many
SELECT id, requested_at
FROM conversation_turns
WHERE conversation_id = ?
  AND state = 'queued'
  AND promotion_started_at IS NULL
ORDER BY requested_at, rowid;

-- Reassign one queued turn's dispatch position without changing its state.
-- name: UpdateQueuedConversationTurnRequestedAt :execrows
UPDATE conversation_turns
SET requested_at = ?
WHERE id = ?
  AND conversation_id = ?
  AND state = 'queued'
  AND promotion_started_at IS NULL;

-- name: RerankReleasedQueuedTurns :exec
-- After a reorder, renumber the queued turns a provider switch released so they show in
-- the order they now run: after every sibling that already left the queue (dispatched or
-- cancelled), then by their new place in it.
UPDATE conversation_turns SET released_rank = (
        SELECT COALESCE(MAX(gone.released_rank), 0) FROM conversation_turns AS gone
        WHERE gone.conversation_id = conversation_turns.conversation_id
          AND gone.released_after_sequence = conversation_turns.released_after_sequence
          AND (gone.state <> 'queued' OR gone.rolled_back_at IS NOT NULL)
    ) + (
        SELECT COUNT(*) FROM conversation_turns AS earlier
        WHERE earlier.conversation_id = conversation_turns.conversation_id
          AND earlier.released_after_sequence = conversation_turns.released_after_sequence
          AND earlier.state = 'queued' AND earlier.rolled_back_at IS NULL
          AND (earlier.requested_at < conversation_turns.requested_at
               OR (earlier.requested_at = conversation_turns.requested_at AND earlier.rowid <= conversation_turns.rowid))
    )
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = 'queued' AND conversation_turns.rolled_back_at IS NULL
  AND conversation_turns.released_after_sequence IS NOT NULL;

-- name: InsertConversationMessage :exec
INSERT INTO conversation_messages (
    id, conversation_id, turn_id, sequence, revision, role, origin,
    text, streaming, provider_item_id, client_message_id, client_payload_hash,
    delivery_content_json, continuation, authored_by_user, sender_session_id, sender_project_id, sender_display_name,
    sender_host_id, sender_host_session_id, sender_host_project_id,
    created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: IncrementUsageMessageSummary :exec
-- Adds one human message: a direct Chat message (pending_count), a steer, or
-- a `/send`, plus at most one of the surface counters. Each counter is 0 or 1.
INSERT INTO usage_message_summary (session_id, pending_count, steer_count, send_count,
    desktop_count, mobile_count, cli_count, first_at, last_at)
SELECT sqlc.arg(session_id), sqlc.arg(chat), sqlc.arg(steer), sqlc.arg(send),
    sqlc.arg(desktop), sqlc.arg(mobile), sqlc.arg(cli), sqlc.arg(first_at), sqlc.arg(last_at) WHERE EXISTS (
    SELECT 1 FROM sessions WHERE id = sqlc.arg(session_id) AND project_id IS NOT NULL
)
ON CONFLICT(session_id) DO UPDATE SET
    pending_count = MIN(usage_message_summary.pending_count + excluded.pending_count, 1000000000),
    steer_count = MIN(usage_message_summary.steer_count + excluded.steer_count, 1000000000),
    send_count = MIN(usage_message_summary.send_count + excluded.send_count, 1000000000),
    desktop_count = MIN(usage_message_summary.desktop_count + excluded.desktop_count, 1000000000),
    mobile_count = MIN(usage_message_summary.mobile_count + excluded.mobile_count, 1000000000),
    cli_count = MIN(usage_message_summary.cli_count + excluded.cli_count, 1000000000),
    first_at = COALESCE(usage_message_summary.first_at, excluded.first_at),
    last_at = excluded.last_at;

-- Folding a streaming delta: append to the existing text and bump the revision
-- so a client can detect a gap. The provider item id is the correlation key
-- because AO does not know the message id the provider will use.
-- name: AppendConversationMessageDelta :exec
UPDATE conversation_messages
SET text = text || ?, revision = revision + 1,
    streaming = NOT EXISTS (
        SELECT 1 FROM conversation_turns
        WHERE conversation_turns.id = conversation_messages.turn_id
          AND conversation_turns.state IN ('completed', 'recovered', 'interrupted', 'failed', 'cancelled')
    ), updated_at = ?
WHERE conversation_messages.conversation_id = ? AND conversation_messages.provider_item_id = ? AND conversation_messages.provider_item_id <> '';

-- name: SettleConversationMessage :exec
UPDATE conversation_messages
SET text = ?, revision = revision + 1, streaming = 0, updated_at = ?
WHERE conversation_id = ? AND provider_item_id = ? AND provider_item_id <> '';

-- name: SelectConversationMessageByProviderItem :one
SELECT * FROM conversation_messages
WHERE conversation_id = ? AND provider_item_id = ? AND provider_item_id <> ''
LIMIT 1;

-- name: SelectConversationMessageByClientID :one
SELECT * FROM conversation_messages
WHERE conversation_id = ? AND client_message_id = ? AND client_message_id <> ''
LIMIT 1;

-- A native history import has the provider turn identity but not AO's turn id.
-- Looking through the turn also detects a message AO wrote before dispatch, which
-- prevents a Chat -> TUI -> Chat cycle from rendering the same prompt twice.
-- name: SelectConversationUserMessageByTurn :one
SELECT conversation_messages.*
FROM conversation_messages
JOIN conversation_turns ON conversation_turns.id = conversation_messages.turn_id
WHERE conversation_messages.conversation_id = ?
  AND conversation_turns.provider_turn_id = ?
  AND conversation_messages.role = 'user'
LIMIT 1;

-- Prose the agent still remembers. Rows belonging to a rolled-back turn are left
-- out: rollback discarded them provider-side, and showing a person a message the
-- agent has no memory of is the one way this feature can lie.
--
-- Undispatched queue items cancelled from the dock settle as cancelled rather
-- than interrupted. Stop and handoff still mark the queue interrupted.
--
-- Rows with turn_id IS NULL survive the filter on purpose. Those are items the
-- provider never attributed to a turn, and hiding what AO cannot prove belonged to
-- the discarded range would be a guess dressed up as a fact.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: SelectConversationMessages :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_messages.* FROM conversation_messages
JOIN active_path AS path ON path.branch_id = conversation_messages.branch_id
WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
  AND (path.max_sequence IS NULL OR conversation_messages.sequence <= path.max_sequence)
  AND (conversation_messages.turn_id IS NULL OR conversation_messages.turn_id NOT IN (
      SELECT discarded.id FROM conversation_turns AS discarded
      WHERE discarded.conversation_id = sqlc.arg(conversation_id)
        AND (
          discarded.rolled_back_at IS NOT NULL
          OR (discarded.promoted_to_turn_id IS NOT NULL AND discarded.batched_input = 0)
          OR discarded.state = 'cancelled'
        )
  ))
ORDER BY conversation_messages.sequence;

-- Budget IDs and byte lengths before loading payload columns. A single
-- oversized row remains readable so every page cursor can advance.
-- name: SelectConversationMessagesPage :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
), page_candidates AS (
SELECT conversation_messages.id, conversation_messages.sequence,
       length(CAST(conversation_messages.text AS BLOB)) + length(CAST(conversation_messages.delivery_content_json AS BLOB)) AS row_bytes
FROM conversation_messages
JOIN active_path AS path ON path.branch_id = conversation_messages.branch_id
WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
  AND conversation_messages.sequence > sqlc.arg(after_sequence)
  AND conversation_messages.sequence < sqlc.arg(before_sequence)
  AND (path.max_sequence IS NULL OR conversation_messages.sequence <= path.max_sequence)
  AND (conversation_messages.turn_id IS NULL OR conversation_messages.turn_id NOT IN (
      SELECT discarded.id FROM conversation_turns AS discarded
      WHERE discarded.conversation_id = sqlc.arg(conversation_id)
        AND (
          discarded.rolled_back_at IS NOT NULL
          OR (discarded.promoted_to_turn_id IS NOT NULL AND discarded.batched_input = 0)
          OR discarded.state = 'cancelled'
        )
  ))
ORDER BY conversation_messages.sequence DESC
LIMIT sqlc.arg(page_limit)
), page_budget(id, sequence, total_bytes, row_position) AS (
    SELECT id, sequence,
           SUM(row_bytes) OVER (ORDER BY sequence DESC ROWS UNBOUNDED PRECEDING) AS total_bytes,
           ROW_NUMBER() OVER (ORDER BY sequence DESC) AS row_position
    FROM page_candidates
)
SELECT conversation_messages.* FROM conversation_messages
JOIN page_budget AS budget ON conversation_messages.id = budget.id
WHERE budget.total_bytes <= CAST(sqlc.arg(page_bytes) AS INTEGER) OR budget.row_position = 1
ORDER BY budget.sequence DESC;

-- name: SelectConversationLastUserRequests :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
), user_requests AS (
    SELECT conversation_messages.id, 'message' AS kind, conversation_messages.sequence, conversation_messages.created_at
    FROM conversation_messages
    JOIN active_path AS path ON path.branch_id = conversation_messages.branch_id
    WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
      AND (path.max_sequence IS NULL OR conversation_messages.sequence <= path.max_sequence)
      AND conversation_messages.sequence > sqlc.arg(visible_after_sequence)
      AND conversation_messages.role = 'user'
      AND conversation_messages.origin = 'human'
      AND conversation_messages.sender_session_id = ''
      AND conversation_messages.sender_host_id = ''
      AND conversation_messages.continuation = 0
      AND instr(conversation_messages.delivery_content_json, '"id":"bot-reaction:') = 0
      AND (conversation_messages.turn_id IS NULL OR conversation_messages.turn_id NOT IN (
          SELECT hidden.id FROM conversation_turns AS hidden
          WHERE hidden.conversation_id = sqlc.arg(conversation_id)
            AND (
              hidden.rolled_back_at IS NOT NULL
              OR (hidden.promoted_to_turn_id IS NOT NULL AND hidden.batched_input = 0)
              OR hidden.state IN ('cancelled', 'queued')
            )
      ))
    UNION ALL
    SELECT conversation_activities.id, 'steer' AS kind, conversation_activities.sequence, conversation_activities.created_at
    FROM conversation_activities
    JOIN active_path AS path ON path.branch_id = conversation_activities.branch_id
    WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
      AND (path.max_sequence IS NULL OR conversation_activities.sequence <= path.max_sequence)
      AND conversation_activities.sequence > sqlc.arg(visible_after_sequence)
      AND conversation_activities.kind = 'system'
      AND CASE WHEN json_valid(conversation_activities.detail_json) THEN
            json_extract(conversation_activities.detail_json, '$.event') = 'steer'
            AND COALESCE(json_extract(conversation_activities.detail_json, '$.origin'), 'human') = 'human'
            AND COALESCE(json_extract(conversation_activities.detail_json, '$.senderSessionId'), '') = ''
            AND COALESCE(json_extract(conversation_activities.detail_json, '$.senderHost.hostId'), '') = ''
            AND COALESCE(json_extract(conversation_activities.detail_json, '$.continuation'), 0) = 0
            AND instr(conversation_activities.detail_json, '"id":"bot-reaction:') = 0
            AND NOT EXISTS (
                SELECT 1 FROM conversation_messages AS source
                WHERE source.conversation_id = sqlc.arg(conversation_id)
                  AND source.turn_id = json_extract(conversation_activities.detail_json, '$.sourceTurnId')
                  AND source.role = 'user'
                  AND source.continuation = 1
            )
          ELSE 0 END
      AND (conversation_activities.turn_id IS NULL OR conversation_activities.turn_id NOT IN (
          SELECT hidden.id FROM conversation_turns AS hidden
          WHERE hidden.conversation_id = sqlc.arg(conversation_id)
            AND (hidden.rolled_back_at IS NOT NULL OR hidden.state = 'cancelled')
      ))
)
, newest AS (
    SELECT id, kind, sequence, created_at
    FROM user_requests
    ORDER BY sequence DESC
    LIMIT sqlc.arg(candidate_limit)
)
SELECT newest.id, newest.kind, newest.sequence,
       CAST(CASE newest.kind
           WHEN 'message' THEN (SELECT message.text FROM conversation_messages AS message WHERE message.id = newest.id)
           ELSE (SELECT COALESCE(CASE WHEN json_valid(steer.detail_json) THEN json_extract(steer.detail_json, '$.text') END, steer.summary)
                 FROM conversation_activities AS steer WHERE steer.id = newest.id)
       END AS TEXT) AS text,
       newest.created_at,
       CAST((SELECT COUNT(*) FROM user_requests) AS INTEGER) AS total
FROM newest
ORDER BY newest.sequence DESC;

-- name: SelectConversationLastReplyBefore :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_messages.id, conversation_messages.sequence, conversation_messages.text, conversation_messages.created_at
FROM conversation_messages
JOIN active_path AS path ON path.branch_id = conversation_messages.branch_id
WHERE conversation_messages.conversation_id = sqlc.arg(conversation_id)
  AND (path.max_sequence IS NULL OR conversation_messages.sequence <= path.max_sequence)
  AND conversation_messages.sequence > sqlc.arg(visible_after_sequence)
  AND conversation_messages.sequence < sqlc.arg(before_sequence)
  AND conversation_messages.role = 'assistant'
  AND trim(conversation_messages.text, char(32, 9, 10, 11, 12, 13)) <> ''
  AND (conversation_messages.turn_id IS NULL OR conversation_messages.turn_id NOT IN (
      SELECT hidden.id FROM conversation_turns AS hidden
      WHERE hidden.conversation_id = sqlc.arg(conversation_id)
        AND (
          hidden.rolled_back_at IS NOT NULL
          OR (hidden.promoted_to_turn_id IS NOT NULL AND hidden.batched_input = 0)
          OR hidden.state = 'cancelled'
        )
  ))
ORDER BY conversation_messages.sequence DESC
LIMIT 1;

-- name: InsertConversationActivity :exec
INSERT INTO conversation_activities (
    id, conversation_id, turn_id, sequence, revision, kind, status,
    summary, detail_json, request_id, provider_item_id, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: SettleConversationActivity :exec
UPDATE conversation_activities
SET status = ?, summary = ?, detail_json = ?, revision = revision + 1, updated_at = ?
WHERE conversation_id = ? AND provider_item_id = ? AND provider_item_id <> '' AND status <> 'cancelled';

-- A list the agent keeps across turns has one current copy on the active path:
-- the one written last. Every copy has a plan row, a turn's included, so the rows
-- on the path decide it, with the same branch and discarded-turn filters as the
-- timeline. Copies on other branches keep their marks until their branch is
-- active again.
-- name: SelectSpanningPlanCopiesOnActivePath :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT activity.id,
       activity.turn_id,
       activity.sequence,
       activity.detail_json,
       activity.created_at,
       turn.completed_at AS turn_completed_at
FROM conversation_activities AS activity
JOIN active_path AS path ON path.branch_id = activity.branch_id
LEFT JOIN conversation_turns AS turn ON turn.id = activity.turn_id
WHERE activity.conversation_id = sqlc.arg(conversation_id)
  AND activity.kind = 'plan'
  AND json_valid(activity.detail_json)
  AND json_extract(activity.detail_json, '$.spansTurns') = 1
  AND (path.max_sequence IS NULL OR activity.sequence <= path.max_sequence)
  AND (turn.id IS NULL OR (turn.rolled_back_at IS NULL AND turn.state <> 'cancelled'))
ORDER BY activity.sequence;

-- name: SetConversationPlanActivitySuperseded :exec
UPDATE conversation_activities
SET detail_json = CASE WHEN CAST(sqlc.arg(superseded) AS BOOLEAN)
                       THEN json_set(detail_json, '$.superseded', json('true'))
                       ELSE json_remove(detail_json, '$.superseded') END,
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id)
  AND ifnull(json_extract(detail_json, '$.superseded'), 0) <> CAST(sqlc.arg(superseded) AS BOOLEAN);

-- name: SetConversationTurnPlanSuperseded :exec
UPDATE conversation_turns
SET plan_json = CASE WHEN CAST(sqlc.arg(superseded) AS BOOLEAN)
                     THEN json_set(plan_json, '$.superseded', json('true'))
                     ELSE json_remove(plan_json, '$.superseded') END
WHERE id = sqlc.arg(id)
  AND plan_json <> ''
  AND json_valid(plan_json)
  AND ifnull(json_extract(plan_json, '$.superseded'), 0) <> CAST(sqlc.arg(superseded) AS BOOLEAN);

-- Resolving an approval matches on the provider's request id, so a card the user
-- left on screen cannot answer a request that replaced it.
-- Merge the resolution into the provider payload so the offered decision kinds
-- remain available to audit/history readers after the request is answered.
-- name: ResolveConversationApproval :exec
UPDATE conversation_activities
SET status = 'resolved',
    detail_json = json_patch(detail_json, CAST(sqlc.arg(detail_json) AS TEXT)),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND request_id = sqlc.arg(request_id)
  AND request_id <> ''
  AND status = 'pending';

-- name: UpdatePendingConversationInput :execrows
UPDATE conversation_activities
SET summary = sqlc.arg(summary),
    detail_json = sqlc.arg(detail_json),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND request_id = sqlc.arg(request_id)
  AND request_id <> ''
  AND kind = 'user_input'
  AND status = 'pending';

-- name: LastReviewAnswer :one
SELECT CAST(COALESCE(json_extract(activity.detail_json, '$.content.reviewer'), '') AS TEXT) AS reviewer
FROM conversation_activities AS activity
JOIN conversations ON conversations.id = activity.conversation_id
WHERE conversations.project_id = sqlc.arg(project_id)
  AND activity.kind = 'user_input'
  AND activity.status = 'resolved'
  AND json_valid(activity.detail_json)
  AND json_extract(activity.detail_json, '$.action') = 'accept'
  AND json_type(activity.detail_json, '$.schema._meta."ao/review"') = 'object'
ORDER BY json_type(activity.detail_json, '$.content.reviewer') IS NOT NULL DESC, activity.updated_at DESC
LIMIT 1;

-- name: HasPendingConversationInteractions :one
SELECT EXISTS (
    SELECT 1
    FROM conversation_activities
    WHERE conversation_id = ?
      AND kind IN ('approval', 'user_input')
      AND status = 'pending'
);

-- Any approval still pending when a controller dies can never be answered: the
-- provider call it was blocking is gone.
-- name: FailPendingConversationApprovals :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = ?
WHERE conversation_id = ? AND kind = 'approval' AND status = 'pending';

-- A structured input request is held by an in-memory provider RPC just like an
-- approval. If that controller disappears, the old card must stop accepting
-- answers because there is no longer a provider call to receive one. Requests
-- whose id starts with kept_prefix need no provider call and stay open.
-- name: FailPendingConversationInputs :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id) AND kind = 'user_input' AND status = 'pending'
  AND (CAST(sqlc.arg(kept_prefix) AS TEXT) = '' OR instr(request_id, CAST(sqlc.arg(kept_prefix) AS TEXT)) <> 1);

-- A project conversation can move to a new orchestrator while the old provider
-- stream is still closing. Settle only requests owned by turns from that old
-- session; conversation-wide cleanup would also fail the replacement's requests.
-- name: FailPendingConversationRequestsForSession :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(target_conversation_id)
  AND kind IN ('approval', 'user_input')
  AND status = 'pending'
  AND instr(request_id, 'ao-ask-') <> 1
  AND turn_id IN (
    SELECT id
    FROM conversation_turns
    WHERE conversation_turns.conversation_id = sqlc.arg(target_conversation_id)
      AND handled_by_session_id = sqlc.arg(handled_by_session_id)
  );

-- name: FailPendingReviewRequests :exec
UPDATE conversation_activities
SET status = 'failed', revision = revision + 1, updated_at = sqlc.arg(updated_at)
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND kind IN ('approval', 'user_input')
  AND status = 'pending'
  AND conversation_activities.turn_id IN (
    SELECT conversation_turns.id FROM conversation_turns
    WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
      AND conversation_turns.handled_by_review_id = sqlc.arg(review_id)
  );

-- Append streamed command output, capped in one statement.
--
-- The cap is applied here rather than in Go so the read, the concatenation, and
-- the truncation flag commit atomically: a runaway command must not be able to
-- interleave a second delta between a length check and the write that acts on it.
-- substr() does the capping and the CASE records that it happened, so output is
-- never silently cut.
--
-- SQLite length() on TEXT counts characters, not bytes, so the byte ceiling is up
-- to 4x max_output_chars in pathological UTF-8. That is still bounded and far
-- below the megabytes-per-row this exists to prevent; command output is
-- overwhelmingly ASCII.
--
-- execrows so the caller can tell "appended" from "no such activity yet", which
-- is a real case: a delta can arrive before the item/started that creates the row.
-- Once truncation is recorded, later deltas are deliberate no-ops. Keeping the
-- revision stable prevents the activity CDC trigger from invalidating every live
-- conversation client for text the row can no longer retain.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: AppendConversationActivityOutput :execrows
UPDATE conversation_activities
SET command_output = substr(command_output || sqlc.arg(delta), 1, sqlc.arg(max_output_chars)),
    command_output_truncated = CASE
        WHEN length(command_output) + length(sqlc.arg(delta)) > sqlc.arg(max_output_chars) THEN 1
        ELSE command_output_truncated
    END,
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND provider_item_id = sqlc.arg(provider_item_id)
  AND provider_item_id <> ''
  AND status <> 'cancelled'
  AND command_output_truncated = 0;

-- Append provider prose streamed for one activity, capped in one statement.
--
-- Same shape and same reasoning as AppendConversationActivityOutput, against a
-- different column: this is the provider's own text for the item (reasoning
-- summary, terminal keystrokes, tool progress), not a program's output. The two are
-- kept apart because a reader must be able to tell them apart, and because a PTY
-- echoes what is typed, so merging them would show every keystroke twice.
--
-- execrows so the caller can tell "appended" from "no such activity yet", which is
-- a real case: a reasoning delta can arrive before the item/started that creates
-- the row.
-- As with command output, a capped stream stays immutable so a provider that keeps
-- emitting cannot create a no-visible-change CDC storm.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: AppendConversationActivityStreamedText :execrows
UPDATE conversation_activities
SET streamed_text = substr(streamed_text || sqlc.arg(delta), 1, sqlc.arg(max_text_chars)),
    streamed_text_truncated = CASE
        WHEN length(streamed_text) + length(sqlc.arg(delta)) > sqlc.arg(max_text_chars) THEN 1
        ELSE streamed_text_truncated
    END,
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND provider_item_id = sqlc.arg(provider_item_id)
  AND provider_item_id <> ''
  AND status <> 'cancelled'
  AND streamed_text_truncated = 0;

-- A capped delta is still associated with a real activity. Append callers use
-- this probe to distinguish that harmless no-op from the ordinary provider race
-- where output arrives before item/started creates the activity.
-- name: ConversationActivityExistsForProviderItem :one
SELECT EXISTS(
    SELECT 1
    FROM conversation_activities
    WHERE conversation_id = sqlc.arg(conversation_id)
      AND provider_item_id = sqlc.arg(provider_item_id)
      AND provider_item_id <> ''
      AND status <> 'cancelled'
);

-- Replace the streamed text with the provider's settled version.
--
-- Reasoning arrives twice: as deltas while the model works, and as the item's own
-- summary array when it completes. The settled form is authoritative, so it
-- replaces rather than appends -- the same relationship SettleConversationMessage
-- has with AppendConversationMessageDelta, and for the same reason: a client that
-- accumulated a dropped delta would otherwise keep a gap forever.
-- NOTE: keep these comments ASCII. sqlc locates its star-expansion edits by byte
-- offset, so a multi-byte character here silently corrupts later queries.
-- name: SettleConversationActivityStreamedText :execrows
UPDATE conversation_activities
SET streamed_text = ?, streamed_text_truncated = 0, revision = revision + 1, updated_at = ?
WHERE conversation_id = ? AND provider_item_id = ? AND provider_item_id <> '' AND status <> 'cancelled';

-- name: SelectConversationActivityByProviderItem :one
SELECT * FROM conversation_activities
WHERE conversation_id = ? AND provider_item_id = ? AND provider_item_id <> ''
LIMIT 1;

-- A question reaches the store with only its request id, and the chat host
-- replays pending requests after a reconnect. Matching on the request id is
-- what keeps that replay on the row AO already stored: the
-- (conversation_id, request_id) index forbids a second row, and failing the
-- insert stops the whole projection with the turn still running (#7944).
-- Only an in-flight row is refreshed. A settled row stays settled: a replay
-- must not reopen a question the user answered (resolved) or one
-- settleOrphanedWork already failed with its turn - revived, it would sit
-- pending on a failed turn, where the dock never shows it.
-- name: SelectConversationActivityByRequest :one
SELECT * FROM conversation_activities
WHERE conversation_id = ? AND request_id = ?
LIMIT 1;

-- name: SettleConversationActivityByRequest :exec
UPDATE conversation_activities
SET status = ?, summary = ?, detail_json = ?, revision = revision + 1, updated_at = ?
WHERE conversation_id = ? AND request_id = ? AND status IN ('pending', 'running');

-- Activities the agent still remembers, filtered the same way messages are and for
-- the same reason. See SelectConversationMessages.
-- name: SelectConversationActivities :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_activities.* FROM conversation_activities
JOIN active_path AS path ON path.branch_id = conversation_activities.branch_id
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND (path.max_sequence IS NULL OR conversation_activities.sequence <= path.max_sequence)
  -- An AO action outlives its turn: rolling back does not undo a spawn or a kill.
  AND (conversation_activities.turn_id IS NULL OR conversation_activities.kind = 'ao_action' OR conversation_activities.turn_id NOT IN (
      SELECT discarded.id FROM conversation_turns AS discarded
      WHERE discarded.conversation_id = sqlc.arg(conversation_id)
        AND (
          discarded.rolled_back_at IS NOT NULL
          OR discarded.state = 'cancelled'
        )
  ))
ORDER BY conversation_activities.sequence;

-- Budget IDs and byte lengths before loading payload columns. A single
-- oversized row remains readable so every page cursor can advance.
-- name: SelectConversationActivitiesPage :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
), page_candidates AS (
SELECT conversation_activities.id, conversation_activities.sequence,
       length(CAST(conversation_activities.summary AS BLOB)) + length(CAST(conversation_activities.detail_json AS BLOB)) + length(CAST(conversation_activities.command_output AS BLOB)) + length(CAST(conversation_activities.streamed_text AS BLOB)) AS row_bytes
FROM conversation_activities
JOIN active_path AS path ON path.branch_id = conversation_activities.branch_id
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND conversation_activities.sequence > sqlc.arg(after_sequence)
  AND conversation_activities.sequence < sqlc.arg(before_sequence)
  AND (path.max_sequence IS NULL OR conversation_activities.sequence <= path.max_sequence)
  -- An AO action outlives its turn: rolling back does not undo a spawn or a kill.
  AND (conversation_activities.turn_id IS NULL OR conversation_activities.kind = 'ao_action' OR conversation_activities.turn_id NOT IN (
      SELECT discarded.id FROM conversation_turns AS discarded
      WHERE discarded.conversation_id = sqlc.arg(conversation_id)
        AND (
          discarded.rolled_back_at IS NOT NULL
          OR discarded.state = 'cancelled'
        )
  ))
ORDER BY conversation_activities.sequence DESC
LIMIT sqlc.arg(page_limit)
), page_budget(id, sequence, total_bytes, row_position) AS (
    SELECT id, sequence,
           SUM(row_bytes) OVER (ORDER BY sequence DESC ROWS UNBOUNDED PRECEDING) AS total_bytes,
           ROW_NUMBER() OVER (ORDER BY sequence DESC) AS row_position
    FROM page_candidates
)
SELECT conversation_activities.* FROM conversation_activities
JOIN page_budget AS budget ON conversation_activities.id = budget.id
WHERE budget.total_bytes <= CAST(sqlc.arg(page_bytes) AS INTEGER) OR budget.row_position = 1
ORDER BY budget.sequence DESC;

-- Open questions older than a page: a page that stops short of them still
-- carries them, so a client knows what the chat waits on.
-- name: SelectOpenConversationQuestions :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_activities.* FROM conversation_activities INDEXED BY idx_conversation_activities_pending
JOIN active_path AS path ON path.branch_id = conversation_activities.branch_id
WHERE conversation_activities.conversation_id = sqlc.arg(conversation_id)
  AND conversation_activities.kind = 'user_input'
  AND conversation_activities.status = 'pending'
  AND conversation_activities.sequence > sqlc.arg(after_sequence)
  AND conversation_activities.sequence < sqlc.arg(before_sequence)
  AND (path.max_sequence IS NULL OR conversation_activities.sequence <= path.max_sequence)
  AND (conversation_activities.turn_id IS NULL OR conversation_activities.turn_id NOT IN (
      SELECT discarded.id FROM conversation_turns AS discarded
      WHERE discarded.conversation_id = sqlc.arg(conversation_id)
        AND (
          discarded.rolled_back_at IS NOT NULL
          OR discarded.state = 'cancelled'
        )
  ))
ORDER BY conversation_activities.sequence DESC
LIMIT 10;

-- Push a provider thread title into the session label, without ever overwriting a
-- name a person chose.
--
-- One statement, not a read followed by a write: a manual rename landing between the
-- two would be silently discarded. The guard admits exactly two cases - the session
-- has no label yet, or it still carries the title AO last wrote - so anything a user
-- typed wins by simply not matching.
--
-- It lives with the conversation queries rather than the session ones because it is
-- part of the conversation title lifecycle; sessions is only the table the value
-- lands in.
-- name: ApplyConversationTitleToSession :execrows
UPDATE sessions
SET display_name = ?, updated_at = ?
WHERE id = ?
  AND (display_name = '' OR display_name = ?);

-- The raw provider event archive. For 7 days it is the only way to answer "what
-- did the provider actually say" once a projection turns out to be wrong; after
-- that, PruneProviderEvents keeps only what replay deduplication needs.
--
-- branch_id is the conversation's active branch, written by the INSERT itself:
-- conversation_provider_events_branch_insert only acts on a row that arrives with
-- an empty branch_id, and would otherwise UPDATE every row it has just written.
-- The COALESCE keeps a conversation that does not exist failing on its foreign key,
-- as before; a NULL here would be a NOT NULL violation, which INSERT OR IGNORE skips
-- without an error.
-- name: InsertConversationProviderEvent :execrows
INSERT OR IGNORE INTO conversation_provider_events (
    conversation_id, session_id, provider_event_id, method, payload_json, received_at, branch_id
) VALUES (
    sqlc.arg(conversation_id), sqlc.arg(session_id), sqlc.arg(provider_event_id), sqlc.arg(method),
    sqlc.arg(payload_json), sqlc.arg(received_at),
    COALESCE((SELECT active_branch_id FROM conversations WHERE id = sqlc.arg(conversation_id)), '')
);

-- name: SelectConversationProviderEvents :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_provider_events.* FROM conversation_provider_events
JOIN active_path AS path ON path.branch_id = conversation_provider_events.branch_id
WHERE conversation_provider_events.conversation_id = sqlc.arg(conversation_id)
  AND conversation_provider_events.id > sqlc.arg(id)
ORDER BY conversation_provider_events.id
LIMIT sqlc.arg(page_limit);

-- name: SelectProviderEventWindowEnd :one
SELECT id FROM (
    SELECT id, received_at FROM conversation_provider_events
    WHERE id > sqlc.arg(after_id)
    ORDER BY id
    LIMIT sqlc.arg(window_rows)
)
WHERE received_at < sqlc.arg(before)
ORDER BY id DESC
LIMIT 1;

-- name: DeleteSettledProviderEvents :execrows
DELETE FROM conversation_provider_events
WHERE conversation_provider_events.id > sqlc.arg(after_id)
  AND conversation_provider_events.id <= sqlc.arg(through_id)
  AND conversation_provider_events.method <> 'turn.completed'
  AND conversation_provider_events.conversation_id NOT IN (
    SELECT conversation_id FROM conversation_turns WHERE state IN ('queued', 'running'))
  AND conversation_provider_events.provider_event_id = ''
  AND conversation_provider_events.received_at < sqlc.arg(before);

-- name: ClearSettledProviderEventPayloads :execrows
UPDATE conversation_provider_events SET payload_json = '{}'
WHERE conversation_provider_events.id > sqlc.arg(after_id)
  AND conversation_provider_events.id <= sqlc.arg(through_id)
  AND conversation_provider_events.method <> 'turn.completed'
  AND conversation_provider_events.payload_json <> '{}'
  AND conversation_provider_events.conversation_id NOT IN (
    SELECT conversation_id FROM conversation_turns WHERE state IN ('queued', 'running'))
  AND conversation_provider_events.received_at < sqlc.arg(before);

-- A retry re-dispatches a failed turn's durable prompt as a NEW turn. Content is
-- loaded from AO's own rows, never from the caller, so the daemon owns what gets
-- sent again.
-- name: SelectRetryableConversationPrompt :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_messages.text,
       conversation_messages.origin,
       conversation_messages.authored_by_user,
       conversation_messages.continuation,
       conversation_messages.delivery_content_json,
       conversation_turns.provider_input_text,
       EXISTS (
           SELECT 1
           FROM active_path AS path
           WHERE path.branch_id = conversation_messages.branch_id
             AND (path.max_sequence IS NULL OR conversation_messages.sequence <= path.max_sequence)
       ) AS active_lineage
FROM conversation_turns
JOIN conversation_messages
    ON conversation_messages.turn_id = conversation_turns.id
    AND conversation_messages.role = 'user'
WHERE conversation_turns.id = sqlc.arg(id)
  AND conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state = sqlc.arg(state)
LIMIT 1;

-- Content blocks for every message absorbed by a failed provider turn.
-- Row order matches the original batch, including steer fallback batches.
-- name: SelectConversationProviderInputContent :many
SELECT conversation_turns.id AS source_turn_id, conversation_messages.delivery_content_json
FROM conversation_turns
JOIN conversation_messages ON conversation_messages.turn_id = conversation_turns.id
    AND conversation_messages.role = 'user'
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND (conversation_turns.id = sqlc.arg(turn_id)
       OR conversation_turns.promoted_to_turn_id = sqlc.arg(turn_id))
ORDER BY conversation_turns.rowid;

-- Accepted steering inputs are separate provider inputs on the same turn.
-- Their detail rows retain the exact content sent to the provider.
-- name: SelectConversationSteerRetryInputs :many
SELECT detail_json FROM conversation_activities
WHERE conversation_id = sqlc.arg(conversation_id)
  AND turn_id = sqlc.arg(turn_id)
  AND kind = 'system'
  AND status = 'completed'
  AND json_extract(detail_json, '$.event') = 'steer'
ORDER BY sequence;

-- A replayed retry request returns the attempt already linked to its source.
-- The relation is daemon-owned rather than inferred from caller-controlled text.
-- name: SelectConversationRetryTurnIDBySource :one
SELECT id FROM conversation_turns
WHERE conversation_id = sqlc.arg(conversation_id)
  AND retry_of_turn_id = sqlc.arg(retry_of_turn_id)
LIMIT 1;

-- name: SetConversationTurnAutoResume :execrows
UPDATE conversation_turns
SET usage_limit_resets_at = COALESCE(sqlc.narg(resets_at), usage_limit_resets_at),
    usage_limit_auto_resume = sqlc.arg(enabled),
    usage_limit_arm_version = usage_limit_arm_version + 1,
    usage_limit_requires_verification = MAX(usage_limit_requires_verification, CAST(sqlc.arg(requires_verification) AS INTEGER)),
    usage_limit_resume_error = sqlc.arg(resume_error)
WHERE id = sqlc.arg(id) AND conversation_id = sqlc.arg(conversation_id);

-- name: UpdateArmedConversationTurn :execrows
UPDATE conversation_turns
SET usage_limit_resets_at = COALESCE(sqlc.narg(resets_at), usage_limit_resets_at),
    usage_limit_auto_resume = sqlc.arg(enabled),
    usage_limit_requires_verification = sqlc.arg(requires_verification),
    usage_limit_resume_error = sqlc.arg(resume_error)
WHERE id = sqlc.arg(id) AND conversation_id = sqlc.arg(conversation_id)
  AND usage_limit_auto_resume = 1 AND usage_limit_arm_version = sqlc.arg(arm_version);

-- name: SetConversationTurnUsageLimitReset :execrows
UPDATE conversation_turns
SET usage_limit_resets_at = sqlc.arg(resets_at)
WHERE id = sqlc.arg(id) AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'failed' AND rolled_back_at IS NULL
  AND usage_limit_resets_at IS NULL;

-- Consent and its due deadline are checked in the transaction creating a retry.
-- name: ConsumeConversationTurnAutoResume :execrows
UPDATE conversation_turns
SET usage_limit_auto_resume = 0, usage_limit_resume_error = '', usage_limit_requires_verification = 0
WHERE id = sqlc.arg(id) AND conversation_id = sqlc.arg(conversation_id)
  AND handled_by_session_id = sqlc.arg(session_id)
  AND state = 'failed' AND rolled_back_at IS NULL
  AND usage_limit_auto_resume = 1 AND usage_limit_resets_at <= sqlc.arg(now)
  AND usage_limit_arm_version = sqlc.arg(arm_version) AND usage_limit_requires_verification = 0;

-- name: SelectSupersededArmedEventTurn :one
SELECT armed.id, armed.usage_limit_resets_at, armed.usage_limit_requires_verification, armed.usage_limit_arm_version
FROM conversation_turns AS armed
JOIN conversation_turns AS newer ON newer.id = sqlc.arg(newer_id)
WHERE armed.id = (
    SELECT previous.id FROM conversation_turns AS previous
    WHERE previous.conversation_id = newer.conversation_id AND previous.branch_id = newer.branch_id
      AND previous.id <> newer.id AND previous.state NOT IN ('queued', 'cancelled')
      AND previous.promoted_to_turn_id IS NULL AND previous.rolled_back_at IS NULL
    ORDER BY previous.requested_at DESC, previous.rowid DESC LIMIT 1)
  AND (armed.requested_at < newer.requested_at OR (armed.requested_at = newer.requested_at AND armed.rowid < newer.rowid))
  AND armed.usage_limit_auto_resume = 1 AND armed.state = 'failed'
  AND armed.handled_by_session_id = newer.handled_by_session_id
  AND EXISTS (SELECT 1 FROM conversation_messages AS m
      WHERE m.turn_id = armed.id AND m.role = 'user' AND m.origin = 'automation' AND m.authored_by_user = 0)
  AND EXISTS (SELECT 1 FROM conversation_messages AS m
      WHERE m.turn_id = newer.id AND m.role = 'user' AND m.origin = 'automation')
  AND NOT EXISTS (SELECT 1 FROM conversation_messages AS m
      JOIN conversation_turns AS member ON member.id = m.turn_id
      WHERE (member.id = newer.id OR member.promoted_to_turn_id = newer.id)
        AND m.role = 'user' AND (m.origin = 'human' OR m.authored_by_user = 1));

-- name: SelectAutoResumeConversationTurns :many
SELECT * FROM conversation_turns
WHERE usage_limit_auto_resume = 1
ORDER BY usage_limit_resets_at, id;

-- Retry attempts outside the active branch still consume their source action.
-- name: SelectConversationRetriedSourceTurnIDs :many
SELECT CAST(retry_of_turn_id AS TEXT) AS retry_of_turn_id
FROM conversation_turns
WHERE conversation_id = sqlc.arg(conversation_id)
  AND retry_of_turn_id IS NOT NULL;

-- Prompt eligibility must survive the original message falling outside a page.
-- name: SelectConversationPromptOrigins :many
SELECT DISTINCT CAST(turn_id AS TEXT) AS turn_id, origin, authored_by_user
FROM conversation_messages
WHERE conversation_id = sqlc.arg(conversation_id)
  AND turn_id IS NOT NULL AND role = 'user' AND origin IN ('human', 'automation');

-- Earliest prompt of the named turns. A page that ends among interleaved turns
-- (a prompt queued while another turn runs) reaches back to it, so a turn is not
-- shown without its prompt. Zero when none of the turns has a prompt.
-- name: SelectConversationEarliestTurnPrompt :one
SELECT CAST(COALESCE(MIN(sequence), 0) AS INTEGER) AS first_sequence
FROM conversation_messages
WHERE conversation_id = sqlc.arg(conversation_id)
  AND role = 'user'
  AND turn_id IN (sqlc.slice('turn_ids'));

-- name: SelectConversationQueuedEditDelivery :one
SELECT request_hash FROM conversation_queued_edit_deliveries
WHERE conversation_id = ? AND client_message_id = ?;

-- name: InsertConversationQueuedEditDelivery :exec
INSERT INTO conversation_queued_edit_deliveries
(conversation_id, client_message_id, request_hash, created_at)
VALUES (?, ?, ?, ?);

-- name: SelectConversationEditDelivery :one
SELECT * FROM conversation_edit_deliveries
WHERE conversation_id = ? AND client_message_id = ?
LIMIT 1;


-- name: InsertConversationEditDeliveryReservation :execrows
INSERT OR IGNORE INTO conversation_edit_deliveries (
    conversation_id, client_message_id, request_json, state, created_at, provider_work_started
) VALUES (?, ?, ?, 'reserved', ?, 0);

-- name: BeginConversationEditProviderWork :execrows
UPDATE conversation_edit_deliveries
SET provider_work_started = 1
WHERE conversation_id = sqlc.arg(conversation_id)
  AND client_message_id = sqlc.arg(client_message_id)
  AND state = 'reserved' AND provider_work_started = 0
  AND EXISTS (
    SELECT 1 FROM conversations c JOIN sessions s ON s.id = c.current_session_id
    WHERE c.id = conversation_edit_deliveries.conversation_id
      AND s.controller_generation = sqlc.arg(generation)
      AND s.session_mode = 'chat' AND s.is_terminated = 0
  );


-- name: AcceptConversationEditDelivery :execrows
UPDATE conversation_edit_deliveries
SET state = 'accepted',
    source_branch_id = ?,
    active_branch_id = ?,
    turn_id = ?,
    handled_by_session_id = ?,
    provider_turn_id = ?,
    turn_state = ?,
    turn_requested_at = ?,
    rejection_kind = '',
    rejection_message = '',
    settled_at = ?
WHERE conversation_id = ?
  AND client_message_id = ?
  AND state = 'reserved';

-- name: SelectCompletedEditReplacement :one
SELECT sqlc.embed(t), b.parent_branch_id
FROM conversation_messages m
JOIN conversation_turns t ON t.id = m.turn_id
JOIN conversation_branches b ON b.id = m.branch_id
JOIN conversation_edit_deliveries d ON d.conversation_id = m.conversation_id
  AND d.client_message_id = m.client_message_id
WHERE d.conversation_id = ? AND d.client_message_id = ?
  AND d.state = 'reserved' AND t.state = 'completed'
  AND b.replaced_turn_id = json_extract(d.request_json, '$.sourceTurnId')
  AND m.role = 'user'
LIMIT 1;


-- name: RejectConversationEditDelivery :execrows
UPDATE conversation_edit_deliveries
SET state = 'rejected',
    rejection_kind = ?,
    rejection_message = ?,
    settled_at = ?
WHERE conversation_id = ?
  AND client_message_id = ?
  AND state = 'reserved';


-- A steer has no provider-side idempotency guarantee. The row is reserved before
-- provider I/O and remains reserved when AO cannot prove whether the call landed.
-- A retry may replay a settled result, but it must never claim a reserved handle.
-- name: SelectConversationSteerDelivery :one
SELECT * FROM conversation_steer_deliveries
WHERE conversation_id = ? AND client_message_id = ?
LIMIT 1;

-- name: InsertConversationSteerDeliveryReservation :execrows
INSERT OR IGNORE INTO conversation_steer_deliveries (
    conversation_id, client_message_id, request_json, state, created_at
) VALUES (?, ?, ?, 'reserved', ?);

-- name: AcceptConversationSteerDelivery :execrows
UPDATE conversation_steer_deliveries
SET state = 'accepted',
    provider_turn_id = ?,
    activity_id = ?,
    rejection_kind = '',
    rejection_message = '',
    settled_at = ?
WHERE conversation_id = ?
  AND client_message_id = ?
  AND state = 'reserved';

-- name: RejectConversationSteerDelivery :execrows
UPDATE conversation_steer_deliveries
SET state = 'rejected',
    rejection_kind = ?,
    rejection_message = ?,
    settled_at = ?
WHERE conversation_id = ?
  AND client_message_id = ?
  AND state = 'reserved';

-- A completed turn proves usable authentication only for the current controller
-- and active provider branch, after the last rejection/account change.
-- name: SelectVerifiedAuthenticationTurn :one
SELECT t.* FROM conversation_turns t
JOIN conversations c ON c.id = t.conversation_id
WHERE t.conversation_id = sqlc.arg(conversation_id)
  AND t.controller_generation = COALESCE(
    (SELECT controller_generation FROM review WHERE id = c.current_review_id),
    (SELECT controller_generation FROM sessions WHERE id = c.current_session_id))
  AND (sqlc.arg(generation) = '' OR t.controller_generation = sqlc.arg(generation))
  AND t.branch_id = c.active_branch_id
  AND t.state = 'completed' AND t.rolled_back_at IS NULL
  AND t.provider_turn_id <> ''
  AND t.provider_turn_id IN (
    SELECT json_extract(e.payload_json, '$.providerTurnId')
    FROM conversations owner
    JOIN conversation_branches b ON b.id = owner.active_branch_id
    JOIN conversation_provider_events e ON e.branch_id = b.id AND e.conversation_id = owner.id
    WHERE owner.id = sqlc.arg(conversation_id)
      AND e.method = 'turn.completed'
      AND (sqlc.arg(provider_turn_id) = '' OR json_extract(e.payload_json, '$.providerTurnId') = sqlc.arg(provider_turn_id))
      AND json_extract(e.payload_json, '$.turnState') = 'completed'
      AND json_extract(e.payload_json, '$.error') IS NULL
      AND COALESCE(json_extract(e.payload_json, '$.providerConversationId'), '') IN ('', b.provider_conversation_id)
  )
  AND (sqlc.arg(provider_turn_id) = '' OR t.provider_turn_id = sqlc.arg(provider_turn_id))
  AND t.started_at > sqlc.arg(after_at)
  AND t.completed_at > sqlc.arg(after_at)
ORDER BY t.completed_at DESC LIMIT 1;

-- Session conversations still waiting for the user to sign in again, with the
-- harness each session runs, so a confirmed login can be matched to them.
-- name: SelectConversationsAwaitingLogin :many
SELECT conversations.id AS conversation_id, sessions.id AS session_id, sessions.harness
FROM conversations
JOIN sessions ON sessions.id = conversations.current_session_id
WHERE json_extract(conversations.account_json, '$.reauthRequiredAt') IS NOT NULL;


-- Queued work stays held behind a failed source until its retry succeeds.
-- name: SelectLatestAutoResumeConversationTurn :one
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT conversation_turns.* FROM conversation_turns
JOIN active_path AS path ON path.branch_id = conversation_turns.branch_id
WHERE conversation_turns.conversation_id = sqlc.arg(conversation_id)
  AND conversation_turns.state NOT IN ('queued', 'cancelled')
  AND conversation_turns.promoted_to_turn_id IS NULL
  AND conversation_turns.rolled_back_at IS NULL
  AND (path.max_sequence IS NULL OR EXISTS (
      SELECT 1 FROM conversation_messages AS lineage_message
      WHERE lineage_message.turn_id = conversation_turns.id
        AND lineage_message.sequence <= path.max_sequence
      UNION ALL
      SELECT 1 FROM conversation_activities AS lineage_activity
      WHERE lineage_activity.turn_id = conversation_turns.id
        AND lineage_activity.sequence <= path.max_sequence
  ))
ORDER BY conversation_turns.requested_at DESC, conversation_turns.rowid DESC
LIMIT 1;

-- The queued turns AO batched into another turn's provider input, and how: a
-- queue drain or a steer. The snapshot turn queries leave them out, so the
-- client reads the delivery link here. Turns batched before the kind was
-- recorded are left out.
-- name: ListConversationBatchedTurns :many
SELECT id, promoted_to_turn_id, batch_delivery_kind, batch_delivery_steer_id
FROM conversation_turns
WHERE conversation_id = sqlc.arg(conversation_id)
  AND batched_input = 1
  AND promoted_to_turn_id IS NOT NULL
  AND batch_delivery_kind != '';

-- The batched turns a page needs: every member of a batch with a message in
-- [from_sequence, before_sequence), its leading one included, so a drain can
-- still find its siblings' human message. Bounded by the page rather than by
-- the whole history.
-- name: ListConversationBatchedTurnsInRange :many
SELECT member.id, member.promoted_to_turn_id, member.batch_delivery_kind, member.batch_delivery_steer_id
FROM conversation_turns AS member
WHERE member.conversation_id = sqlc.arg(conversation_id)
  AND member.batched_input = 1
  AND member.batch_delivery_kind != ''
  AND member.promoted_to_turn_id IN (
      SELECT loaded.promoted_to_turn_id
      FROM conversation_messages AS message
      JOIN conversation_turns AS loaded ON loaded.id = message.turn_id
      WHERE message.conversation_id = sqlc.arg(conversation_id)
        AND message.sequence >= sqlc.arg(from_sequence)
        AND message.sequence < sqlc.arg(before_sequence)
        AND loaded.batched_input = 1
        AND loaded.promoted_to_turn_id IS NOT NULL
        AND loaded.batch_delivery_kind != ''
      UNION
      SELECT message.turn_id
      FROM conversation_messages AS message
      WHERE message.conversation_id = sqlc.arg(conversation_id)
        AND message.sequence >= sqlc.arg(from_sequence)
        AND message.sequence < sqlc.arg(before_sequence)
        AND message.role = 'user'
        AND message.turn_id IS NOT NULL
  );

-- name: BumpConversationConfigOptionsRevision :exec
UPDATE conversations
SET config_options_revision = config_options_revision + 1, updated_at = ?
WHERE id = ?;

-- name: SelectAssistantMessageTextsForTurn :many
-- The texts of a turn's assistant messages, newest first, used as a fallback
-- failure detail when the turn's error_message is empty (e.g. the reviewer
-- settled as completed without submitting a review). Newer messages can be
-- blank or whitespace-only, so the caller picks the first one that is still
-- usable after sanitizing and folding.
SELECT text FROM conversation_messages
WHERE turn_id = sqlc.arg(turn_id)
  AND role = 'assistant'
  AND text != ''
ORDER BY sequence DESC
LIMIT 10;

-- name: ListSubagentOutcomes :many
-- A subagent's turns, oldest first, with who asked and the last thing it said in
-- each. A turn without messages is an agent's own nested one.
SELECT t.id, t.state, t.error_message,
    CAST(COALESCE((
        SELECT asked.origin = 'human' AND asked.sender_session_id = '' FROM conversation_messages asked
        WHERE asked.turn_id = t.id AND asked.role = 'user'
        ORDER BY asked.sequence LIMIT 1
    ), 0) AS INTEGER) AS from_user,
    CAST(COALESCE((
        SELECT said.text FROM conversation_messages said
        WHERE said.turn_id = t.id AND said.role = 'assistant' AND trim(said.text) <> ''
        ORDER BY said.sequence DESC LIMIT 1
    ), '') AS TEXT) AS final_message
FROM conversations c
JOIN conversation_messages m ON m.conversation_id = c.id
JOIN conversation_turns t ON t.id = m.turn_id
WHERE c.session_id = sqlc.arg(session_id)
  AND t.rolled_back_at IS NULL AND t.promoted_to_turn_id IS NULL AND t.state <> 'cancelled'
GROUP BY t.id
ORDER BY MIN(m.sequence);

-- name: ListPendingInteractions :many
-- An orchestrator's conversation belongs to its project: only current_session_id names the session.
SELECT a.id, a.kind, a.summary, a.detail_json FROM conversation_activities a
JOIN conversations c ON c.id = a.conversation_id
WHERE (c.session_id = sqlc.arg(session_id) OR c.current_session_id = sqlc.arg(session_id))
  AND a.kind IN ('approval', 'user_input') AND a.status = 'pending'
ORDER BY a.sequence;

-- name: SelectFinalAssistantTextsForTurn :many
-- The texts of a turn's assistant messages after its last tool call, oldest
-- first: what the turn ended by saying. Narration before a tool call is not
-- part of it, nor are usage, reasoning or system rows, which can come later.
-- With skip_quick_replies, offering quick replies (quick_reply_calls, never empty)
-- does not count as a tool call.
SELECT message.text FROM conversation_messages AS message
WHERE message.turn_id = sqlc.arg(turn_id)
  AND message.role = 'assistant'
  AND message.text != ''
  AND message.sequence > COALESCE((
    SELECT MAX(activity.sequence) FROM conversation_activities AS activity
    WHERE activity.turn_id = message.turn_id
      AND activity.kind IN ('command', 'file_change', 'mcp_tool', 'ao_action', 'approval', 'user_input')
      AND NOT (CAST(sqlc.arg(skip_quick_replies) AS BOOLEAN) AND activity.kind = 'mcp_tool' AND activity.summary IN (sqlc.slice('quick_reply_calls')))
  ), 0)
ORDER BY message.sequence ASC;

-- Where the user's own message first joined a turn while it ran; 0 when none did.
-- name: SelectTurnFirstUserSteerSequence :one
SELECT CAST(COALESCE(MIN(sequence), 0) AS INTEGER) FROM conversation_activities
WHERE turn_id = sqlc.arg(turn_id)
  AND kind = 'system'
  AND json_extract(detail_json, '$.event') = 'steer'
  AND (json_extract(detail_json, '$.authoredByUser') = 1
       OR (json_extract(detail_json, '$.origin') = 'human'
           AND COALESCE(json_extract(detail_json, '$.senderSessionId'), '') = ''))
  AND NOT EXISTS (
    SELECT 1 FROM json_each(detail_json, '$.content') AS block
    WHERE json_extract(block.value, '$.excerpt.reference.id') LIKE 'bot-reaction:%');

-- Where the user's own latest message joined a turn while it ran; 0 when none did.
-- name: SelectTurnLastUserSteerSequence :one
SELECT CAST(COALESCE(MAX(sequence), 0) AS INTEGER) FROM conversation_activities
WHERE turn_id = sqlc.arg(turn_id)
  AND kind = 'system'
  AND json_extract(detail_json, '$.event') = 'steer'
  AND (json_extract(detail_json, '$.authoredByUser') = 1
       OR (json_extract(detail_json, '$.origin') = 'human'
           AND COALESCE(json_extract(detail_json, '$.senderSessionId'), '') = ''))
  AND NOT EXISTS (
    SELECT 1 FROM json_each(detail_json, '$.content') AS block
    WHERE json_extract(block.value, '$.excerpt.reference.id') LIKE 'bot-reaction:%');

-- A turn's tool calls, leaving out work it put in the background.
-- name: SelectTurnToolTimes :many
SELECT id, status, created_at, updated_at FROM conversation_activities
WHERE turn_id = sqlc.arg(turn_id)
  AND kind IN ('command', 'file_change', 'mcp_tool')
  AND CASE WHEN json_valid(detail_json) THEN COALESCE(json_extract(detail_json, '$.background'), 0) ELSE 0 END = 0
ORDER BY sequence;

-- name: TurnAsksUser :one
SELECT CAST(EXISTS (
    SELECT 1 FROM conversation_activities
    WHERE turn_id = sqlc.arg(turn_id) AND kind IN ('approval', 'user_input') AND status IN ('pending', 'running')
) AS INTEGER);

-- name: SelectTurnReplyTimes :many
SELECT streaming, created_at, updated_at FROM conversation_messages
WHERE turn_id = sqlc.arg(turn_id) AND role = 'assistant' AND text <> ''
ORDER BY sequence;

-- The user's messages that joined a turn; held marks one the turn was stopped for before the agent took it.
-- name: SelectTurnUserSteers :many
SELECT id, created_at,
       CAST(COALESCE(json_extract(detail_json, '$.sentAt'), '') AS TEXT) AS sent_at,
       CAST(COALESCE(json_extract(detail_json, '$.taken'), 0) AS INTEGER) AS taken,
       CAST(COALESCE(json_extract(detail_json, '$.sourceTurnId'), '') AS TEXT) AS source_turn_id,
       CAST(COALESCE(json_extract(detail_json, '$.held'), 0) AS INTEGER) AS held
FROM conversation_activities
WHERE conversation_id = sqlc.arg(conversation_id)
  AND turn_id = sqlc.arg(turn_id)
  AND kind = 'system'
  AND json_extract(detail_json, '$.event') = 'steer'
  AND (json_extract(detail_json, '$.authoredByUser') = 1
       OR (json_extract(detail_json, '$.origin') = 'human'
           AND COALESCE(json_extract(detail_json, '$.senderSessionId'), '') = ''))
ORDER BY sequence;

-- name: MarkConversationSteerHeld :exec
UPDATE conversation_activities
SET detail_json = json_set(detail_json, '$.held', 1),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id);

-- name: ReleaseHeldConversationSteers :exec
UPDATE conversation_activities
SET detail_json = json_remove(detail_json, '$.held'),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE conversation_id = sqlc.arg(conversation_id)
  AND turn_id = sqlc.arg(turn_id)
  AND kind = 'system'
  AND json_extract(detail_json, '$.event') = 'steer'
  AND json_extract(detail_json, '$.held') = 1;

-- Unlinked as well as cancelled, so its source can be sent again later.
-- name: DropQueuedConversationRetry :exec
UPDATE conversation_turns
SET state = 'cancelled', completed_at = sqlc.arg(completed_at), retry_of_turn_id = NULL
WHERE conversation_id = sqlc.arg(conversation_id)
  AND retry_of_turn_id = sqlc.arg(retry_of_turn_id)
  AND state = 'queued'
  AND promotion_started_at IS NULL;

-- The turn a queued message was steered into, and the row that shows it there.
-- name: SelectPromotedTurnSteer :one
SELECT steer.id, turn.provider_turn_id
FROM conversation_activities AS steer
JOIN conversation_turns AS turn ON turn.id = steer.turn_id
WHERE steer.conversation_id = sqlc.arg(conversation_id)
  AND steer.kind = 'system'
  AND json_extract(steer.detail_json, '$.event') = 'steer'
  AND json_extract(steer.detail_json, '$.sourceTurnId') = CAST(sqlc.arg(source_turn_id) AS TEXT)
ORDER BY steer.sequence DESC
LIMIT 1;

-- name: RequeuePromotedConversationTurn :execrows
UPDATE conversation_turns
SET state = 'queued', completed_at = NULL, promoted_to_turn_id = NULL
WHERE id = sqlc.arg(id)
  AND conversation_id = sqlc.arg(conversation_id)
  AND state = 'completed'
  AND promoted_to_turn_id = sqlc.arg(turn_id);

-- Turns that ended or died without taking a held message of the user's. A
-- completed turn did take it.
-- name: ListTurnsWithHeldSteers :many
SELECT DISTINCT turn.id, turn.conversation_id
FROM conversation_turns AS turn
JOIN conversation_activities AS steer ON steer.turn_id = turn.id
WHERE turn.handled_by_session_id = sqlc.arg(handled_by_session_id)
  AND turn.state <> 'completed'
  AND steer.kind = 'system'
  AND json_extract(steer.detail_json, '$.event') = 'steer'
  AND json_extract(steer.detail_json, '$.held') = 1;

-- name: MarkConversationSteerReturned :exec
UPDATE conversation_activities
SET detail_json = json_set(detail_json, '$.event', 'steer_returned'),
    revision = revision + 1,
    updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id);

-- name: SelectTurnAssistantTextsAfter :many
SELECT text FROM conversation_messages
WHERE turn_id = sqlc.arg(turn_id) AND role = 'assistant' AND text != '' AND sequence > sqlc.arg(after_sequence)
ORDER BY sequence;

-- The message that started a turn: its first user message, and whether it is
-- the conversation's first user message (a spawned session's task).
-- name: SelectTurnLeadUserMessage :one
SELECT m.origin, m.sender_session_id, m.authored_by_user,
       CAST(NOT EXISTS (
           SELECT 1 FROM conversation_messages earlier
           WHERE earlier.conversation_id = m.conversation_id
             AND earlier.role = 'user'
             AND earlier.sequence < m.sequence
       ) AS INTEGER) AS first_user_message
FROM conversation_messages m
WHERE m.conversation_id = ? AND m.turn_id = ? AND m.role = 'user'
ORDER BY m.sequence
LIMIT 1;

-- The last thing the agent said in a turn.
-- name: SelectTurnLastAssistantText :one
SELECT text FROM conversation_messages
WHERE conversation_id = ? AND turn_id = ? AND role = 'assistant'
ORDER BY sequence DESC
LIMIT 1;

-- name: GetSwitchContinueOutcome :one
SELECT result_json FROM switch_continue_outcomes
WHERE conversation_id = ? AND idempotency_key = ?;

-- name: SaveSwitchContinueOutcome :exec
INSERT INTO switch_continue_outcomes (conversation_id, idempotency_key, result_json)
VALUES (?, ?, ?);

-- What the chats of a project's running sessions wait on, oldest first.
-- name: ListProjectPendingInteractions :many
SELECT CAST(c.current_session_id AS TEXT) AS session_id, a.id, a.kind, a.summary, a.detail_json, a.created_at,
       a.request_id
FROM conversation_activities a
JOIN conversations c ON c.id = a.conversation_id
JOIN sessions s ON s.id = c.current_session_id
LEFT JOIN conversation_turns t ON t.id = a.turn_id
WHERE s.project_id = sqlc.arg(project_id) AND s.is_terminated = 0
  AND a.kind IN ('approval', 'user_input') AND a.status = 'pending' AND t.rolled_back_at IS NULL
ORDER BY a.created_at, a.id;

-- A settled request is only updated when it is settled, or later when its turn is rolled back.
-- name: ListSettledInteractions :many
SELECT a.created_at, a.updated_at
FROM conversation_activities a
JOIN conversations c ON c.id = a.conversation_id
WHERE c.current_session_id = sqlc.arg(session_id) AND a.kind IN ('approval', 'user_input') AND a.status <> 'pending'
  AND a.updated_at >= sqlc.arg(since);

-- name: RequestShown :one
SELECT EXISTS (SELECT 1 FROM conversation_activities a JOIN conversations c ON c.id = a.conversation_id
WHERE c.session_id = sqlc.arg(session_id) AND a.request_id = sqlc.arg(request_id)) AS shown;

-- The messages of a chat since a time, with the whole of each turn they are in and those queued before it that joined a
-- turn since. An assistant's text is only read for the links in it, and a user's content for what it quotes.
-- name: ListChatEntryMessages :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT m.id, CAST(COALESCE(m.turn_id, '') AS TEXT) AS turn_id,
       CAST(COALESCE(t.promoted_to_turn_id, m.turn_id, '') AS TEXT) AS reply_turn_id,
       CAST(COALESCE(t.state, '') AS TEXT) AS turn_state,
       m.sequence, m.role, m.origin, m.sender_session_id, m.authored_by_user, m.client_message_id, m.created_at,
       CAST(CASE WHEN m.role = 'assistant' AND (instr(m.text, '://') > 0 OR instr(m.text, '#') > 0) THEN m.text ELSE '' END AS TEXT) AS linked_text,
       CAST(CASE WHEN m.role = 'user' AND instr(m.delivery_content_json, '"excerpt"') > 0 THEN m.delivery_content_json ELSE '' END AS TEXT) AS quoted_json,
       CAST(NOT EXISTS (
           SELECT 1 FROM active_path AS path
           WHERE path.branch_id = m.branch_id AND (path.max_sequence IS NULL OR m.sequence <= path.max_sequence)
       ) AS INTEGER) AS off_branch
FROM conversation_messages m
LEFT JOIN conversation_turns t ON t.id = m.turn_id
WHERE m.conversation_id = sqlc.arg(conversation_id) AND m.role IN ('user', 'assistant')
  AND (m.role = 'user' OR trim(m.text) <> '')
  AND t.rolled_back_at IS NULL AND COALESCE(t.state, '') <> 'cancelled'
  AND (m.created_at >= sqlc.arg(since) OR (t.promoted_to_turn_id IS NOT NULL AND t.completed_at >= sqlc.arg(since)) OR m.turn_id IN (
      SELECT recent.turn_id FROM conversation_messages recent
      WHERE recent.conversation_id = sqlc.arg(conversation_id) AND recent.created_at >= sqlc.arg(since)
      UNION
      SELECT noted.turn_id FROM conversation_activities noted
      WHERE noted.conversation_id = sqlc.arg(conversation_id) AND noted.created_at >= sqlc.arg(since) AND noted.turn_id IS NOT NULL
  ))
ORDER BY m.sequence;

-- The messages of a chat that are stored as activities: the user's own sent into a running turn, and an orchestrator's.
-- name: ListChatEntryActivities :many
WITH RECURSIVE active_path(branch_id, max_sequence) AS (
    SELECT conversations.active_branch_id, CAST(NULL AS INTEGER)
    FROM conversations
    WHERE conversations.id = sqlc.arg(conversation_id)
    UNION ALL
    SELECT branch.parent_branch_id,
           CASE
               WHEN path.max_sequence IS NULL THEN branch.fork_after_sequence
               WHEN branch.fork_after_sequence < path.max_sequence THEN branch.fork_after_sequence
               ELSE path.max_sequence
           END
    FROM active_path AS path
    JOIN conversation_branches AS branch ON branch.id = path.branch_id
    WHERE branch.parent_branch_id IS NOT NULL
)
SELECT a.id, CAST(COALESCE(t.promoted_to_turn_id, a.turn_id, '') AS TEXT) AS reply_turn_id,
       CAST(COALESCE(t.state, '') AS TEXT) AS turn_state, a.sequence, a.detail_json, a.created_at,
       CAST(NOT EXISTS (
           SELECT 1 FROM active_path AS path
           WHERE path.branch_id = a.branch_id AND (path.max_sequence IS NULL OR a.sequence <= path.max_sequence)
       ) AS INTEGER) AS off_branch
FROM conversation_activities a
LEFT JOIN conversation_turns t ON t.id = a.turn_id
WHERE a.conversation_id = sqlc.arg(conversation_id) AND a.kind = 'system'
  AND json_extract(a.detail_json, '$.event') IN ('steer', 'orchestrator_message')
  AND t.rolled_back_at IS NULL
  AND (a.created_at >= sqlc.arg(since) OR a.turn_id IN (
      SELECT recent.turn_id FROM conversation_messages recent
      WHERE recent.conversation_id = sqlc.arg(conversation_id) AND recent.created_at >= sqlc.arg(since)
      UNION
      SELECT noted.turn_id FROM conversation_activities noted
      WHERE noted.conversation_id = sqlc.arg(conversation_id) AND noted.created_at >= sqlc.arg(since) AND noted.turn_id IS NOT NULL
  ))
ORDER BY a.sequence;

-- The turns of a chat that began, in the order they ran. One a queued message left to join another is not a turn of its own.
-- name: ListChatWorkTurns :many
SELECT id, requested_at, started_at, CAST(COALESCE(retry_of_turn_id, '') AS TEXT) AS retry_of
FROM conversation_turns
WHERE conversation_id = sqlc.arg(conversation_id) AND promoted_to_turn_id IS NULL AND (started_at IS NOT NULL OR state = 'running')
ORDER BY COALESCE(started_at, requested_at), rowid;

-- Who sent each message of a chat, the turn it was for, and when it reached the agent. A continuation is no message of its own.
-- name: ListChatWorkMessages :many
SELECT CAST(COALESCE(t.promoted_to_turn_id, m.turn_id, '') AS TEXT) AS turn_id, m.origin, m.sender_session_id, m.authored_by_user,
       CAST(COALESCE(sender.kind, '') AS TEXT) AS sender_kind, m.client_message_id, m.created_at,
       CAST(COALESCE(t.state, '') AS TEXT) AS turn_state, t.started_at, t.completed_at,
       CAST(t.promoted_to_turn_id IS NOT NULL AS INTEGER) AS joined
FROM conversation_messages m
LEFT JOIN conversation_turns t ON t.id = m.turn_id
LEFT JOIN sessions sender ON sender.id = m.sender_session_id
WHERE m.conversation_id = sqlc.arg(conversation_id) AND m.role = 'user' AND m.continuation = 0
  AND t.retry_of_turn_id IS NULL AND COALESCE(t.state, '') <> 'cancelled';

-- The same for messages sent straight into a running turn.
-- name: ListChatWorkSteers :many
SELECT CAST(COALESCE(t.promoted_to_turn_id, a.turn_id, '') AS TEXT) AS turn_id, a.detail_json,
       CAST(COALESCE(sender.kind, '') AS TEXT) AS sender_kind, a.created_at
FROM conversation_activities a
LEFT JOIN conversation_turns t ON t.id = a.turn_id
LEFT JOIN sessions sender ON sender.id = json_extract(a.detail_json, '$.senderSessionId')
WHERE a.conversation_id = sqlc.arg(conversation_id) AND a.kind = 'system' AND json_extract(a.detail_json, '$.event') = 'steer';
