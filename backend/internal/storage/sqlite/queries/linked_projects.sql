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
INSERT INTO remote_session_reports (project_id, place, session_id, report_id, state, text, handled_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(project_id, place, session_id) DO UPDATE SET
    report_id = excluded.report_id,
    state = excluded.state,
    text = excluded.text,
    handled_at = excluded.handled_at;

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
