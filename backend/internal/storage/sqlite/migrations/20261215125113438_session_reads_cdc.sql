-- +goose Up
-- A reply or a read changes what every client shows for the session (the
-- phone's unread mark), so it publishes the session's usual update, with the
-- same payload the sessions trigger sends.
-- +goose StatementBegin
CREATE TRIGGER session_reads_cdc_insert
AFTER INSERT ON session_reads
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, s.id, 'session_updated',
        json_object(
            'id', s.id,
            'activity', s.activity_state,
            'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END),
            'terminateOnPrMerge', json(CASE WHEN s.terminate_on_pr_merge THEN 'true' ELSE 'false' END),
            'previewUrl', s.preview_url,
            'previewRevision', s.preview_revision,
            'isPinned', json(CASE WHEN s.is_pinned THEN 'true' ELSE 'false' END),
            'mode', s.session_mode,
            'autoInjectReview', json(CASE WHEN s.auto_inject_review THEN 'true' ELSE 'false' END),
            'autoInjectCI', json(CASE WHEN s.auto_inject_ci THEN 'true' ELSE 'false' END),
            'autoReviewEnabled', json(CASE WHEN s.auto_review_enabled THEN 'true' ELSE 'false' END),
            'provisionState', s.provision_state
        ),
        CURRENT_TIMESTAMP
    FROM sessions s WHERE s.id = NEW.session_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER session_reads_cdc_update
AFTER UPDATE ON session_reads
WHEN OLD.reply_at IS NOT NEW.reply_at OR OLD.read_at IS NOT NEW.read_at
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, s.id, 'session_updated',
        json_object(
            'id', s.id,
            'activity', s.activity_state,
            'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END),
            'terminateOnPrMerge', json(CASE WHEN s.terminate_on_pr_merge THEN 'true' ELSE 'false' END),
            'previewUrl', s.preview_url,
            'previewRevision', s.preview_revision,
            'isPinned', json(CASE WHEN s.is_pinned THEN 'true' ELSE 'false' END),
            'mode', s.session_mode,
            'autoInjectReview', json(CASE WHEN s.auto_inject_review THEN 'true' ELSE 'false' END),
            'autoInjectCI', json(CASE WHEN s.auto_inject_ci THEN 'true' ELSE 'false' END),
            'autoReviewEnabled', json(CASE WHEN s.auto_review_enabled THEN 'true' ELSE 'false' END),
            'provisionState', s.provision_state
        ),
        CURRENT_TIMESTAMP
    FROM sessions s WHERE s.id = NEW.session_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS session_reads_cdc_update;
DROP TRIGGER IF EXISTS session_reads_cdc_insert;
