-- +goose Up
-- A report sent to an orchestrator whose chat had no running agent failed for
-- good on its first attempt ("no live chat controller for session"):
-- ai-stack lost 65 that way. AO now wakes such an orchestrator and keeps its
-- reports pending, so these go back to pending, regrouped into one batch.
UPDATE reports
SET delivery_state = 'pending', delivery_batch_id = '', delivery_attempts = 0,
    unacknowledged_attempts = 0, last_error = ''
WHERE delivery_state = 'failed' AND last_error LIKE '%no live chat controller%';

-- +goose Down
SELECT 1;
