package agentlaunch

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

const aoBinaryName = "ao"

// MergeEnv overlays child-specific values on project values. The AO_ namespace
// belongs to AO, including when a child has no value for a particular key.
// A new process receives its own map so a launch cannot mutate saved config.
func MergeEnv(project, child map[string]string) map[string]string {
	env := make(map[string]string, len(project)+len(child))
	for i, source := range []map[string]string{project, child} {
		for key, value := range source {
			if i == 0 && strings.HasPrefix(strings.ToUpper(key), "AO_") {
				continue
			}
			if runtime.GOOS == "windows" {
				for existing := range env {
					if strings.EqualFold(existing, key) {
						delete(env, existing)
					}
				}
			}
			env[key] = value
		}
	}
	return env
}

// RedactValues removes configured values before command output reaches a
// user-visible error or log. Longer values go first to cover shared prefixes.
func RedactValues(output string, configured map[string]string) string {
	values := make([]string, 0, len(configured))
	for _, value := range configured {
		if value != "" {
			values = append(values, value)
		}
	}
	slices.SortFunc(values, func(a, b string) int { return len(b) - len(a) })
	for _, value := range values {
		output = strings.ReplaceAll(output, value, "[REDACTED]")
	}
	return output
}

// RedactError hides the original error when it contains a sensitive value so
// unwrapping and telemetry cannot expose that value; errors.Is still matches it.
// Two facts about the original stay readable, because both are fixed values AO
// chose and never text from the user: its error ID and its failure cause.
func RedactError(err error, configured map[string]string) error {
	if err == nil {
		return nil
	}
	message := RedactValues(err.Error(), configured)
	if message == err.Error() {
		return err
	}
	id, _ := errid.Of(err)
	redacted := redactedError{message: message, cause: err, id: id}
	// Only an original with a failure cause gets a FailureCause method: a reader
	// treats any FailureCause it finds as real, so an empty one would become the
	// reported cause.
	var adapter interface{ FailureCause() string }
	if errors.As(err, &adapter) {
		return redactedErrorWithCause{redactedError: redacted, failureCause: adapter.FailureCause()}
	}
	return redacted
}

// redactedError has no Unwrap on purpose: nothing may reach the original.
type redactedError struct {
	message string
	cause   error
	id      errid.ID
}

func (e redactedError) Error() string { return e.message }

func (e redactedError) Is(target error) bool { return errors.Is(e.cause, target) }

// ErrorID is the original's error ID, copied when the error was redacted. It is
// empty when the original had none, and errid.Of then reports no ID.
func (e redactedError) ErrorID() errid.ID { return e.id }

// redactedErrorWithCause is a redactedError whose original had a failure cause.
type redactedErrorWithCause struct {
	redactedError
	failureCause string
}

func (e redactedErrorWithCause) FailureCause() string { return e.failureCause }

// PinnedPATH prepends an AO-only directory to the supplied
// PATH. It rejects executables not named ao because their directory cannot
// guarantee the identity of a bare ao command.
func PinnedPATH(executable func() (string, error), getenv func(string) string, configured map[string]string, dataDir string) (_ string, err error) {
	defer func() { err = atPlace(errid.AgentlaunchPinnedPathResolveCauses, err) }()
	exe, err := executable()
	if err != nil {
		return "", fmt.Errorf("resolve daemon executable: %w", err)
	}
	dir, err := pinDirectory(exe, dataDir)
	if err != nil {
		return "", err
	}
	if dir == "" {
		return "", launchFact{cause: errid.AgentlaunchCauseExecutableNotAo,
			err: fmt.Errorf("daemon executable %s is not named %q", exe, aoBinaryName)}
	}
	base := configuredPATH(configured, runtime.GOOS == "windows")
	if base == "" {
		base = getenv("PATH")
	}
	if base == "" {
		return dir, nil
	}
	return dir + string(os.PathListSeparator) + base, nil
}

func configuredPATH(configured map[string]string, caseInsensitive bool) string {
	if path, ok := configured["PATH"]; ok {
		return path
	}
	if caseInsensitive {
		for key, value := range configured {
			if strings.EqualFold(key, "PATH") {
				return value
			}
		}
	}
	return ""
}

// PinnedDir returns the directory PinnedPATH would place first.
func PinnedDir(executable func() (string, error), dataDir string) string {
	exe, err := executable()
	if err != nil {
		return ""
	}
	dir, _ := pinDirectory(exe, dataDir)
	return dir
}

func pinnedDirForExecutable(exe string) string {
	name := filepath.Base(exe)
	if runtime.GOOS == "windows" {
		name = strings.TrimSuffix(strings.ToLower(name), ".exe")
	}
	if name != aoBinaryName {
		return ""
	}
	return filepath.Dir(exe)
}

// AugmentRuntimePATHForLaunchBinary prepends the resolved launch binary
// directory to the child PATH. For Node-backed CLI shims, it also prepends a
// concrete Node runtime directory so shebangs like #!/usr/bin/env node work for
// children of GUI-launched processes whose PATH may omit shell-manager setup.
func AugmentRuntimePATHForLaunchBinary(ctx context.Context, env map[string]string, argv []string, lookPath func(string) (string, error), pinnedDir string) {
	bin, ok := launchBinary(argv)
	if !ok || !filepath.IsAbs(bin) {
		return
	}
	launchDir := filepath.Dir(bin)
	if launchDir == "." || launchDir == string(filepath.Separator) {
		return
	}
	dirs := []string{launchDir}
	if isNodeLaunchBinary(bin) {
		if nodeDir := nodeRuntimeDir(ctx, lookPath); nodeDir != "" && nodeDir != launchDir {
			dirs = append(dirs, nodeDir)
		}
	}
	var parts []string
	if path := env["PATH"]; path != "" {
		parts = strings.Split(path, string(os.PathListSeparator))
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if !containsPathDir(parts, dirs[i]) {
			parts = append([]string{dirs[i]}, parts...)
		}
	}
	parts = restorePinnedDir(parts, pinnedDir)
	env["PATH"] = strings.Join(parts, string(os.PathListSeparator))
}

// ProcessEnvForLaunchBinary returns this process's environment with PATH
// augmented for bin exactly as session launches are, for direct children such
// as native login flows and auth-status probes. Without it an npm launcher
// resolved outside PATH fails with `env: node: No such file or directory`.
func ProcessEnvForLaunchBinary(ctx context.Context, bin string) []string {
	overlay := map[string]string{"PATH": os.Getenv("PATH")}
	AugmentRuntimePATHForLaunchBinary(ctx, overlay, []string{bin}, exec.LookPath, "")
	env := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if key == "PATH" || (runtime.GOOS == "windows" && strings.EqualFold(key, "PATH")) {
			continue
		}
		env = append(env, entry)
	}
	return append(env, "PATH="+overlay["PATH"])
}

func restorePinnedDir(parts []string, dir string) []string {
	if dir == "" || len(parts) == 0 || parts[0] == dir {
		return parts
	}
	for i, part := range parts {
		if part != dir {
			continue
		}
		out := make([]string, 0, len(parts))
		out = append(out, dir)
		out = append(out, parts[:i]...)
		return append(out, parts[i+1:]...)
	}
	return parts
}

// ProviderEnvMarker is the $0 of the POSIX wrapper that reapplies explicit
// provider env after login-shell startup: sh -c <script> ao-provider-env <argv>.
const ProviderEnvMarker = "ao-provider-env"

// UnwrapProviderEnv returns the agent argv inside a provider-env wrapper, so
// binary validation and PATH augmentation see the agent rather than sh.
func UnwrapProviderEnv(argv []string) []string {
	if len(argv) >= 5 && filepath.Base(argv[0]) == "sh" && argv[1] == "-c" && argv[3] == ProviderEnvMarker {
		return argv[4:]
	}
	return argv
}

// WrapCommand runs argv under wrapper, keeping a leading `env NAME=VALUE ...`
// prefix in front of the wrapper: env WRAPPER... COMMAND... rather than
// WRAPPER... env COMMAND.... The wrapper inherits the assignments and passes
// them to the command, so POSIX launches behave the same. Windows has no env
// binary, and the ConPTY runtime applies the prefix itself only when it leads
// the argv; behind a wrapper the wrapper would exec `env`, which fails or, with
// Git's env.exe on PATH, prints the environment instead of starting the agent.
func WrapCommand(wrapper, argv []string) []string {
	prefix, command := splitEnvPrefix(argv)
	wrapped := make([]string, 0, len(prefix)+len(wrapper)+len(command))
	wrapped = append(wrapped, prefix...)
	wrapped = append(wrapped, wrapper...)
	return append(wrapped, command...)
}

// splitEnvPrefix splits a leading `env NAME=VALUE ...` prefix from the command
// it runs, by the rule the ConPTY runtime uses to apply it. A prefix with no
// command after it is not split.
func splitEnvPrefix(argv []string) (prefix, command []string) {
	if len(argv) == 0 || filepath.Base(argv[0]) != "env" {
		return nil, argv
	}
	i := 1
	for i < len(argv) && strings.Contains(argv[i], "=") {
		i++
	}
	if i >= len(argv) {
		return nil, argv
	}
	return argv[:i], argv[i:]
}

func launchBinary(argv []string) (string, bool) {
	argv = UnwrapProviderEnv(argv)
	if len(argv) == 0 {
		return "", false
	}
	if filepath.Base(argv[0]) != "env" {
		return argv[0], true
	}
	for _, arg := range argv[1:] {
		if strings.Contains(arg, "=") {
			continue
		}
		return arg, true
	}
	return "", false
}

func isNodeLaunchBinary(path string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	const maxShebangBytes = 4096
	buf := make([]byte, maxShebangBytes)
	n, _ := f.Read(buf)
	line := string(buf[:n])
	if newline := strings.IndexByte(line, '\n'); newline >= 0 {
		line = line[:newline]
	}
	if !strings.HasPrefix(line, "#!") {
		return false
	}
	for _, field := range strings.Fields(strings.TrimPrefix(line, "#!")) {
		if filepath.Base(field) == "node" {
			return true
		}
	}
	return false
}

func containsPathDir(parts []string, dir string) bool {
	for _, part := range parts {
		if part == dir {
			return true
		}
	}
	return false
}

func nodeRuntimeDir(ctx context.Context, lookPath func(string) (string, error)) string {
	if err := ctx.Err(); err != nil || runtime.GOOS == "windows" {
		return ""
	}
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	if node, err := lookPath("node"); err == nil && node != "" {
		return filepath.Dir(node)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	fnmDir := os.Getenv("FNM_DIR")
	if fnmDir == "" {
		if xdg := os.Getenv("XDG_DATA_HOME"); xdg != "" {
			fnmDir = filepath.Join(xdg, "fnm")
		} else if runtime.GOOS == "darwin" {
			fnmDir = filepath.Join(home, "Library", "Application Support", "fnm")
		} else {
			fnmDir = filepath.Join(home, ".local", "share", "fnm")
		}
	}
	voltaHome := os.Getenv("VOLTA_HOME")
	if voltaHome == "" {
		voltaHome = filepath.Join(home, ".volta")
	}
	nvm := versionedNodeMatches(filepath.Join(home, ".nvm", "versions", "node", "*", "bin", "node"))
	if data, err := os.ReadFile(filepath.Join(home, ".nvm", "alias", "default")); err == nil {
		fields := strings.Fields(string(data))
		if len(fields) > 0 {
			nvm = preferNodeVersion(nvm, fields[0])
		}
	}
	fnmMatches := versionedNodeMatches(filepath.Join(fnmDir, "node-versions", "*", "installation", "bin", "node"))
	candidates := make([]string, 0, len(nvm)+len(fnmMatches)+3)
	candidates = append(candidates, nvm...)
	candidates = append(candidates, fnmMatches...)
	// Prefer explicitly selected/versioned runtimes over manager and package-
	// manager shims. A dormant ~/.volta installation must not override the NVM
	// default or newest fnm runtime merely because the GUI omitted shell setup.
	candidates = append(candidates, filepath.Join(voltaHome, "bin", "node"), "/opt/homebrew/bin/node", "/usr/local/bin/node")
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return ""
		}
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return filepath.Dir(candidate)
		}
	}
	return ""
}

func versionedNodeMatches(pattern string) []string {
	matches, _ := filepath.Glob(pattern)
	sort.SliceStable(matches, func(i, j int) bool {
		return compareNodeVersion(nodeVersionFromPath(matches[i]), nodeVersionFromPath(matches[j])) > 0
	})
	return matches
}

func nodeVersionFromPath(path string) string {
	dir := filepath.Dir(path)
	if filepath.Base(dir) == "bin" {
		dir = filepath.Dir(dir)
	}
	if filepath.Base(dir) == "installation" {
		dir = filepath.Dir(dir)
	}
	return filepath.Base(dir)
}

func preferNodeVersion(paths []string, version string) []string {
	version = normalizeNodeVersion(version)
	for i, path := range paths {
		if normalizeNodeVersion(nodeVersionFromPath(path)) != version {
			continue
		}
		out := make([]string, 0, len(paths))
		out = append(out, path)
		out = append(out, paths[:i]...)
		out = append(out, paths[i+1:]...)
		return out
	}
	return paths
}

func compareNodeVersion(a, b string) int {
	av, aok := parseNodeVersion(a)
	bv, bok := parseNodeVersion(b)
	for i := range av {
		if av[i] != bv[i] {
			if av[i] > bv[i] {
				return 1
			}
			return -1
		}
	}
	if aok != bok {
		if aok {
			return 1
		}
		return -1
	}
	return strings.Compare(a, b)
}

func parseNodeVersion(version string) ([3]int, bool) {
	var parsed [3]int
	fields := strings.Split(normalizeNodeVersion(version), ".")
	if len(fields) == 0 || fields[0] == "" {
		return parsed, false
	}
	for i := 0; i < len(fields) && i < len(parsed); i++ {
		n, err := strconv.Atoi(fields[i])
		if err != nil {
			return [3]int{}, false
		}
		parsed[i] = n
	}
	return parsed, true
}

func normalizeNodeVersion(version string) string {
	return strings.TrimPrefix(strings.TrimSpace(version), "v")
}
