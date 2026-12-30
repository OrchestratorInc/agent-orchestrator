-- +goose Up
-- The board refreshes a session's PR summary only for events that name the
-- session, so every stored change the summary shows has to emit one. pr_updated
-- already fires for the PR's state, CI, review decision, mergeability and queue;
-- this adds the rest of the row the summary reads and the details, reviews and
-- comments stored beside it. Each trigger compares only what the summary shows,
-- never observation times, so a poll that rewrites the same values emits nothing.
-- Comment rows carry their thread's path, line and resolution, so thread rows
-- need nothing new. A comment's resolution is compared too: resolving a thread
-- that has no thread row changes only its comments.
DROP TRIGGER IF EXISTS pr_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER pr_cdc_update
AFTER UPDATE ON pr
WHEN OLD.pr_state <> NEW.pr_state
    OR OLD.ci_state <> NEW.ci_state
    OR OLD.review_decision <> NEW.review_decision
    OR OLD.mergeability <> NEW.mergeability
    OR OLD.auto_inject_ci <> NEW.auto_inject_ci
    OR OLD.merge_queue_required <> NEW.merge_queue_required
    OR OLD.merge_queue_entry <> NEW.merge_queue_entry
    OR OLD.title IS NOT NEW.title
    OR OLD.head_sha IS NOT NEW.head_sha
    OR OLD.additions IS NOT NEW.additions
    OR OLD.deletions IS NOT NEW.deletions
    OR OLD.changed_files IS NOT NEW.changed_files
    OR OLD.author IS NOT NEW.author
    OR OLD.author_avatar_url IS NOT NEW.author_avatar_url
    OR OLD.html_url IS NOT NEW.html_url
    OR OLD.repo IS NOT NEW.repo
    OR OLD.source_branch IS NOT NEW.source_branch
    OR OLD.target_branch IS NOT NEW.target_branch
    OR OLD.review_partial IS NOT NEW.review_partial
    OR (OLD.review_observed_at IS NULL) <> (NEW.review_observed_at IS NULL)
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES ((SELECT project_id FROM sessions WHERE id = NEW.session_id), NEW.session_id, 'pr_updated',
        json_object('url', NEW.url, 'session', NEW.session_id, 'state', NEW.pr_state,
                    'ci', NEW.ci_state, 'review', NEW.review_decision, 'mergeability', NEW.mergeability,
                    'autoInjectCI', json(CASE WHEN NEW.auto_inject_ci THEN 'true' ELSE 'false' END)),
        NEW.updated_at);
END;
-- +goose StatementEnd

-- The child-table triggers select the PR and its session, so a row whose PR or
-- session is gone (as during a session delete's cascade) emits nothing.
-- +goose StatementBegin
CREATE TRIGGER pr_details_cdc_insert
AFTER INSERT ON pr_details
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

-- +goose StatementBegin
CREATE TRIGGER pr_details_cdc_update
AFTER UPDATE ON pr_details
WHEN OLD.description IS NOT NEW.description
    OR OLD.description_truncated IS NOT NEW.description_truncated
    OR OLD.labels IS NOT NEW.labels
    OR OLD.requested_reviewers IS NOT NEW.requested_reviewers
    OR OLD.commits IS NOT NEW.commits
    OR OLD.commit_count IS NOT NEW.commit_count
    OR OLD.conversation IS NOT NEW.conversation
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

-- +goose StatementBegin
CREATE TRIGGER pr_reviews_cdc_insert
AFTER INSERT ON pr_reviews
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

-- +goose StatementBegin
CREATE TRIGGER pr_reviews_cdc_update
AFTER UPDATE ON pr_reviews
WHEN OLD.state IS NOT NEW.state
    OR OLD.body IS NOT NEW.body
    OR OLD.author IS NOT NEW.author
    OR OLD.url IS NOT NEW.url
    OR OLD.is_bot IS NOT NEW.is_bot
    OR OLD.target_sha IS NOT NEW.target_sha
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

-- +goose StatementBegin
CREATE TRIGGER pr_reviews_cdc_delete
AFTER DELETE ON pr_reviews
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, p.session_id, 'pr_updated',
        json_object('url', p.url, 'session', p.session_id, 'state', p.pr_state,
                    'ci', p.ci_state, 'review', p.review_decision, 'mergeability', p.mergeability,
                    'autoInjectCI', json(CASE WHEN p.auto_inject_ci THEN 'true' ELSE 'false' END)),
        datetime('now')
    FROM pr p JOIN sessions s ON s.id = p.session_id
    WHERE p.url = OLD.pr_url;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER pr_comment_cdc_insert
AFTER INSERT ON pr_comment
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

-- +goose StatementBegin
CREATE TRIGGER pr_comment_cdc_delete
AFTER DELETE ON pr_comment
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, p.session_id, 'pr_updated',
        json_object('url', p.url, 'session', p.session_id, 'state', p.pr_state,
                    'ci', p.ci_state, 'review', p.review_decision, 'mergeability', p.mergeability,
                    'autoInjectCI', json(CASE WHEN p.auto_inject_ci THEN 'true' ELSE 'false' END)),
        datetime('now')
    FROM pr p JOIN sessions s ON s.id = p.session_id
    WHERE p.url = OLD.pr_url;
END;
-- +goose StatementEnd

-- A PR reported with `ao report --pr-created` joins the session's PR listing
-- without a pr row. Its event was {"id": session}, the same shape as usage
-- bookkeeping, so the reported URL now travels with it.
DROP TRIGGER IF EXISTS report_outputs_pr_created_cdc;

-- +goose StatementBegin
CREATE TRIGGER report_outputs_pr_created_cdc
AFTER INSERT ON report_outputs
WHEN NEW.kind = 'pr_created'
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT r.project_id, r.session_id, 'session_updated', json_object('id', r.session_id, 'reportedPR', NEW.reference), r.created_at
    FROM reports r WHERE r.id = NEW.report_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS report_outputs_pr_created_cdc;

-- +goose StatementBegin
CREATE TRIGGER report_outputs_pr_created_cdc
AFTER INSERT ON report_outputs
WHEN NEW.kind = 'pr_created'
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT r.project_id, r.session_id, 'session_updated', json_object('id', r.session_id), r.created_at
    FROM reports r WHERE r.id = NEW.report_id;
END;
-- +goose StatementEnd

DROP TRIGGER IF EXISTS pr_comment_cdc_delete;
DROP TRIGGER IF EXISTS pr_comment_cdc_update;
DROP TRIGGER IF EXISTS pr_comment_cdc_insert;
DROP TRIGGER IF EXISTS pr_reviews_cdc_delete;
DROP TRIGGER IF EXISTS pr_reviews_cdc_update;
DROP TRIGGER IF EXISTS pr_reviews_cdc_insert;
DROP TRIGGER IF EXISTS pr_details_cdc_update;
DROP TRIGGER IF EXISTS pr_details_cdc_insert;
DROP TRIGGER IF EXISTS pr_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER pr_cdc_update
AFTER UPDATE ON pr
WHEN OLD.pr_state <> NEW.pr_state
    OR OLD.ci_state <> NEW.ci_state
    OR OLD.review_decision <> NEW.review_decision
    OR OLD.mergeability <> NEW.mergeability
    OR OLD.auto_inject_ci <> NEW.auto_inject_ci
    OR OLD.merge_queue_required <> NEW.merge_queue_required
    OR OLD.merge_queue_entry <> NEW.merge_queue_entry
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES ((SELECT project_id FROM sessions WHERE id = NEW.session_id), NEW.session_id, 'pr_updated',
        json_object('url', NEW.url, 'session', NEW.session_id, 'state', NEW.pr_state,
                    'ci', NEW.ci_state, 'review', NEW.review_decision, 'mergeability', NEW.mergeability,
                    'autoInjectCI', json(CASE WHEN NEW.auto_inject_ci THEN 'true' ELSE 'false' END)),
        NEW.updated_at);
END;
-- +goose StatementEnd
