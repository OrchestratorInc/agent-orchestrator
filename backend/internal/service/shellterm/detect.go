package shellterm

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// AvailableShell is one installed shell Settings offers for new terminals.
// ID is what the client stores and sends back as the terminal's shell: a
// Windows selector (pwsh, git-bash, ...) or, on macOS and Linux, the path.
type AvailableShell struct {
	ID   string
	Name string
	Path string
}

// ShellCatalog is the shell "auto" resolves to plus every installed shell.
type ShellCatalog struct {
	Default AvailableShell
	Shells  []AvailableShell
}

// unixShellDirs are searched for unixShellNames in addition to /etc/shells,
// which Homebrew and other package managers do not always update.
var unixShellDirs = []string{"/opt/homebrew/bin", "/usr/local/bin", "/bin", "/usr/bin"}

var unixShellNames = []string{"zsh", "bash", "fish", "nu", "pwsh", "sh", "dash", "ksh", "tcsh", "csh", "elvish", "xonsh"}

var shellDisplayNames = map[string]string{
	"nu":             "Nushell",
	"pwsh":           "PowerShell",
	"pwsh.exe":       "PowerShell",
	"powershell.exe": "Windows PowerShell",
	"cmd.exe":        "Command Prompt",
	"bash.exe":       "Git Bash",
	"wsl.exe":        "WSL",
}

// DetectShells lists the shells installed on this machine.
func DetectShells() ShellCatalog {
	if runtime.GOOS == "windows" {
		return detectWindowsShells()
	}
	return detectUnixShells(readEtcShells("/etc/shells"), unixShellDirs, unixShellNames)
}

// CheckShellPath resolves a custom shell to an executable path. It accepts an
// absolute path, a ~/ path, or a bare command name found on PATH.
func CheckShellPath(candidate string) (string, error) {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" {
		return "", errors.New("enter a shell path")
	}
	if candidate == "~" || strings.HasPrefix(candidate, "~/") || strings.HasPrefix(candidate, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", errors.Errorf("resolve home directory: %w", err)
		}
		candidate = filepath.Join(home, candidate[1:])
	}
	if strings.ContainsAny(candidate, `/\`) && !filepath.IsAbs(candidate) {
		return "", errors.New("use an absolute path")
	}
	if bareCommandName(candidate) && runtime.GOOS == "windows" {
		found, err := lookBareShellOnPath(candidate, os.Getenv("PATH"), os.Getenv("PATHEXT"))
		if err != nil {
			return "", errors.New("no executable found at this path")
		}
		return found, nil
	}
	if info, err := os.Stat(candidate); err == nil && info.IsDir() {
		return "", errors.New("this is a folder, not an executable")
	}
	path, err := exec.LookPath(candidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, exec.ErrNotFound) {
			return "", errors.New("no executable found at this path")
		}
		return "", errors.New("this file is not executable")
	}
	return path, nil
}

func bareCommandName(candidate string) bool {
	return !strings.ContainsAny(candidate, `:\/`)
}

func lookBareShellOnPath(name, pathEnv, pathExt string) (string, error) {
	exts := windowsPathExtensions(pathExt)
	for _, dir := range filepath.SplitList(pathEnv) {
		if found := executableInDir(dir, name, exts); found != "" {
			return found, nil
		}
	}
	return "", errors.New("no executable found at this path")
}

func windowsPathExtensions(pathExt string) []string {
	if pathExt == "" {
		return []string{".com", ".exe", ".bat", ".cmd"}
	}
	var exts []string
	for _, ext := range strings.Split(strings.ToLower(pathExt), ";") {
		if ext == "" {
			continue
		}
		if ext[0] != '.' {
			ext = "." + ext
		}
		exts = append(exts, ext)
	}
	return exts
}

func executableInDir(dir, name string, exts []string) string {
	dir = filepath.Clean(dir)
	if !filepath.IsAbs(dir) {
		return ""
	}
	dirPrefix := dir
	if !strings.HasSuffix(dirPrefix, string(filepath.Separator)) {
		dirPrefix += string(filepath.Separator)
	}
	names := make([]string, 0, len(exts)+1)
	if commandHasExt(name) || len(exts) == 0 {
		names = append(names, name)
	}
	for _, ext := range exts {
		names = append(names, name+ext)
	}
	for _, base := range names {
		if strings.ContainsAny(base, `/\`) {
			continue
		}
		candidate := filepath.Join(dir, base)
		if !filepath.IsAbs(candidate) {
			continue
		}
		rel, err := filepath.Rel(dir, candidate)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		// CodeQL accepts HasPrefix on the path passed to Stat. IsLocal covers only the relative piece.
		if !strings.HasPrefix(candidate, dirPrefix) {
			continue
		}
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() {
			continue
		}
		return candidate
	}
	return ""
}

func commandHasExt(file string) bool {
	dot := strings.LastIndex(file, ".")
	if dot < 0 {
		return false
	}
	return strings.LastIndexAny(file, `:\/`) < dot
}

func readEtcShells(file string) []string {
	f, err := os.Open(file) // #nosec G304 -- fixed system path
	if err != nil {
		return nil
	}
	defer func() { _ = f.Close() }()
	var shells []string
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		shells = append(shells, line)
	}
	return shells
}

// detectUnixShells keeps the first path seen for each real binary, so a
// Homebrew symlink (/opt/homebrew/bin/fish) is offered rather than its
// versioned Cellar target, and /bin/sh is not listed twice.
func detectUnixShells(listed, dirs, names []string) ShellCatalog {
	candidates := append([]string{}, listed...)
	for _, dir := range dirs {
		for _, name := range names {
			candidates = append(candidates, filepath.Join(dir, name))
		}
	}
	seen := map[string]struct{}{}
	var shells []AvailableShell
	for _, candidate := range candidates {
		if !filepath.IsAbs(candidate) || !isExecutableFile(candidate) {
			continue
		}
		key := candidate
		if resolved, err := filepath.EvalSymlinks(candidate); err == nil {
			key = resolved
		}
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		shells = append(shells, AvailableShell{ID: candidate, Name: shellDisplayName(candidate), Path: candidate})
	}
	sort.SliceStable(shells, func(i, j int) bool {
		if shells[i].Name != shells[j].Name {
			return shells[i].Name < shells[j].Name
		}
		return shells[i].Path < shells[j].Path
	})
	catalog := ShellCatalog{Shells: shells, Default: AvailableShell{ID: "auto"}}
	if argv := defaultUnixShell(); len(argv) > 0 {
		catalog.Default.Path = argv[0]
		catalog.Default.Name = shellDisplayName(argv[0])
	}
	return catalog
}

func detectWindowsShells() ShellCatalog {
	var shells []AvailableShell
	add := func(id string, argv []string) {
		if len(argv) == 0 {
			return
		}
		shells = append(shells, AvailableShell{ID: id, Name: shellDisplayName(argv[0]), Path: argv[0]})
	}
	add("pwsh", resolveKnownWindowsShell("pwsh.exe"))
	add("powershell", resolveKnownWindowsShell("powershell.exe"))
	cmd, _ := resolveWindowsShell("cmd")
	if len(cmd) > 0 && strings.EqualFold(filepath.Base(cmd[0]), "cmd.exe") {
		add("cmd", cmd)
	}
	add("git-bash", resolveGitBash())
	add("wsl", resolveKnownWindowsShell("wsl.exe"))
	catalog := ShellCatalog{Shells: shells, Default: AvailableShell{ID: "auto"}}
	if argv := resolveAutomaticWindowsShell(); len(argv) > 0 {
		catalog.Default.Path = argv[0]
		catalog.Default.Name = shellDisplayName(argv[0])
	}
	return catalog
}

func shellDisplayName(path string) string {
	base := filepath.Base(path)
	if name, ok := shellDisplayNames[strings.ToLower(base)]; ok {
		return name
	}
	if strings.EqualFold(filepath.Ext(base), ".exe") {
		return base[:len(base)-len(".exe")]
	}
	return base
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}
