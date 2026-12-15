-- +goose Up
-- Which file a review thread's line counts in: 'LEFT' is the old one (a comment
-- on a deleted line). Rows from before this column read as '' (the new file),
-- so every PR with threads is marked unobserved and the observer rewrites them
-- with their side on its next poll, approved PRs with no new activity included.
ALTER TABLE pr_review_threads ADD COLUMN side TEXT NOT NULL DEFAULT '';
UPDATE pr SET review_observed_at = NULL WHERE url IN (SELECT DISTINCT pr_url FROM pr_review_threads);

-- +goose Down
ALTER TABLE pr_review_threads DROP COLUMN side;
