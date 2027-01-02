-- +goose Up
DROP TRIGGER IF EXISTS sessions_cdc_update;
DROP TRIGGER IF EXISTS review_cdc_insert;
DROP TRIGGER IF EXISTS review_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER sessions_cdc_update
AFTER UPDATE ON sessions
WHEN OLD.activity_state <> NEW.activity_state
    OR OLD.is_terminated <> NEW.is_terminated
    OR (OLD.first_signal_at IS NULL AND NEW.first_signal_at IS NOT NULL)
    OR OLD.preview_url <> NEW.preview_url
    OR OLD.preview_revision <> NEW.preview_revision
    OR OLD.display_name <> NEW.display_name
    OR OLD.terminate_on_pr_merge <> NEW.terminate_on_pr_merge
    OR OLD.is_pinned <> NEW.is_pinned
    OR OLD.pinned_at <> NEW.pinned_at
    OR (OLD.pinned_at IS NULL AND NEW.pinned_at IS NOT NULL)
    OR (OLD.pinned_at IS NOT NULL AND NEW.pinned_at IS NULL)
    OR OLD.session_mode <> NEW.session_mode
    OR OLD.auto_inject_review <> NEW.auto_inject_review
    OR OLD.auto_review_enabled <> NEW.auto_review_enabled
    OR OLD.harness <> NEW.harness
    OR OLD.runtime_launch_id <> NEW.runtime_launch_id
    OR OLD.agent_session_id <> NEW.agent_session_id
    OR OLD.native_transcript_path <> NEW.native_transcript_path
    OR OLD.auto_inject_ci <> NEW.auto_inject_ci
    OR OLD.latest_user_prompt_at IS NOT NEW.latest_user_prompt_at
    OR OLD.latest_interaction_at IS NOT NEW.latest_interaction_at
    OR OLD.provision_state <> NEW.provision_state
    OR OLD.provision_steps <> NEW.provision_steps
    OR OLD.branch_state <> NEW.branch_state
    OR OLD.branch <> NEW.branch
    OR OLD.branch_naming <> NEW.branch_naming
    OR OLD.role_agent <> NEW.role_agent
    OR OLD.owner_name <> NEW.owner_name
    OR OLD.reviewer_harness <> NEW.reviewer_harness
    OR OLD.reviewer_agent_config <> NEW.reviewer_agent_config
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NEW.id, 'session_updated',
        json_object(
            'id', NEW.id,
            'activity', NEW.activity_state,
            'isTerminated', json(CASE WHEN NEW.is_terminated THEN 'true' ELSE 'false' END),
            'terminateOnPrMerge', json(CASE WHEN NEW.terminate_on_pr_merge THEN 'true' ELSE 'false' END),
            'previewUrl', NEW.preview_url,
            'previewRevision', NEW.preview_revision,
            'isPinned', json(CASE WHEN NEW.is_pinned THEN 'true' ELSE 'false' END),
            'mode', NEW.session_mode,
            'autoInjectReview', json(CASE WHEN NEW.auto_inject_review THEN 'true' ELSE 'false' END),
            'autoInjectCI', json(CASE WHEN NEW.auto_inject_ci THEN 'true' ELSE 'false' END),
            'autoReviewEnabled', json(CASE WHEN NEW.auto_review_enabled THEN 'true' ELSE 'false' END),
            'provisionState', NEW.provision_state,
            'reviewerHarness', NEW.reviewer_harness,
            'reviewerConfigChanged', json(CASE
                WHEN OLD.reviewer_harness <> NEW.reviewer_harness
                    OR OLD.reviewer_agent_config <> NEW.reviewer_agent_config
                    OR OLD.auto_review_enabled <> NEW.auto_review_enabled
                THEN 'true' ELSE 'false' END)
        ),
        CASE
            WHEN OLD.updated_at IS NEW.updated_at
                OR (
                    strftime('%Y-%m-%d %H:%M:%f', replace(OLD.updated_at, ' +0000 UTC', 'Z')) IS NOT NULL
                    AND strftime('%Y-%m-%d %H:%M:%f', replace(OLD.updated_at, ' +0000 UTC', 'Z')) =
                        strftime('%Y-%m-%d %H:%M:%f', replace(NEW.updated_at, ' +0000 UTC', 'Z'))
                )
            THEN CURRENT_TIMESTAMP
            ELSE NEW.updated_at
        END);
END;

CREATE TRIGGER review_cdc_insert
AFTER INSERT ON review
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, NEW.session_id, 'session_updated',
        json_object(
            'id', NEW.session_id,
            'sessionId', NEW.session_id,
            'reviewId', NEW.id,
            'reviewSurface', json('true'),
            'harness', NEW.harness,
            'reviewerHandleId', NEW.reviewer_handle_id,
            'reviewerActivityState', NEW.reviewer_activity_state,
            'interfaceMode', NEW.interface_mode,
            'isArchived', json(CASE WHEN NEW.is_archived THEN 'true' ELSE 'false' END)
        ),
        CURRENT_TIMESTAMP
    FROM sessions s WHERE s.id = NEW.session_id;
END;

CREATE TRIGGER review_cdc_update
AFTER UPDATE OF harness, reviewer_handle_id, reviewer_activity_state, interface_mode, controller_error, is_archived ON review
WHEN OLD.harness <> NEW.harness
    OR OLD.reviewer_handle_id <> NEW.reviewer_handle_id
    OR OLD.reviewer_activity_state <> NEW.reviewer_activity_state
    OR OLD.interface_mode <> NEW.interface_mode
    OR OLD.controller_error <> NEW.controller_error
    OR OLD.is_archived <> NEW.is_archived
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, NEW.session_id, 'session_updated',
        json_object(
            'id', NEW.session_id,
            'sessionId', NEW.session_id,
            'reviewId', NEW.id,
            'reviewSurface', json('true'),
            'harness', NEW.harness,
            'reviewerHandleId', NEW.reviewer_handle_id,
            'reviewerActivityState', NEW.reviewer_activity_state,
            'interfaceMode', NEW.interface_mode,
            'isArchived', json(CASE WHEN NEW.is_archived THEN 'true' ELSE 'false' END)
        ),
        CURRENT_TIMESTAMP
    FROM sessions s WHERE s.id = NEW.session_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS review_cdc_update;
DROP TRIGGER IF EXISTS review_cdc_insert;
DROP TRIGGER IF EXISTS sessions_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER sessions_cdc_update
AFTER UPDATE ON sessions
WHEN OLD.activity_state <> NEW.activity_state
    OR OLD.is_terminated <> NEW.is_terminated
    OR (OLD.first_signal_at IS NULL AND NEW.first_signal_at IS NOT NULL)
    OR OLD.preview_url <> NEW.preview_url
    OR OLD.preview_revision <> NEW.preview_revision
    OR OLD.display_name <> NEW.display_name
    OR OLD.terminate_on_pr_merge <> NEW.terminate_on_pr_merge
    OR OLD.is_pinned <> NEW.is_pinned
    OR OLD.pinned_at <> NEW.pinned_at
    OR (OLD.pinned_at IS NULL AND NEW.pinned_at IS NOT NULL)
    OR (OLD.pinned_at IS NOT NULL AND NEW.pinned_at IS NULL)
    OR OLD.session_mode <> NEW.session_mode
    OR OLD.auto_inject_review <> NEW.auto_inject_review
    OR OLD.auto_review_enabled <> NEW.auto_review_enabled
    OR OLD.harness <> NEW.harness
    OR OLD.runtime_launch_id <> NEW.runtime_launch_id
    OR OLD.agent_session_id <> NEW.agent_session_id
    OR OLD.native_transcript_path <> NEW.native_transcript_path
    OR OLD.auto_inject_ci <> NEW.auto_inject_ci
    OR OLD.latest_user_prompt_at IS NOT NEW.latest_user_prompt_at
    OR OLD.latest_interaction_at IS NOT NEW.latest_interaction_at
    OR OLD.provision_state <> NEW.provision_state
    OR OLD.provision_steps <> NEW.provision_steps
    OR OLD.branch_state <> NEW.branch_state
    OR OLD.branch <> NEW.branch
    OR OLD.branch_naming <> NEW.branch_naming
    OR OLD.role_agent <> NEW.role_agent
    OR OLD.owner_name <> NEW.owner_name
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NEW.id, 'session_updated',
        json_object(
            'id', NEW.id,
            'activity', NEW.activity_state,
            'isTerminated', json(CASE WHEN NEW.is_terminated THEN 'true' ELSE 'false' END),
            'terminateOnPrMerge', json(CASE WHEN NEW.terminate_on_pr_merge THEN 'true' ELSE 'false' END),
            'previewUrl', NEW.preview_url,
            'previewRevision', NEW.preview_revision,
            'isPinned', json(CASE WHEN NEW.is_pinned THEN 'true' ELSE 'false' END),
            'mode', NEW.session_mode,
            'autoInjectReview', json(CASE WHEN NEW.auto_inject_review THEN 'true' ELSE 'false' END),
            'autoInjectCI', json(CASE WHEN NEW.auto_inject_ci THEN 'true' ELSE 'false' END),
            'autoReviewEnabled', json(CASE WHEN NEW.auto_review_enabled THEN 'true' ELSE 'false' END),
            'provisionState', NEW.provision_state
        ),
        CASE
            WHEN OLD.updated_at IS NEW.updated_at
                OR (
                    strftime('%Y-%m-%d %H:%M:%f', replace(OLD.updated_at, ' +0000 UTC', 'Z')) IS NOT NULL
                    AND strftime('%Y-%m-%d %H:%M:%f', replace(OLD.updated_at, ' +0000 UTC', 'Z')) =
                        strftime('%Y-%m-%d %H:%M:%f', replace(NEW.updated_at, ' +0000 UTC', 'Z'))
                )
            THEN CURRENT_TIMESTAMP
            ELSE NEW.updated_at
        END);
END;
-- +goose StatementEnd
