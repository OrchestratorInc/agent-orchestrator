-- +goose Up
-- A closed row stays until its provider process and copied conversation are gone.
CREATE TABLE side_chats (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    closed BOOLEAN NOT NULL DEFAULT FALSE,
    body BLOB NOT NULL
);
CREATE INDEX side_chats_session ON side_chats(session_id);

CREATE TABLE side_chat_items (
    side_id TEXT NOT NULL REFERENCES side_chats(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('turn', 'message', 'activity', 'draft')),
    id TEXT NOT NULL,
    position INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT '',
    body BLOB NOT NULL,
    PRIMARY KEY (side_id, kind, id)
);
CREATE INDEX side_chat_items_work ON side_chat_items(side_id) WHERE state IN ('queued', 'running');

-- +goose Down
DROP TABLE side_chat_items;
DROP TABLE side_chats;
