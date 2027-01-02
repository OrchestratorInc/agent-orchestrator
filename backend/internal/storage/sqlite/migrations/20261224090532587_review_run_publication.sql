-- +goose Up
-- The daemon publishes a submitted review to the provider itself; these record
-- the inline findings it posts and how that publication went.
ALTER TABLE review_run ADD COLUMN findings TEXT NOT NULL DEFAULT '[]';
ALTER TABLE review_run ADD COLUMN publish_state TEXT NOT NULL DEFAULT '';
ALTER TABLE review_run ADD COLUMN publish_error TEXT NOT NULL DEFAULT '';
UPDATE review_run SET publish_state = 'published' WHERE github_review_id <> '';

-- +goose Down
ALTER TABLE review_run DROP COLUMN publish_error;
ALTER TABLE review_run DROP COLUMN publish_state;
ALTER TABLE review_run DROP COLUMN findings;
