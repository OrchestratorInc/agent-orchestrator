-- +goose Up
-- The session list's PR facts (ListPRFactsBySessions) only test flag columns
-- on pr_comment and pr_reviews, but no index held them, so every list read
-- pulled whole rows, comment and review bodies included, off disk. On a large
-- database that was the slowest step of the first list after launch. These
-- covering indexes answer those checks from the index alone.
CREATE INDEX idx_pr_comment_open ON pr_comment (pr_url, resolved, is_bot, review_id);
CREATE INDEX idx_pr_reviews_cover ON pr_reviews (pr_url, state, is_bot, author, submitted_at, review_id, target_sha);

-- +goose Down
DROP INDEX IF EXISTS idx_pr_reviews_cover;
DROP INDEX IF EXISTS idx_pr_comment_open;
