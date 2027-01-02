-- +goose Up
ALTER TABLE conversation_turns ADD COLUMN usage_limit_arm_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversation_turns ADD COLUMN usage_limit_requires_verification INTEGER NOT NULL DEFAULT 0 CHECK (usage_limit_requires_verification IN (0, 1));

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN usage_limit_requires_verification;
ALTER TABLE conversation_turns DROP COLUMN usage_limit_arm_version;
