-- name: ListOrchestratorRoutineRuns :many
SELECT * FROM orchestrator_routine_runs ORDER BY project_id, routine_id;

-- name: PutOrchestratorRoutineRun :exec
INSERT INTO orchestrator_routine_runs (routine_id, project_id, last_run_at, last_fingerprint, last_result, updated_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(routine_id) DO UPDATE SET
    project_id = excluded.project_id,
    last_run_at = excluded.last_run_at,
    last_fingerprint = excluded.last_fingerprint,
    last_result = excluded.last_result,
    updated_at = excluded.updated_at;
