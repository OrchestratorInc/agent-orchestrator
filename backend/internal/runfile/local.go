package runfile

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// DataDir selects a separate fork profile.
func DataDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	dir := os.Getenv("AO_DATA_DIR")
	if dir == "" {
		dir = filepath.Join(home, ".ao", "local")
	}
	if !filepath.IsAbs(dir) || strings.HasPrefix(strings.ReplaceAll(dir, `\`, "/"), "//") {
		return "", errors.New("choose a separate, absolute fork data directory")
	}
	dir = filepath.Clean(dir)
	resolved, err := canonical(dir)
	if err != nil {
		return "", err
	}
	home, err = canonical(home)
	if err != nil {
		return "", err
	}
	original := filepath.Join(home, ".ao")
	root, err := canonical(original)
	if err != nil {
		return "", err
	}
	key := func(path string) string {
		if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
			return strings.ToLower(path)
		}
		return path
	}
	in := func(dir, root string) bool {
		return key(dir) == key(root) || strings.HasPrefix(key(dir), key(root)+string(filepath.Separator))
	}
	if key(resolved) == key(home) || resolved == filepath.Dir(resolved) ||
		in(dir, original) && key(dir) != key(filepath.Join(original, "local")) ||
		in(resolved, root) && key(resolved) != key(filepath.Join(root, "local")) {
		return "", errors.New("choose a separate fork profile outside the original application directory")
	}
	for _, name := range []string{"data", "electron"} {
		reserved, err := canonical(filepath.Join(root, name))
		if err != nil || in(resolved, reserved) {
			return "", errors.New("original application profile reserved")
		}
	}
	return dir, nil
}

func canonical(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if !errors.Is(err, os.ErrNotExist) || filepath.Dir(path) == path {
		return resolved, err
	}
	parent, err := canonical(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, filepath.Base(path)), nil
}

// Owned rejects redirected files and directories owned by another account.
func Owned(path string, dir bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if dir != info.IsDir() || !dir && !info.Mode().IsRegular() || !owned(path, info) {
		return errors.New("unsafe local profile entry")
	}
	return nil
}

// Private checks the entry type and private permissions.
func Private(path string, dir bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if dir != info.IsDir() || !dir && !info.Mode().IsRegular() || !owned(path, info) || runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return errors.New("private local profile required (0o700 directory, 0o600 file)")
	}
	return nil
}
