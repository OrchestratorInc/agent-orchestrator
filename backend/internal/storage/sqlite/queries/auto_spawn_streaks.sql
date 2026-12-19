-- name: ListAutoSpawnStreaks :many
SELECT project_id, automation_id, harness, model, effort, kind, settings,
       error_code, message, failures, failed_at_ms, paused_at_ms
FROM auto_spawn_streaks;

-- name: UpsertAutoSpawnStreak :exec
INSERT INTO auto_spawn_streaks (
    project_id, automation_id, harness, model, effort, kind, settings,
    error_code, message, failures, failed_at_ms, paused_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (project_id, automation_id, harness, model, effort, kind) DO UPDATE SET
    settings = excluded.settings,
    error_code = excluded.error_code,
    message = excluded.message,
    failures = excluded.failures,
    failed_at_ms = excluded.failed_at_ms,
    paused_at_ms = excluded.paused_at_ms;

-- name: DeleteAutoSpawnStreak :exec
DELETE FROM auto_spawn_streaks
WHERE project_id = ? AND automation_id = ? AND harness = ? AND model = ? AND effort = ? AND kind = ?;

-- name: PruneAutoSpawnStreaks :exec
DELETE FROM auto_spawn_streaks
WHERE (paused_at_ms IS NULL AND failed_at_ms < sqlc.arg(failed_before_ms))
   OR (paused_at_ms IS NOT NULL AND paused_at_ms < sqlc.arg(paused_before_ms));
