-- name: RecordWorkerTurnStarted :exec
INSERT INTO worker_turns (session_id, turn_started_at, turn_ended_at)
VALUES (sqlc.arg(session_id), sqlc.arg(at), NULL)
ON CONFLICT (session_id) DO UPDATE SET turn_started_at = excluded.turn_started_at, turn_ended_at = NULL
WHERE worker_turns.turn_started_at IS NULL OR worker_turns.turn_started_at < excluded.turn_started_at;

-- name: RecordWorkerTurnEnded :exec
UPDATE worker_turns SET turn_ended_at = sqlc.arg(at)
WHERE session_id = sqlc.arg(session_id) AND turn_started_at IS NOT NULL AND turn_started_at <= sqlc.arg(at);

-- name: ListWorkerTurns :many
SELECT * FROM worker_turns;
