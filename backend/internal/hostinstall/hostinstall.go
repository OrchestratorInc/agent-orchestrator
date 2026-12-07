// Package hostinstall installs a headless Orchestrator host package
// (ao-host-<os>-<arch>.tar.gz) under ~/.ao/host: it verifies and unpacks the
// package into a new release, switches ~/.ao/host/current to it, writes the
// ao launcher, and removes releases nothing uses any more.
package hostinstall

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// LauncherMarker identifies a launcher an Orchestrator installer wrote.
const LauncherMarker = "# Orchestrator CLI (written by install.sh; safe to delete)"

const releaseTimeLayout = "20060102150405"

var (
	releaseName = regexp.MustCompile(`^[0-9]{14}-[0-9]+$`)
	required    = []string{"daemon/ao", "daemon/ao-chat-host", "daemon/ao-mcp", "acp-runtime/node/bin/node", "acp-runtime/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js", "tmux/bin/tmux"}
)

// Daemon is what is known about the running daemon before the install.
type Daemon struct {
	// Unknown means a daemon may be running from a release this install
	// cannot name, so no release is removed.
	Unknown   bool
	Exe       string
	StartedAt time.Time
}

// Options configure one install.
type Options struct {
	Home   string
	BinDir string
	Bundle string
	SHA256 string
	Daemon Daemon
	Now    func() time.Time
	Pid    int
	Run    func(ctx context.Context, name string, args ...string) (string, error)
}

// Result reports what an install did.
type Result struct {
	Version  string
	Release  string
	Launcher string
	// LauncherSkipped is the existing launcher path left unchanged because
	// another program owns it.
	LauncherSkipped string
	// DaemonRelease is the older release the running daemon still uses.
	DaemonRelease string
	Removed       []string
	PruneSkipped  bool
}

// Root is the host install folder under home.
func Root(home string) string { return filepath.Join(home, ".ao", "host") }

// Install installs opts.Bundle and switches the host to it.
func Install(ctx context.Context, opts Options) (Result, error) {
	root := Root(opts.Home)
	releases := filepath.Join(root, "releases")
	currentLink := filepath.Join(root, "current")
	if opts.SHA256 != "" {
		if err := checkSHA256(opts.Bundle, opts.SHA256); err != nil {
			return Result{}, err
		}
	}
	if info, err := os.Lstat(currentLink); err == nil && info.Mode()&os.ModeSymlink == 0 {
		return Result{}, fmt.Errorf("refusing to replace %s: it is not a symlink", currentLink)
	}
	if err := os.MkdirAll(releases, 0o755); err != nil {
		return Result{}, err
	}
	stage, err := os.MkdirTemp(releases, ".stage-")
	if err != nil {
		return Result{}, err
	}
	keepStage := false
	defer func() {
		if !keepStage {
			_ = os.RemoveAll(stage)
		}
	}()
	if err := unpack(opts.Bundle, stage); err != nil {
		return Result{}, err
	}
	version, err := preflight(ctx, filepath.Join(stage, "resources"), opts.Run)
	if err != nil {
		return Result{}, err
	}

	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return Result{}, err
	}
	previousText, _ := os.Readlink(currentLink)
	previous := releaseOf(root, realRoot, previousText)
	names, err := releaseNames(releases)
	if err != nil {
		return Result{}, err
	}
	running, known := daemonRelease(root, realRoot, names, opts.Daemon)

	name := opts.Now().Format(releaseTimeLayout) + fmt.Sprintf("-%d", opts.Pid)
	release := filepath.Join(releases, name)
	if err := os.Rename(stage, release); err != nil {
		return Result{}, err
	}
	keepStage = true
	if err := switchLink(currentLink, release); err != nil {
		_ = os.RemoveAll(release)
		return Result{}, err
	}
	result := Result{Version: version, Release: release}

	if opts.BinDir != "" {
		launcher, written, err := writeLauncher(opts.BinDir, filepath.Join(currentLink, "resources", "daemon", "ao"))
		if err != nil {
			restoreErr := restoreLink(currentLink, previousText)
			if restoreErr == nil {
				_ = os.RemoveAll(release)
			}
			return Result{}, errors.Join(fmt.Errorf("write %s: %w", launcher, err), restoreErr)
		}
		if written {
			result.Launcher = launcher
		} else {
			result.LauncherSkipped = launcher
		}
	}

	if running != "" && running != name {
		result.DaemonRelease = filepath.Join(releases, running)
	}
	if !known {
		result.PruneSkipped = true
		return result, nil
	}
	keep := map[string]bool{name: true, previous: true, running: true}
	for _, pinned := range serviceReleases(opts.Home, names) {
		keep[pinned] = true
	}
	for _, old := range names {
		if keep[old] || old > name {
			continue
		}
		if err := os.RemoveAll(filepath.Join(releases, old)); err == nil {
			result.Removed = append(result.Removed, filepath.Join(releases, old))
		}
	}
	return result, nil
}

func checkSHA256(file, want string) error {
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, strings.TrimSpace(want)) {
		return fmt.Errorf("%s has SHA-256 %s, not %s", file, got, want)
	}
	return nil
}

func unpack(bundle, dest string) error {
	f, err := os.Open(bundle)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("%s is not a .tar.gz: %w", bundle, err)
	}
	root, err := os.OpenRoot(dest)
	if err != nil {
		return err
	}
	defer root.Close()
	tr := tar.NewReader(gz)
	links := map[string]bool{}
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("%s is not a valid .tar.gz: %w", bundle, err)
		}
		name := strings.TrimSuffix(h.Name, "/")
		if !validName(name) {
			return fmt.Errorf("refusing to unpack %s: %q is outside resources/", bundle, h.Name)
		}
		for prefix := path.Dir(name); prefix != "."; prefix = path.Dir(prefix) {
			if links[prefix] {
				return fmt.Errorf("refusing to unpack %s: %q is stored beneath a link", bundle, h.Name)
			}
		}
		mode := os.FileMode(h.Mode).Perm()
		switch h.Typeflag {
		case tar.TypeDir:
			err = root.MkdirAll(name, 0o755)
		case tar.TypeReg:
			err = writeEntry(root, name, mode, tr)
		case tar.TypeSymlink:
			if !linkStaysInside(name, h.Linkname) {
				return fmt.Errorf("refusing to unpack %s: link %q points outside resources/", bundle, h.Name)
			}
			links[name] = true
			if err = root.MkdirAll(path.Dir(name), 0o755); err == nil {
				err = root.Symlink(h.Linkname, name)
			}
		default:
			return fmt.Errorf("refusing to unpack %s: %q is not a file, folder or link", bundle, h.Name)
		}
		if err != nil {
			return fmt.Errorf("unpack %s: %w", h.Name, err)
		}
	}
}

func validName(name string) bool {
	if name == "resources" {
		return true
	}
	if !strings.HasPrefix(name, "resources/") || strings.Contains(name, "//") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func linkStaysInside(name, target string) bool {
	if target == "" || path.IsAbs(target) {
		return false
	}
	depth := strings.Count(name, "/")
	descended := false
	for _, step := range strings.Split(target, "/") {
		switch step {
		case "", ".":
		case "..":
			if descended {
				return false
			}
			depth--
		default:
			descended = true
			depth++
		}
		if depth < 1 {
			return false
		}
	}
	return true
}

func writeEntry(root *os.Root, name string, mode os.FileMode, r io.Reader) error {
	if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
		return err
	}
	f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, r); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func preflight(ctx context.Context, resources string, run func(context.Context, string, ...string) (string, error)) (string, error) {
	for _, file := range required {
		info, err := os.Stat(filepath.Join(resources, file))
		if err != nil || !info.Mode().IsRegular() {
			return "", fmt.Errorf("the package is incomplete: resources/%s is missing", file)
		}
		if !strings.HasSuffix(file, ".js") && info.Mode().Perm()&0o111 == 0 {
			return "", fmt.Errorf("the package is broken: resources/%s is not executable", file)
		}
	}
	out, err := run(ctx, filepath.Join(resources, "daemon", "ao"), "version")
	if err != nil {
		return "", fmt.Errorf("the packaged ao does not run on this machine: %w", err)
	}
	version, _, _ := strings.Cut(strings.TrimSpace(out), " ")
	if version == "" {
		return "", errors.New("the packaged ao did not report a version")
	}
	for _, check := range [][]string{{"acp-runtime/node/bin/node", "--version"}, {"tmux/bin/tmux", "-V"}} {
		if _, err := run(ctx, filepath.Join(resources, check[0]), check[1]); err != nil {
			return "", fmt.Errorf("the packaged %s does not run on this machine: %w", check[0], err)
		}
	}
	return version, nil
}

func releaseNames(releases string) ([]string, error) {
	entries, err := os.ReadDir(releases)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() && releaseName.MatchString(entry.Name()) {
			names = append(names, entry.Name())
		}
	}
	slices.Sort(names)
	return names, nil
}

func releaseOf(root, realRoot, p string) string {
	if p == "" {
		return ""
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(root, p)
	}
	for _, base := range []string{root, realRoot} {
		rel, err := filepath.Rel(filepath.Join(base, "releases"), filepath.Clean(p))
		if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
			continue
		}
		name, _, _ := strings.Cut(rel, string(filepath.Separator))
		if releaseName.MatchString(name) {
			return name
		}
	}
	return ""
}

func within(base, p string) bool {
	rel, err := filepath.Rel(base, p)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func daemonRelease(root, realRoot string, names []string, d Daemon) (string, bool) {
	if d.Unknown {
		return "", false
	}
	if d.Exe == "" {
		return "", true
	}
	if name := releaseOf(root, realRoot, d.Exe); name != "" {
		return name, true
	}
	resolved, err := filepath.EvalSymlinks(d.Exe)
	inHost := within(root, d.Exe) || within(realRoot, d.Exe)
	if err != nil {
		return "", !inHost
	}
	if !inHost && releaseOf(root, realRoot, resolved) == "" {
		return "", true
	}
	started := d.StartedAt.Local().Format(releaseTimeLayout)
	current := ""
	for _, name := range names {
		if name[:len(releaseTimeLayout)] <= started {
			current = name
		}
	}
	return current, current != ""
}

func serviceReleases(home string, names []string) []string {
	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" {
		config = filepath.Join(home, ".config")
	}
	var files []string
	for _, pattern := range []string{
		filepath.Join(home, "Library", "LaunchAgents", "dev.agent-orchestrator.serve*.plist"),
		filepath.Join(home, "Library", "LaunchAgents", "dev.aoagents.self-hosted.plist"),
		filepath.Join(config, "systemd", "user", "*.service"),
	} {
		matches, _ := filepath.Glob(pattern)
		files = append(files, matches...)
	}
	var pinned []string
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			continue
		}
		for _, name := range names {
			if strings.Contains(string(data), "/releases/"+name+"/") {
				pinned = append(pinned, name)
			}
		}
	}
	return pinned
}

func switchLink(link, target string) error {
	tmp := fmt.Sprintf("%s.%d.tmp", link, os.Getpid())
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	if err := os.Rename(tmp, link); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func restoreLink(link, previous string) error {
	if previous == "" {
		return os.Remove(link)
	}
	return switchLink(link, previous)
}

func launcherScript(target string) string {
	quoted := "'" + strings.ReplaceAll(target, "'", `'\''`) + "'"
	return "#!/bin/sh\n" + LauncherMarker + "\nexec " + quoted + " \"$@\"\n"
}

func writeLauncher(binDir, target string) (string, bool, error) {
	launcher := filepath.Join(binDir, "ao")
	if !ownedLauncher(launcher, target) {
		return launcher, false, nil
	}
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return launcher, false, err
	}
	tmp := filepath.Join(binDir, fmt.Sprintf(".ao.%d", os.Getpid()))
	if err := os.WriteFile(tmp, []byte(launcherScript(target)), 0o755); err != nil {
		return launcher, false, err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		_ = os.Remove(tmp)
		return launcher, false, err
	}
	if err := os.Rename(tmp, launcher); err != nil {
		_ = os.Remove(tmp)
		return launcher, false, err
	}
	return launcher, true, nil
}

func ownedLauncher(launcher, target string) bool {
	info, err := os.Lstat(launcher)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		existing, err := os.Readlink(launcher)
		return err == nil && existing == target
	}
	if !info.Mode().IsRegular() || info.Size() > 4096 {
		return false
	}
	data, err := os.ReadFile(launcher)
	return err == nil && slices.Contains(strings.Split(string(data), "\n"), LauncherMarker)
}
