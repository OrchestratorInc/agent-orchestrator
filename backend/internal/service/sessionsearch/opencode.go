package sessionsearch

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// openCodeStore is the read-only handle to one OpenCode database.
//
// OpenCode keeps its history in its own SQLite database rather than a JSONL
// transcript, so it is read as a second native source shape: the database is
// opened strictly read-only and queried by session id.
//
// Older v1 builds store messages in message, newer ones in session_message.
// V2 uses session_v2 and stores ordered assistant parts in session_part.
type openCodeStore struct {
	db    *sql.DB
	path  string
	v2    bool
	mixed bool
}

// openOpenCodeStore opens an OpenCode database read-only. The DSN carries
// mode=ro, so a bug in this reader cannot modify the provider's store; the file
// is never created if missing.
func openOpenCodeStore(ctx context.Context, path string) (*openCodeStore, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.Errorf("opencode store is not a regular file")
	}
	dsn := "file:" + url.PathEscape(path) + "?mode=ro&_pragma=busy_timeout(2000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	// One connection: this reader is sequential, and a pool would hold open
	// handles on a provider-owned file.
	db.SetMaxOpenConns(1)
	store := &openCodeStore{db: db, path: path}
	store.v2, err = store.hasTable(ctx, "session_v2")
	if err != nil {
		store.close()
		return nil, err
	}
	// Older databases can be copied into the isolated v2 data home before
	// OpenCode imports them. Both schemas may remain, with different IDs.
	if store.v2 {
		store.mixed, err = store.hasTable(ctx, "session")
		if err != nil {
			store.close()
			return nil, err
		}
	}
	return store, nil
}

func (s *openCodeStore) close() {
	if s == nil || s.db == nil {
		return
	}
	_ = s.db.Close()
}

// resolveSession finds the provider's own session row for an AO session.
//
// AO's session id and OpenCode's are different identifiers: AO mints
// "{projectId}-{num}", while OpenCode mints its own id. The provider id AO
// recorded for the session (agent_session_id) is used when OpenCode still has
// it. An ID found in both schemas uses the migrated copy. Directory fallback
// is retained for unknown IDs in single-schema stores and for sessions that
// never recorded an ID; a missing recorded ID in a mixed store stays unmatched.
func (s *openCodeStore) resolveSession(ctx context.Context, nativeID, workspacePath string) (string, bool, error) {
	const byDirectory = `
WHERE directory = ?
ORDER BY COALESCE(time_updated, time_created, 0) DESC
LIMIT 1`
	lookup := func(query, argument string) (string, error) {
		var id string
		err := s.db.QueryRowContext(ctx, query, argument).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		return id, err
	}
	if nativeID = strings.TrimSpace(nativeID); nativeID != "" {
		if s.v2 {
			id, err := lookup(`SELECT id FROM session_v2 WHERE id = ?`, nativeID)
			if id != "" || err != nil {
				return id, true, err
			}
		}
		if !s.v2 || s.mixed {
			id, err := lookup(`SELECT id FROM session WHERE id = ?`, nativeID)
			if id != "" || err != nil {
				return id, false, err
			}
		}
		// In a mixed store, an unmatched identity must not pick up a
		// different transcript from either generation in the same folder.
		if s.mixed {
			return "", false, nil
		}
	}
	if strings.TrimSpace(workspacePath) == "" {
		return "", false, nil
	}
	if s.v2 {
		id, err := lookup(`SELECT id FROM session_v2`+byDirectory, workspacePath)
		if id != "" || err != nil || !s.mixed {
			return id, true, err
		}
	}
	id, err := lookup(`SELECT id FROM session`+byDirectory, workspacePath)
	return id, false, err
}

// messages reads one session's searchable conversation and its provider cursor.
// Probe the legacy message tables because either can be present; in a mixed
// store the resolved session's data may live in either one, but never use rows
// from a different session or combine duplicate copies.
func (s *openCodeStore) messages(ctx context.Context, sessionID string, v2 bool, afterSeq, afterUpdated, previousCount int64) (openCodeRead, error) {
	if v2 {
		return s.v2Messages(ctx, sessionID, afterSeq, afterUpdated, previousCount)
	}
	if s.mixed {
		// Retained message rows are authoritative when present. Read a full
		// snapshot of either legacy layout to remove disappeared documents
		// and avoid reusing a cursor if OpenCode moves rows between layouts.
		hasMessage, err := s.hasTable(ctx, "message")
		if err != nil {
			return openCodeRead{}, err
		}
		var snapshot openCodeRead
		if hasMessage {
			lines, highest, err := s.legacyMessages(ctx, sessionID)
			snapshot = openCodeRead{lines: lines, cursor: highest, fullSnapshot: true}
			if highest > 0 || err != nil {
				return snapshot, err
			}
		}
		hasSessionMessage, err := s.hasTable(ctx, "session_message")
		if err != nil {
			return openCodeRead{}, err
		}
		if hasSessionMessage {
			read, err := s.sessionMessages(ctx, sessionID, -1, 0)
			read.fullSnapshot = true
			return read, err
		}
		if hasMessage {
			return snapshot, nil
		}
		return openCodeRead{}, errors.Errorf("opencode store has no message table")
	}
	if ok, err := s.hasTable(ctx, "session_message"); err != nil {
		return openCodeRead{}, err
	} else if ok {
		return s.sessionMessages(ctx, sessionID, afterSeq, afterUpdated)
	}
	if ok, err := s.hasTable(ctx, "message"); err != nil {
		return openCodeRead{}, err
	} else if ok {
		lines, highest, err := s.legacyMessages(ctx, sessionID)
		return openCodeRead{lines: lines, cursor: highest, fullSnapshot: true}, err
	}
	return openCodeRead{}, errors.Errorf("opencode store has no message table")
}

// openCodeRead is what one pass read from an OpenCode session.
type openCodeRead struct {
	lines []nativeLine
	// cursor is the highest seq read; updated is the latest row update read.
	cursor, updated int64
	// revisited are rows at or below the previous cursor read again because
	// they changed: their earlier documents are replaced, not added to.
	revisited []int64
	// fullSnapshot is true only when this read enumerates every indexed row.
	fullSnapshot bool
	messageCount int64 // v2 only: provider rows through cursor, including unindexed kinds
}

func (s *openCodeStore) hasTable(ctx context.Context, name string) (bool, error) {
	var count int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, name,
	).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

// sessionMessages reads the newer schema. Only `user` and `assistant` rows carry
// conversation; `idle` and other control rows are skipped.
//
// OpenCode updates a row in place, keeping its seq, while a reply is still
// being written, so a row read early is read again once it changes: rows past
// the cursor and rows updated at or after the latest update seen are both read.
// "At" matters: update times are whole numbers, so a row can change again
// within the same one. A row read again whose documents did not change is not
// rewritten (replaceOpenCodeRows).
func (s *openCodeStore) sessionMessages(ctx context.Context, sessionID string, afterSeq, afterUpdated int64) (openCodeRead, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT seq, type, data, COALESCE(time_created, 0), COALESCE(time_updated, 0)
FROM session_message
WHERE session_id = ? AND (seq > ? OR (? > 0 AND COALESCE(time_updated, 0) >= ?))
ORDER BY seq`, sessionID, afterSeq, afterUpdated, afterUpdated)
	if err != nil {
		return openCodeRead{}, err
	}
	defer func() { _ = rows.Close() }()
	read := openCodeRead{cursor: afterSeq, updated: afterUpdated}
	for rows.Next() {
		var seq int64
		var kind, data string
		var created, updated int64
		if err := rows.Scan(&seq, &kind, &data, &created, &updated); err != nil {
			return openCodeRead{}, err
		}
		read.cursor, read.updated = max(read.cursor, seq), max(read.updated, updated)
		if seq <= afterSeq {
			read.revisited = append(read.revisited, seq)
		}
		if kind != "user" && kind != "assistant" {
			continue
		}
		at := time.UnixMilli(created).UTC()
		for ordinal, unit := range openCodeMessageUnits(kind, data) {
			unit.at, unit.offset, unit.ordinal = at, seq, ordinal
			read.lines = append(read.lines, unit)
		}
	}
	return read, rows.Err()
}

// v2Messages replays an entire changed message and its ordered parts. A
// streaming update can change only a part, leaving the parent seq and
// timestamp untouched. Select on both clocks, including the latest tick.
func (s *openCodeStore) v2Messages(ctx context.Context, sessionID string, afterSeq, afterUpdated, previousCount int64) (openCodeRead, error) {
	// Compare the old prefix with the prior snapshot. A committed revert
	// physically deletes rows. A new turn can refill the total count and
	// advance the tail before the next sweep, hiding that deletion from
	// either metric alone. Count and read in the same provider snapshot.
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return openCodeRead{}, err
	}
	defer func() { _ = tx.Rollback() }()
	var prefixCount, messageCount int64
	if err := tx.QueryRowContext(ctx, `
SELECT COUNT(*) FILTER (WHERE seq <= ?2), COUNT(*)
FROM session_message WHERE session_id = ?1`, sessionID, afterSeq).Scan(&prefixCount, &messageCount); err != nil {
		return openCodeRead{}, err
	}
	fullSnapshot := prefixCount != previousCount
	if fullSnapshot {
		afterSeq, afterUpdated = -1, 0
	}

	rows, err := tx.QueryContext(ctx, `
WITH changed AS (
    SELECT m.id, m.session_id, m.seq, m.type, m.data, m.time_created, m.time_updated
    FROM session_message AS m
    WHERE m.session_id = ?1 AND (m.seq > ?2 OR (?3 > 0 AND (
        m.time_updated >= ?3 OR EXISTS (
            SELECT 1 FROM session_part AS p
            WHERE p.session_id = m.session_id AND p.message_id = m.id AND p.time_updated >= ?3
        )
    )))
)
SELECT m.seq, m.type, m.data, COALESCE(m.time_created, 0), COALESCE(m.time_updated, 0), p.data, p.time_updated
FROM changed AS m
LEFT JOIN session_part AS p ON p.session_id = m.session_id AND p.message_id = m.id
ORDER BY m.seq, p.ordinal`, sessionID, afterSeq, afterUpdated)
	if err != nil {
		return openCodeRead{}, err
	}
	defer func() { _ = rows.Close() }()
	read := openCodeRead{cursor: afterSeq, updated: afterUpdated, fullSnapshot: fullSnapshot, messageCount: messageCount}
	var message struct {
		seq, created int64
		kind, data   string
		parts        []string
	}
	haveMessage := false
	flush := func() {
		if !haveMessage {
			return
		}
		at := time.UnixMilli(message.created).UTC()
		for ordinal, unit := range openCodeMessageUnits(message.kind, message.data, message.parts...) {
			unit.at, unit.offset, unit.ordinal = at, message.seq, ordinal
			read.lines = append(read.lines, unit)
		}
	}
	for rows.Next() {
		var seq, created, updated int64
		var kind, data string
		var part sql.NullString
		var partUpdated sql.NullInt64
		if err := rows.Scan(&seq, &kind, &data, &created, &updated, &part, &partUpdated); err != nil {
			return openCodeRead{}, err
		}
		if !haveMessage || seq != message.seq {
			flush()
			message.seq, message.created, message.kind, message.data = seq, created, kind, data
			message.parts = message.parts[:0]
			haveMessage = true
			if seq <= afterSeq {
				read.revisited = append(read.revisited, seq)
			}
		}
		read.cursor, read.updated = max(read.cursor, seq), max(read.updated, updated, partUpdated.Int64)
		if part.Valid {
			message.parts = append(message.parts, part.String)
		}
	}
	if err := rows.Err(); err != nil {
		return openCodeRead{}, err
	}
	flush()
	return read, nil
}

// legacyMessages reads the older schema, whose rows carry their own ordering.
func (s *openCodeStore) legacyMessages(ctx context.Context, sessionID string) ([]nativeLine, int64, error) {
	query := `
SELECT id, data, COALESCE(time_created, 0), ''
FROM message
WHERE session_id = ?
ORDER BY COALESCE(time_created, 0), id`
	hasParts, err := s.hasTable(ctx, "part")
	if err != nil {
		return nil, 0, err
	}
	if hasParts {
		query = `
SELECT m.id, m.data, COALESCE(m.time_created, 0),
    (SELECT json_group_array(data) FROM (
        SELECT p.data FROM part p
        WHERE p.session_id = m.session_id AND p.message_id = m.id
        ORDER BY p.id
    ))
FROM message m
WHERE m.session_id = ?
ORDER BY COALESCE(m.time_created, 0), m.id`
	}
	rows, err := s.db.QueryContext(ctx, query, sessionID)
	if err != nil {
		return nil, 0, err
	}
	defer func() { _ = rows.Close() }()
	var lines []nativeLine
	var ordinal int64
	for rows.Next() {
		var id, data, parts string
		var created int64
		if err := rows.Scan(&id, &data, &created, &parts); err != nil {
			return nil, 0, err
		}
		ordinal++
		role, text := openCodeLegacyMessage(data, parts)
		if strings.TrimSpace(text) == "" {
			continue
		}
		searchKind := domain.SessionSearchKindAssistant
		if role == "user" {
			searchKind = domain.SessionSearchKindUser
		}
		lines = append(lines, nativeLine{
			kind: searchKind, text: text, at: time.UnixMilli(created).UTC(), offset: ordinal,
		})
	}
	return lines, ordinal, rows.Err()
}

// openCodeMessageUnits reads one session_message row of the newer schema.
//
// An assistant row is a list of parts, and most of a session is tool parts
// (shell commands and their output, files written and edited, web fetches),
// not prose. Each part is its own unit, with the kind AO Chat gives the same
// thing: a command and its output, a file change with its path, a tool call,
// or prose. Reasoning parts are not indexed (coverage.go).
func openCodeMessageUnits(role, data string, parts ...string) []nativeLine {
	switch role {
	case "shell":
		var shell struct {
			Command string `json:"command"`
			Output  struct {
				Text string `json:"output"`
			} `json:"output"`
		}
		if json.Unmarshal([]byte(data), &shell) != nil || strings.TrimSpace(shell.Command) == "" {
			return nil
		}
		return []nativeLine{{kind: domain.SessionSearchKindCommand, text: toolText("shell", shell.Command, shell.Output.Text)}}
	case "user", "assistant":
	default:
		return nil
	}
	type messagePart struct {
		Type  string          `json:"type"`
		Text  string          `json:"text"`
		Name  string          `json:"name"`
		State openCodeToolRun `json:"state"`
	}
	var payload struct {
		Text    string        `json:"text"`
		Content []messagePart `json:"content"`
	}
	if json.Unmarshal([]byte(data), &payload) != nil {
		return nil
	}
	proseKind := domain.SessionSearchKindAssistant
	if role == "user" {
		proseKind = domain.SessionSearchKindUser
	}
	var units []nativeLine
	if strings.TrimSpace(payload.Text) != "" {
		units = append(units, nativeLine{kind: proseKind, text: payload.Text})
	}
	content := make([]messagePart, 0, len(parts)+len(payload.Content))
	for _, data := range parts {
		var part messagePart
		if json.Unmarshal([]byte(data), &part) != nil {
			continue
		}
		if role == "user" && part.Type == "text" && part.Text == payload.Text {
			continue
		}
		content = append(content, part)
	}
	for _, part := range append(content, payload.Content...) {
		switch part.Type {
		case "text":
			if strings.TrimSpace(part.Text) != "" {
				units = append(units, nativeLine{kind: proseKind, text: part.Text})
			}
		case "tool":
			if unit, ok := openCodeToolUnit(part.Name, part.State); ok {
				units = append(units, unit)
			}
		}
	}
	return units
}

// openCodeToolRun is a tool part's state: what it was asked to do, what it
// printed, and the error if it failed.
type openCodeToolRun struct {
	Input   json.RawMessage `json:"input"`
	Content json.RawMessage `json:"content"`
	Error   json.RawMessage `json:"error"`
}

// openCodeToolUnit turns one tool part into a unit: its name and remembered
// argument, then the start of its output (coverage.go). A shell command is a
// command row; a file read, written or edited is a path row whose path goes in
// the paths column. Written and edited contents are not indexed.
func openCodeToolUnit(name string, run openCodeToolRun) (nativeLine, bool) {
	output := strings.TrimSpace(toolResultText(run.Content) + "\n" + toolResultText(run.Error))
	body := toolText(name, toolArgument(run.Input), output)
	if body == "" {
		return nativeLine{}, false
	}
	var input struct {
		Command  string `json:"command"`
		Path     string `json:"path"`
		FilePath string `json:"filePath"`
	}
	_ = json.Unmarshal(run.Input, &input)
	path := input.Path
	if path == "" {
		path = input.FilePath
	}
	switch {
	case input.Command != "":
		return nativeLine{kind: domain.SessionSearchKindCommand, text: body}, true
	case path != "":
		return nativeLine{kind: domain.SessionSearchKindPath, text: body, paths: []string{path}}, true
	default:
		return nativeLine{kind: domain.SessionSearchKindTool, text: body}, true
	}
}

// openCodeLegacyMessage extracts the role and text from a legacy message row.
func openCodeLegacyMessage(data string, storedParts ...string) (role, text string) {
	type textPart struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	var payload struct {
		Role    string     `json:"role"`
		Content []textPart `json:"content"`
	}
	if json.Unmarshal([]byte(data), &payload) != nil {
		return "", ""
	}
	content := payload.Content
	if len(storedParts) > 0 && storedParts[0] != "" {
		var parts []string
		if json.Unmarshal([]byte(storedParts[0]), &parts) == nil && len(parts) > 0 {
			textParts := make([]textPart, 0, len(parts))
			for _, raw := range parts {
				var part textPart
				if json.Unmarshal([]byte(raw), &part) == nil && part.Type == "text" && strings.TrimSpace(part.Text) != "" {
					textParts = append(textParts, part)
				}
			}
			if len(textParts) > 0 {
				content = textParts
			}
		}
	}
	var builder strings.Builder
	for _, part := range content {
		if part.Type != "text" || strings.TrimSpace(part.Text) == "" {
			continue
		}
		if builder.Len() > 0 {
			builder.WriteString("\n\n")
		}
		builder.WriteString(part.Text)
	}
	return payload.Role, builder.String()
}

// openCodeDatabasePath resolves the OpenCode database for a data home.
func openCodeDatabasePath(dataHome string) string {
	if strings.TrimSpace(dataHome) == "" {
		return ""
	}
	return filepath.Join(dataHome, "opencode", "opencode.db")
}

// indexOpenCodeSession indexes one OpenCode session from its provider database.
// It is a native source like the JSONL ones: the cursor is the provider's own
// sequence, and the database is opened read-only.
func (s *Service) indexOpenCodeSession(ctx context.Context, target domain.SessionSearchTarget, dataHome string) bool {
	sourceKey := NativeSourceKey(target.Harness, string(target.ID))
	path := openCodeDatabasePath(dataHome)
	if path == "" {
		s.markUnsupported(ctx, sourceKey, target)
		return false
	}
	store, err := openOpenCodeStore(ctx, path)
	if errors.Is(err, os.ErrNotExist) {
		// No OpenCode install is not a failure: the session is still findable by
		// its title, and coverage stays quiet.
		s.markUnsupported(ctx, sourceKey, target)
		return false
	}
	if err != nil {
		s.recordSourceError(ctx, sourceKey, domain.SessionSearchSourceNative, target, err)
		return false
	}
	defer store.close()

	previous, hadPrevious, err := s.sourceState(ctx, sourceKey)
	if err != nil {
		s.log.Warn("session search source read failed", "source", sourceKey, "error", err)
		return false
	}
	providerID, v2, resolveErr := store.resolveSession(ctx, target.NativeSessionID, target.WorkspacePath)
	if resolveErr != nil {
		s.recordSourceError(ctx, sourceKey, domain.SessionSearchSourceNative, target, resolveErr)
		return false
	}
	// The cursor is a position in one provider session. A source read by an
	// older reader, or from another provider session (a recorded id replacing a
	// directory match, say), is read again from the start, and what it indexed
	// from the other session is dropped.
	found := providerID != ""
	fingerprint := nativeFormat + ":" + providerID
	switch {
	case v2:
		fingerprint = nativeFormat + "+opencode-v2-parts3:" + providerID
	case store.mixed:
		fingerprint = nativeFormat + "+opencode-v1-mixed:" + providerID
	}
	// FileMtime holds the latest row update read (see sessionMessages).
	// Start before the first valid sequence, including seq 0.
	cursor, updated, previousCount := int64(-1), int64(0), int64(-1)
	if hadPrevious && previous.Path == path && previous.Fingerprint == fingerprint {
		cursor, updated = previous.CursorValue, previous.FileMtime
		if v2 {
			// A missing or invalid stamp predates rewind tracking and requires
			// one full snapshot before the incremental cursor can be reused.
			if count, err := strconv.ParseInt(previous.Stamp, 10, 64); err == nil && count >= 0 {
				previousCount = count
			}
		}
	} else if hadPrevious && (found || (store.mixed && previous.Fingerprint != "")) {
		if err := s.store.DeleteSessionSearchDocsForSource(ctx, sourceKey); err != nil {
			s.log.Warn("session search reset failed", "source", sourceKey, "error", err)
			return false
		}
	}
	if !found {
		// The provider has no session for this workspace. The title document is
		// still worth having, and the source is not broken.
		s.writeTitleDoc(ctx, sourceKey, target)
		_ = s.store.UpsertSessionSearchSource(ctx, domain.SessionSearchSource{
			SourceKey: sourceKey,
			Kind:      domain.SessionSearchSourceNative,
			SessionID: string(target.ID),
			ProjectID: string(target.ProjectID),
			Harness:   string(target.Harness),
			Path:      path,
			State:     domain.SessionSearchSourceActive,
			UpdatedAt: s.now(),
		})
		return false
	}
	read, err := store.messages(ctx, providerID, v2, cursor, updated, previousCount)
	if err != nil {
		s.recordSourceError(ctx, sourceKey, domain.SessionSearchSourceNative, target, err)
		return false
	}
	now := s.now()
	docs := make([]domain.SessionSearchDoc, 0, len(read.lines)+1)
	for _, line := range read.lines {
		docs = append(docs, nativeDocs(sourceKey, target, line, now)...)
	}
	// A row read again may have been rewritten: a chunk or part it no longer has
	// must not stay searchable, so a changed row's documents are dropped before
	// its new ones are written. Rows not read again keep theirs.
	if err := s.replaceOpenCodeRows(ctx, sourceKey, read.revisited, docs); err != nil {
		s.recordSourceError(ctx, sourceKey, domain.SessionSearchSourceNative, target, err)
		return false
	}
	if title, ok := s.sessionTitleDoc(sourceKey, target); ok {
		docs = append(docs, title)
	}
	// Only a full snapshot can distinguish a deleted document from an
	// older one omitted by an incremental read.
	if _, err := s.writeChanged(ctx, sourceKey, docs, read.fullSnapshot); err != nil {
		s.recordSourceError(ctx, sourceKey, domain.SessionSearchSourceNative, target, err)
		return false
	}
	count, countErr := s.store.CountSessionSearchDocsForSource(ctx, sourceKey)
	if countErr != nil {
		s.log.Warn("session search count failed", "source", sourceKey, "error", countErr)
	}
	source := domain.SessionSearchSource{
		SourceKey:   sourceKey,
		Kind:        domain.SessionSearchSourceNative,
		SessionID:   string(target.ID),
		ProjectID:   string(target.ProjectID),
		Harness:     string(target.Harness),
		Path:        path,
		CursorValue: read.cursor,
		FileMtime:   read.updated,
		Fingerprint: fingerprint,
		FileSize:    fileSize(path),
		DocCount:    count,
		State:       domain.SessionSearchSourceActive,
		UpdatedAt:   now,
	}
	if v2 {
		source.Stamp = strconv.FormatInt(read.messageCount, 10)
	}
	if err := s.store.UpsertSessionSearchSource(ctx, source); err != nil {
		s.log.Warn("session search source update failed", "source", sourceKey, "error", err)
		return false
	}
	return len(docs) > 0
}

// replaceOpenCodeRows deletes the stored documents of each revisited row whose
// documents changed, so the new ones replace them whole. A row's documents are
// keyed "line:<seq>:<part>", with a "#<n>" suffix per chunk; one whose stored
// keys and fingerprints match the new ones is left alone, and writeChanged
// then skips it too.
func (s *Service) replaceOpenCodeRows(ctx context.Context, sourceKey string, seqs []int64, docs []domain.SessionSearchDoc) error {
	if len(seqs) == 0 {
		return nil
	}
	refs, err := s.store.SessionSearchSourceDocs(ctx, sourceKey)
	if err != nil {
		return err
	}
	rowOf := func(key string) string {
		if rest, ok := strings.CutPrefix(key, "line:"); ok {
			if seq, _, found := strings.Cut(rest, ":"); found {
				return seq
			}
		}
		return ""
	}
	fresh := map[string]map[string]int64{}
	for _, doc := range docs {
		if row := rowOf(doc.DocKey); row != "" {
			if fresh[row] == nil {
				fresh[row] = map[string]int64{}
			}
			fresh[row][doc.DocKey+"\x00"+string(doc.Kind)] = doc.Fingerprint()
		}
	}
	stored := map[string][]domain.SessionSearchDocRef{}
	for _, ref := range refs {
		if row := rowOf(ref.DocKey); row != "" {
			stored[row] = append(stored[row], ref)
		}
	}
	var ids []int64
	for _, seq := range seqs {
		row := fmt.Sprint(seq)
		same := len(stored[row]) == len(fresh[row])
		for _, ref := range stored[row] {
			if fingerprint, ok := fresh[row][ref.DocKey+"\x00"+string(ref.Kind)]; !ok || fingerprint != ref.Fingerprint {
				same = false
				break
			}
		}
		if same {
			continue
		}
		for _, ref := range stored[row] {
			ids = append(ids, ref.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	return s.store.DeleteSessionSearchDocsByID(ctx, ids)
}

func fileSize(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}
