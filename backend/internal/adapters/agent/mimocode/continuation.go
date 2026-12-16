package mimocode

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	_ "modernc.org/sqlite" // register the read-only provider database driver

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// MiMo Code continuation for imported chats. Unlike the file-per-conversation
// providers, MiMo Code records every session as a row in one SQLite database
// (mimocode.db), so the native state root is the data directory and session
// existence is a read-only row lookup, never a transcript file on disk.

var (
	_ ports.AgentNativeSessionConfigProvider = (*Plugin)(nil)
	_ ports.AgentNativeSessionProber         = (*Plugin)(nil)
)

// mimoCodeSessionID matches MiMo Code's session identifiers (for example
// ses_e830c4a8affelmmC9j6HFbCZAr).
var mimoCodeSessionID = regexp.MustCompile(`^ses_[A-Za-z0-9]+$`)

// NativeSessionConfigDir resolves MiMo Code's data directory exactly as the
// provider does: MIMOCODE_HOME, else $XDG_DATA_HOME/mimocode, else
// ~/.local/share/mimocode. The launch env takes precedence over the process
// environment so a project-scoped override is honored.
func (p *Plugin) NativeSessionConfigDir(ctx context.Context, env map[string]string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	lookup := func(key string) string {
		if env != nil {
			if value, ok := env[key]; ok {
				return strings.TrimSpace(value)
			}
		}
		return strings.TrimSpace(os.Getenv(key))
	}
	if path := lookup("MIMOCODE_DB"); path != "" && path != "mimocode.db" {
		if filepath.IsAbs(path) && filepath.Base(path) == "mimocode.db" {
			return filepath.Dir(path), nil
		}
		return "", errors.New("mimo-code custom database binding requires explicit import override")
	}
	if dir := lookup("MIMOCODE_HOME"); dir != "" {
		return filepath.Join(dir, "data"), nil
	}
	if dataHome := lookup("XDG_DATA_HOME"); dataHome != "" {
		return filepath.Join(dataHome, "mimocode"), nil
	}
	home := lookup("HOME")
	if home == "" {
		var err error
		if home, err = os.UserHomeDir(); err != nil {
			return "", errors.Errorf("mimocode: resolve data dir: %w", err)
		}
	}
	return filepath.Join(home, ".local", "share", "mimocode"), nil
}

// ProbeNativeSession reports whether the imported conversation still backs a
// resumable MiMo Code session: a non-archived, top-level row in mimocode.db.
// A missing database or row is unavailable; an unreadable one is unknown so a
// transient lock does not look like deletion.
func (p *Plugin) ProbeNativeSession(ctx context.Context, ref ports.NativeSessionRef) (ports.NativeSessionAvailability, error) {
	configDir := strings.TrimSpace(ref.ConfigDir)
	sessionID := strings.TrimSpace(ref.NativeSessionID)
	if configDir == "" || sessionID == "" {
		return ports.NativeSessionAvailabilityUnknown, nil
	}
	if !mimoCodeSessionID.MatchString(sessionID) {
		return ports.NativeSessionAvailabilityUnavailable, nil
	}
	dbPath := filepath.Join(configDir, "mimocode.db")
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ports.NativeSessionAvailabilityUnavailable, nil
		}
		return ports.NativeSessionAvailabilityUnknown, err
	}
	db, err := sql.Open("sqlite", mimoReadOnlyDatabaseURI(dbPath))
	if err != nil {
		return ports.NativeSessionAvailabilityUnknown, err
	}
	defer func() { _ = db.Close() }()
	var count int
	err = db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM session
		WHERE id = ? AND time_archived IS NULL AND (parent_id IS NULL OR parent_id = '')`, sessionID).Scan(&count)
	if err != nil {
		return ports.NativeSessionAvailabilityUnknown, err
	}
	if count > 0 {
		return ports.NativeSessionAvailabilityAvailable, nil
	}
	return ports.NativeSessionAvailabilityUnavailable, nil
}

func mimoReadOnlyDatabaseURI(path string) string {
	path = filepath.ToSlash(path)
	if len(path) >= 3 && path[1] == ':' && path[2] == '/' && ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) {
		path = "/" + path
	}
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&_pragma=busy_timeout(2000)"}
	return uri.String()
}
