// Package hostinstall installs a headless Orchestrator host package
// (ao-host-<os>-<arch>.tar.gz) under ~/.ao/host and keeps ~/.ao/install.json,
// the record of which install owns the ao command: the desktop app when it is
// installed, otherwise the host package.
package hostinstall

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/mod/semver"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// LauncherMarker identifies a launcher an Orchestrator installer wrote.
const LauncherMarker = "# Orchestrator CLI (written by install.sh; safe to delete)"

// Owners of the ao command.
const (
	OwnerApp  = "app"
	OwnerHost = "host"
)

const releaseTimeLayout = "20060102150405"

var (
	releaseName = regexp.MustCompile(`^\d{14}-\d+$`)
	required    = []string{"daemon/ao", "daemon/ao-chat-host", "daemon/ao-mcp", "acp-runtime/node/bin/node", "acp-runtime/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js", "tmux/bin/tmux"}
)

// Record is ~/.ao/install.json.
type Record struct {
	Owner     string   `json:"owner"`
	AO        string   `json:"ao"`
	Version   string   `json:"version"`
	Launchers []string `json:"launchers,omitempty"`
}

// Options configure one install.
type Options struct {
	Home           string
	BinDir         string
	Bundle         string
	SHA256         string
	AllowDowngrade bool
	// DaemonExe is the running daemon's executable, if a daemon runs.
	DaemonExe string
	// AppAO is an installed desktop app's ao, used as the owner when no
	// install record exists yet.
	AppAO  string
	Now    func() time.Time
	Pid    int
	Run    func(ctx context.Context, name string, args ...string) (string, error)
	Mapped func(ctx context.Context) ([]string, error)
}

// Result reports what an install did.
type Result struct {
	Version string
	Release string
	// AppAO is the app's ao when the app owns the ao command, in which case
	// nothing was installed; NewerThanApp is the package's version when it is
	// newer than the app's.
	AppAO        string
	NewerThanApp string
	Launcher     string
	// LauncherSkipped is the existing launcher path left unchanged because
	// another program owns it.
	LauncherSkipped string
	RestartDaemon   bool
	Removed         []string
	PruneSkipped    bool
}

// Root is the host install folder under home.
func Root(home string) string { return filepath.Join(home, ".ao", "host") }

// RecordPath is the install record under home.
func RecordPath(home string) string { return filepath.Join(home, ".ao", "install.json") }

// ReadRecord reads the install record; a missing record is the zero Record.
func ReadRecord(home string) (Record, error) {
	var rec Record
	data, err := os.ReadFile(RecordPath(home))
	if errors.Is(err, os.ErrNotExist) {
		return rec, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &rec)
	}
	if err != nil {
		return Record{}, fmt.Errorf("read %s: %w", RecordPath(home), err)
	}
	return rec, nil
}

func writeRecord(home string, rec Record) error {
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	file := RecordPath(home)
	if err := os.MkdirAll(filepath.Dir(file), 0o750); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Install installs opts.Bundle and switches the host to it, unless the app
// owns the ao command: then it only points the launcher at the app's ao.
func Install(ctx context.Context, opts Options) (Result, error) {
	root := Root(opts.Home)
	lock, err := lockHost(ctx, root)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = lock.Release() }()
	rec, err := ReadRecord(opts.Home)
	if err != nil {
		return Result{}, err
	}
	releases := filepath.Join(root, "releases")
	currentLink := filepath.Join(root, "current")
	if (rec.Owner != OwnerApp || !executable(rec.AO)) && executable(opts.AppAO) {
		if version, err := aoVersion(ctx, opts.Run, opts.AppAO); err == nil {
			rec = Record{Owner: OwnerApp, AO: opts.AppAO, Version: version, Launchers: rec.Launchers}
		}
	}
	appOwned := rec.Owner == OwnerApp && executable(rec.AO)
	if appOwned {
		if live, err := aoVersion(ctx, opts.Run, rec.AO); err == nil {
			rec.Version = live
		}
	}
	stageIn := ""
	if !appOwned {
		if info, err := os.Lstat(currentLink); err == nil && info.Mode()&os.ModeSymlink == 0 {
			return Result{}, fmt.Errorf("refusing to replace %s: it is not a symlink", currentLink)
		}
		if err := os.MkdirAll(releases, 0o750); err != nil {
			return Result{}, err
		}
		stageIn = releases
	}
	stage, err := os.MkdirTemp(stageIn, ".stage-")
	if err != nil {
		return Result{}, err
	}
	keepStage := false
	defer func() {
		if !keepStage {
			_ = os.RemoveAll(stage)
		}
	}()
	if err := unpackChecked(opts.Bundle, opts.SHA256, stage); err != nil {
		return Result{}, err
	}
	version, err := preflight(ctx, filepath.Join(stage, "resources"), opts.Run)
	if err != nil {
		return Result{}, err
	}
	if appOwned {
		return pointAtApp(opts, rec, version)
	}
	if !opts.AllowDowngrade {
		installed, err := aoVersion(ctx, opts.Run, filepath.Join(currentLink, "resources", "daemon", "ao"))
		if err != nil && rec.Owner == OwnerHost {
			installed = rec.Version
		}
		if older(version, installed) {
			return Result{}, fmt.Errorf("ao %s is older than the installed ao %s; pass --allow-downgrade to install it anyway", version, installed)
		}
	}

	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return Result{}, err
	}
	previousText, _ := os.Readlink(currentLink)
	previous := releaseOf(root, realRoot, previousText)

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
	rollback := func(err error) (Result, error) {
		restoreErr := restoreLink(currentLink, previousText)
		if restoreErr == nil {
			_ = os.RemoveAll(release)
		}
		return Result{}, errors.Join(err, restoreErr)
	}
	ao := filepath.Join(currentLink, "resources", "daemon", "ao")
	result := Result{Version: version, Release: release}
	restoreLauncher := func() error { return nil }
	if ownedLauncher(filepath.Join(opts.BinDir, "ao"), ao, root) {
		restoreLauncher = snapshot(filepath.Join(opts.BinDir, "ao"))
	}
	launcher, written, err := writeLauncher(opts.BinDir, ao, root)
	if err != nil {
		return rollback(fmt.Errorf("write %s: %w", launcher, err))
	}
	launchers := rec.Launchers
	if written {
		result.Launcher = launcher
		launchers = appendNew(launchers, launcher)
	} else {
		result.LauncherSkipped = launcher
		if resolved, err := filepath.EvalSymlinks(launcher); err == nil && within(realRoot, resolved) {
			launchers = appendNew(launchers, launcher)
		}
	}
	if err := writeRecord(opts.Home, Record{Owner: OwnerHost, AO: ao, Version: version, Launchers: launchers}); err != nil {
		if written {
			err = errors.Join(err, restoreLauncher())
		}
		return rollback(fmt.Errorf("record the install in %s: %w", RecordPath(opts.Home), err))
	}
	result.RestartDaemon = opts.DaemonExe != "" && (within(root, opts.DaemonExe) || within(realRoot, opts.DaemonExe))
	result.Removed, err = prune(ctx, opts.Home, map[string]bool{name: true, previous: true}, name, opts.Mapped)
	result.PruneSkipped = err != nil
	return result, nil
}

func pointAtApp(opts Options, rec Record, version string) (Result, error) {
	result := Result{Version: rec.Version, AppAO: rec.AO}
	if older(rec.Version, version) {
		result.NewerThanApp = version
	}
	restore := func() error { return nil }
	if ownedLauncher(filepath.Join(opts.BinDir, "ao"), rec.AO, Root(opts.Home)) {
		restore = snapshot(filepath.Join(opts.BinDir, "ao"))
	}
	launcher, written, err := writeLauncher(opts.BinDir, rec.AO, Root(opts.Home))
	if err != nil {
		return Result{}, fmt.Errorf("write %s: %w", launcher, err)
	}
	if !written {
		result.LauncherSkipped = launcher
		realRoot, _ := filepath.EvalSymlinks(Root(opts.Home))
		if resolved, err := filepath.EvalSymlinks(launcher); err == nil && realRoot != "" && within(realRoot, resolved) {
			rec.Launchers = appendNew(rec.Launchers, launcher)
		}
		return result, writeRecord(opts.Home, rec)
	}
	result.Launcher = launcher
	rec.Launchers = appendNew(rec.Launchers, launcher)
	if err := writeRecord(opts.Home, rec); err != nil {
		return Result{}, errors.Join(fmt.Errorf("record the install in %s: %w", RecordPath(opts.Home), err), restore())
	}
	return result, nil
}

func lockHost(ctx context.Context, root string) (*datadirlock.Lock, error) {
	lock, err := datadirlock.AcquireNamed(ctx, root, ".install.lock", 0)
	if errors.Is(err, datadirlock.ErrLocked) {
		return nil, fmt.Errorf("another install is running: %w", err)
	}
	return lock, err
}

// Adopt records the app's ao (exe, version) as the owner of the ao command:
// it points every existing launcher an Orchestrator installer wrote at exe and
// removes the host releases no live process, service or launcher uses.
func Adopt(ctx context.Context, home, exe, version string, mapped func(context.Context) ([]string, error)) (Result, error) {
	rec, err := ReadRecord(home)
	if err != nil {
		return Result{}, err
	}
	root := Root(home)
	releases := filepath.Join(root, "releases")
	_, statErr := os.Stat(releases)
	hostInstalled := statErr == nil
	if rec.Owner == OwnerApp && rec.AO == exe && rec.Version == version && !hostInstalled && launchersRun(rec.Launchers, exe) {
		return Result{}, nil
	}
	lock, err := lockHost(ctx, root)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = lock.Release() }()
	if rec, err = ReadRecord(home); err != nil {
		return Result{}, err
	}
	var existing []string
	for _, launcher := range appendNew(rec.Launchers, filepath.Join(home, ".local", "bin", "ao")) {
		if _, err := os.Lstat(launcher); err == nil {
			existing = append(existing, launcher)
		} else if !errors.Is(err, os.ErrNotExist) {
			return Result{}, err
		}
	}
	realRoot, _ := filepath.EvalSymlinks(root)
	var launchers []string
	var errs []error
	var restores []func() error
	for _, launcher := range existing {
		if !ownedLauncher(launcher, exe, root) {
			if resolved, err := filepath.EvalSymlinks(launcher); err == nil && realRoot != "" && within(realRoot, resolved) {
				launchers = append(launchers, launcher)
			}
			continue
		}
		launchers = append(launchers, launcher)
		restore := snapshot(launcher)
		if err := replaceLauncher(launcher, exe); err != nil {
			errs = append(errs, err)
		} else {
			restores = append(restores, restore)
		}
	}
	if err := writeRecord(home, Record{Owner: OwnerApp, AO: exe, Version: version, Launchers: launchers}); err != nil {
		for _, restore := range restores {
			err = errors.Join(err, restore())
		}
		return Result{}, err
	}
	result := Result{Version: version, AppAO: exe}
	if hostInstalled {
		result.Removed, err = prune(ctx, home, map[string]bool{}, "", mapped)
		result.PruneSkipped = err != nil
		errs = append(errs, err)
		currentLink := filepath.Join(root, "current")
		if _, err := os.Stat(currentLink); errors.Is(err, os.ErrNotExist) {
			_ = os.Remove(currentLink)
		}
		_ = os.Remove(releases)
	}
	return result, errors.Join(errs...)
}

func launchersRun(launchers []string, exe string) bool {
	for _, launcher := range launchers {
		if _, err := os.Lstat(launcher); err == nil && launcherTarget(launcher) != exe {
			return false
		}
	}
	return true
}

func snapshot(file string) func() error {
	info, err := os.Lstat(file)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return func() error { return os.Remove(file) }
	case err != nil:
		return func() error { return nil }
	case info.Mode()&os.ModeSymlink != 0:
		target, err := os.Readlink(file)
		return func() error { return errors.Join(err, switchLink(file, target)) }
	}
	data, err := os.ReadFile(file)
	return func() error { return errors.Join(err, os.WriteFile(file, data, info.Mode().Perm())) }
}

// Temporary reports whether a resolved app path is a disk image mount or a
// translocated copy, which goes away.
func Temporary(p string) bool {
	return strings.Contains(p, "/AppTranslocation/") || strings.HasPrefix(p, "/Volumes/")
}

func executable(file string) bool {
	info, err := os.Stat(file)
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}

func older(version, than string) bool {
	version, than = "v"+strings.TrimPrefix(version, "v"), "v"+strings.TrimPrefix(than, "v")
	return semver.IsValid(version) && semver.IsValid(than) && semver.Compare(version, than) < 0
}

func appendNew(list []string, item string) []string {
	if slices.Contains(list, item) {
		return list
	}
	return append(slices.Clone(list), item)
}

// Mapped lists the executable files this user's live processes run from.
func Mapped(ctx context.Context) ([]string, error) {
	switch runtime.GOOS {
	case "linux":
		if ns, err := os.Readlink("/proc/self/ns/pid"); err != nil || ns != "pid:[4026531836]" {
			return nil, errors.New("this process is not in the initial PID namespace and cannot see every process")
		}
		dirs, err := os.ReadDir("/proc")
		if err != nil {
			return nil, err
		}
		var files []string
		for _, dir := range dirs {
			if exe, err := os.Readlink("/proc/" + dir.Name() + "/exe"); err == nil {
				files = append(files, exe)
			}
		}
		return files, nil
	case "darwin":
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		out, err := process.CommandContext(ctx, "/usr/sbin/lsof", "-w", "-a", "-u", strconv.Itoa(os.Getuid()), "-d", "txt", "-Fn").Output()
		if err != nil {
			return nil, fmt.Errorf("list running programs: %w", err)
		}
		var files []string
		for _, line := range strings.Split(string(out), "\n") {
			if file, ok := strings.CutPrefix(line, "n"); ok {
				files = append(files, file)
			}
		}
		return files, nil
	}
	return nil, errors.ErrUnsupported
}

func prune(ctx context.Context, home string, keep map[string]bool, newest string, mapped func(context.Context) ([]string, error)) ([]string, error) {
	root := Root(home)
	releases := filepath.Join(root, "releases")
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	names, err := releaseNames(releases)
	if err != nil {
		return nil, err
	}
	files, err := mapped(ctx)
	if err != nil {
		return nil, err
	}
	rec, err := ReadRecord(home)
	if err != nil {
		return nil, err
	}
	for _, launcher := range rec.Launchers {
		if target := launcherTarget(launcher); target != "" {
			if resolved, err := filepath.EvalSymlinks(target); err == nil {
				files = append(files, resolved)
			}
		}
	}
	for _, file := range files {
		keep[releaseOf(root, realRoot, file)] = true
	}
	current, _ := filepath.EvalSymlinks(filepath.Join(root, "current"))
	for _, pinned := range serviceReleases(home, root, names, releaseOf(root, realRoot, current)) {
		keep[pinned] = true
	}
	var removed []string
	for _, old := range names {
		if keep[old] || newest != "" && old > newest {
			continue
		}
		if err := os.RemoveAll(filepath.Join(releases, old)); err == nil {
			removed = append(removed, filepath.Join(releases, old))
		}
	}
	return removed, nil
}

func unpackChecked(bundle, want, dest string) error {
	f, err := os.Open(bundle)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	in := io.TeeReader(f, h)
	if err := unpack(in, bundle, dest); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, in); err != nil {
		return err
	}
	if got := hex.EncodeToString(h.Sum(nil)); want != "" && !strings.EqualFold(got, strings.TrimSpace(want)) {
		return fmt.Errorf("%s has SHA-256 %s, not %s", bundle, got, want)
	}
	return nil
}

func unpack(r io.Reader, bundle, dest string) error {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return fmt.Errorf("%s is not a .tar.gz: %w", bundle, err)
	}
	root, err := os.OpenRoot(dest)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			if _, err := io.Copy(io.Discard, gz); err != nil { //nolint:gosec // reads the local package to its gzip trailer and discards it
				return fmt.Errorf("%s is not a valid .tar.gz: %w", bundle, err)
			}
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
			if info, err := root.Lstat(prefix); err == nil && info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("refusing to unpack %s: %q is stored beneath a link", bundle, h.Name)
			}
		}
		mode := os.FileMode(h.Mode & 0o777) //nolint:gosec // permission bits only
		switch h.Typeflag {
		case tar.TypeDir:
			err = root.MkdirAll(name, 0o755)
		case tar.TypeReg:
			err = writeEntry(root, name, mode, tr)
		case tar.TypeSymlink:
			if !linkStaysInside(name, h.Linkname) {
				return fmt.Errorf("refusing to unpack %s: link %q points outside resources/", bundle, h.Name)
			}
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
		_ = f.Close()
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
	version, err := aoVersion(ctx, run, filepath.Join(resources, "daemon", "ao"))
	if err != nil {
		return "", fmt.Errorf("the packaged ao: %w", err)
	}
	var exitErr *exec.ExitError
	for _, check := range [][]string{{"acp-runtime/node/bin/node", "--version"}, {"tmux/bin/tmux", "-V"}, {"daemon/ao-mcp"}, {"daemon/ao-chat-host"}} {
		_, err := run(ctx, filepath.Join(resources, check[0]), check[1:]...)
		if err != nil && (check[0] != "daemon/ao-chat-host" || !errors.As(err, &exitErr) || exitErr.ExitCode() != 2) {
			return "", fmt.Errorf("the packaged %s does not run on this machine: %w", check[0], err)
		}
	}
	return version, nil
}

func aoVersion(ctx context.Context, run func(context.Context, string, ...string) (string, error), ao string) (string, error) {
	out, err := run(ctx, ao, "version")
	if err != nil {
		return "", fmt.Errorf("does not run on this machine: %w", err)
	}
	version, _, _ := strings.Cut(strings.TrimSpace(out), " ")
	if version == "" {
		return "", errors.New("did not report a version")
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

func serviceReleases(home, root string, names []string, current string) []string {
	config := os.Getenv("XDG_CONFIG_HOME")
	if !filepath.IsAbs(config) {
		config = filepath.Join(home, ".config")
	}
	var files []string
	for _, pattern := range []string{
		filepath.Join(home, "Library", "LaunchAgents", "dev.agent-orchestrator.serve*.plist"),
		filepath.Join(home, "Library", "LaunchAgents", "dev.aoagents.self-hosted.plist"),
		filepath.Join(config, "systemd", "user", "*.service"),
		filepath.Join(home, ".config", "systemd", "user", "ao-self-hosted.service"),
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
		text := string(data)
		if strings.HasSuffix(file, ".plist") {
			text = html.UnescapeString(text)
		}
		for _, name := range names {
			if strings.Contains(text, "/releases/"+name+"/") {
				pinned = append(pinned, name)
			}
		}
		if strings.Contains(text, root+string(filepath.Separator)) {
			pinned = append(pinned, current)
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

func writeLauncher(binDir, target, root string) (string, bool, error) {
	launcher := filepath.Join(binDir, "ao")
	if !ownedLauncher(launcher, target, root) {
		return launcher, false, nil
	}
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		return launcher, false, err
	}
	return launcher, true, replaceLauncher(launcher, target)
}

func replaceLauncher(launcher, target string) error {
	tmp := filepath.Join(filepath.Dir(launcher), fmt.Sprintf(".ao.%d", os.Getpid()))
	if err := os.WriteFile(tmp, []byte(launcherScript(target)), 0o755); err != nil { //nolint:gosec // the launcher must be executable
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil { //nolint:gosec // the launcher must be executable
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, launcher); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func ownedLauncher(launcher, target, root string) bool {
	info, err := os.Lstat(launcher)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		existing := launcherTarget(launcher)
		return existing == target || existing == filepath.Join(root, "current", "resources", "daemon", "ao")
	}
	if !info.Mode().IsRegular() || info.Size() > 4096 {
		return false
	}
	data, err := os.ReadFile(launcher)
	return err == nil && slices.Contains(strings.Split(string(data), "\n"), LauncherMarker)
}

func launcherTarget(launcher string) string {
	if target, err := os.Readlink(launcher); err == nil {
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(launcher), target)
		}
		return target
	}
	if info, err := os.Lstat(launcher); err != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
		return ""
	}
	data, err := os.ReadFile(launcher)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		if quoted, ok := strings.CutPrefix(line, "exec '"); ok {
			if quoted, ok = strings.CutSuffix(quoted, `' "$@"`); ok {
				return strings.ReplaceAll(quoted, `'\''`, "'")
			}
		}
	}
	return ""
}
