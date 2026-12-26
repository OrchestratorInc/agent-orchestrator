-- +goose Up
CREATE TABLE bot_mentions (
    origin_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    origin_project_id TEXT NOT NULL,
    client_message_id TEXT NOT NULL,
    origin_name       TEXT NOT NULL,
    target_project_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    target_name       TEXT NOT NULL,
    state             TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'replied', 'failed')),
    needs_input_told  INTEGER NOT NULL DEFAULT 0,
    reply             TEXT NOT NULL DEFAULT '',
    reply_shared      INTEGER NOT NULL DEFAULT 0,
    created_at        TIMESTAMP NOT NULL,
    PRIMARY KEY (origin_session_id, client_message_id, target_project_id)
);

CREATE INDEX idx_bot_mentions_state ON bot_mentions(state, created_at);

-- +goose Down
DROP TABLE bot_mentions;
