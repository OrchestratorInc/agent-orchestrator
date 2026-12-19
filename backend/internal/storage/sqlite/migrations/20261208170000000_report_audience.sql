-- +goose Up
-- Who a question or stuck report asks: 'user', or 'orchestrator' with the
-- orchestrator session asked in audience_session_id. '' on other reports and
-- on older ones, which asked the user. escalated_at is when the orchestrator
-- handed the question on to the user.
ALTER TABLE reports ADD COLUMN audience TEXT NOT NULL DEFAULT '' CHECK (audience IN ('', 'user', 'orchestrator'));
ALTER TABLE reports ADD COLUMN audience_session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE reports ADD COLUMN escalated_at TIMESTAMP;

-- +goose Down
ALTER TABLE reports DROP COLUMN escalated_at;
ALTER TABLE reports DROP COLUMN audience_session_id;
ALTER TABLE reports DROP COLUMN audience;
