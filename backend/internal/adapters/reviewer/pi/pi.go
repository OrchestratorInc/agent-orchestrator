// Package pi implements the interactive Pi code-review adapter.
package pi

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	agentpi "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/pi"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/reviewgateway"
)

const extensionFilename = "ao-pi-reviewer.ts"
const manifestPointerFilename = "pi-active-manifest"

var requiredFlags = []string{
	"--no-builtin-tools",
	"--tools",
	"--extension",
	"--no-extensions",
	"--no-skills",
	"--no-prompt-templates",
	"--no-themes",
	"--no-context-files",
	"--no-approve",
	"--session-dir",
}

//go:embed assets/ao-pi-reviewer.ts
var extensionSource []byte

// Reviewer launches Pi's live TUI with only AO's structured review tools.
type Reviewer struct {
	resolveBinary func(context.Context) (string, error)
	runHelp       func(context.Context, string) ([]byte, error)
}

// New returns the production Pi reviewer adapter.
func New() *Reviewer {
	return &Reviewer{
		resolveBinary: agentpi.ResolvePiBinary,
		runHelp: func(ctx context.Context, binary string) ([]byte, error) {
			return aoprocess.CommandContext(ctx, binary, "--help").CombinedOutput()
		},
	}
}

// Harness identifies Pi in the reviewer registry.
func (*Reviewer) Harness() domain.ReviewerHarness { return domain.ReviewerPi }

var _ ports.Reviewer = (*Reviewer)(nil)
var _ ports.ReviewerCanceller = (*Reviewer)(nil)

// ReviewPreflight refuses Pi versions missing the resource-isolation flags on
// which the reviewer security boundary depends.
func (r *Reviewer) ReviewPreflight(ctx context.Context, _ string) error {
	binary, err := r.resolveBinary(ctx)
	if err != nil {
		return err
	}
	out, err := r.runHelp(ctx, binary)
	if err != nil {
		return errors.Errorf("run pi --help: %w", err)
	}
	help := string(out)
	for _, flag := range requiredFlags {
		if !strings.Contains(help, flag) {
			return errors.Errorf("installed Pi is incompatible: required flag %s is unavailable", flag)
		}
	}
	return nil
}

// ReviewCommand always starts Pi interactively. Resource discovery and every
// built-in tool are disabled; the explicit AO-owned extension is the complete
// tool surface. No print or non-interactive mode flag is ever emitted.
func (r *Reviewer) ReviewCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	binary, err := r.resolveBinary(ctx)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	// Preflight calls ReviewCommand before request-scoped prompt files exist and
	// only needs the executable. Production launches always have the prompt root.
	if strings.TrimSpace(inv.TaskPromptRoot) == "" {
		return ports.ReviewCommandSpec{Argv: []string{binary}}, nil
	}

	extensionPath := filepath.Join(inv.TaskPromptRoot, extensionFilename)
	if err := os.MkdirAll(inv.TaskPromptRoot, 0o700); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("create Pi reviewer directory: %w", err)
	}
	if err := os.WriteFile(extensionPath, extensionSource, 0o600); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("write Pi reviewer extension: %w", err)
	}
	policyPath := filepath.Join(inv.TaskPromptRoot, "pi-policy.md")
	if err := os.WriteFile(policyPath, []byte(piPolicy), 0o600); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("write Pi reviewer policy: %w", err)
	}
	sessionDir := filepath.Join(inv.TaskPromptRoot, "pi-sessions")
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("create Pi reviewer session directory: %w", err)
	}
	reviewEnv, manifestPointer, err := activateManifest(inv)
	if err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("prepare Pi reviewer manifest: %w", err)
	}

	hostDir, hostOK := agentpi.ConfigDirFor(inv.ProjectEnv["PI_CODING_AGENT_DIR"])
	if !hostOK {
		hostDir = ""
	}
	if err := seedHostConfig(ctx, reviewEnv.ConfigRoot, hostDir); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("seed Pi reviewer config: %w", err)
	}

	argv := []string{
		binary,
		"--no-builtin-tools",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-approve",
		"--extension", extensionPath,
		"--tools", "ao_read,ao_search,git_inspect,github_post_review,ao_review_submit",
		"--session-dir", sessionDir,
	}
	if inv.SystemPromptFile != "" {
		argv = append(argv, "--append-system-prompt", inv.SystemPromptFile)
	}
	argv = append(argv, "--append-system-prompt", policyPath)
	if inv.Prompt != "" {
		argv = append(argv, inv.Prompt)
	}
	envVars := reviewEnv.TUIEnvironment()
	// Pi prefers PI_CODING_AGENT_DIR over HOME.
	envVars["PI_CODING_AGENT_DIR"] = filepath.Join(reviewEnv.ConfigRoot, ".pi", "agent")
	envVars["AO_PI_REVIEW_WORKSPACE"] = inv.WorkspacePath
	envVars["AO_PI_REVIEW_PROMPT_ROOT"] = inv.TaskPromptRoot
	envVars["AO_PI_REVIEW_SESSION"] = string(inv.WorkerSessionID)
	envVars["AO_PI_REVIEW_MANIFEST_POINTER"] = manifestPointer
	return ports.ReviewCommandSpec{Argv: argv, Env: envVars}, nil
}

// ReviewRestoreCommand restores a recorded Pi reviewer pane by relaunching with
// the reviewer extension, manifest, and current task context.
func (r *Reviewer) ReviewRestoreCommand(ctx context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, bool, error) {
	cmd, err := r.ReviewCommand(ctx, inv)
	return cmd, true, err
}

// ReviewMessage returns the short task-file reference for the long-lived TUI.
func (*Reviewer) ReviewMessage(ctx context.Context, inv ports.ReviewInvocation) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if _, _, err := activateManifest(inv); err != nil {
		return "", errors.Errorf("prepare Pi reviewer manifest: %w", err)
	}
	return inv.Prompt, nil
}

func activateManifest(inv ports.ReviewInvocation) (reviewgateway.Environment, string, error) {
	tasks := inv.ReviewQueue
	if len(tasks) == 0 {
		tasks = []ports.ReviewTask{{RunID: inv.RunID, PRURL: inv.PRURL, TargetSHA: inv.TargetSHA}}
	}
	manifestTasks := make([]reviewgateway.Task, 0, len(tasks))
	for _, task := range tasks {
		manifestTasks = append(manifestTasks, reviewgateway.Task{
			RunID: task.RunID, PRURL: task.PRURL, TargetSHA: task.TargetSHA,
			TaskPromptFile: inv.TaskPromptFile,
		})
	}
	env, err := reviewgateway.PrepareEnvironment(inv.DataDir, reviewgateway.Manifest{
		ReviewerID: inv.ReviewerID, WorkerSessionID: inv.WorkerSessionID,
		WorkspacePath: inv.WorkspacePath, TaskPromptRoot: inv.TaskPromptRoot,
		Tasks: manifestTasks,
	})
	if err != nil {
		return reviewgateway.Environment{}, "", err
	}
	pointerPath := filepath.Join(env.Root, manifestPointerFilename)
	if err := hookutil.AtomicWriteFile(pointerPath, []byte(env.ManifestPath+"\n"), 0o600); err != nil {
		return reviewgateway.Environment{}, "", errors.Errorf("write active manifest pointer: %w", err)
	}
	return env, pointerPath, nil
}

// ReviewCancel selects Pi's official interactive Escape cancellation key.
func (*Reviewer) ReviewCancel(context.Context) (ports.ReviewCancelSpec, error) {
	return ports.ReviewCancelSpec{Mode: ports.ReviewCancelInput, Interrupts: 1, Input: "\x1b"}, nil
}

const piPolicy = `Pi reviewer security policy

You are running in Pi's interactive TUI with no built-in tools and no project or user resources. Use only the Orchestrator review tools supplied by the loaded Orchestrator extension. Use github_post_review instead of the task file's gh command, and use ao_review_submit instead of its ao CLI command. Those structured tools enforce the current review queue and do not provide arbitrary shell execution. Never ask for or attempt to enable other tools or resources.`

// seedMarkerFilename records what seeding inherited from the host, so cleanup
// removes only inherited entries and keeps reviewer-local logins and settings.
const seedMarkerFilename = "ao-seeded.json"

var defaultKeys = []string{"defaultProvider", "defaultModel"}

// seedMarker maps inherited file names to a content hash and inherited default
// keys to their value, so cleanup can tell inherited content from a local
// replacement.
type seedMarker struct {
	Files     map[string]string `json:"files"`
	Providers map[string]string `json:"providers"`
	Defaults  map[string]string `json:"defaults"`
}

func contentHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// seedHostConfig copies the host user's Pi logins (auth.json), custom provider
// definitions (models.json) and default provider/model selection into the
// isolated reviewer home, so Pi can authenticate and resolve custom providers
// (#10825). Files are copied, never linked, so the reviewer cannot modify the
// user's originals; settings, extensions and other resources are not carried
// over. Inherited entries the host no longer has are removed again.
func seedHostConfig(ctx context.Context, configRoot, hostDir string) (err error) {
	if err := ctx.Err(); err != nil {
		return err
	}
	if hostDir == "" {
		return nil
	}
	piDir := filepath.Join(configRoot, ".pi")
	dstDir := filepath.Join(piDir, "agent")
	if filepath.Clean(hostDir) == filepath.Clean(dstDir) {
		return nil
	}
	for _, dir := range []string{piDir, dstDir} {
		if err := ensureRealDir(ctx, dir); err != nil {
			return err
		}
	}
	markerPath := filepath.Join(piDir, seedMarkerFilename)
	var prev seedMarker
	raw, readErr := os.ReadFile(markerPath) //nolint:gosec // AO-owned reviewer home
	switch {
	case errors.Is(readErr, os.ErrNotExist):
	case readErr != nil:
		return readErr
	default:
		if err := json.Unmarshal(raw, &prev); err != nil {
			return errors.Errorf("parse %s: %w", seedMarkerFilename, err)
		}
	}
	// Provenance is committed even when a later step fails, so a copy made
	// before the failure is still recognised as inherited on retry.
	next := seedMarker{Files: maps.Clone(prev.Files), Providers: maps.Clone(prev.Providers), Defaults: maps.Clone(prev.Defaults)}
	if next.Providers == nil {
		next.Providers = map[string]string{}
	}
	if next.Files == nil {
		next.Files = map[string]string{}
	}
	if next.Defaults == nil {
		next.Defaults = map[string]string{}
	}
	// Prove the marker is writable before changing anything, so a failed
	// provenance commit cannot leave untracked inherited copies behind.
	if out, mErr := json.Marshal(next); mErr != nil {
		return mErr
	} else if wErr := hookutil.AtomicWriteFile(markerPath, out, 0o600); wErr != nil {
		return wErr
	}
	defer func() {
		out, mErr := json.Marshal(next)
		if mErr == nil {
			mErr = hookutil.AtomicWriteFile(markerPath, out, 0o600)
		}
		if err == nil {
			err = mErr
		}
	}()
	providers, err := syncAuth(ctx, filepath.Join(hostDir, "auth.json"), filepath.Join(dstDir, "auth.json"), prev.Providers)
	if err != nil {
		return err
	}
	next.Providers = providers
	for _, name := range []string{"models.json"} {
		dst := filepath.Join(dstDir, name)
		data, err := os.ReadFile(filepath.Join(hostDir, name)) //nolint:gosec // fixed filenames under the host Pi config dir
		if errors.Is(err, os.ErrNotExist) {
			if want, ok := prev.Files[name]; ok {
				cur, readErr := os.ReadFile(dst) //nolint:gosec // AO-owned reviewer home
				if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
					return readErr
				}
				if readErr == nil && contentHash(cur) == want {
					if rmErr := os.Remove(dst); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
						return rmErr
					}
				}
			}
			delete(next.Files, name)
			continue
		}
		if err != nil {
			return err
		}
		if err := hookutil.AtomicWriteFile(dst, data, 0o600); err != nil {
			return err
		}
		next.Files[name] = contentHash(data)
	}
	defaults, err := syncDefaultModel(ctx, hostDir, dstDir, prev.Defaults)
	if err != nil {
		return err
	}
	next.Defaults = defaults
	return nil
}

// ensureRealDir creates path and refuses a symlink or non-directory, so a
// linked .pi or agent component cannot redirect writes to the host profile.
func ensureRealDir(ctx context.Context, path string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.Errorf("reviewer config path %s is not a real directory", path)
	}
	return nil
}

// syncDefaultModel carries only string defaultProvider/defaultModel from the
// host settings.json. Keys seeded earlier but no longer provided (including
// when the host file is missing or malformed) are removed; other reviewer
// settings are kept. It returns the keys now inherited with their values.
func syncDefaultModel(ctx context.Context, hostDir, dstDir string, prevSeeded map[string]string) (map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	host := map[string]any{}
	raw, err := os.ReadFile(filepath.Join(hostDir, "settings.json")) //nolint:gosec // fixed filename under the host Pi config dir
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return nil, err
	default:
		if json.Unmarshal(raw, &host) != nil || host == nil {
			host = map[string]any{}
		}
	}
	dstPath := filepath.Join(dstDir, "settings.json")
	dst := map[string]any{}
	existing, err := os.ReadFile(dstPath) //nolint:gosec // AO-owned reviewer home
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err == nil {
		_ = json.Unmarshal(existing, &dst)
	}
	if dst == nil {
		dst = map[string]any{}
	}
	seeded := map[string]string{}
	changed := false
	for _, key := range defaultKeys {
		if v, ok := host[key].(string); ok && v != "" {
			if cur, isStr := dst[key].(string); !isStr || cur != v {
				dst[key] = v
				changed = true
			}
			seeded[key] = v
		} else if want, inherited := prevSeeded[key]; inherited {
			if cur, isStr := dst[key].(string); isStr && cur == want {
				delete(dst, key)
				changed = true
			}
		}
	}
	if !changed {
		return seeded, nil
	}
	out, err := json.Marshal(dst)
	if err != nil {
		return nil, err
	}
	return seeded, hookutil.AtomicWriteFile(dstPath, out, 0o600)
}

// syncAuth merges the host's auth.json providers into the reviewer's own file.
// Host entries win per provider; providers the reviewer signed into itself are
// kept, and a previously inherited provider is dropped only when the host no
// longer has it and the reviewer's entry is still the inherited one. It returns
// the inherited providers with content hashes.
func syncAuth(ctx context.Context, hostPath, dstPath string, prev map[string]string) (map[string]string, error) {
	host, err := readAuthEntries(ctx, hostPath)
	if err != nil {
		return nil, err
	}
	local, err := readAuthEntries(ctx, dstPath)
	if err != nil {
		return nil, err
	}
	for name, want := range prev {
		if _, still := host[name]; still {
			continue
		}
		// An OAuth entry Pi refreshed in the reviewer copy is still the
		// inherited login, so it goes when the host logs out.
		if cur, has := local[name]; has && (entryHash(cur) == want || isOAuthEntry(cur)) {
			delete(local, name)
		}
	}
	inherited := map[string]string{}
	for name, raw := range host {
		hostHash := entryHash(raw)
		inherited[name] = hostHash
		// Keep the reviewer's refreshed OAuth credential while the host entry is
		// unchanged: the host copy may hold a spent single-use refresh token.
		if cur, has := local[name]; has && prev[name] == hostHash && entryHash(cur) != hostHash && isOAuthEntry(cur) {
			continue
		}
		local[name] = raw
	}
	if len(local) == 0 {
		if rmErr := os.Remove(dstPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return nil, rmErr
		}
		return inherited, nil
	}
	out, err := json.Marshal(local)
	if err != nil {
		return nil, err
	}
	return inherited, hookutil.AtomicWriteFile(dstPath, out, 0o600)
}

// readAuthEntries returns the provider entries of an auth.json; a missing or
// unparsable file yields none.
func readAuthEntries(ctx context.Context, path string) (map[string]json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(path) //nolint:gosec // fixed auth.json under the host or reviewer Pi dir
	if errors.Is(err, os.ErrNotExist) {
		return map[string]json.RawMessage{}, nil
	}
	if err != nil {
		return nil, err
	}
	entries := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &entries); err != nil || entries == nil {
		// Unparsable credentials count as none; Pi rewrites the file on login.
		return map[string]json.RawMessage{}, nil //nolint:nilerr // tolerate a corrupt auth.json
	}
	return entries, nil
}

// entryHash hashes an entry in the form json.Marshal stores it (compacted,
// HTML-escaped), so source and stored copies hash alike.
func entryHash(raw json.RawMessage) string {
	if raw == nil {
		return ""
	}
	stored, err := json.Marshal(raw)
	if err != nil {
		return contentHash(raw)
	}
	return contentHash(stored)
}

func isOAuthEntry(raw json.RawMessage) bool {
	var e struct {
		Type string `json:"type"`
	}
	return json.Unmarshal(raw, &e) == nil && strings.EqualFold(strings.TrimSpace(e.Type), "oauth")
}
