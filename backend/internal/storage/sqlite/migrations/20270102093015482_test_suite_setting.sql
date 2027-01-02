-- +goose Up
-- Off by default: the Test suite preview (Settings > General, in Developer mode),
-- in which agents test their change in the running app before they open it.
ALTER TABLE app_settings ADD COLUMN test_suite INTEGER NOT NULL DEFAULT 0
    CHECK (test_suite IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN test_suite;
