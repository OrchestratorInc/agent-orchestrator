package sessionartifacts

import (
	"os"
	"path/filepath"
	"strings"
)

// Contains reports whether path names a location inside dir: an absolute path
// that stays inside dir once cleaned and once symlinks are resolved, so a link
// inside dir cannot point a write elsewhere. An empty dir or a relative path is
// never inside.
func Contains(dir, path string) bool {
	if dir == "" || !filepath.IsAbs(dir) || !filepath.IsAbs(path) {
		return false
	}
	dir, path = filepath.Clean(dir), filepath.Clean(path)
	if !within(dir, path) {
		return false
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		// The folder does not exist yet, so nothing inside it can be a link.
		return os.IsNotExist(err)
	}
	return within(realDir, resolveExisting(path))
}

func within(dir, path string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}
