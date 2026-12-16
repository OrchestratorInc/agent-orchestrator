package sessionimport

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	_ "modernc.org/sqlite" // read-only SQLite driver for MiMoCode's session store

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// MiMoCode keeps every conversation in one global SQLite database rather than a
// file per chat, so discovery and parsing read rows instead of walking a
// projects tree. The database is opened read-only (mode=ro) and never written
// or checkpointed; a busy timeout tolerates MiMoCode holding a write lock.
const mimoCodeDBFile = "mimocode.db"

// mimoCodeNativeID matches MiMoCode's session identifiers (for example
// ses_e830c4a8affelmmC9j6HFbCZAr). The terminal resume path stores this verbatim.
var mimoCodeNativeID = regexp.MustCompile(`^ses_[A-Za-z0-9]+$`)

// mimoCodeRoot resolves MiMoCode's data directory exactly as the provider does:
// MIMOCODE_HOME/data, else $XDG_DATA_HOME/mimocode, else ~/.local/share/mimocode.
func mimoCodeRoot(home string) string {
	// Custom database names need a durable filename binding before import can
	// safely resume them. Never offer candidates from another database.
	if path := strings.TrimSpace(os.Getenv("MIMOCODE_DB")); path != "" && path != "mimocode.db" {
		if filepath.IsAbs(path) && filepath.Base(path) == mimoCodeDBFile {
			return filepath.Dir(path)
		}
		return ""
	}
	if dir := strings.TrimSpace(os.Getenv("MIMOCODE_HOME")); dir != "" {
		return filepath.Join(dir, "data")
	}
	if dir := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); dir != "" {
		return filepath.Join(dir, "mimocode")
	}
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "mimocode")
}

// mimoCodeDB opens the provider's store read-only. A missing database is not an
// error: it simply yields no candidates.
func mimoCodeDB(root string) (*sql.DB, error) {
	path := filepath.Join(root, mimoCodeDBFile)
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	// mode=ro never creates or migrates; busy_timeout rides out MiMoCode's writes.
	return sql.Open("sqlite", "file:"+filepath.ToSlash(path)+"?mode=ro&_pragma=busy_timeout(2000)")
}

// discoverMiMoCode lists top-level, non-archived conversations newest first. A
// child session is a spawned sub-agent that belongs to its parent, and an
// archived session is not offered as a live conversation to continue, mirroring
// how Codex hides archived rollouts.
func discoverMiMoCode(ctx context.Context, root string) ([]sourceFiles, error) {
	db, err := mimoCodeDB(root)
	if err != nil || db == nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	return scanMiMoCodeSessions(ctx, db, root)
}

func scanMiMoCodeSessions(ctx context.Context, db *sql.DB, root string) ([]sourceFiles, error) {
	rows, err := db.QueryContext(ctx, `
		SELECT s.id, s.time_updated,
		       (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id),
		       (SELECT COALESCE(MAX(m.time_created), 0) FROM message m WHERE m.session_id = s.id)
		FROM session s
		WHERE (s.parent_id IS NULL OR s.parent_id = '')
		  AND s.time_archived IS NULL
		ORDER BY s.time_updated DESC`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []sourceFiles
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var id string
		var updated, count, lastMsg int64
		if err := rows.Scan(&id, &updated, &count, &lastMsg); err != nil {
			return nil, err
		}
		if !mimoCodeNativeID.MatchString(id) {
			continue
		}
		out = append(out, sourceFiles{
			harness: domain.HarnessMiMoCode,
			root:    root,
			key:     id,
			paths:   []string{id},
			modTime: time.UnixMilli(max(updated, lastMsg)),
			size:    count,
		})
	}
	return out, rows.Err()
}

// readMiMoCodeTranscript reads one conversation from the store. paths[0] is the
// session id. Only user and assistant text parts become visible messages; tool
// calls, reasoning and step markers are provider internals and stay out.
func readMiMoCodeTranscript(ctx context.Context, root string, paths ...string) (transcript, error) {
	t := transcript{harness: domain.HarnessMiMoCode, root: root}
	if len(paths) == 0 {
		return t, errors.New("no transcript")
	}
	sessionID := paths[0]
	if !mimoCodeNativeID.MatchString(sessionID) {
		return t, errors.New("invalid mimo-code session id")
	}
	t.nativeID, t.path, t.paths = sessionID, sessionID, []string{sessionID}

	db, err := mimoCodeDB(root)
	if err != nil {
		return t, err
	}
	if db == nil {
		return t, errors.New("no readable native conversation")
	}
	defer func() { _ = db.Close() }()

	title, timeUpdated, err := readMiMoCodeSessionMeta(ctx, db, sessionID, &t)
	if err != nil {
		return t, err
	}
	textByMessage, shortened, err := openCodeMessageText(ctx, db, sessionID)
	if err != nil {
		return t, err
	}
	t.shortened = t.shortened || shortened
	if err := readMiMoCodeMessages(ctx, db, sessionID, textByMessage, timeUpdated, &t); err != nil {
		return t, err
	}
	// MiMoCode titles an untitled chat "New session - <ISO>"; treat that
	// placeholder as no title and fall back to the opening prompt.
	t.title = strings.TrimSpace(title)
	if t.title == "" || strings.HasPrefix(t.title, "New session - ") {
		t.title = ""
		for _, m := range t.messages {
			if m.Role == domain.MessageRoleUser {
				t.title = m.Text
				break
			}
		}
	}
	t.title = importTitle(t.title)
	return t, nil
}

func readMiMoCodeSessionMeta(ctx context.Context, db *sql.DB, sessionID string, t *transcript) (string, sql.NullInt64, error) {
	var (
		directory, title      string
		parentID              sql.NullString
		timeUpdated, archived sql.NullInt64
	)
	err := db.QueryRowContext(ctx, `
		SELECT directory, title, parent_id, time_updated, time_archived
		FROM session WHERE id = ?`, sessionID).Scan(&directory, &title, &parentID, &timeUpdated, &archived)
	if errors.Is(err, sql.ErrNoRows) {
		return "", timeUpdated, errors.New("no readable native conversation")
	}
	if err != nil {
		return "", timeUpdated, err
	}
	if archived.Valid {
		return "", timeUpdated, errors.New("archived conversations are not resumable without unarchiving them in MiMoCode")
	}
	if parentID.Valid && strings.TrimSpace(parentID.String) != "" {
		return "", timeUpdated, errors.New("sub-agent sessions belong to their parent conversation")
	}
	if directory != "" && !filepath.IsAbs(directory) {
		return "", timeUpdated, errors.New("transcript working directory must be absolute")
	}
	t.cwd = directory
	return title, timeUpdated, nil
}

func readMiMoCodeMessages(ctx context.Context, db *sql.DB, sessionID string, textByMessage map[string]string, timeUpdated sql.NullInt64, t *transcript) error {
	msgRows, err := db.QueryContext(ctx, `
		SELECT id, json_extract(data, '$.role'), time_created
		FROM message WHERE session_id = ? ORDER BY time_created, id`, sessionID)
	if err != nil {
		return err
	}
	defer func() { _ = msgRows.Close() }()
	now := time.Now()
	var items []tagged
	for msgRows.Next() {
		if err := ctx.Err(); err != nil {
			return err
		}
		var id string
		var role sql.NullString
		var created int64
		if err := msgRows.Scan(&id, &role, &created); err != nil {
			return err
		}
		if role.String != "user" && role.String != "assistant" {
			continue
		}
		text := textByMessage[id]
		if strings.TrimSpace(text) == "" {
			continue
		}
		at := time.UnixMilli(created)
		if at.After(t.last) && at.Before(now.Add(time.Hour)) {
			t.last = at
		}
		items = append(items, tagged{Message: Message{Role: domain.MessageRole(role.String), Text: text, At: at}, kind: "mimocode", id: id})
	}
	if err := msgRows.Err(); err != nil {
		return err
	}
	n := len(items)
	items = trimVisible(items)
	t.shortened = t.shortened || len(items) < n
	hasUser := false
	for _, item := range items {
		if item.Role == domain.MessageRoleUser {
			hasUser = true
		}
		t.messages = append(t.messages, item.Message)
	}
	if !hasUser {
		return errors.New("no readable native conversation")
	}
	if t.last.IsZero() && timeUpdated.Valid {
		t.last = time.UnixMilli(timeUpdated.Int64)
	}
	for i := range t.messages {
		if t.messages[i].At.IsZero() {
			t.messages[i].At = t.last
		}
	}
	return nil
}
