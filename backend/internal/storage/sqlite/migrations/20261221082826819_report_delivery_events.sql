-- +goose Up
-- +goose StatementBegin
CREATE TABLE report_delivery_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    from_state TEXT NOT NULL DEFAULT '',
    to_state TEXT NOT NULL CHECK (to_state IN ('pending', 'claimed', 'acknowledged', 'failed', 'abandoned')),
    cause TEXT NOT NULL CHECK (length(trim(cause)) > 0),
    reason TEXT NOT NULL DEFAULT '',
    occurred_at TIMESTAMP NOT NULL
);

CREATE INDEX idx_report_delivery_events_report
    ON report_delivery_events(report_id, id);
CREATE INDEX idx_report_delivery_events_session
    ON report_delivery_events(session_id, id);
CREATE INDEX idx_report_delivery_events_project
    ON report_delivery_events(project_id, occurred_at, id);
CREATE INDEX idx_report_delivery_events_occurred
    ON report_delivery_events(occurred_at, id);

INSERT INTO report_delivery_events (
    report_id, session_id, project_id, from_state, to_state, cause, reason, occurred_at
)
SELECT
    id,
    session_id,
    project_id,
    '',
    delivery_state,
    'backfill',
    COALESCE(NULLIF(last_error, ''), COALESCE(filter_reason, '')),
    COALESCE(acknowledged_at, claimed_at, created_at)
FROM reports
ORDER BY
    CASE
        WHEN instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' +') > 0 THEN
            julianday(
                substr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), 1, instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' +') - 1)
                || substr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' +') + 1, 3)
                || ':'
                || substr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' +') + 4, 2)
            )
        WHEN instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' -') > 0 THEN
            julianday(
                substr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), 1, instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' -') - 1)
                || substr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' -') + 1, 3)
                || ':'
                || substr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), instr(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT), ' -') + 4, 2)
            )
        ELSE julianday(CAST(COALESCE(acknowledged_at, claimed_at, created_at) AS TEXT))
    END,
    id;

CREATE TRIGGER report_delivery_events_no_update
BEFORE UPDATE ON report_delivery_events
WHEN OLD.id <> NEW.id
  OR OLD.report_id <> NEW.report_id
  OR OLD.session_id <> NEW.session_id
  OR OLD.project_id <> NEW.project_id
  OR OLD.from_state <> NEW.from_state
  OR OLD.to_state <> NEW.to_state
  OR OLD.cause <> NEW.cause
  OR OLD.reason <> NEW.reason
  OR NOT (
      CAST(OLD.occurred_at AS TEXT) NOT LIKE '% +0000 UTC'
      AND CAST(NEW.occurred_at AS TEXT) LIKE '% +0000 UTC'
      AND abs(
          COALESCE(
              CASE
                  WHEN instr(CAST(OLD.occurred_at AS TEXT), ' +') > 0 THEN
                      julianday(
                          substr(CAST(OLD.occurred_at AS TEXT), 1, 19)
                          || substr(CAST(OLD.occurred_at AS TEXT), instr(CAST(OLD.occurred_at AS TEXT), ' +') + 1, 3)
                          || ':'
                          || substr(CAST(OLD.occurred_at AS TEXT), instr(CAST(OLD.occurred_at AS TEXT), ' +') + 4, 2)
                      )
                  WHEN instr(CAST(OLD.occurred_at AS TEXT), ' -') > 0 THEN
                      julianday(
                          substr(CAST(OLD.occurred_at AS TEXT), 1, 19)
                          || substr(CAST(OLD.occurred_at AS TEXT), instr(CAST(OLD.occurred_at AS TEXT), ' -') + 1, 3)
                          || ':'
                          || substr(CAST(OLD.occurred_at AS TEXT), instr(CAST(OLD.occurred_at AS TEXT), ' -') + 4, 2)
                      )
                  ELSE julianday(
                      substr(CAST(OLD.occurred_at AS TEXT), 1, 19)
                      || CASE
                          WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 20), '+') > 0 THEN substr(substr(CAST(OLD.occurred_at AS TEXT), 20), instr(substr(CAST(OLD.occurred_at AS TEXT), 20), '+'))
                          WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 20), '-') > 0 THEN substr(substr(CAST(OLD.occurred_at AS TEXT), 20), instr(substr(CAST(OLD.occurred_at AS TEXT), 20), '-'))
                          WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 20), 'Z') > 0 THEN 'Z'
                          ELSE ''
                      END
                  )
              END,
              -1e9
          )
          - COALESCE(
              julianday(substr(CAST(NEW.occurred_at AS TEXT), 1, 19)),
              1e9
          )
      ) < 1e-9
      AND rtrim(
          CASE
              WHEN substr(CAST(OLD.occurred_at AS TEXT), 20, 1) = '.' THEN
                  CASE
                      WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 21), ' ') > 0 THEN substr(substr(CAST(OLD.occurred_at AS TEXT), 21), 1, instr(substr(CAST(OLD.occurred_at AS TEXT), 21), ' ') - 1)
                      WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 21), '+') > 0 THEN substr(substr(CAST(OLD.occurred_at AS TEXT), 21), 1, instr(substr(CAST(OLD.occurred_at AS TEXT), 21), '+') - 1)
                      WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 21), '-') > 0 THEN substr(substr(CAST(OLD.occurred_at AS TEXT), 21), 1, instr(substr(CAST(OLD.occurred_at AS TEXT), 21), '-') - 1)
                      WHEN instr(substr(CAST(OLD.occurred_at AS TEXT), 21), 'Z') > 0 THEN substr(substr(CAST(OLD.occurred_at AS TEXT), 21), 1, instr(substr(CAST(OLD.occurred_at AS TEXT), 21), 'Z') - 1)
                      ELSE substr(CAST(OLD.occurred_at AS TEXT), 21)
                  END
              ELSE ''
          END,
          '0'
      ) = rtrim(
          CASE
              WHEN substr(CAST(NEW.occurred_at AS TEXT), 20, 1) = '.' THEN
                  substr(substr(CAST(NEW.occurred_at AS TEXT), 21), 1, instr(substr(CAST(NEW.occurred_at AS TEXT), 21), ' +0000 UTC') - 1)
              ELSE ''
          END,
          '0'
      )
  )
BEGIN
    SELECT RAISE(ABORT, 'report_delivery_events is append-only');
END;

CREATE TRIGGER report_delivery_events_no_delete
BEFORE DELETE ON report_delivery_events
BEGIN
    SELECT RAISE(ABORT, 'report_delivery_events is append-only');
END;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TRIGGER IF EXISTS report_delivery_events_no_delete;
DROP TRIGGER IF EXISTS report_delivery_events_no_update;
DROP INDEX IF EXISTS idx_report_delivery_events_occurred;
DROP INDEX IF EXISTS idx_report_delivery_events_project;
DROP INDEX IF EXISTS idx_report_delivery_events_session;
DROP INDEX IF EXISTS idx_report_delivery_events_report;
DROP TABLE IF EXISTS report_delivery_events;
-- +goose StatementEnd
