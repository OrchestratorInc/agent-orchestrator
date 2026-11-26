-- +goose Up
-- Which file a review thread's line counts in: 'LEFT' is the old one (a comment
-- on a deleted line). Rows from before this column read as '' (the new file)
-- until the observer next writes them.
ALTER TABLE pr_review_threads ADD COLUMN side TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE pr_review_threads DROP COLUMN side;
