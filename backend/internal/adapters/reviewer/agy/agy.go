// Package agy defines AO's experimental host-trusted Antigravity reviewer.
package agy

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	agentagy "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/reviewgateway"
)

// HarnessID identifies the Agy reviewer adapter.
const HarnessID domain.ReviewerHarness = "agy"

var minimumVersion = minimumVersionFor(runtime.GOOS)

// minimumVersionFor returns the first Agy release with auto mode on goos.
func minimumVersionFor(goos string) string {
	if goos == "windows" {
		return "1.4.4"
	}
	return "1.3.5"
}

// HostTrustWarning documents the authority retained by Agy's interactive TUI.
const HostTrustWarning = "experimental host-trusted reviewer: Agy sandbox mode is not OS isolation and its built-in tools retain host authority"

var requiredFlags = []string{"--agent", "--conversation", "--mode", "--prompt-interactive", "--sandbox", "--settings"}

// safeWorkerSessionID matches the worker session identifiers AO embeds in
// review submission commands (mirroring claudecode's reviewer policy).
var safeWorkerSessionID = regexp.MustCompile(`^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$`)

// Reviewer describes Agy's host-trusted interactive lifecycle.
type Reviewer struct {
	resolveBinary func(context.Context) (string, error)
	run           func(context.Context, map[string]string, string, ...string) ([]byte, error)
	hostHome      func() (string, error)
}

// New returns the experimental host-trusted adapter.
func New() *Reviewer {
	return &Reviewer{
		resolveBinary: agentagy.ResolveAgyBinary,
		run: func(ctx context.Context, env map[string]string, binary string, args ...string) ([]byte, error) {
			cmd := aoprocess.CommandContext(ctx, binary, args...)
			cmd.Env = appendEnvironment(os.Environ(), env)
			return cmd.CombinedOutput()
		},
		hostHome: os.UserHomeDir,
	}
}

// Harness identifies the Agy reviewer.
func (*Reviewer) Harness() domain.ReviewerHarness { return HarnessID }

var _ ports.Reviewer = (*Reviewer)(nil)
var _ ports.ReviewerCanceller = (*Reviewer)(nil)
var _ ports.ReviewerPolicyVersion = (*Reviewer)(nil)

// ReviewPolicyVersion identifies the settings applied at launch.
func (*Reviewer) ReviewPolicyVersion() string { return "agy-settings-v1" }

// ReviewCommand launches Agy's permanent interactive TUI in sandbox mode. The
// checkout and AO prompt root are explicitly added because this experimental
// mode is host-trusted rather than contained.
func (r *Reviewer) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	binary, err := r.resolveBinary(ctx)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	if strings.TrimSpace(inv.TaskPromptRoot) == "" {
		return ports.ReviewCommandSpec{Argv: []string{binary}}, nil
	}
	if !filepath.IsAbs(binary) {
		return ports.ReviewCommandSpec{}, errors.New("agy reviewer: resolved binary must be absolute")
	}
	env, err := reviewgateway.PrepareHostTrustedEnvironment(inv.DataDir, inv.ReviewerID)
	if err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("agy reviewer: prepare Orchestrator-owned profile: %w", err)
	}
	envVars := env.TUIEnvironment()
	envVars["AO_DATA_DIR"] = env.DataDir
	accountHome := strings.TrimSpace(inv.AccountEnv[agentagy.GeminiHomeEnv])
	if accountHome == "" {
		r.seedHostAuth(env.ConfigRoot)
	}
	if err := r.verifyCompatibility(ctx, binary, envVars); err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	// Probe with the pane's environment: project env under the reviewer roots,
	// as the launcher merges it, so project-level gateway settings count.
	probeEnv := agentlaunch.MergeEnv(agentlaunch.MergeEnv(inv.ProjectEnv, envVars), inv.AccountEnv)
	if err := r.verifySignedIn(ctx, binary, env.ConfigRoot, accountHome, probeEnv); err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	geminiDir := filepath.Join(env.ConfigRoot, ".gemini")
	if accountHome != "" {
		geminiDir, err = prepareReviewerAccountGeminiDir(env.ConfigRoot, accountHome)
		if err != nil {
			return ports.ReviewCommandSpec{}, errors.Errorf("agy reviewer: prepare saved account profile: %w", err)
		}
	}
	if err := seedOnboardingComplete(geminiDir); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("agy reviewer: seed first-run state: %w", err)
	}
	if err := seedTrustedWorkspaceDir(geminiDir, inv.WorkspacePath); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("agy reviewer: seed workspace trust: %w", err)
	}
	settingsJSON, err := reviewerSettingsJSON(inv.WorkerSessionID)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	prompt := inv.Prompt
	if strings.TrimSpace(inv.SystemPromptFile) != "" {
		prompt = "Read and follow the reviewer system instructions at `" + filepath.ToSlash(inv.SystemPromptFile) + "`, then " + prompt
	}
	argv := interactiveArgv(binary, inv.WorkspacePath, inv.TaskPromptRoot, inv.Config.Model, settingsJSON, prompt)
	if accountHome != "" {
		argv = slices.Insert(argv, 1, agentagy.GeminiDirFlag(geminiDir))
	}
	return ports.ReviewCommandSpec{
		Argv:             argv,
		Env:              envVars,
		WorkingDirectory: inv.WorkspacePath,
	}, nil
}

// ReviewRestoreCommand restores a recorded Agy reviewer pane by relaunching
// the reviewer command with its AO-owned profile and current task context.
func (r *Reviewer) ReviewRestoreCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	cmd, err := r.ReviewCommand(ctx, inv)
	return cmd, true, err
}

// ReviewPreflight verifies that the Agy executable is available. Compatibility
// probing happens after AO-owned state roots are available in ReviewCommand.
func (r *Reviewer) ReviewPreflight(ctx context.Context, _ string) error {
	_, err := r.resolveBinary(ctx)
	return err
}

func (r *Reviewer) verifyCompatibility(ctx context.Context, binary string, env map[string]string) error {
	help, err := r.run(ctx, env, binary, "--help")
	if err != nil {
		return errors.Errorf("run agy --help: %w", err)
	}
	for _, flag := range requiredFlags {
		if !strings.Contains(string(help), flag) {
			return errors.Errorf("installed Agy is incompatible: required flag %s is unavailable", flag)
		}
	}
	version, err := r.run(ctx, env, binary, "--version")
	if err != nil {
		return errors.Errorf("run agy --version: %w", err)
	}
	if !versionAtLeast(strings.TrimSpace(string(version)), minimumVersion) {
		return errors.Errorf("installed Agy %q is incompatible: version %s or newer is required", strings.TrimSpace(string(version)), minimumVersion)
	}
	return nil
}

// signInProbeTimeout bounds the `agy models` sign-in probe.
const signInProbeTimeout = 20 * time.Second

// verifySignedIn fails fast when Agy is not signed in inside the isolated
// reviewer home. A signed-out Agy opens its login picker, which nobody can
// answer in the reviewer pane, so the review would wait forever (#8862).
//
// `agy models` starts no login. It exits 0 even when signed out, so only its
// sign-in message counts as signed out; any other result, including a probe
// error, is inconclusive and the launch proceeds as before.
func (r *Reviewer) verifySignedIn(ctx context.Context, binary, configRoot, accountHome string, env map[string]string) error {
	probeCtx, cancel := context.WithTimeout(ctx, signInProbeTimeout)
	defer cancel()
	args := []string{"models"}
	if accountHome != "" {
		args = append(args, agentagy.GeminiDirFlag(accountHome))
	}
	out, _ := r.run(probeCtx, env, binary, args...)
	if !strings.Contains(strings.ToLower(string(out)), "please sign in") {
		return nil
	}
	if accountHome != "" {
		return &ports.ReviewerAuthRequiredError{Guidance: "Sign in to the selected Agy account in Agent Accounts, then retry the review."}
	}
	home := shellQuote(configRoot)
	bin := shellQuote(binary)
	if localPaths := localCredentialPaths(configRoot); len(localPaths) > 0 {
		quoted := make([]string, len(localPaths))
		for i, p := range localPaths {
			quoted[i] = shellQuote(p)
		}
		return &ports.ReviewerAuthRequiredError{Guidance: fmt.Sprintf(
			"Agy is not signed in for reviews. A reviewer-local credential (%s) is overriding your host sign-in; remove it with `rm %s` to reuse your host Agy login, or sign in inside this reviewer home by running `HOME=%s XDG_CONFIG_HOME=%s %s`, then retry the review.",
			strings.Join(quoted, ", "),
			strings.Join(quoted, " "),
			home, home, bin,
		)}
	}
	return &ports.ReviewerAuthRequiredError{Guidance: fmt.Sprintf(
		"Agy is not signed in for reviews. Sign in once by running `%s` and choosing a login method, then retry the review. Reviewer sessions reuse your Agy sign-in; if you are already signed in and reuse did not work, sign in inside this reviewer home with `HOME=%s XDG_CONFIG_HOME=%s %s`.",
		bin, home, home, bin,
	)}
}

// shellQuote single-quotes a value for a POSIX shell, so paths with spaces or
// `$` are pasted back literally rather than expanded.
func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'"'"'`) + "'"
}

func appendEnvironment(base []string, overrides map[string]string) []string {
	result := append([]string(nil), base...)
	for key, value := range overrides {
		result = append(result, key+"="+value)
	}
	return result
}

// ReviewMessage returns the short AO-owned task-file reference for a future
// long-lived TUI. The full instructions remain outside terminal scrollback.
func (*Reviewer) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}

// ReviewCancel matches Agy's fixed TUI behavior: the first Ctrl-C interrupts
// the active operation, while a second Ctrl-C begins the exit flow.
func (*Reviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{Mode: ports.ReviewCancelInterrupt, Interrupts: 1}, nil
}

// onboardingFlags are the cache/onboarding.json keys Agy's TUI reads to decide
// whether to show its first-run setup wizard. Consumer and enterprise sign-ins
// (e.g. an AGY_LLM_GATEWAY_URL gateway) each check their own flag, so all are
// set.
var onboardingFlags = []string{"consumerOnboardingComplete", "enterpriseOnboardingComplete", "onboardingComplete"}

// seedOnboardingComplete marks Agy's first-run setup as done inside the
// isolated reviewer home. Without it the reviewer TUI opens on the setup
// wizard (theme picker), which nobody can answer, so no verdict is returned
// (#8862). Existing keys written by Agy are preserved.
func seedOnboardingComplete(geminiDir string) error {
	dir := filepath.Join(geminiDir, agentagy.CLIStorageDir, "cache")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "onboarding.json")
	// Readable state is preserved; missing, unreadable, or corrupt state is
	// replaced so it can never block the reviewer launch.
	state := map[string]json.RawMessage{}
	if raw, err := os.ReadFile(path); err == nil {
		if json.Unmarshal(raw, &state) != nil || state == nil {
			state = map[string]json.RawMessage{}
		}
	}
	for _, key := range onboardingFlags {
		state[key] = json.RawMessage("true")
	}
	return writePrivateJSON(path, state)
}

// trustedWorkspacesKey is the settings.json list of folders Agy trusts. Agy
// asks "Do you trust the contents of this project?" for an untrusted working
// directory, which nobody can answer in the reviewer pane (#8862).
const trustedWorkspacesKey = "trustedWorkspaces"

var agySettingsMu sync.Mutex

// seedTrustedWorkspace adds the reviewer's working directory to Agy's trusted
// folders inside the isolated reviewer home only. It trusts exactly that
// workspace (as given and, if different, with symlinks resolved, since Agy may
// see either form), never an ancestor or the home directory. The --add-dir
// prompt root needs no trust entry. Other settings and existing entries are
// kept; missing, unreadable, or corrupt settings are replaced.
func prepareReviewerAccountGeminiDir(configRoot, accountHome string) (string, error) {
	dst := filepath.Join(configRoot, ".gemini-account")
	dstCLI := filepath.Join(dst, agentagy.CLIStorageDir)
	if err := os.MkdirAll(dstCLI, 0o700); err != nil {
		return "", err
	}
	topEntries, err := os.ReadDir(accountHome)
	if err != nil {
		return "", err
	}
	keepTop := map[string]bool{agentagy.CLIStorageDir: true}
	for _, entry := range topEntries {
		name := entry.Name()
		if name == agentagy.CLIStorageDir {
			continue
		}
		if err := syncSymlink(filepath.Join(accountHome, name), filepath.Join(dst, name)); err != nil {
			return "", err
		}
		keepTop[name] = true
	}
	pruneStaleSymlinks(dst, keepTop)

	srcCLI := filepath.Join(accountHome, agentagy.CLIStorageDir)
	cliEntries, err := os.ReadDir(srcCLI)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	keepCLI := map[string]bool{"settings.json": true, "cache": true}
	for _, entry := range cliEntries {
		name := entry.Name()
		if name == "settings.json" || name == "cache" {
			continue
		}
		if err := syncSymlink(filepath.Join(srcCLI, name), filepath.Join(dstCLI, name)); err != nil {
			return "", err
		}
		keepCLI[name] = true
	}
	pruneStaleSymlinks(dstCLI, keepCLI)

	dstCache := filepath.Join(dstCLI, "cache")
	removeSymlinkIfPresent(dstCache)
	if err := os.MkdirAll(dstCache, 0o700); err != nil {
		return "", err
	}
	base := map[string]json.RawMessage{}
	if raw, readErr := os.ReadFile(filepath.Join(srcCLI, "settings.json")); readErr == nil {
		if json.Unmarshal(raw, &base) != nil || base == nil {
			base = map[string]json.RawMessage{}
		}
	}
	if err := writePrivateJSON(filepath.Join(dstCLI, "settings.json"), base); err != nil {
		return "", err
	}
	return dst, nil
}

func syncSymlink(src, dst string) error {
	info, err := os.Lstat(dst)
	if err == nil {
		if info.Mode()&os.ModeSymlink == 0 {
			return errors.Errorf("reviewer account path %s exists and is not a symlink", dst)
		}
		if target, readErr := os.Readlink(dst); readErr == nil && target == src {
			return nil
		}
		if rmErr := os.Remove(dst); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return rmErr
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Symlink(src, dst)
}

func pruneStaleSymlinks(dir string, keep map[string]bool) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 && !keep[entry.Name()] {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}

func seedTrustedWorkspace(configRoot, workspacePath string) error {
	return seedTrustedWorkspaceDir(filepath.Join(configRoot, ".gemini"), workspacePath)
}

func seedTrustedWorkspaceDir(geminiDir, workspacePath string) error {
	workspacePath = strings.TrimSpace(workspacePath)
	if workspacePath == "" || !filepath.IsAbs(workspacePath) {
		return nil
	}
	candidates := []string{filepath.Clean(workspacePath)}
	if resolved, err := filepath.EvalSymlinks(workspacePath); err == nil && resolved != candidates[0] {
		candidates = append(candidates, resolved)
	}
	dir := filepath.Join(geminiDir, agentagy.CLIStorageDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	agySettingsMu.Lock()
	defer agySettingsMu.Unlock()
	path := filepath.Join(dir, "settings.json")
	settings := map[string]json.RawMessage{}
	if raw, err := os.ReadFile(path); err == nil {
		if json.Unmarshal(raw, &settings) != nil || settings == nil {
			settings = map[string]json.RawMessage{}
		}
	}
	var trusted []json.RawMessage
	if raw, ok := settings[trustedWorkspacesKey]; ok && json.Unmarshal(raw, &trusted) != nil {
		trusted = nil
	}
	present := map[string]bool{}
	for _, entry := range trusted {
		var value string
		if json.Unmarshal(entry, &value) == nil {
			present[value] = true
		}
	}
	for _, candidate := range candidates {
		if present[candidate] {
			continue
		}
		entry, err := json.Marshal(candidate)
		if err != nil {
			return err
		}
		trusted = append(trusted, entry)
		present[candidate] = true
	}
	raw, err := json.Marshal(trusted)
	if err != nil {
		return err
	}
	settings[trustedWorkspacesKey] = raw
	return writePrivateJSON(path, settings)
}

// oauthTokenFile and unifiedOAuthTokenFile are the files where Agy stores its
// OAuth token on Linux and other file-backed installs (legacy and unified).
const (
	oauthTokenFile           = "antigravity-oauth-token" //nolint:gosec // filename only, not a credential
	unifiedOAuthTokenFile    = oauthTokenFile + "-unified"
	unifiedOAuthSessionFile  = unifiedOAuthTokenFile + "-session"
	unifiedSessionMarkerFile = "antigravity-unified-session"
)

var (
	oauthTokenRelPath          = filepath.Join(".gemini", agentagy.CLIStorageDir, oauthTokenFile)
	unifiedOAuthTokenRelPath   = filepath.Join(".gemini", agentagy.CLIStorageDir, unifiedOAuthTokenFile)
	unifiedOAuthSessionRelPath = filepath.Join(".gemini", agentagy.CLIStorageDir, unifiedOAuthSessionFile)
	oauthTokenRelPaths         = []string{unifiedOAuthTokenRelPath, unifiedOAuthSessionRelPath, oauthTokenRelPath}
	unifiedSessionMarkerPath   = filepath.Join(".gemini", unifiedSessionMarkerFile)
	keychainRelPaths           = []string{
		filepath.Join("Library", "Keychains", "login.keychain-db"),
		filepath.Join("Library", "Keychains", "login.keychain"),
	}
)

// localCredentialPaths returns any non-symlink credential files already present
// inside configRoot (for example from an earlier per-worker sign-in) that
// shadow the host Agy login.
func localCredentialPaths(configRoot string) []string {
	var paths []string
	candidates := append(append([]string(nil), oauthTokenRelPaths...), keychainRelPaths...)
	for _, rel := range candidates {
		p := filepath.Join(configRoot, rel)
		info, err := os.Lstat(p)
		if err == nil && info.Mode()&os.ModeSymlink == 0 && !info.IsDir() {
			paths = append(paths, p)
		}
	}
	return paths
}

// seedHostAuth best-effort links the host user's existing Agy sign-in into the
// isolated reviewer home so unattended reviews do not prompt for sign-in on
// every new worker session (#8962). Link failures never block launch (matching
// commandcode.linkRealDotfiles): gateway-backed or Windows Credential Manager
// reviews keep working, and signed-out launches still surface a clear sign-in
// error from verifySignedIn.
func (r *Reviewer) seedHostAuth(configRoot string) {
	homeFn := r.hostHome
	if homeFn == nil {
		homeFn = os.UserHomeDir
	}
	hostHome, err := homeFn()
	if err != nil || strings.TrimSpace(hostHome) == "" {
		return
	}
	seedHostAuthFrom(configRoot, hostHome)
}

func seedHostAuthFrom(configRoot, hostHome string) {
	hostHome = strings.TrimSpace(hostHome)
	if hostHome == "" || filepath.Clean(hostHome) == filepath.Clean(configRoot) {
		return
	}
	if !hasLocalOAuthToken(configRoot) {
		if linkFileIfPresent(filepath.Join(hostHome, unifiedOAuthTokenRelPath), filepath.Join(configRoot, unifiedOAuthTokenRelPath)) {
			_ = linkFileIfPresent(filepath.Join(hostHome, unifiedOAuthSessionRelPath), filepath.Join(configRoot, unifiedOAuthSessionRelPath))
			removeSymlinkIfPresent(filepath.Join(configRoot, oauthTokenRelPath))
		} else if linkFileIfPresent(filepath.Join(hostHome, oauthTokenRelPath), filepath.Join(configRoot, oauthTokenRelPath)) {
			removeSymlinkIfPresent(filepath.Join(configRoot, unifiedOAuthTokenRelPath))
			removeSymlinkIfPresent(filepath.Join(configRoot, unifiedOAuthSessionRelPath))
		}
		_ = linkFileIfPresent(filepath.Join(hostHome, unifiedSessionMarkerPath), filepath.Join(configRoot, unifiedSessionMarkerPath))
	}
	// On macOS, Agy stores its OAuth token in the user's Login Keychain under
	// ~/Library/Keychains/login.keychain-db. Link only the login keychain file
	// rather than the whole Keychains directory so Local Items / iCloud
	// Keychain directories stay outside the reviewer home.
	for _, rel := range keychainRelPaths {
		if linkFileIfPresent(filepath.Join(hostHome, rel), filepath.Join(configRoot, rel)) {
			break
		}
	}
}

func hasLocalOAuthToken(configRoot string) bool {
	for _, rel := range oauthTokenRelPaths {
		info, err := os.Lstat(filepath.Join(configRoot, rel))
		if err == nil && info.Mode()&os.ModeSymlink == 0 && !info.IsDir() {
			return true
		}
	}
	return false
}

func removeSymlinkIfPresent(path string) {
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		_ = os.Remove(path)
	}
}

// linkFileIfPresent best-effort symlinks dst to src when src exists as a
// non-directory file. Existing regular files and valid symlinks at dst are
// preserved; dangling symlinks are replaced. Returns true when src was found
// (and either linked or already satisfied at dst).
func linkFileIfPresent(src, dst string) bool {
	info, err := os.Stat(src)
	if err != nil || info.IsDir() {
		return false
	}
	if dstInfo, err := os.Lstat(dst); err == nil {
		if dstInfo.Mode()&os.ModeSymlink == 0 {
			return true
		}
		if _, statErr := os.Stat(dst); statErr == nil {
			return true
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return false
		}
		// Broken/dangling symlink: replace it so the live host credential is used.
		if rmErr := os.Remove(dst); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return false
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return false
	}
	if err := os.Symlink(src, dst); err != nil && !errors.Is(err, os.ErrExist) {
		return false
	}
	return true
}

// writePrivateJSON writes value through a private temp file renamed into
// place, so an existing file with an unusable mode is replaced rather than
// reused. Directory and storage failures surface as errors.
func writePrivateJSON(path string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+strings.TrimSuffix(filepath.Base(path), ".json")+"-*.json")
	if err != nil {
		return err
	}
	// Best-effort cleanup; after a successful rename the temp name is gone.
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp.Name(), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

type agyPermissions struct {
	Allow []string `json:"allow,omitempty"`
	Deny  []string `json:"deny,omitempty"`
}

type agySessionSettings struct {
	Permissions agyPermissions `json:"permissions"`
}

func reviewerSettingsJSON(workerSessionID domain.SessionID) (string, error) {
	return reviewerSettingsJSONFor(workerSessionID, runtime.GOOS)
}

const windowsDeniedBodyChars = "'$`|;&<>()%^!"

func reviewerSettingsJSONFor(workerSessionID domain.SessionID, goos string) (string, error) {
	var deny []string
	if goos == "windows" {
		// Windows matches the full command line, including shell separators.
		denyPrefix := `^(?:[\s\S]*?[;&|\r\n({` + "`" + `]\s*|[ \t]*)(?:&\s*)?['"]?(?:[^;&|\r\n'"<>]+[\\/])?`
		denySuffix := `(?:[\s;&|)}<>'"][\s\S]*)?$`
		// An option-shaped value already matches the one-token branch.
		gitOptionValue := `(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"-]\S*|-)`
		gitOptions := `(?:\s+-[Cc]\s+` + gitOptionValue + `|\s+-\S+)*`
		deny = []string{
			"write_file(*)",
			"mcp(*)",
			`command(regex:` + denyPrefix + `git(?:\.exe)?['"]?` + gitOptions + `\s+push` + denySuffix + `)`,
			`command(regex:` + denyPrefix + `git(?:\.exe)?['"]?` + gitOptions + `\s+commit` + denySuffix + `)`,
			`command(regex:` + denyPrefix + `gh(?:\.exe)?['"]?\s+pr\s+merge` + denySuffix + `)`,
		}
	} else {
		deny = []string{
			"write_file(*)",
			"mcp(*)",
			"command(git push)",
			"command(git commit)",
			"command(gh pr merge)",
		}
	}
	perms := agyPermissions{Deny: deny}
	if worker := strings.TrimSpace(string(workerSessionID)); safeWorkerSessionID.MatchString(worker) {
		if goos == "windows" {
			quotedWorker := regexp.QuoteMeta(worker)
			safeBodyChar := "[^" + windowsDeniedBodyChars + `\r\n]`
			submitArgs := strings.Replace(ports.ReviewRunArgsPattern, "--body -", "--body-json -", 1)
			perms.Allow = []string{
				`command(regex:^(?:printf '%s' )?'` + safeBodyChar + `+' \| ao review post-github --session ` + quotedWorker + `$)`,
				`command(regex:^(?:printf '%s' )?'"` + safeBodyChar + `*"' \| ao review submit --session ` + quotedWorker + ` ` + submitArgs + `$)`,
			}
		} else {
			perms.Allow = []string{
				"command(printf)",
				"command(ao review post-github --session " + worker + ")",
				"command(ao review submit --session " + worker + ")",
			}
		}
	}
	raw, err := json.Marshal(agySessionSettings{Permissions: perms})
	if err != nil {
		return "", errors.Errorf("agy reviewer: encode session settings: %w", err)
	}
	return string(raw), nil
}

func interactiveArgv(binary, workspacePath, promptRoot, model, settingsJSON, prompt string) []string {
	// Unattended panes need auto mode to avoid per-command confirmation.
	argv := []string{binary, "--sandbox", "--mode", "auto"}
	if settingsJSON = strings.TrimSpace(settingsJSON); settingsJSON != "" {
		argv = append(argv, "--settings", settingsJSON)
	}
	// Mirror the Agy worker launcher: pass the configured model, and omit the
	// flag when unset so Agy falls back to its own default (#8919).
	if model = strings.TrimSpace(model); model != "" {
		argv = append(argv, "--model", model)
	}
	if strings.TrimSpace(workspacePath) != "" {
		argv = append(argv, "--add-dir", workspacePath)
	}
	if strings.TrimSpace(promptRoot) != "" {
		argv = append(argv, "--add-dir", promptRoot)
	}
	return append(argv, "--prompt-interactive", prompt)
}

func versionAtLeast(got, minimum string) bool {
	parse := func(value string) ([3]int, bool) {
		var result [3]int
		parts := strings.Split(strings.TrimPrefix(value, "v"), ".")
		if len(parts) < 3 {
			return result, false
		}
		for i := range result {
			n, err := strconv.Atoi(parts[i])
			if err != nil {
				return result, false
			}
			result[i] = n
		}
		return result, true
	}
	a, okA := parse(got)
	b, okB := parse(minimum)
	if !okA || !okB {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return a[i] > b[i]
		}
	}
	return true
}
