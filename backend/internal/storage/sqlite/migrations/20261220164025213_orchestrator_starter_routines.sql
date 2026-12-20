-- +goose Up
-- Seed once so removing a routine later is respected, including across restarts.
UPDATE projects
SET config = json_set(config, '$.routines', json_array(json_object(
    'id', 'rt_' || lower(hex(randomblob(16))),
    'name', 'Weekly progress check',
    'schedule', '0 9 * * 1',
    'instruction', 'Review progress toward your objective and open follow-ups. Summarize changes, blockers and the next step. Stay quiet if nothing changed or there is no objective.',
    'runAs', 'orchestrator',
    'objectiveManaged', json('true'),
    'createdAt', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
)))
WHERE json_valid(config)
  AND json_extract(config, '$.identity.setUp') = 1
  AND (json_type(config, '$.routines') IS NULL
       OR (json_type(config, '$.routines') = 'array' AND json_array_length(config, '$.routines') = 0));

-- +goose Down
-- Keep potentially edited user schedules on downgrade.
