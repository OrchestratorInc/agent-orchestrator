-- +goose Up

-- Worker sessions now archive automatically once all their pull requests merge.
-- Enable auto-archive on existing live workers that have not already completed
-- their PR set and keep orchestrator/bot sessions off. A project's own
-- terminateOnPrMerge is kept: it may have been set on purpose.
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

-- Archive on merge (Settings, General): off keeps every session open after its
-- pull requests merge, as before. On by default.
ALTER TABLE app_settings ADD COLUMN archive_on_merge INTEGER NOT NULL DEFAULT 1
    CHECK (archive_on_merge IN (0, 1));

-- +goose Down
-- The session updates above cannot be told apart from the old default, so
-- only the setting is undone.
ALTER TABLE app_settings DROP COLUMN archive_on_merge;
