-- +goose Up
-- The logins AO's SCM credentials have acted as, so a pull request someone else opened can be told apart from the user's.
-- scope is 'github', or 'provider|host' for a host-scoped provider.
CREATE TABLE scm_viewer_logins (
    scope TEXT NOT NULL,
    login TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (scope, login)
);

-- +goose Down
DROP TABLE scm_viewer_logins;
