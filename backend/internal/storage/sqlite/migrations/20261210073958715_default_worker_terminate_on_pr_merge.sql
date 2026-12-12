-- +goose Up

-- Worker sessions now archive automatically once all their pull requests merge.
-- Enable auto-archive on existing live workers that have not already completed
-- their PR set, keep orchestrator/bot sessions off, and clear legacy false
-- values written to projects.config by the removed onboarding toggle.
UPDATE sessions
SET terminate_on_pr_merge = 1
WHERE kind = 'worker'
  AND is_terminated = 0
  AND terminate_on_pr_merge = 0
  AND (
    NOT EXISTS (
      SELECT 1 FROM pr
      WHERE pr.session_id = sessions.id
        AND (pr.pr_state = 'merged' OR pr.is_merged != 0)
    )
    OR EXISTS (
      SELECT 1 FROM pr
      WHERE pr.session_id = sessions.id
        AND pr.pr_state NOT IN ('merged', 'closed')
        AND pr.is_merged = 0
        AND pr.is_closed = 0
    )
  );

UPDATE sessions
SET terminate_on_pr_merge = 0
WHERE kind IN ('orchestrator', 'bot')
  AND terminate_on_pr_merge != 0;

UPDATE projects
SET config = json_remove(config, '$.terminateOnPrMerge')
WHERE config IS NOT NULL
  AND json_valid(config)
  AND json_extract(config, '$.terminateOnPrMerge') = 0;

-- Archive on merge (Settings, General): off keeps every session open after its
-- pull requests merge, as before. On by default.
ALTER TABLE app_settings ADD COLUMN archive_on_merge INTEGER NOT NULL DEFAULT 1
    CHECK (archive_on_merge IN (0, 1));

-- +goose Down
-- The session and project updates above cannot be told apart from the old
-- default, so only the setting is undone.
ALTER TABLE app_settings DROP COLUMN archive_on_merge;
