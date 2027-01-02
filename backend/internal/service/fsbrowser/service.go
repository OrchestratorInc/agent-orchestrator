// Package fsbrowser lists and creates directories for remote clients.
package fsbrowser

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const maxEntries = 500

// Entry is one visible subdirectory.
type Entry struct {
	Name    string
	Path    string
	GitRepo bool
}

// Listing is a bounded directory listing on the daemon host.
type Listing struct {
	Path      string
	Parent    string
	Entries   []Entry
	Truncated bool
}

// Service browses the daemon host's filesystem without exposing file contents.
type Service struct{}

// New constructs a directory browser backed by the host filesystem.
func New() *Service { return &Service{} }

// List returns the visible subdirectories of path. An empty path uses the
// daemon user's home directory.
func (*Service) List(ctx context.Context, path string) (Listing, error) {
	if err := ctx.Err(); err != nil {
		return Listing{}, err
	}
	if path == "" {
		var err error
		path, err = os.UserHomeDir()
		if err != nil {
			return Listing{}, err
		}
	}
	if !filepath.IsAbs(path) {
		return Listing{}, apierr.Invalid("FS_PATH_NOT_ABSOLUTE", "path must be absolute on the daemon host", nil)
	}
	path = filepath.Clean(path)

	entries, err := os.ReadDir(path)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			return Listing{}, apierr.NotFound("FS_NOT_FOUND", "no such directory on the daemon host")
		case errors.Is(err, os.ErrPermission):
			return Listing{}, apierr.Forbidden("FS_FORBIDDEN", "the daemon may not read that directory")
		default:
			return Listing{}, apierr.Invalid("FS_NOT_A_DIRECTORY", "not a directory", nil)
		}
	}

	out := Listing{Path: path, Parent: filepath.Dir(path), Entries: []Entry{}}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		child := filepath.Join(path, entry.Name())
		if !entry.IsDir() {
			if entry.Type()&os.ModeSymlink == 0 {
				continue
			}
			target, statErr := os.Stat(child)
			if statErr != nil || !target.IsDir() {
				continue
			}
		}
		if len(out.Entries) == maxEntries {
			out.Truncated = true
			break
		}
		// .git may be a directory (normal clone) or a file (worktree): both are repos.
		_, gitErr := os.Stat(filepath.Join(child, ".git"))
		out.Entries = append(out.Entries, Entry{Name: entry.Name(), Path: child, GitRepo: gitErr == nil})
	}
	return out, nil
}

// Create makes one new folder named name inside parent and returns its path.
func (*Service) Create(ctx context.Context, parent, name string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !filepath.IsAbs(parent) || filepath.Clean(parent) != parent {
		return "", apierr.Invalid("FS_PATH_NOT_ABSOLUTE", "path must be absolute on the daemon host, without . or .. parts", nil)
	}
	name = strings.TrimSpace(name)
	if name == "" || strings.HasPrefix(name, ".") || strings.ContainsAny(name, "/\\\x00") || !filepath.IsLocal(name) {
		return "", apierr.Invalid("FS_INVALID_NAME", "enter a folder name without slashes or a leading dot", nil)
	}
	// The trailing separator makes a named pipe fail instead of blocking.
	root, err := os.OpenRoot(parent + string(filepath.Separator))
	if err == nil {
		defer func() { _ = root.Close() }()
		err = root.Mkdir(name, 0o755)
	}
	if err != nil {
		switch {
		case errors.Is(err, os.ErrExist):
			return "", apierr.Conflict("FS_EXISTS", "a file or folder with that name already exists", nil)
		case errors.Is(err, os.ErrNotExist):
			return "", apierr.NotFound("FS_NOT_FOUND", "no such directory on the daemon host")
		case errors.Is(err, os.ErrPermission):
			return "", apierr.Forbidden("FS_FORBIDDEN", "the daemon may not write to that directory")
		default:
			return "", apierr.Invalid("FS_CREATE_FAILED", "the folder could not be created", nil)
		}
	}
	return filepath.Join(parent, name), nil
}
