-- +goose Up
-- The effort the reviewer was launched with, and the focus one pass was asked for.
ALTER TABLE review_run ADD COLUMN reviewer_effort TEXT NOT NULL DEFAULT '';
ALTER TABLE review_run ADD COLUMN instructions TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE review_run DROP COLUMN instructions;
ALTER TABLE review_run DROP COLUMN reviewer_effort;
