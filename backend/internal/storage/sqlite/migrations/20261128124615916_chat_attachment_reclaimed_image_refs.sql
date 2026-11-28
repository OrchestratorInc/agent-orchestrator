-- +goose Up
-- A chat message can send an image by its staged path: the daemon reads the
-- file, sends its bytes, and records the path as the image block's uri. The
-- commit triggers (chat_attachment_leases) match a staged file's name anywhere
-- in a message, across sessions. For an image block's uri two things change:
--
--   * It counts only for the session that owns the conversation (its session,
--     or an orchestrator conversation's current one), the session the daemon
--     read the file from. A fork copies its parent's files under the same
--     names, and its own send must neither commit nor be refused for the
--     parent's lease.
--   * It is refused when reclamation has claimed that file, even after the
--     file is gone. The read comes before the accepting write; if the draft
--     released the file and reclamation deleted it in between, history would
--     name a file that is gone and a retry would fail on it before its receipt.
--
-- Text, and every other content block, keep the original matching exactly.
-- Image uris are read from the content once, and only when it has one, then
-- their leases are found by key: a tombstone of an unrelated file is never
-- compared against the payload. Everything else is matched row by row as
-- before, reclaimed rows excluded first.
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_insert;
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_update;
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_steer;
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_edit;

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_insert
AFTER INSERT ON conversation_messages
WHEN NEW.role = 'user'
BEGIN
    -- Refused: a file reclamation is deleting, named in text or any other
    -- content (as before), or one it claimed, sent as this session's image
    -- even once it is gone.
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL
          AND (instr(NEW.text, name) > 0 OR CASE
                  WHEN instr(NEW.delivery_content_json, name) = 0 THEN 0
                  WHEN NOT json_valid(NEW.delivery_content_json) THEN 1
                  ELSE EXISTS (SELECT 1 FROM json_each(NEW.delivery_content_json) AS block
                      WHERE instr(block.value, name) > 0
                        AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END))
       OR EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL
          AND (session_id, name) IN (
              SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
              FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                    UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
                   json_each(CASE
                       WHEN instr(NEW.delivery_content_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                       WHEN NOT json_valid(NEW.delivery_content_json) THEN '[]'
                       ELSE NEW.delivery_content_json END) AS block
              WHERE block.type = 'object'
                AND json_extract(block.value, '$.type') = 'image'
                AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/'));
    -- Committed: a live or released file the message names in text or other
    -- content, in any session (as before)...
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (instr(NEW.text, name) > 0 OR CASE
              WHEN instr(NEW.delivery_content_json, name) = 0 THEN 0
              WHEN NOT json_valid(NEW.delivery_content_json) THEN 1
              ELSE EXISTS (SELECT 1 FROM json_each(NEW.delivery_content_json) AS block
                  WHERE instr(block.value, name) > 0
                    AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END);
    -- ...or sends as this session's image, found by key.
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (session_id, name) IN (
          SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
          FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
               json_each(CASE
                   WHEN instr(NEW.delivery_content_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                   WHEN NOT json_valid(NEW.delivery_content_json) THEN '[]'
                   ELSE NEW.delivery_content_json END) AS block
          WHERE block.type = 'object'
            AND json_extract(block.value, '$.type') = 'image'
            AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/');
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_update
AFTER UPDATE OF text, delivery_content_json ON conversation_messages
WHEN NEW.role = 'user'
BEGIN
    -- Refused: a file reclamation is deleting, named in text or any other
    -- content (as before), or one it claimed, sent as this session's image
    -- even once it is gone.
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL
          AND instr(OLD.text, name) = 0 AND instr(OLD.delivery_content_json, name) = 0
          AND (instr(NEW.text, name) > 0 OR CASE
                  WHEN instr(NEW.delivery_content_json, name) = 0 THEN 0
                  WHEN NOT json_valid(NEW.delivery_content_json) THEN 1
                  ELSE EXISTS (SELECT 1 FROM json_each(NEW.delivery_content_json) AS block
                      WHERE instr(block.value, name) > 0
                        AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END))
       OR EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL
          AND instr(OLD.text, name) = 0 AND instr(OLD.delivery_content_json, name) = 0
          AND (session_id, name) IN (
              SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
              FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                    UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
                   json_each(CASE
                       WHEN instr(NEW.delivery_content_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                       WHEN NOT json_valid(NEW.delivery_content_json) THEN '[]'
                       ELSE NEW.delivery_content_json END) AS block
              WHERE block.type = 'object'
                AND json_extract(block.value, '$.type') = 'image'
                AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/'));
    -- Committed: a live or released file the message names in text or other
    -- content, in any session (as before)...
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (instr(NEW.text, name) > 0 OR CASE
              WHEN instr(NEW.delivery_content_json, name) = 0 THEN 0
              WHEN NOT json_valid(NEW.delivery_content_json) THEN 1
              ELSE EXISTS (SELECT 1 FROM json_each(NEW.delivery_content_json) AS block
                  WHERE instr(block.value, name) > 0
                    AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END);
    -- ...or sends as this session's image, found by key.
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (session_id, name) IN (
          SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
          FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
               json_each(CASE
                   WHEN instr(NEW.delivery_content_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                   WHEN NOT json_valid(NEW.delivery_content_json) THEN '[]'
                   ELSE NEW.delivery_content_json END) AS block
          WHERE block.type = 'object'
            AND json_extract(block.value, '$.type') = 'image'
            AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/');
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_steer
AFTER INSERT ON conversation_steer_deliveries
BEGIN
    -- Refused: a file reclamation is deleting, named in text or any other
    -- content (as before), or one it claimed, sent as this session's image
    -- even once it is gone.
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL
          AND (CASE
                  WHEN instr(NEW.request_json, name) = 0 THEN 0
                  WHEN NOT json_valid(NEW.request_json) THEN 1
                  WHEN json_type(NEW.request_json) IS NOT 'object' THEN 1
                  WHEN instr(json_remove(NEW.request_json, '$.content'), name) > 0 THEN 1
                  WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN instr(json_extract(NEW.request_json, '$.content'), name) > 0
                  ELSE EXISTS (SELECT 1 FROM json_each(NEW.request_json, '$.content') AS block
                      WHERE instr(block.value, name) > 0
                        AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END))
       OR EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL
          AND (session_id, name) IN (
              SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
              FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                    UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
                   json_each(CASE
                       WHEN instr(NEW.request_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                       WHEN NOT json_valid(NEW.request_json) THEN '[]'
                       WHEN json_type(NEW.request_json) IS NOT 'object' THEN '[]'
                       WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN '[]'
                       ELSE json_extract(NEW.request_json, '$.content') END) AS block
              WHERE block.type = 'object'
                AND json_extract(block.value, '$.type') = 'image'
                AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/'));
    -- Committed: a live or released file the message names in text or other
    -- content, in any session (as before)...
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (CASE
              WHEN instr(NEW.request_json, name) = 0 THEN 0
              WHEN NOT json_valid(NEW.request_json) THEN 1
              WHEN json_type(NEW.request_json) IS NOT 'object' THEN 1
              WHEN instr(json_remove(NEW.request_json, '$.content'), name) > 0 THEN 1
              WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN instr(json_extract(NEW.request_json, '$.content'), name) > 0
              ELSE EXISTS (SELECT 1 FROM json_each(NEW.request_json, '$.content') AS block
                  WHERE instr(block.value, name) > 0
                    AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END);
    -- ...or sends as this session's image, found by key.
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (session_id, name) IN (
          SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
          FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
               json_each(CASE
                   WHEN instr(NEW.request_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                   WHEN NOT json_valid(NEW.request_json) THEN '[]'
                   WHEN json_type(NEW.request_json) IS NOT 'object' THEN '[]'
                   WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN '[]'
                   ELSE json_extract(NEW.request_json, '$.content') END) AS block
          WHERE block.type = 'object'
            AND json_extract(block.value, '$.type') = 'image'
            AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/');
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_edit
AFTER INSERT ON conversation_edit_deliveries
BEGIN
    -- Refused: a file reclamation is deleting, named in text or any other
    -- content (as before), or one it claimed, sent as this session's image
    -- even once it is gone.
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL
          AND (CASE
                  WHEN instr(NEW.request_json, name) = 0 THEN 0
                  WHEN NOT json_valid(NEW.request_json) THEN 1
                  WHEN json_type(NEW.request_json) IS NOT 'object' THEN 1
                  WHEN instr(json_remove(NEW.request_json, '$.content'), name) > 0 THEN 1
                  WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN instr(json_extract(NEW.request_json, '$.content'), name) > 0
                  ELSE EXISTS (SELECT 1 FROM json_each(NEW.request_json, '$.content') AS block
                      WHERE instr(block.value, name) > 0
                        AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END))
       OR EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL
          AND (session_id, name) IN (
              SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
              FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                    UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
                   json_each(CASE
                       WHEN instr(NEW.request_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                       WHEN NOT json_valid(NEW.request_json) THEN '[]'
                       WHEN json_type(NEW.request_json) IS NOT 'object' THEN '[]'
                       WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN '[]'
                       ELSE json_extract(NEW.request_json, '$.content') END) AS block
              WHERE block.type = 'object'
                AND json_extract(block.value, '$.type') = 'image'
                AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/'));
    -- Committed: a live or released file the message names in text or other
    -- content, in any session (as before)...
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (CASE
              WHEN instr(NEW.request_json, name) = 0 THEN 0
              WHEN NOT json_valid(NEW.request_json) THEN 1
              WHEN json_type(NEW.request_json) IS NOT 'object' THEN 1
              WHEN instr(json_remove(NEW.request_json, '$.content'), name) > 0 THEN 1
              WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN instr(json_extract(NEW.request_json, '$.content'), name) > 0
              ELSE EXISTS (SELECT 1 FROM json_each(NEW.request_json, '$.content') AS block
                  WHERE instr(block.value, name) > 0
                    AND (block.type IS NOT 'object' OR json_extract(block.value, '$.type') IS NOT 'image')) END);
    -- ...or sends as this session's image, found by key.
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (session_id, name) IN (
          SELECT owner.session_id, substr(json_extract(block.value, '$.uri'), 17)
          FROM (SELECT session_id FROM conversations WHERE id = NEW.conversation_id AND session_id IS NOT NULL
                UNION SELECT current_session_id FROM conversations WHERE id = NEW.conversation_id AND current_session_id IS NOT NULL) AS owner,
               json_each(CASE
                   WHEN instr(NEW.request_json, '"uri":".ao/attachments/') = 0 THEN '[]'
                   WHEN NOT json_valid(NEW.request_json) THEN '[]'
                   WHEN json_type(NEW.request_json) IS NOT 'object' THEN '[]'
                   WHEN json_type(NEW.request_json, '$.content') IS NOT 'array' THEN '[]'
                   ELSE json_extract(NEW.request_json, '$.content') END) AS block
          WHERE block.type = 'object'
            AND json_extract(block.value, '$.type') = 'image'
            AND substr(json_extract(block.value, '$.uri'), 1, 16) = '.ao/attachments/');
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_insert;
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_update;
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_steer;
DROP TRIGGER IF EXISTS chat_attachment_leases_commit_edit;

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_insert
AFTER INSERT ON conversation_messages
WHEN NEW.role = 'user'
BEGIN
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL
          AND (instr(NEW.text, name) > 0 OR instr(NEW.delivery_content_json, name) > 0)
    );
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (instr(NEW.text, name) > 0 OR instr(NEW.delivery_content_json, name) > 0);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_update
AFTER UPDATE OF text, delivery_content_json ON conversation_messages
WHEN NEW.role = 'user'
BEGIN
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL
          AND (instr(NEW.text, name) > 0 OR instr(NEW.delivery_content_json, name) > 0)
          AND instr(OLD.text, name) = 0 AND instr(OLD.delivery_content_json, name) = 0
    );
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND (instr(NEW.text, name) > 0 OR instr(NEW.delivery_content_json, name) > 0);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_steer
AFTER INSERT ON conversation_steer_deliveries
BEGIN
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL AND instr(NEW.request_json, name) > 0
    );
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND instr(NEW.request_json, name) > 0;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER chat_attachment_leases_commit_edit
AFTER INSERT ON conversation_edit_deliveries
BEGIN
    SELECT RAISE(ABORT, 'chat attachment was discarded')
    WHERE EXISTS (
        SELECT 1 FROM chat_attachment_leases
        WHERE reclaiming_at_ms IS NOT NULL AND reclaimed_at_ms IS NULL AND instr(NEW.request_json, name) > 0
    );
    DELETE FROM chat_attachment_leases
    WHERE reclaiming_at_ms IS NULL
      AND instr(NEW.request_json, name) > 0;
END;
-- +goose StatementEnd
