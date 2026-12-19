-- name: InsertObjective :exec
INSERT INTO objectives (id, project_id, title, current_version, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?);

-- name: UpdateObjectiveCurrentVersion :exec
UPDATE objectives
SET title = ?, current_version = ?, updated_at = ?
WHERE id = ?;

-- name: GetObjective :one
SELECT id, project_id, title, current_version, created_at, updated_at
FROM objectives
WHERE id = ?;

-- name: InsertObjectiveVersion :exec
INSERT INTO objective_versions (objective_id, version, title, criteria_json, restrictions, rationale, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?);

-- name: GetObjectiveVersion :one
SELECT objective_id, version, title, criteria_json, restrictions, rationale, created_at
FROM objective_versions
WHERE objective_id = ? AND version = ?;

-- name: ListObjectiveVersions :many
SELECT objective_id, version, title, criteria_json, restrictions, rationale, created_at
FROM objective_versions
WHERE objective_id = ?
ORDER BY version ASC;

-- name: UpsertSessionObjective :exec
INSERT INTO session_objectives (session_id, objective_id, acceptance_version, owned_criteria_json, criteria_states_json, updated_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
    objective_id = excluded.objective_id,
    acceptance_version = excluded.acceptance_version,
    owned_criteria_json = excluded.owned_criteria_json,
    criteria_states_json = excluded.criteria_states_json,
    updated_at = excluded.updated_at;

-- name: GetSessionObjective :one
SELECT session_id, objective_id, acceptance_version, owned_criteria_json, criteria_states_json, updated_at
FROM session_objectives
WHERE session_id = ?;

-- name: ListSessionObjectivesByObjective :many
SELECT session_id, objective_id, acceptance_version, owned_criteria_json, criteria_states_json, updated_at
FROM session_objectives
WHERE objective_id = ?;
