-- +goose Up
DROP TRIGGER IF EXISTS pr_comment_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER pr_comment_cdc_update
AFTER UPDATE ON pr_comment
WHEN OLD.body IS NOT NEW.body
    OR OLD.author IS NOT NEW.author
    OR OLD.url IS NOT NEW.url
    OR OLD.is_bot IS NOT NEW.is_bot
    OR OLD.thread_id IS NOT NEW.thread_id
    OR OLD.review_id IS NOT NEW.review_id
    OR OLD.file IS NOT NEW.file
    OR OLD.line IS NOT NEW.line
    OR OLD.resolved IS NOT NEW.resolved
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, p.session_id, 'pr_updated',
        json_object('url', p.url, 'session', p.session_id, 'state', p.pr_state,
                    'ci', p.ci_state, 'review', p.review_decision, 'mergeability', p.mergeability,
                    'autoInjectCI', json(CASE WHEN p.auto_inject_ci THEN 'true' ELSE 'false' END)),
        datetime('now')
    FROM pr p JOIN sessions s ON s.id = p.session_id
    WHERE p.url = NEW.pr_url;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS pr_comment_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER pr_comment_cdc_update
AFTER UPDATE ON pr_comment
WHEN OLD.body IS NOT NEW.body
    OR OLD.author IS NOT NEW.author
    OR OLD.url IS NOT NEW.url
    OR OLD.is_bot IS NOT NEW.is_bot
    OR OLD.thread_id IS NOT NEW.thread_id
    OR OLD.review_id IS NOT NEW.review_id
    OR OLD.resolved IS NOT NEW.resolved
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, p.session_id, 'pr_updated',
        json_object('url', p.url, 'session', p.session_id, 'state', p.pr_state,
                    'ci', p.ci_state, 'review', p.review_decision, 'mergeability', p.mergeability,
                    'autoInjectCI', json(CASE WHEN p.auto_inject_ci THEN 'true' ELSE 'false' END)),
        datetime('now')
    FROM pr p JOIN sessions s ON s.id = p.session_id
    WHERE p.url = NEW.pr_url;
END;
-- +goose StatementEnd
