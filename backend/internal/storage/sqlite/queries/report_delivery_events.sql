-- name: InsertReportDeliveryEvent :exec
INSERT INTO report_delivery_events (
    report_id, session_id, project_id, from_state, to_state, cause, reason, occurred_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListReportDeliveryEvents :many
SELECT id, report_id, session_id, project_id, from_state, to_state, cause, reason, occurred_at
FROM report_delivery_events
WHERE (sqlc.arg(report_id) = '' OR report_id = sqlc.arg(report_id))
  AND (sqlc.arg(session_id) = '' OR session_id = sqlc.arg(session_id))
  AND (sqlc.arg(project_id) = '' OR project_id = sqlc.arg(project_id))
ORDER BY id DESC
LIMIT sqlc.arg(row_limit);
