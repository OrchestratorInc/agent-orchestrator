-- name: ClaimBackgroundTaskNudge :execrows
INSERT INTO background_task_nudges (session_id, task_id, run_id, nudged_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(session_id, task_id, run_id) DO NOTHING;
