-- +goose Up
CREATE TABLE retired_claude_logins (
    account_id TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    first_version TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, project_id)
);

INSERT INTO retired_claude_logins (account_id)
SELECT id FROM agent_accounts WHERE kind = 'setup_token';

INSERT INTO retired_claude_logins (account_id, project_id)
SELECT 'device-claude', id FROM projects
WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(config) THEN config END, '$.env')
              WHERE upper(key) = 'CLAUDE_CODE_OAUTH_TOKEN')
UNION
SELECT 'device-claude', project_id FROM workspace_repos
WHERE EXISTS (SELECT 1 FROM json_each(setup, '$.env') WHERE upper(key) = 'CLAUDE_CODE_OAUTH_TOKEN');

UPDATE agent_accounts SET kind = 'subscription', key_hint = '' WHERE kind = 'setup_token';

CREATE TABLE claude_project_notices (
    project_id TEXT PRIMARY KEY NOT NULL,
    first_version TEXT NOT NULL DEFAULT ''
);

INSERT INTO claude_project_notices(project_id)
SELECT project_id FROM retired_claude_logins WHERE project_id <> '';

-- +goose Down
DROP TABLE claude_project_notices;
DROP TABLE retired_claude_logins;
