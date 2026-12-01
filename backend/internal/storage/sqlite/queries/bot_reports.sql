-- Reports from a bot's workers, delivered to the bot's home session.

-- name: InsertBotReport :exec
INSERT INTO bot_reports (
    id, bot_id, session_id, state, note, message, outputs, created_at, available_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListDueBotReports :many
SELECT * FROM bot_reports
WHERE delivered_at IS NULL AND available_at <= ?
ORDER BY bot_id, created_at, id;

-- name: MarkBotReportDelivered :execrows
UPDATE bot_reports SET delivered_at = ?, last_error = '' WHERE id = ? AND delivered_at IS NULL;

-- name: DeferBotReport :execrows
UPDATE bot_reports
SET available_at = ?, attempts = attempts + 1, last_error = ?
WHERE id = ? AND delivered_at IS NULL;

-- name: ListBotReportsBySession :many
SELECT * FROM bot_reports WHERE session_id = ? ORDER BY created_at, id;
