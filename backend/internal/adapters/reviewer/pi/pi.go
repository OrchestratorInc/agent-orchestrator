// Package pi implements the interactive Pi code-review adapter.
package pi

import (
	"context"
	_ "embed"
	"encoding/json"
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

	if err := seedHostConfig(ctx, reviewEnv.ConfigRoot); err != nil {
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

// seedHostConfig copies the host user's Pi logins (auth.json), custom provider
// definitions (models.json) and default provider/model selection into the
// isolated reviewer home, so Pi can authenticate and resolve custom providers
// (#10825). Files are copied, never linked, so the reviewer cannot modify the
// user's originals; settings, extensions and other resources are not carried
// over. Missing source files are skipped.
func seedHostConfig(ctx context.Context, configRoot string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	hostDir, ok := agentpi.ConfigDir()
	if !ok {
		return nil
	}
	dstDir := filepath.Join(configRoot, ".pi", "agent")
	if filepath.Clean(hostDir) == filepath.Clean(dstDir) {
		return nil
	}
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return err
	}
	for _, name := range []string{"auth.json", "models.json"} {
		data, err := os.ReadFile(filepath.Join(hostDir, name)) //nolint:gosec // fixed filenames under the host Pi config dir
		if errors.Is(err, os.ErrNotExist) {
			if rmErr := os.Remove(filepath.Join(dstDir, name)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				return rmErr
			}
			continue
		}
		if err != nil {
			return err
		}
		if err := hookutil.AtomicWriteFile(filepath.Join(dstDir, name), data, 0o600); err != nil {
			return err
		}
	}
	return seedDefaultModel(ctx, hostDir, dstDir)
}

// seedDefaultModel carries only defaultProvider/defaultModel from the host
// settings.json so the reviewer starts on the user's usual model.
func seedDefaultModel(ctx context.Context, hostDir, dstDir string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	raw, err := os.ReadFile(filepath.Join(hostDir, "settings.json")) //nolint:gosec // fixed filename under the host Pi config dir
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var host map[string]any
	if err := json.Unmarshal(raw, &host); err != nil {
		// Malformed host settings must not block a review; skip the defaults.
		return nil //nolint:nilerr // best-effort default model carry-over
	}
	dstPath := filepath.Join(dstDir, "settings.json")
	dst := map[string]any{}
	if existing, err := os.ReadFile(dstPath); err == nil { //nolint:gosec // AO-owned reviewer home
		_ = json.Unmarshal(existing, &dst)
	}
	changed := false
	for _, key := range []string{"defaultProvider", "defaultModel"} {
		if v, ok := host[key]; ok {
			if dst[key] != v {
				dst[key] = v
				changed = true
			}
		} else if _, stale := dst[key]; stale {
			delete(dst, key)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	out, err := json.Marshal(dst)
	if err != nil {
		return err
	}
	return hookutil.AtomicWriteFile(dstPath, out, 0o600)
}
