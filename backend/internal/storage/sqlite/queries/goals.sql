-- name: InsertGoal :exec
INSERT INTO goals (
    id, project_id, title, objective, acceptance_criteria, state, require_approval,
    pause_on_failure, max_parallel, planner_session_id, plan_summary, plan_revision, plan_request, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetGoal :one
SELECT * FROM goals WHERE id = ?;

-- name: ListGoals :many
SELECT * FROM goals
WHERE (sqlc.arg(project_id) = '' OR project_id = sqlc.arg(project_id))
ORDER BY created_at DESC, id DESC;

-- name: ListGoalsByState :many
SELECT * FROM goals WHERE state = ? ORDER BY created_at, id;

-- name: UpdateGoal :execrows
UPDATE goals
SET title = ?, objective = ?, acceptance_criteria = ?, state = ?, require_approval = ?,
    pause_on_failure = ?, max_parallel = ?, planner_session_id = ?, plan_summary = ?,
    plan_revision = ?, plan_request = ?, updated_at = ?
WHERE id = ?;

-- name: DeleteGoal :execrows
DELETE FROM goals WHERE id = ?;

-- name: InsertGoalStep :exec
INSERT INTO goal_steps (
    id, goal_id, step_key, position, title, detail, acceptance_criteria, depends_on,
    session_id, resolution, resolution_note, attempt, replan_requested_attempt, failure_seen_attempt, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListGoalSteps :many
SELECT * FROM goal_steps WHERE goal_id = ? ORDER BY position, id;

-- name: UpdateGoalStep :execrows
UPDATE goal_steps
SET step_key = ?, position = ?, title = ?, detail = ?, acceptance_criteria = ?, depends_on = ?,
    session_id = ?, resolution = ?, resolution_note = ?, attempt = ?, replan_requested_attempt = ?,
    failure_seen_attempt = ?, updated_at = ?
WHERE id = ? AND goal_id = ?;

-- name: DeleteGoalStep :execrows
DELETE FROM goal_steps WHERE id = ? AND goal_id = ?;
