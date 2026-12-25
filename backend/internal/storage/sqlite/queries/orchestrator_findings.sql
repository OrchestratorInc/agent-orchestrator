-- name: ListOrchestratorFindings :many
SELECT * FROM orchestrator_findings
WHERE project_id = ?
ORDER BY first_seen_at, rowid;

-- name: UpsertOrchestratorFinding :exec
INSERT INTO orchestrator_findings (
    id, project_id, source, fingerprint, kinds, title, detail, severity, url, action, facts, status, held_reason,
    worker_session_id, worker_host, first_seen_at, last_seen_at, times_seen, proposed_at, closed_at, closed_by, closed_reason
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
    kinds = excluded.kinds, title = excluded.title, detail = excluded.detail, severity = excluded.severity,
    url = excluded.url, action = excluded.action, facts = excluded.facts, status = excluded.status,
    held_reason = excluded.held_reason, worker_session_id = excluded.worker_session_id, worker_host = excluded.worker_host,
    last_seen_at = excluded.last_seen_at, times_seen = excluded.times_seen, proposed_at = excluded.proposed_at,
    closed_at = excluded.closed_at, closed_by = excluded.closed_by, closed_reason = excluded.closed_reason;

-- name: DeleteOrchestratorFinding :exec
DELETE FROM orchestrator_findings WHERE id = ?;

-- name: ListOrchestratorFindingKinds :many
SELECT * FROM orchestrator_finding_kinds
WHERE project_id = ?
ORDER BY kind;

-- name: UpsertOrchestratorFindingKind :exec
INSERT INTO orchestrator_finding_kinds (project_id, kind, mode, dismissals, changed_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (project_id, kind) DO UPDATE SET
    mode = excluded.mode, dismissals = excluded.dismissals, changed_at = excluded.changed_at;
