-- +goose Up
-- Merge conflicts get their own switch. Until now they followed the CI switch,
-- so every session and PR starts with the value its CI switch has.
ALTER TABLE sessions ADD COLUMN auto_inject_conflicts BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE pr ADD COLUMN auto_inject_conflicts BOOLEAN NOT NULL DEFAULT TRUE;
UPDATE sessions SET auto_inject_conflicts = auto_inject_ci WHERE auto_inject_ci = FALSE;
UPDATE pr SET auto_inject_conflicts = auto_inject_ci WHERE auto_inject_ci = FALSE;

DROP TRIGGER IF EXISTS sessions_cdc_update;
DROP TRIGGER IF EXISTS pr_cdc_update;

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
    OR OLD.auto_inject_conflicts <> NEW.auto_inject_conflicts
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
            'autoInjectConflicts', json(CASE WHEN NEW.auto_inject_conflicts THEN 'true' ELSE 'false' END),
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
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER pr_cdc_update
AFTER UPDATE ON pr
WHEN OLD.pr_state <> NEW.pr_state
    OR OLD.ci_state <> NEW.ci_state
    OR OLD.review_decision <> NEW.review_decision
    OR OLD.mergeability <> NEW.mergeability
    OR OLD.auto_inject_ci <> NEW.auto_inject_ci
    OR OLD.auto_inject_conflicts <> NEW.auto_inject_conflicts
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

-- +goose Down
DROP TRIGGER IF EXISTS pr_cdc_update;
DROP TRIGGER IF EXISTS sessions_cdc_update;
ALTER TABLE pr DROP COLUMN auto_inject_conflicts;
ALTER TABLE sessions DROP COLUMN auto_inject_conflicts;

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
-- +goose StatementEnd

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
