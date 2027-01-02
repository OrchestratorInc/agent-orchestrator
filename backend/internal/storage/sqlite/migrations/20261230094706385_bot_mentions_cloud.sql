-- +goose Up
ALTER TABLE bot_mentions ADD COLUMN cloud_org_id TEXT NOT NULL DEFAULT '';
ALTER TABLE bot_mentions ADD COLUMN cloud_sequence INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE bot_mentions DROP COLUMN cloud_sequence;
ALTER TABLE bot_mentions DROP COLUMN cloud_org_id;
