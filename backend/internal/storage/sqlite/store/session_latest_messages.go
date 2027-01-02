package store

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

// unmarkedSQL is m.text after any whitespace and Markdown marks.
const unmarkedSQL = `ltrim(m.text, char(32, 9, 10, 11, 12, 13, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279, 42, 95, 62, 35, 126, 96, 45))`

// opensWithTagSQL is whether text opens with a tag of start, fewest to most
// letters and end, as orchestratorv2.SplitReplyTag reads a misspelled one.
func opensWithTagSQL(text, start string, fewest, most int, end string) string {
	var spellings []string
	for letters := fewest; letters <= most; letters++ {
		spellings = append(spellings, `lower(substr(`+text+`, 1, 11)) || ' ' GLOB '[[]`+start+strings.Repeat("[a-z]", letters)+end+`][^(]*'`)
	}
	return `(` + strings.Join(spellings, " OR ") + `)`
}

func silentTagSQL(text string) string { return opensWithTagSQL(text, "sil", 1, 4, "t") }

func digestTagSQL(text string) string { return opensWithTagSQL(text, "dig", 0, 2, "st") }

// maybeMisspelledSQL is whether m.text, still streaming, is the start of such a tag.
const maybeMisspelledSQL = `(substr(lower(` + unmarkedSQL + `), 1, 4) IN ('[sil', '[dig') AND length(` + unmarkedSQL + `) <= 9
    AND substr(lower(` + unmarkedSQL + `), 2) NOT GLOB '*[^a-z]*')`

// digestLeadSQL is its first 8 characters, lowercased.
const digestLeadSQL = `lower(substr(` + unmarkedSQL + `, 1, 8))`

// onlyDotsSQL is whether text is only an ellipsis, inside any emphasis and not indented as code.
func onlyDotsSQL(text string) string {
	return `(trim(` + text + `, char(32, 9, 10, 13, 42, 95, 46, 8230)) = '' AND (instr(` + text + `, '...') > 0 OR instr(` + text + `, char(8230)) > 0)
    AND substr(ltrim(` + text + `, char(10, 13)), 1, 4) <> '    ' AND substr(ltrim(` + text + `, char(10, 13)), 1, 1) <> char(9))`
}

// hiddenV2ReplySQL is whether message m is a reply an Orchestrator V2 chat
// hides: one that opens with the digest or silent tag (misspelled too, inside any Markdown marks), or
// is still streaming the start of any tag, or is only an ellipsis, or
// one whose turn was opened by Orchestrator's own prompt, holds nothing of the
// user's, and did not fail on their account, or that follows a question card
// such a turn left unanswered. What such a turn has for the user
// arrives as an orchestrator_message activity. The chat views apply the same
// rule (shownWakeItems on the desktop, orchestratorV2Items on the phone). Text
// from a stretch the chat spent in Orchestrator V1 is never hidden; a chat with
// no switch line is all in the mode this machine is set to.
var hiddenV2ReplySQL = `(
  (` + silentTagSQL(unmarkedSQL) + ` OR ` + digestTagSQL(unmarkedSQL) + `
  OR (m.streaming = 1 AND (` + maybeMisspelledSQL + ` OR (substr(` + unmarkedSQL + `, 9, 1) <> '(' AND ` + digestLeadSQL + ` <> '' AND EXISTS (SELECT 1 FROM (VALUES ('[now]'), ('[ask]'), ('[digest]'), ('[silent]')) WHERE substr(column1, 1, length(` + digestLeadSQL + `)) = ` + digestLeadSQL + `))))
  OR ` + onlyDotsSQL("m.text") + `
  OR (COALESCE((SELECT l.origin <> 'human' AND l.authored_by_user = 0 AND l.continuation = 0
      AND l.client_message_id NOT LIKE 'orchestrator-greeting:%'
    FROM conversation_messages l WHERE l.turn_id = m.turn_id AND l.role = 'user'
    ORDER BY l.sequence LIMIT 1), 0)
  AND NOT EXISTS (SELECT 1 FROM conversation_messages y WHERE y.turn_id = m.turn_id AND y.role = 'user'
    AND (y.origin = 'human' OR y.authored_by_user = 1))
  AND NOT EXISTS (SELECT 1 FROM conversation_activities y WHERE y.turn_id = m.turn_id
    AND y.kind = 'system' AND y.detail_json LIKE '%"event":"steer"%' AND (y.detail_json LIKE '%"authoredByUser":true%' OR y.detail_json NOT LIKE '%"senderSessionId":%')
    AND (y.sequence < m.sequence OR julianday(substr(m.created_at, 1, instr(m.created_at, ' +') - 1)) >= julianday(json_extract(y.detail_json, '$.sentAt')) OR y.detail_json NOT LIKE '%"id":"bot-reaction:%'))
  AND (EXISTS (SELECT 1 FROM conversation_activities q WHERE q.turn_id = m.turn_id AND q.sequence < m.sequence AND (
      (q.kind = 'user_input' AND q.status = 'pending')
      OR (q.kind = 'mcp_tool' AND q.summary LIKE '%ask_user%' AND q.detail_json LIKE '%The user has not answered yet.%')))
    OR (NOT EXISTS (SELECT 1 FROM conversation_activities y WHERE y.turn_id = m.turn_id AND y.kind IN ('approval', 'user_input'))
    AND NOT EXISTS (SELECT 1 FROM conversation_turns f WHERE f.id = m.turn_id AND f.state = 'failed'
      AND (f.failure_code = 'auth_required' OR f.usage_limit_resets_at IS NOT NULL))))))
  AND NOT COALESCE(
    (SELECT k.provider_item_id LIKE 'ao-orchestrator-v2%' FROM conversation_activities k
      WHERE k.conversation_id = c.id AND k.provider_item_id <> '' AND +k.sequence > m.sequence
        AND k.provider_item_id >= 'ao-orchestrator-v1' AND k.provider_item_id < 'ao-orchestrator-v3'
      ORDER BY k.sequence LIMIT 1),
    (SELECT k.provider_item_id LIKE 'ao-orchestrator-v1%' FROM conversation_activities k
      WHERE k.conversation_id = c.id AND k.provider_item_id <> ''
        AND k.provider_item_id >= 'ao-orchestrator-v1' AND k.provider_item_id < 'ao-orchestrator-v3'
      ORDER BY k.sequence DESC LIMIT 1),
    COALESCE((SELECT s.orchestrator_mode <> 'v2' FROM app_settings s WHERE s.id = 1), 1)))`

// sessionLatestMessagesSQL reads each listed session conversation's newest
// transcript text on its active branch: the agent's latest reply, or the
// person's latest prompt before one. Turns the transcript hides (undone,
// cancelled, or folded into a later turn) are skipped, using the same rule as
// SelectConversationMessages. Only the first 600 bytes are read, which is
// all the sidebar's one line needs. The ids arrive as one JSON array. An
// Orchestrator V2 orchestrator's chat is its project's conversation, read for
// the session that currently drives it: there a reply the chat hides is
// skipped, and a delivered tell or digest counts as a reply.
//
//nolint:gosec // every part is fixed text from this file; values are bound
var sessionLatestMessagesSQL = `
SELECT CASE WHEN c.scope = 'project' THEN c.current_session_id ELSE c.session_id END, c.scope, COALESCE(
  (SELECT text FROM (
    SELECT * FROM (SELECT substr(m.text, 1, 600) AS text, m.sequence AS sequence FROM conversation_messages m
      WHERE m.branch_id = c.active_branch_id AND m.role = 'assistant' AND trim(m.text) <> ''
      AND NOT EXISTS (SELECT 1 FROM conversation_turns d WHERE d.id = m.turn_id AND (
        d.rolled_back_at IS NOT NULL OR (d.promoted_to_turn_id IS NOT NULL AND d.batched_input = 0) OR d.state = 'cancelled'))
      AND (c.scope = 'session' OR NOT ` + hiddenV2ReplySQL + `)
      ORDER BY m.sequence DESC LIMIT 1)
    UNION ALL
    SELECT * FROM (SELECT substr(COALESCE(
        CASE WHEN json_extract(a.detail_json, '$.orchestratorMessage.kind') = 'digest'
          THEN (SELECT value FROM json_each(a.detail_json, '$.orchestratorMessage.items') WHERE value <> '' AND NOT ` + onlyDotsSQL("value") + ` LIMIT 1) END,
        CASE WHEN ` + onlyDotsSQL("a.summary") + ` THEN json_extract(a.detail_json, '$.orchestratorMessage.detail') ELSE a.summary END), 1, 600) AS text, a.sequence AS sequence FROM conversation_activities a
      WHERE c.scope = 'project' AND a.conversation_id = c.id AND a.branch_id = c.active_branch_id AND a.provider_item_id <> ''
      AND a.provider_item_id >= 'orchestrator-message:' AND a.provider_item_id < 'orchestrator-message;'
      AND NOT (` + onlyDotsSQL("a.summary") + ` AND COALESCE(json_extract(a.detail_json, '$.orchestratorMessage.detail'), '') = '')
      AND NOT ` + silentTagSQL(strings.ReplaceAll(unmarkedSQL, "m.text", "a.summary")) + `
      AND NOT (json_extract(a.detail_json, '$.orchestratorMessage.kind') = 'digest'
        AND EXISTS (SELECT 1 FROM json_each(a.detail_json, '$.orchestratorMessage.items') WHERE ` + onlyDotsSQL("value") + `)
        AND NOT EXISTS (SELECT 1 FROM json_each(a.detail_json, '$.orchestratorMessage.items') WHERE value <> '' AND NOT ` + onlyDotsSQL("value") + `))
      AND NOT EXISTS (SELECT 1 FROM conversation_turns d WHERE d.id = a.turn_id AND (
        d.rolled_back_at IS NOT NULL OR (d.promoted_to_turn_id IS NOT NULL AND d.batched_input = 0) OR d.state = 'cancelled'))
      ORDER BY a.sequence DESC LIMIT 1))
    ORDER BY sequence DESC LIMIT 1),
  (SELECT char(0) || substr(m.text, 1, 600) FROM conversation_messages m
    WHERE m.branch_id = c.active_branch_id AND m.role = 'user' AND m.origin = 'human' AND trim(m.text) <> ''
    AND NOT EXISTS (SELECT 1 FROM conversation_turns d WHERE d.id = m.turn_id AND (
      d.rolled_back_at IS NOT NULL OR (d.promoted_to_turn_id IS NOT NULL AND d.batched_input = 0) OR d.state = 'cancelled'))
    ORDER BY m.sequence DESC LIMIT 1),
  '')
FROM conversations c
WHERE c.active_branch_id <> '' AND (
  (c.scope = 'session' AND c.session_id IN (SELECT value FROM json_each(?1)))
  OR (c.scope = 'project' AND c.current_session_id IN (SELECT value FROM json_each(?1))))`

// SessionLatestMessages reads, for each chat session in ids, the newest
// transcript text on its conversation's active branch: the agent's latest
// reply, or the person's latest prompt while the agent has not replied yet. A
// session without a chat conversation, or with no text yet, is absent. An
// orchestrator whose chat shows nothing yet has an empty text, so its hidden
// replies are not read from elsewhere instead.
func (s *Store) SessionLatestMessages(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	out := make(map[domain.SessionID]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("session latest messages: %w", err)
	}
	rows, err := s.readDB.QueryContext(ctx, sessionLatestMessagesSQL, string(encoded))
	if err != nil {
		return nil, errors.Errorf("session latest messages: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id, scope, text string
		if err := rows.Scan(&id, &scope, &text); err != nil {
			return nil, errors.Errorf("session latest messages: %w", err)
		}
		// The query marks a person's prompt with a NUL: only a reply opens with a tag.
		prompt, isPrompt := strings.CutPrefix(text, "\x00")
		if isPrompt {
			text = prompt
		} else if scope == string(domain.ConversationScopeProject) {
			if tag, body := orchestratorv2.SplitReplyTag(text); tag != "" {
				text = body
			}
		}
		if text != "" || scope == string(domain.ConversationScopeProject) {
			out[domain.SessionID(id)] = text
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("session latest messages: %w", err)
	}
	return out, nil
}
