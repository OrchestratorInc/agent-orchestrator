-- +goose Up
-- A cancelled move's request can still arrive late; its id is refused.
CREATE TABLE cancelled_moves (
    move_id      TEXT PRIMARY KEY,
    cancelled_at TIMESTAMP NOT NULL
);

-- The folders moves clone into. One is left only when the daemon stopped
-- during the clone; the next start removes it.
CREATE TABLE move_clone_folders (
    path       TEXT PRIMARY KEY,
    created_at TIMESTAMP NOT NULL
);

-- +goose Down
DROP TABLE move_clone_folders;
DROP TABLE cancelled_moves;
