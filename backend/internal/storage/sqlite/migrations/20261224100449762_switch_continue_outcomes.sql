-- +goose Up
CREATE TABLE switch_continue_outcomes (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    result_json TEXT NOT NULL,
    PRIMARY KEY (conversation_id, idempotency_key)
) WITHOUT ROWID;

-- +goose Down
DROP TABLE switch_continue_outcomes;
