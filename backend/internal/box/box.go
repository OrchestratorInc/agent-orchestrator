// Package box keeps a session that Cloud started inside a macOS sandbox. A
// session is boxed when its folder is below Dir, so every program the daemon
// starts in such a folder is wrapped without asking who started it.
package box

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Dir is the folder in the managed worktree root that holds boxed worktrees as
// <project>/<session>.
const Dir = ".orchestrator-sandbox"

const stateDir = Dir + "-state"

// Config is what Wrap needs from the daemon.
type Config struct {
	// Launcher returns the command that starts the sandbox launcher.
	Launcher func(context.Context) ([]string, error)
	// DenyPorts returns the daemon's own listeners, which trust local callers.
	DenyPorts func() []int
}

var config atomic.Pointer[Config]

// Use installs the daemon's configuration. Until then Wrap fails.
func Use(cfg Config) { config.Store(&cfg) }

// Root returns the boxed worktree that contains path, or "" when path is not
// in one.
func Root(path string) string {
	marker := string(filepath.Separator) + Dir + string(filepath.Separator)
	before, after, found := strings.Cut(filepath.Clean(path), marker)
	if !found {
		return ""
	}
	parts := strings.Split(after, string(filepath.Separator))
	if len(parts) < 2 {
		return ""
	}
	return before + marker + filepath.Join(parts[0], parts[1])
}

// State returns the folder that keeps a boxed session's home and settings.
func State(root string) string {
	project, session := filepath.Split(root)
	return filepath.Join(filepath.Dir(filepath.Dir(filepath.Clean(project))), stateDir, session)
}

// Repo returns the boxed session's own repository.
func Repo(root string) string { return filepath.Join(State(root), "repo") }

// repoState returns the state folder whose Repo contains path, or "".
func repoState(path string) string {
	marker := string(filepath.Separator) + stateDir + string(filepath.Separator)
	before, after, _ := strings.Cut(filepath.Clean(path), marker)
	parts := strings.Split(after, string(filepath.Separator))
	if len(parts) < 2 || parts[1] != "repo" {
		return ""
	}
	return before + marker + parts[0]
}

// Borrowed returns the file naming the project's objects folder, which Repo
// reads from. The box cannot write it.
func Borrowed(root string) string { return filepath.Join(State(root), "borrowed") }

// Origin returns the file naming the GitHub remote the box may reach. The box
// cannot write it, unlike Repo's own settings, which git in Repo rewrites.
func Origin(root string) string { return filepath.Join(State(root), "origin") }

// Check reports why this computer cannot run a boxed session.
func Check(ctx context.Context) error {
	_, err := launcher(ctx)
	return err
}

func launcher(ctx context.Context) ([]string, error) {
	if runtime.GOOS != "darwin" {
		return nil, errors.New("sandboxed sessions need macOS")
	}
	cfg := config.Load()
	if cfg == nil {
		return nil, errors.New("the sandbox is not set up")
	}
	return cfg.Launcher(ctx)
}

// Wrap returns argv changed to run in the box that dir belongs to. An argv for
// a folder outside every box is returned as it is.
func Wrap(ctx context.Context, dir string, argv []string) ([]string, error) {
	root := Root(dir)
	if root == "" {
		return argv, nil
	}
	prefix, err := launcher(ctx)
	if err != nil {
		return nil, err
	}
	git, err := readGit(root)
	if err != nil {
		return nil, err
	}
	state := State(root)
	if err := os.MkdirAll(state, 0o700); err != nil {
		return nil, errors.Errorf("create sandbox state: %w", err)
	}
	if state, err = filepath.EvalSymlinks(state); err != nil {
		return nil, errors.Errorf("resolve sandbox state: %w", err)
	}
	origin, err := os.ReadFile(Origin(root))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, errors.Errorf("read sandbox origin: %w", err)
	}
	spec, err := json.Marshal(map[string]any{
		"state": state, "worktree": git.worktree, "denyPorts": config.Load().DenyPorts(), "origin": strings.TrimSpace(string(origin)),
		"git": map[string]any{"common": git.common, "borrowed": git.borrowed, "write": git.write, "deny": git.deny},
	})
	if err != nil {
		return nil, errors.Errorf("encode sandbox: %w", err)
	}
	return append(append(prefix[:len(prefix):len(prefix)], string(spec)), argv...), nil
}

type gitPaths struct {
	worktree, admin, common, borrowed string
	write, deny                       []string
}

// readGit follows the worktree's .git file, which the box cannot write.
func readGit(root string) (gitPaths, error) {
	worktree, err := filepath.EvalSymlinks(root)
	if err != nil {
		return gitPaths{}, errors.Errorf("resolve sandboxed worktree: %w", err)
	}
	link, err := os.ReadFile(filepath.Join(worktree, ".git"))
	if err != nil {
		return gitPaths{}, errors.Errorf("read sandboxed worktree: %w", err)
	}
	admin, err := resolve(worktree, strings.TrimPrefix(string(link), "gitdir:"))
	if err != nil {
		return gitPaths{}, err
	}
	link, err = os.ReadFile(filepath.Join(admin, "commondir"))
	if err != nil {
		return gitPaths{}, errors.Errorf("read sandboxed worktree: %w", err)
	}
	common, err := resolve(admin, string(link))
	if err != nil {
		return gitPaths{}, err
	}
	private, err := filepath.EvalSymlinks(filepath.Join(Repo(root), ".git"))
	if err != nil {
		return gitPaths{}, errors.Errorf("resolve sandboxed repository: %w", err)
	}
	if common != private {
		return gitPaths{}, errors.New("the sandboxed worktree is linked to a shared repository")
	}
	borrowed, err := os.ReadFile(Borrowed(root))
	if err != nil {
		return gitPaths{}, errors.Errorf("read borrowed objects: %w", err)
	}
	paths := gitPaths{worktree: worktree, admin: admin, common: common, borrowed: strings.TrimSpace(string(borrowed)), write: []string{admin}, deny: []string{filepath.Join(worktree, ".git"), filepath.Join(common, "objects", "info", "alternates")}}
	for _, name := range []string{
		"objects", "refs", "logs", "packed-refs", "packed-refs.lock", "packed-refs.new", "lfs", "rr-cache",
		"shallow", "shallow.lock", "gc.pid", "gc.pid.lock", "gc.log", "gc.log.lock",
	} {
		paths.write = append(paths.write, filepath.Join(common, name))
	}
	for _, name := range []string{"commondir", "gitdir", "config.worktree"} {
		paths.deny = append(paths.deny, filepath.Join(admin, name))
	}
	return paths, nil
}

func resolve(base, link string) (string, error) {
	path := strings.TrimSpace(link)
	if !filepath.IsAbs(path) {
		path = filepath.Join(base, path)
	}
	path, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", errors.Errorf("resolve sandboxed worktree: %w", err)
	}
	return path, nil
}

// Git returns the command for one of the daemon's own git calls. A boxed
// session can plant programs that git starts (hooks, a nested repository's
// fsmonitor), so git in a boxed folder gets no hooks, no network, and only the
// session's files.
func Git(name string, args []string) (string, []string) {
	if base := filepath.Base(name); base != "git" && base != "git.exe" {
		return name, args
	}
	root, state, named := "", "", false
	for i := 0; i+1 < len(args) && strings.HasPrefix(args[i], "-"); i++ {
		switch args[i] {
		case "-C":
			i++
			root, state = Root(args[i]), repoState(args[i])
		case "-c", "--git-dir", "--work-tree", "--namespace":
			i++
		}
	}
	for _, arg := range args {
		named = named || Root(arg) != ""
	}
	if !named && state == "" {
		return name, args
	}
	args = append([]string{"-c", "core.hooksPath=" + os.DevNull}, args...)
	if root == "" && state == "" {
		return name, args
	}
	git := realGit(name)
	var profile string
	if state == "" {
		state = State(root)
		profile = gitProfile(root, git)
	} else {
		if runtime.GOOS != "darwin" {
			return name, args
		}
		profile = repoProfile(state, git)
	}
	settings := filepath.Join(state, "config")
	return "/usr/bin/sandbox-exec", append([]string{
		"-p", profile,
		"/usr/bin/env", "GIT_CONFIG_GLOBAL=" + filepath.Join(settings, "gitconfig"), "XDG_CONFIG_HOME=" + settings, git,
	}, args...)
}

func gitProfile(root, git string) string {
	paths, err := readGit(root)
	if err != nil {
		paths = gitPaths{worktree: root}
	}
	paths.write = append(paths.write, paths.worktree)
	return sandboxProfile(paths, State(root), git)
}

// repoProfile is for git started in Repo itself, whose refs, logs and objects
// the session can replace with links to files outside the box.
func repoProfile(state, git string) string {
	if resolved, err := filepath.EvalSymlinks(state); err == nil {
		state = resolved
	}
	repo := filepath.Join(state, "repo")
	common := filepath.Join(repo, ".git")
	borrowed, _ := os.ReadFile(filepath.Join(state, "borrowed"))
	boxes := filepath.Join(filepath.Dir(filepath.Dir(state)), Dir)
	return sandboxProfile(gitPaths{
		common: repo, borrowed: strings.TrimSpace(string(borrowed)), write: []string{common},
		deny: []string{filepath.Join(common, "hooks"), filepath.Join(common, "objects", "info", "alternates")},
	}, state, git, `(regex #"^`+regexp.QuoteMeta(boxes)+`(/[^/]+(/`+regexp.QuoteMeta(filepath.Base(state))+`(/.*)?)?)?$")`)
}

func sandboxProfile(paths gitPaths, state, git string, extra ...string) string {
	settings := filepath.Join(state, "config")
	if resolved, err := filepath.EvalSymlinks(settings); err == nil {
		settings = resolved
	}
	temp := os.TempDir()
	if resolved, err := filepath.EvalSymlinks(temp); err == nil {
		temp = resolved
	}
	scratch := `(regex #"^` + regexp.QuoteMeta(filepath.Join(temp, "ao-")) + `")`

	var profile strings.Builder
	rule := func(action string, filters ...string) {
		profile.WriteString("(" + action + " " + strings.Join(filters, " ") + ")\n")
	}
	profile.WriteString("(version 1)\n(allow default)\n(deny network*)\n(deny mach-lookup)\n(deny appleevent-send)\n(deny lsopen)\n(deny job-creation)\n")
	rule("deny file-read-data file-read-xattr", subpaths("/Users", "/Volumes", "/private/tmp", "/private/var/folders")...)
	rule("allow file-read-data file-read-xattr", append(subpaths(paths.worktree, paths.admin, paths.common, paths.borrowed, settings, filepath.Dir(filepath.Dir(git))), append(extra, scratch)...)...)
	rule("deny file-write*")
	rule("allow file-write*", append(subpaths(paths.write...), append(extra, scratch, `(literal "/dev/null")`, `(literal "/dev/tty")`)...)...)
	if len(paths.deny) > 0 {
		rule("deny file-write*", subpaths(paths.deny...)...)
	}
	if paths.admin != "" {
		rule("deny file-write-unlink", "(literal "+quote(paths.worktree)+")", "(literal "+quote(paths.admin)+")")
	}
	return profile.String()
}

func subpaths(paths ...string) []string {
	filters := make([]string, 0, len(paths))
	for _, path := range paths {
		if path != "" {
			filters = append(filters, "(subpath "+quote(path)+")")
		}
	}
	return filters
}

func quote(path string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(path) + `"`
}

// realGit skips Apple's /usr/bin/git stub, which cannot read its cache in the box.
func realGit(name string) string {
	path, err := exec.LookPath(name)
	if err != nil {
		return name
	}
	if path == "/usr/bin/git" {
		if found := appleGit(); found != "" {
			return found
		}
	}
	return path
}

var appleGit = sync.OnceValue(func() string {
	out, err := exec.Command("/usr/bin/xcrun", "--find", "git").Output() //nolint:forbidigo // internal/process imports this package.
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
})
