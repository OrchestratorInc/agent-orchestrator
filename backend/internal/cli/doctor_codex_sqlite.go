package cli

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pelletier/go-toml/v2"
	_ "modernc.org/sqlite" // register sqlite driver for Codex database integrity checks

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
)

const (
	codexSQLiteCheckName    = "codex-sqlite"
	codexSQLiteCheckTimeout = 20 * time.Second
)

// checkCodexSQLite reports a malformed Codex SQLite store. With fix it also
// quarantines the malformed databases, renaming them beside the originals.
func (c *commandContext) checkCodexSQLite(ctx context.Context, fix bool) []doctorCheck {
	home, err := codex.New().NativeSessionConfigDir(ctx, nil)
	if err != nil {
		return []doctorCheck{{
			Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
			Message: fmt.Sprintf("skipped Codex SQLite check: could not resolve the Codex home: %v", err),
		}}
	}
	return checkCodexSQLiteHome(ctx, codexSQLiteDir(home), fix, time.Now())
}

// codexSQLiteDir is where Codex keeps its SQLite databases, in Codex's own
// precedence: sqlite_home from config.toml, then CODEX_SQLITE_HOME, then the
// Codex home.
func codexSQLiteDir(codexHome string) string {
	if dir := codexConfigSQLiteHome(filepath.Join(codexHome, "config.toml")); dir != "" {
		return dir
	}
	if dir := codexConfigSQLiteHome(codexSystemConfig); dir != "" {
		return dir
	}
	if dir := expandCodexHome(strings.TrimSpace(os.Getenv("CODEX_SQLITE_HOME"))); dir != "" {
		return dir
	}
	return codexHome
}

func codexConfigSQLiteHome(path string) string {
	data, err := os.ReadFile(path) //nolint:gosec // Codex's own config files.
	if err != nil {
		return ""
	}
	var config struct {
		SQLiteHome string `toml:"sqlite_home"`
	}
	if toml.Unmarshal(data, &config) != nil {
		return ""
	}
	return expandCodexHome(strings.TrimSpace(config.SQLiteHome))
}

// expandCodexHome resolves a leading ~ the way Codex does for sqlite_home and
// normalizes the path to this platform's separators.
func expandCodexHome(path string) string {
	if path == "" {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Clean(path)
	}
	return filepath.Clean(expandHome(path, home))
}

// checkCodexSQLiteHome runs a bounded integrity check on every Codex database
// in dir. A malformed database is reported with the command that quarantines
// it; fix performs that quarantine. Files are never deleted.
func checkCodexSQLiteHome(ctx context.Context, dir string, fix bool, now time.Time) []doctorCheck {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return []doctorCheck{{
			Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
			Message: fmt.Sprintf("could not resolve the Codex SQLite home %s: %v", dir, err),
		}}
	}
	dir = abs
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return []doctorCheck{{
			Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
			Message: fmt.Sprintf("could not read the Codex SQLite home %s: %v", dir, err),
		}}
	}
	checks := make([]doctorCheck, 0, len(entries))
	checked, healthy := 0, 0
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".sqlite") || !entry.Type().IsRegular() {
			continue
		}
		checked++
		path := filepath.Join(dir, name)
		probeCtx, cancel := context.WithTimeout(ctx, codexSQLiteCheckTimeout)
		state, detail := codexSQLiteState(probeCtx, path)
		cancel()
		switch state {
		case codexSQLiteHealthy:
			healthy++
		case codexSQLiteNotADatabase:
			checks = append(checks, doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
				Message: fmt.Sprintf("%s is not a SQLite database (%s); left in place", path, detail),
			})
		case codexSQLiteUnreadable:
			checks = append(checks, doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
				Message: fmt.Sprintf("could not check %s: %s; close Codex and retry", path, detail),
			})
		case codexSQLiteMalformed:
			if !fix {
				checks = append(checks, doctorCheck{
					Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
					Message: fmt.Sprintf("%s is malformed (%s); close Codex, then run `ao doctor --fix` to quarantine it", path, detail),
				})
				continue
			}
			target, err := quarantineCodexSQLite(path, now)
			if err != nil {
				checks = append(checks, doctorCheck{
					Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
					Message: fmt.Sprintf("could not quarantine %s: %v; close every Codex process and retry", path, err),
				})
				continue
			}
			checks = append(checks, doctorCheck{
				Level: doctorWarn, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
				Message: fmt.Sprintf("quarantined malformed %s as %s; Codex rebuilds its history index on the next start", path, target),
			})
		}
	}
	if checked > 0 && healthy == checked {
		checks = append(checks, doctorCheck{
			Level: doctorPass, Section: doctorSectionAgents, Name: codexSQLiteCheckName,
			Message: fmt.Sprintf("%d Codex SQLite database%s in %s healthy", checked, pluralS(checked), dir),
		})
	}
	return checks
}

type codexSQLiteCondition int

const (
	codexSQLiteHealthy codexSQLiteCondition = iota
	codexSQLiteMalformed
	codexSQLiteNotADatabase
	codexSQLiteUnreadable
)

// codexSQLiteState runs PRAGMA quick_check, which scans for the page and index
// errors a damaged database reports. The connection is read-only so the
// diagnostic never checkpoints or otherwise writes the database or its WAL;
// SQLite may still create the transient -shm shared index WAL locking needs.
func codexSQLiteState(ctx context.Context, path string) (codexSQLiteCondition, string) {
	db, err := sql.Open("sqlite", codexSQLiteURI(path))
	if err != nil {
		return codexSQLiteUnreadable, err.Error()
	}
	defer func() { _ = db.Close() }()
	rows, err := db.QueryContext(ctx, "PRAGMA quick_check")
	if err != nil {
		return codexSQLiteFailure(err)
	}
	defer func() { _ = rows.Close() }()
	var problems []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			return codexSQLiteUnreadable, err.Error()
		}
		if line != "ok" {
			problems = append(problems, line)
		}
	}
	if err := rows.Err(); err != nil {
		return codexSQLiteFailure(err)
	}
	if len(problems) == 0 {
		return codexSQLiteHealthy, ""
	}
	if len(problems) > 2 {
		problems = append(problems[:2], fmt.Sprintf("and %d more", len(problems)-2))
	}
	return codexSQLiteMalformed, strings.Join(problems, "; ")
}

// codexSQLiteURI is the escaped SQLite file URI for path, opened read-only with
// a busy timeout. A plain path is not enough: the driver reads text after "?"
// as DSN parameters, so a path containing one would open another file.
func codexSQLiteURI(path string) string {
	slash := filepath.ToSlash(path)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	u := url.URL{Scheme: "file", Path: slash}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "busy_timeout(2000)")
	u.RawQuery = q.Encode()
	return u.String()
}

func codexSQLiteFailure(err error) (codexSQLiteCondition, string) {
	detail := err.Error()
	lower := strings.ToLower(detail)
	switch {
	case strings.Contains(lower, "not a database"):
		return codexSQLiteNotADatabase, detail
	case strings.Contains(lower, "malformed"), strings.Contains(lower, "corrupt"):
		return codexSQLiteMalformed, detail
	}
	return codexSQLiteUnreadable, detail
}

// quarantineTargetFree reports whether base and every companion destination
// are unused. An interrupted quarantine can leave a companion behind without
// the main file, so all of them count as taken.
func quarantineTargetFree(base string) (bool, error) {
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		_, err := os.Lstat(base + suffix)
		switch {
		case errors.Is(err, fs.ErrNotExist):
		case err != nil:
			return false, err
		default:
			return false, nil
		}
	}
	return true, nil
}

// quarantineCodexSQLite renames a malformed database and its SQLite companion
// files to <name>.malformed-<UTC date>[-N], rolling back when a later rename
// fails. The main file moves last so an interrupted run never leaves its
// companions behind a fresh database.
func quarantineCodexSQLite(path string, now time.Time) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("not a regular file")
	}
	base, err := reserveQuarantineTarget(path, now.UTC().Format("20060102"))
	if err != nil {
		return "", err
	}
	kept := false
	defer func() {
		if !kept {
			_ = os.Remove(base)
		}
	}()
	moved := make([][2]string, 0, 4)
	undo := func() []string {
		var stuck []string
		for i := len(moved) - 1; i >= 0; i-- {
			if err := os.Rename(moved[i][1], moved[i][0]); err != nil {
				stuck = append(stuck, fmt.Sprintf("%s is at %s: %v", moved[i][0], moved[i][1], err))
			}
		}
		return stuck
	}
	fail := func(err error) (string, error) {
		if stuck := undo(); len(stuck) > 0 {
			return "", fmt.Errorf("%w; rollback could not restore %s", err, strings.Join(stuck, ", "))
		}
		return "", err
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		from := path + suffix
		if _, err := os.Lstat(from); err != nil {
			continue
		}
		to := base + suffix
		if err := os.Rename(from, to); err != nil {
			return fail(err)
		}
		moved = append(moved, [2]string{from, to})
	}
	if err := os.Rename(path, base); err != nil {
		return fail(err)
	}
	kept = true
	return base, nil
}

// reserveQuarantineTarget claims the first free quarantine suffix by creating
// its main destination exclusively, so two --fix runs cannot select the same
// name and overwrite each other's backups.
func reserveQuarantineTarget(path, date string) (string, error) {
	for n := 1; ; n++ {
		base := path + ".malformed-" + date
		if n > 1 {
			base = fmt.Sprintf("%s.malformed-%s-%d", path, date, n)
		}
		free, err := quarantineTargetFree(base)
		if err != nil {
			return "", err
		}
		if !free {
			continue
		}
		f, err := os.OpenFile(base, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		switch {
		case errors.Is(err, fs.ErrExist):
			continue
		case err != nil:
			return "", err
		}
		if err := f.Close(); err != nil {
			_ = os.Remove(base)
			return "", err
		}
		return base, nil
	}
}
