-- +goose Up
-- The user's agent order as a JSON array of harness ids; empty means the
-- automatic order. Clients leave ids they do not offer out of their lists.
ALTER TABLE app_settings ADD COLUMN agent_order TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(agent_order));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN agent_order;
