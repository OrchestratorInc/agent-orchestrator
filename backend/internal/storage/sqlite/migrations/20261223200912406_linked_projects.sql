-- +goose Up
CREATE TABLE project_links (
    project_id         TEXT NOT NULL PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    org_id             TEXT NOT NULL,
    cloud_project_id   TEXT NOT NULL,
    sent_revision      INTEGER NOT NULL DEFAULT 0,
    sent_hash          TEXT NOT NULL DEFAULT '',
    version            TEXT NOT NULL DEFAULT '',
    computers          TEXT NOT NULL DEFAULT '[]',
    sync_after_seconds INTEGER NOT NULL,
    linked_at          TIMESTAMP NOT NULL,
    synced_at          TIMESTAMP NOT NULL
);

-- Sessions of linked projects that run in other places. They are never rows in
-- sessions: nothing on this computer may start, stop or change them.
CREATE TABLE remote_session_cards (
    project_id TEXT NOT NULL REFERENCES project_links(project_id) ON DELETE CASCADE,
    place      TEXT NOT NULL,
    session_id TEXT NOT NULL,
    position   INTEGER NOT NULL,
    card       TEXT NOT NULL,
    PRIMARY KEY (project_id, place, session_id)
);

-- The last report of a remote session that this computer dealt with.
CREATE TABLE remote_session_reports (
    project_id  TEXT NOT NULL REFERENCES project_links(project_id) ON DELETE CASCADE,
    place       TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    report_id   TEXT NOT NULL,
    state       TEXT NOT NULL,
    text        TEXT NOT NULL,
    reported_at TIMESTAMP NOT NULL,
    handled_at  TIMESTAMP NOT NULL,
    PRIMARY KEY (project_id, place, session_id)
);

-- Sessions that moved to this computer while the session they report to stayed
-- in another place.
CREATE TABLE session_parents_elsewhere (
    session_id        TEXT NOT NULL PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    place             TEXT NOT NULL,
    parent_session_id TEXT NOT NULL
);

-- Messages from other places, kept by id so that none is delivered twice.
CREATE TABLE project_messages (
    id          TEXT NOT NULL PRIMARY KEY,
    result      TEXT NOT NULL DEFAULT '' CHECK (result IN ('', 'delivered', 'refused')),
    reason      TEXT NOT NULL DEFAULT '',
    received_at TIMESTAMP NOT NULL
);

-- +goose Down
DROP TABLE project_messages;
DROP TABLE session_parents_elsewhere;
DROP TABLE remote_session_reports;
DROP TABLE remote_session_cards;
DROP TABLE project_links;
