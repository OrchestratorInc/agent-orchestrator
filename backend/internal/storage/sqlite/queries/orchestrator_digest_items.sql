-- name: CreateOrchestratorDigestItem :execrows
INSERT INTO orchestrator_digest_items (id, project_id, wake_key, report_id, follow_up_id, text, detail, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT DO NOTHING;

-- name: ListPendingOrchestratorDigestItems :many
SELECT * FROM orchestrator_digest_items
WHERE delivered_at IS NULL
ORDER BY project_id, created_at, id;

-- name: MarkOrchestratorDigestItemsDelivered :execrows
UPDATE orchestrator_digest_items
SET delivered_at = sqlc.arg(delivered_at), delivered_in = sqlc.arg(delivered_in)
WHERE delivered_at IS NULL AND id IN (sqlc.slice(ids));

-- name: DeleteDeliveredOrchestratorDigestItems :execrows
DELETE FROM orchestrator_digest_items
WHERE id IN (
    SELECT d.id FROM orchestrator_digest_items d
    WHERE d.project_id = sqlc.arg(project_id) AND d.delivered_at IS NOT NULL AND d.delivered_at < sqlc.arg(cutoff)
    ORDER BY d.delivered_at, d.id
    LIMIT sqlc.arg(row_limit)
);
