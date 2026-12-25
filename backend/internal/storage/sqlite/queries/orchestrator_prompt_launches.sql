-- name: PutOrchestratorPromptLaunch :exec
INSERT INTO orchestrator_prompt_launches (session_id, controller_generation, prompt_key)
VALUES (?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
    controller_generation = excluded.controller_generation,
    prompt_key = excluded.prompt_key;

-- name: GetOrchestratorPromptLaunch :one
SELECT prompt_key FROM orchestrator_prompt_launches
WHERE session_id = ? AND controller_generation = ?;

-- name: CarryOrchestratorPromptLaunch :exec
UPDATE orchestrator_prompt_launches SET controller_generation = sqlc.arg(new_generation)
WHERE session_id = sqlc.arg(session_id) AND controller_generation = sqlc.arg(old_generation);
