-- name: ListProjectLinks :many
SELECT * FROM project_links ORDER BY project_id;

-- name: GetProjectLink :one
SELECT * FROM project_links WHERE project_id = ?;

-- name: UpsertProjectLink :exec
INSERT INTO project_links (project_id, org_id, cloud_project_id, sent_revision, sent_hash, version, computers,
    sync_after_seconds, linked_at, synced_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(project_id) DO UPDATE SET
    sent_revision = excluded.sent_revision,
    sent_hash = excluded.sent_hash,
    version = excluded.version,
    computers = excluded.computers,
    sync_after_seconds = excluded.sync_after_seconds,
    synced_at = excluded.synced_at;

-- name: SetProjectLinkRevision :exec
UPDATE project_links SET sent_revision = ?, sent_hash = '' WHERE project_id = ?;

-- name: DeleteProjectLink :exec
DELETE FROM project_links WHERE project_id = ?;

-- name: ListRemoteSessionCards :many
SELECT card FROM remote_session_cards WHERE project_id = ? ORDER BY position;

-- name: DeleteRemoteSessionCards :exec
DELETE FROM remote_session_cards WHERE project_id = ?;

-- name: InsertRemoteSessionCard :exec
INSERT INTO remote_session_cards (project_id, place, session_id, position, card)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT DO NOTHING;

-- name: ListRemoteSessionReports :many
SELECT * FROM remote_session_reports WHERE project_id = ?;

-- name: SetRemoteSessionReport :exec
INSERT INTO remote_session_reports (project_id, place, session_id, report_id, state, text, reported_at, handled_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(project_id, place, session_id) DO UPDATE SET
    report_id = excluded.report_id,
    state = excluded.state,
    text = excluded.text,
    reported_at = excluded.reported_at,
    handled_at = excluded.handled_at;

-- name: SetSessionParentElsewhere :exec
INSERT INTO session_parents_elsewhere (session_id, place, parent_session_id) VALUES (?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET place = excluded.place, parent_session_id = excluded.parent_session_id;

-- name: GetSessionParentElsewhere :one
SELECT place, parent_session_id FROM session_parents_elsewhere WHERE session_id = ?;

-- name: AddWorkerElsewhere :exec
INSERT INTO workers_elsewhere (project_id, place, session_id, created_at) VALUES (?, ?, ?, ?)
ON CONFLICT(project_id, place, session_id) DO NOTHING;

-- name: ListWorkersElsewhere :many
SELECT place, session_id FROM workers_elsewhere WHERE project_id = ?;

-- name: HasQueuedTurn :one
SELECT EXISTS (
    SELECT 1 FROM conversation_turns
    JOIN conversations ON conversations.id = conversation_turns.conversation_id
    WHERE conversations.current_session_id = ? AND conversation_turns.state = 'queued'
);

-- name: ListReportsLeftElsewhere :many
-- Questions and results of running workers that were left to an orchestrator in another place.
SELECT reports.* FROM reports
JOIN sessions ON sessions.id = reports.session_id
WHERE reports.delivery_state = 'abandoned' AND reports.target_session_id = ''
  AND reports.state IN ('needs_input', 'stuck', 'blocked', 'done')
  AND sessions.kind = 'worker' AND sessions.is_terminated = 0
ORDER BY reports.created_at, reports.id;

-- name: LeaveUnheardReports :exec
-- What an orchestrator had not heard when it moved to another place is left to it there.
UPDATE reports SET delivery_state = 'abandoned', claim_token = '', claimed_at = NULL
WHERE project_id = ? AND target_session_id = '' AND delivery_state IN ('pending', 'claimed');

-- name: ReopenReport :execrows
UPDATE reports SET delivery_state = 'pending' WHERE id = ? AND delivery_state = 'abandoned';

-- name: TakeProjectMessage :execrows
INSERT INTO project_messages (id, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING;

-- name: GetProjectMessage :one
SELECT * FROM project_messages WHERE id = ?;

-- name: SettleProjectMessage :exec
UPDATE project_messages SET result = ?, reason = ? WHERE id = ?;

-- name: DeleteProjectMessage :exec
DELETE FROM project_messages WHERE id = ?;

-- name: DeleteProjectMessagesBefore :exec
DELETE FROM project_messages WHERE received_at < ?;

-- name: GetLatestWorkerReport :one
SELECT * FROM reports
WHERE session_id = ? AND state != 'silent'
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: LatestOrchestratorID :one
SELECT id FROM sessions WHERE project_id = ? AND kind = 'orchestrator' ORDER BY created_at DESC, num DESC LIMIT 1;
