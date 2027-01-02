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
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	agentpi "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/pi"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	"github.com/aoagents/agent-orchestrator/backend/internal/reviewgateway"
)

const extensionFilename = "ao-pi-reviewer.ts"
const manifestPointerFilename = "pi-active-manifest"
const profileLockFilename = "pi-profile.lock"
const probePrefix = "pi-probe-"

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
	runProbe      func(*exec.Cmd) ([]byte, error)
}

// New returns the production Pi reviewer adapter.
func New() *Reviewer {
	return &Reviewer{
		resolveBinary: agentpi.ResolvePiBinary,
		runProbe:      (*exec.Cmd).CombinedOutput,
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
	out, err := r.runProbe(aoprocess.CommandContext(ctx, binary, "--help"))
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
	reviewEnv, err := prepareManifest(inv)
	if err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("prepare Pi reviewer manifest: %w", err)
	}

	model := strings.TrimSpace(inv.Config.Model)
	lock, err := datadirlock.AcquireNamed(ctx, reviewEnv.Root, profileLockFilename, 0)
	if err != nil && (model != "" || !errors.Is(err, datadirlock.ErrUnsupported)) {
		return ports.ReviewCommandSpec{}, errors.Errorf("lock Pi reviewer profile: %w", err)
	}
	if lock != nil {
		defer func() { _ = lock.Release() }()
		if err := removeAbandonedProbes(ctx, reviewEnv.TempRoot, inv.ReviewerID); err != nil {
			return ports.ReviewCommandSpec{}, errors.Errorf("clean up Pi model checks: %w", err)
		}
	}
	hostDir, hostOK := agentpi.ConfigDirFor(inv.ProjectEnv["PI_CODING_AGENT_DIR"])
	if !hostOK || filepath.Clean(hostDir) == filepath.Join(reviewEnv.ConfigRoot, ".pi", "agent") {
		hostDir = ""
	}
	var plan *seedPlan
	if model != "" {
		plan, err = r.checkModel(ctx, inv, reviewEnv, binary, hostDir, model)
	} else {
		plan, err = planHostConfig(ctx, reviewEnv.ConfigRoot, hostDir)
	}
	if err != nil {
		return ports.ReviewCommandSpec{}, err
	}
	if err := plan.apply(ctx, reviewEnv.ConfigRoot, hookutil.AtomicWriteFile); err != nil {
		return ports.ReviewCommandSpec{}, errors.Errorf("seed Pi reviewer config: %w", err)
	}
	manifestPointer, err := activateManifest(reviewEnv)
	if err != nil {
		return ports.ReviewCommandSpec{}, err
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
	if model := strings.TrimSpace(inv.Config.Model); model != "" {
		argv = append(argv, "--model", model)
	}
	if effort := strings.TrimSpace(inv.Config.Effort); effort != "" {
		argv = append(argv, "--thinking", effort)
	}
	if inv.SystemPromptFile != "" {
		argv = append(argv, "--append-system-prompt", inv.SystemPromptFile)
	}
	argv = append(argv, "--append-system-prompt", policyPath)
	agentbase.AppendModelFlag(&argv, inv.Config, "--model")
	agentbase.AppendEffortFlag(&argv, inv.Config, "--thinking")
	if inv.Prompt != "" {
		argv = append(argv, inv.Prompt)
	}
	envVars := piEnvironment(reviewEnv)
	envVars["AO_PI_REVIEW_WORKSPACE"] = inv.WorkspacePath
	envVars["AO_PI_REVIEW_PROMPT_ROOT"] = inv.TaskPromptRoot
	envVars["AO_PI_REVIEW_SESSION"] = string(inv.WorkerSessionID)
	envVars["AO_PI_REVIEW_MANIFEST_POINTER"] = manifestPointer
	envVars["AO_PI_REVIEW_SIGN_INS"] = filepath.Join(reviewEnv.ConfigRoot, ".pi", signInsFilename)
	return ports.ReviewCommandSpec{Argv: argv, Env: envVars}, nil
}

func piEnvironment(env reviewgateway.Environment) map[string]string {
	vars := env.TUIEnvironment()
	vars["PI_CODING_AGENT_DIR"] = filepath.Join(env.ConfigRoot, ".pi", "agent")
	return vars
}

func removeAbandonedProbes(ctx context.Context, dir, reviewerID string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		id, ok := strings.CutPrefix(entry.Name(), probePrefix)
		if !entry.IsDir() || !ok || id == "" || strings.Trim(id, "0123456789") != "" {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		info, err := os.Lstat(filepath.Join(path, "reviewer-runtime", reviewerID))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if info.IsDir() {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
		}
	}
	return nil
}

func (r *Reviewer) checkModel(ctx context.Context, inv ports.ReviewInvocation, live reviewgateway.Environment, binary, hostDir, model string) (plan *seedPlan, err error) {
	tmp, err := os.MkdirTemp(live.TempRoot, probePrefix)
	if err != nil {
		return nil, err
	}
	defer func() {
		if cleanupErr := os.RemoveAll(tmp); cleanupErr != nil {
			err = errors.Join(err, cleanupErr)
		}
	}()
	probe, err := reviewgateway.PrepareHostTrustedEnvironment(tmp, inv.ReviewerID)
	if err != nil {
		return nil, err
	}
	reviewer, err := snapshotReviewer(ctx, live.ConfigRoot, probe.ConfigRoot)
	if err != nil {
		return nil, err
	}
	before, err := snapshotHost(ctx, hostDir)
	if err != nil {
		return nil, err
	}
	plan, err = planHostConfig(ctx, probe.ConfigRoot, hostDir)
	if err != nil {
		return nil, err
	}
	if err := plan.apply(ctx, probe.ConfigRoot, hookutil.AtomicWriteFile); err != nil {
		return nil, errors.Errorf("seed Pi model check: %w", err)
	}
	env := agentlaunch.MergeEnv(inv.ProjectEnv, piEnvironment(probe))
	env = providerkeys.HoldBack(ctx, env, inv.DataDir, string(r.Harness()))
	agentbase.ApplyEnvOverrides(env, inv.EndpointEnv, runtime.GOOS == "windows")
	if err := r.probeModel(ctx, binary, probe.WorkingDirectory, env, model); err != nil {
		return nil, err
	}
	after, err := snapshotHost(ctx, hostDir)
	if err != nil {
		return nil, err
	}
	if !maps.Equal(before, after) {
		return nil, errors.New("Pi profile changed during model check; retry the review")
	}
	plan.reviewer = reviewer
	return plan, nil
}

func snapshotReviewer(ctx context.Context, configRoot, probeRoot string) (map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(configRoot)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	if probeRoot != "" {
		if err := os.MkdirAll(filepath.Join(probeRoot, ".pi", "agent"), 0o700); err != nil {
			return nil, err
		}
	}
	hashes := map[string]string{}
	for _, name := range []string{
		seedMarkerFilename, signInsFilename, "agent/models-store.json",
		"agent/" + authFile, "agent/" + modelsFile, "agent/" + settingsFile,
	} {
		rel := filepath.Join(".pi", name)
		data, err := root.ReadFile(rel)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		hashes[rel] = contentHash(data)
		if probeRoot != "" {
			if err := hookutil.AtomicWriteFile(filepath.Join(probeRoot, rel), data, 0o600); err != nil {
				return nil, err
			}
		}
	}
	return hashes, nil
}

func snapshotHost(ctx context.Context, hostDir string) (map[string]string, error) {
	if hostDir == "" {
		return nil, nil
	}
	hashes := map[string]string{}
	for _, name := range []string{authFile, modelsFile, settingsFile} {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		data, err := readOptional(filepath.Join(hostDir, name))
		if err != nil {
			return nil, err
		}
		hashes[name] = optionalHash(data)
	}
	return hashes, nil
}

func (r *Reviewer) probeModel(ctx context.Context, binary, dir string, env map[string]string, model string) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	// Pi resolves --models against available models and --model against the full catalog.
	cmd := aoprocess.CommandContext(ctx, binary, "--offline", "--no-approve", "--no-extensions", "--no-mcp",
		"--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
		"--models", model, "--model", model, "--list-models")
	cmd.Dir = dir
	cmd.Env = providerkeys.EnvList(agentlaunch.ProcessEnvForLaunchBinary(ctx, binary), env)
	cmd.WaitDelay = 2 * time.Second
	aoprocess.ConfigureTreeCancellation(cmd)
	out, err := r.runProbe(cmd)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return errors.Errorf("check Pi reviewer model: %w", err)
	}
	// Pi 1.11 reports unresolved selectors as diagnostics even when --list-models exits zero.
	listed := false
	for line := range strings.Lines(string(out)) {
		if strings.Contains(line, "No models match pattern") || strings.Contains(line, "No models available") ||
			strings.Contains(line, "Error: Model ") || strings.Contains(line, "Using custom model id.") {
			return errors.Errorf("Pi reviewer model %q is unavailable or ambiguous; choose a provider/model from pi --list-models", model)
		}
		if fields := strings.Fields(line); len(fields) >= 2 && fields[0] == "provider" && fields[1] == "model" {
			listed = true
		}
	}
	if !listed {
		return errors.New("could not verify the Pi reviewer model: unexpected pi --list-models output")
	}
	return nil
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
	env, err := prepareManifest(inv)
	if err != nil {
		return "", errors.Errorf("prepare Pi reviewer manifest: %w", err)
	}
	if _, err := activateManifest(env); err != nil {
		return "", err
	}
	return inv.Prompt, nil
}

func prepareManifest(inv ports.ReviewInvocation) (reviewgateway.Environment, error) {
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
	return reviewgateway.PrepareEnvironment(inv.DataDir, reviewgateway.Manifest{
		ReviewerID: inv.ReviewerID, WorkerSessionID: inv.WorkerSessionID,
		WorkspacePath: inv.WorkspacePath, TaskPromptRoot: inv.TaskPromptRoot,
		Tasks: manifestTasks,
	})
}

func activateManifest(env reviewgateway.Environment) (string, error) {
	pointerPath := filepath.Join(env.Root, manifestPointerFilename)
	if err := hookutil.AtomicWriteFile(pointerPath, []byte(env.ManifestPath+"\n"), 0o600); err != nil {
		return "", errors.Errorf("write active manifest pointer: %w", err)
	}
	return pointerPath, nil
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

// signInsFilename lists the providers signed into from the reviewer itself. The
// extension writes it, because Pi stores a refreshed inherited login and a new
// login in the same form.
const signInsFilename = "ao-sign-ins.json"

const (
	authFile     = "auth.json"
	modelsFile   = "models.json"
	settingsFile = "settings.json"
)

var defaultKeys = []string{"defaultProvider", "defaultModel"}

// seedRecord maps inherited files and providers to a content hash and inherited
// default keys to their value, so cleanup can tell inherited content from a
// local replacement. OAuth holds the providers inherited as an OAuth login.
type seedRecord struct {
	Files     map[string]string `json:"files"`
	Providers map[string]string `json:"providers"`
	OAuth     map[string]bool   `json:"oauth,omitempty"`
	Defaults  map[string]string `json:"defaults"`
}

// seedMarker is written with Pending before any copy and without it after, so
// an interrupted seed never leaves a copy without a provenance record.
type seedMarker struct {
	seedRecord
	Pending *pendingSeed `json:"pending,omitempty"`
}

type pendingSeed struct {
	Before map[string]string `json:"before"`
	Next   seedRecord        `json:"next"`
}

// settled returns the provenance of the files now in dir. A file that still has
// its hash from before an interrupted seed was never replaced.
func (m seedMarker) settled(dir string) (seedRecord, error) {
	if m.Pending == nil {
		return m.seedRecord, nil
	}
	rec := m.Pending.Next
	for name, before := range m.Pending.Before {
		cur, err := readOptional(filepath.Join(dir, name))
		if err != nil {
			return seedRecord{}, err
		}
		if optionalHash(cur) != before {
			continue
		}
		switch name {
		case authFile:
			rec.Providers, rec.OAuth = m.Providers, m.OAuth
		case modelsFile:
			rec.Files = m.Files
		case settingsFile:
			rec.Defaults = m.Defaults
		}
	}
	return rec, nil
}

func readOptional(path string) ([]byte, error) {
	data, err := os.ReadFile(path) //nolint:gosec // fixed filenames under the host or reviewer Pi dir
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return data, err
}

func optionalHash(data []byte) string {
	if data == nil {
		return ""
	}
	return contentHash(data)
}

func contentHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

type seedPlan struct {
	reviewer   map[string]string
	prev, next seedRecord
	before     map[string]string
	files      map[string][]byte
	signIns    []byte
}

// The probe and the live reviewer must use the same merge, even if the host changes after validation.
func planHostConfig(ctx context.Context, configRoot, hostDir string) (*seedPlan, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if hostDir == "" {
		return &seedPlan{}, nil
	}
	piDir := filepath.Join(configRoot, ".pi")
	dstDir := filepath.Join(piDir, "agent")
	if err := ensurePiDirs(ctx, piDir); err != nil {
		return nil, err
	}
	markerPath := filepath.Join(piDir, seedMarkerFilename)
	var marker seedMarker
	raw, err := readOptional(markerPath)
	if err != nil {
		return nil, err
	}
	if raw != nil {
		if err := json.Unmarshal(raw, &marker); err != nil {
			return nil, errors.Errorf("parse %s: %w", seedMarkerFilename, err)
		}
	}
	prev, err := marker.settled(dstDir)
	if err != nil {
		return nil, err
	}
	signIns, updatedSignIns, err := planSignIns(ctx, filepath.Join(piDir, signInsFilename), filepath.Join(dstDir, authFile))
	if err != nil {
		return nil, err
	}

	next := seedRecord{Files: map[string]string{}, Providers: map[string]string{}, OAuth: map[string]bool{}, Defaults: map[string]string{}}
	before := map[string]string{}
	planned := map[string][]byte{}
	for _, file := range []struct {
		name string
		plan func(cur []byte) ([]byte, error)
	}{
		{authFile, func([]byte) ([]byte, error) { return planAuth(ctx, hostDir, dstDir, signIns, prev, next) }},
		{modelsFile, func(cur []byte) ([]byte, error) { return planModels(ctx, hostDir, cur, prev, next) }},
		{settingsFile, func(cur []byte) ([]byte, error) { return planDefaultModel(ctx, hostDir, cur, prev, next) }},
	} {
		cur, err := readOptional(filepath.Join(dstDir, file.name))
		if err != nil {
			return nil, err
		}
		want, err := file.plan(cur)
		if err != nil {
			return nil, err
		}
		if optionalHash(want) != optionalHash(cur) {
			before[file.name] = optionalHash(cur)
			planned[file.name] = want
		}
	}

	return &seedPlan{prev: prev, next: next, before: before, files: planned, signIns: updatedSignIns}, nil
}

func (p *seedPlan) apply(ctx context.Context, configRoot string, write func(string, []byte, os.FileMode) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.reviewer != nil {
		current, err := snapshotReviewer(ctx, configRoot, "")
		if err != nil {
			return err
		}
		if !maps.Equal(p.reviewer, current) {
			return errors.New("Pi profile changed during model check; retry the review")
		}
	}
	if p.files == nil {
		return nil
	}
	piDir := filepath.Join(configRoot, ".pi")
	dstDir := filepath.Join(piDir, "agent")
	if err := ensurePiDirs(ctx, piDir); err != nil {
		return err
	}
	if p.signIns != nil {
		if err := write(filepath.Join(piDir, signInsFilename), p.signIns, 0o600); err != nil {
			return err
		}
	}
	markerPath := filepath.Join(piDir, seedMarkerFilename)
	writeMarker := func(m seedMarker) error {
		out, err := json.Marshal(m)
		if err != nil {
			return err
		}
		return write(markerPath, out, 0o600)
	}
	if len(p.files) > 0 {
		if err := writeMarker(seedMarker{seedRecord: p.prev, Pending: &pendingSeed{Before: p.before, Next: p.next}}); err != nil {
			return err
		}
	}
	for name, data := range p.files {
		dst := filepath.Join(dstDir, name)
		if data == nil {
			if err := os.Remove(dst); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			continue
		}
		if err := write(dst, data, 0o600); err != nil {
			return err
		}
	}
	return writeMarker(seedMarker{seedRecord: p.next})
}

// planSignIns returns the providers signed into from the reviewer. One that was
// signed out again is forgotten, so a later host copy counts as inherited.
func planSignIns(ctx context.Context, path, authPath string) (map[string]json.RawMessage, []byte, error) {
	signIns, err := readAuthEntries(ctx, path)
	if err != nil {
		return nil, nil, err
	}
	local, err := readAuthEntries(ctx, authPath)
	if err != nil {
		return nil, nil, err
	}
	recorded := len(signIns)
	maps.DeleteFunc(signIns, func(name string, _ json.RawMessage) bool {
		_, has := local[name]
		return !has
	})
	if len(signIns) == recorded {
		return signIns, nil, nil
	}
	out, err := json.Marshal(signIns)
	return signIns, out, err
}

// planModels returns the reviewer's models.json: the host's file, or the
// current one unless it is an inherited copy the host no longer has.
func planModels(ctx context.Context, hostDir string, cur []byte, prev, next seedRecord) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	data, err := readOptional(filepath.Join(hostDir, modelsFile))
	if err != nil {
		return nil, err
	}
	if data != nil {
		next.Files[modelsFile] = contentHash(data)
		return data, nil
	}
	if want, ok := prev.Files[modelsFile]; ok && optionalHash(cur) == want {
		return nil, nil
	}
	return cur, nil
}

func ensurePiDirs(ctx context.Context, piDir string) error {
	for _, path := range []string{piDir, filepath.Join(piDir, "agent")} {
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
	}
	return nil
}

// planDefaultModel carries only string defaultProvider/defaultModel from the
// host settings.json. Keys seeded earlier but no longer provided (including
// when the host file is missing or malformed) are removed; other reviewer
// settings are kept.
func planDefaultModel(ctx context.Context, hostDir string, cur []byte, prev, next seedRecord) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	raw, err := readOptional(filepath.Join(hostDir, settingsFile))
	if err != nil {
		return nil, err
	}
	host := map[string]any{}
	if raw != nil && json.Unmarshal(raw, &host) != nil {
		host = map[string]any{}
	}
	dst := map[string]any{}
	if cur != nil {
		_ = json.Unmarshal(cur, &dst)
	}
	if dst == nil {
		dst = map[string]any{}
	}
	changed := false
	for _, key := range defaultKeys {
		if v, ok := host[key].(string); ok && v != "" {
			if have, isStr := dst[key].(string); !isStr || have != v {
				dst[key] = v
				changed = true
			}
			next.Defaults[key] = v
		} else if want, inherited := prev.Defaults[key]; inherited {
			if have, isStr := dst[key].(string); isStr && have == want {
				delete(dst, key)
				changed = true
			}
		}
	}
	if !changed {
		return cur, nil
	}
	return json.Marshal(dst)
}

// planAuth merges the host's auth.json providers into the reviewer's own file.
// A provider signed into from the reviewer stays the reviewer's; otherwise the
// host's entry wins, and an inherited one goes when the host no longer has it.
func planAuth(ctx context.Context, hostDir, dstDir string, signIns map[string]json.RawMessage, prev, next seedRecord) ([]byte, error) {
	host, err := readAuthEntries(ctx, filepath.Join(hostDir, authFile))
	if err != nil {
		return nil, err
	}
	local, err := readAuthEntries(ctx, filepath.Join(dstDir, authFile))
	if err != nil {
		return nil, err
	}
	for name := range signIns {
		delete(host, name)
	}
	for name, want := range prev.Providers {
		_, still := host[name]
		_, own := signIns[name]
		if still || own {
			continue
		}
		// An OAuth entry Pi refreshed in the reviewer copy is still the
		// inherited login, so it goes when the host logs out.
		if cur, has := local[name]; has && (entryHash(cur) == want || prev.OAuth[name] && isOAuthEntry(cur)) {
			delete(local, name)
		}
	}
	for name, raw := range host {
		hostHash := entryHash(raw)
		next.Providers[name] = hostHash
		if isOAuthEntry(raw) {
			next.OAuth[name] = true
		}
		// Keep the reviewer's refreshed OAuth credential while the host entry is
		// unchanged: the host copy may hold a spent single-use refresh token.
		if cur, has := local[name]; has && prev.Providers[name] == hostHash && entryHash(cur) != hostHash && isOAuthEntry(cur) {
			continue
		}
		local[name] = raw
	}
	if len(local) == 0 {
		return nil, nil
	}
	return json.Marshal(local)
}

// readAuthEntries returns the provider entries of an auth.json; a missing or
// unparsable file yields none.
func readAuthEntries(ctx context.Context, path string) (map[string]json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	raw, err := readOptional(path)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return map[string]json.RawMessage{}, nil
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
