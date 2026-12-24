package cline

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Cline's hook system is git-style: each lifecycle hook is an executable script
// placed in the workspace-local `.clinerules/hooks/` directory, named exactly
// after the hook event, reading a JSON payload on stdin and writing a JSON
// result on stdout (see docs.cline.bot hooks reference).
//
// The script naming is platform-dependent. On Unix, Cline discovers and runs an
// extensionless script named after the event (`TaskStart`) via its shebang. On
// Windows, Cline only discovers `<Event>.ps1` and runs it via
// `powershell -File` (its VS Code hook discovery intentionally ignores
// extensionless files on Windows, and the SDK maps `.ps1` to PowerShell), so AO
// writes `<Event>.ps1` there. Writing the Unix form on Windows leaves the hooks
// undiscovered: no activity callbacks fire and no native session id is ever
// captured (see issue #4976).
//
// AO installs one wrapper script per managed event. Each script forwards the
// hook payload to `ao hooks cline <subcommand>` and emits the no-op
// continuation result Cline expects. Scripts carry a marker line (a comment in
// both bash and PowerShell) so install is idempotent and uninstall recognizes
// AO-owned scripts without an embedded template to diff against; user-authored
// hooks (lacking the marker) are never touched.
const (
	clineHooksDirName = ".clinerules"
	clineHooksSubDir  = "hooks"

	// clineHookArgumentsPrefix identifies the hook commands AO owns. The CLI hook
	// dispatcher routes "ao hooks cline <subcommand>" to DeriveActivityState.
	clineHookArgumentsPrefix = "hooks cline "

	// clineHookMarker tags AO-generated hook scripts so install/uninstall can
	// distinguish them from user-authored Cline hooks in the same directory.
	// It is a comment line in both bash and PowerShell.
	clineHookMarker = "# ao-managed-cline-hook"
)

// clineHookSpec describes one hook AO installs: the native Cline hook event
// (used as the script's filename) and the AO sub-command its wrapper forwards
// to (used by DeriveActivityState).
type clineHookSpec struct {
	// Event is the native Cline hook name, which is also the script filename.
	Event string
	// Subcommand is the fixed AO hook sub-command name the wrapper invokes.
	Subcommand string
}

// clineManagedHooks is the source of truth for the hooks AO installs. The
// native Cline events are mapped onto AO's fixed sub-command names so activity
// derivation stays uniform across adapters:
//   - TaskStart/Resume -> session-start       (a task begins or resumes: active)
//   - UserPromptSubmit -> user-prompt-submit  (user message submitted: active)
//   - PreToolUse       -> permission-resolved (approval answered: active work)
//   - TaskCancel       -> stop                (task cancelled/aborted: idle)
//   - TaskComplete     -> stop                (task completed normally: idle)
//
// PreToolUse maps to permission-resolved, NOT permission-request or
// pre-tool-use: since upstream cline/cline#7446 it fires AFTER the user
// approves (or with no prompt at all under auto-approve), so it proves the
// decision is closed and work resumed rather than a decision pending. Two
// properties follow:
//   - it derives active, so a tool invocation never pins the session to
//     waiting_input (the bug in #6414);
//   - permission-resolved is a turn boundary, so it also clears a
//     waiting_input the terminal detector wrote while the approval dialog was
//     on screen. A plain pre-tool-use signal would be suppressed against that
//     sticky state, leaving the session on Input needed after approval.
//
// Genuine approval dialogs carry no hook of their own and are observed via the
// terminal detector instead (see activity.go).
var clineManagedHooks = []clineHookSpec{
	{Event: "TaskStart", Subcommand: "session-start"},
	{Event: "TaskResume", Subcommand: "session-start"},
	{Event: "UserPromptSubmit", Subcommand: "user-prompt-submit"},
	{Event: "PreToolUse", Subcommand: "permission-resolved"},
	{Event: "TaskComplete", Subcommand: "stop"},
	{Event: "TaskCancel", Subcommand: "stop"},
}

// GetAgentHooks installs AO's Cline hook scripts into the worktree-local
// `.clinerules/hooks/` directory. Existing user-authored hook scripts are
// preserved, and re-running install simply rewrites AO-owned scripts in place.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("cline.GetAgentHooks: WorkspacePath is required")
	}
	executable, err := agentlaunch.Executable()
	if err != nil {
		return errors.Errorf("cline.GetAgentHooks: resolve Orchestrator executable: %w", err)
	}

	// A subagent in its parent's folder keeps the parent's scripts: HookRoute
	// recognizes a borrower.
	owner := cfg.Env[ports.EnvWorkspaceOwnerSessionID]
	if owner != "" {
		cfg.SessionID = owner
	}

	if resumed, ok := p.resumedIDs.Load(cfg.SessionID); ok {
		cfg.NativeSessionID, _ = resumed.(string)
	}

	hooksDir := clineHooksDir(cfg.WorkspacePath)
	if err := os.MkdirAll(hooksDir, 0o750); err != nil {
		return errors.Errorf("cline.GetAgentHooks: create hook dir: %w", err)
	}

	// Only scripts AO actually wrote go into the workspace .gitignore: a
	// user-authored script at one of these paths must keep counting as dirt so
	// workspace teardown preserves it.
	written := make([]string, 0, len(clineManagedHooks))
	for _, spec := range clineManagedHooks {
		scriptPath := filepath.Join(hooksDir, clineHookScriptName(spec.Event))
		// Never clobber a user-authored hook with the same event name.
		if hookutil.FileExists(scriptPath) {
			if !isManagedClineHook(scriptPath) {
				continue
			}
			if owner != "" {
				written = append(written, clineHookScriptName(spec.Event))
				continue
			}
		}
		script := renderClineHookScript(spec.Subcommand, executable, cfg)
		if err := hookutil.AtomicWriteFile(scriptPath, []byte(script), 0o700); err != nil {
			return errors.Errorf("cline.GetAgentHooks: write %s: %w", spec.Event, err)
		}
		written = append(written, clineHookScriptName(spec.Event))
	}
	// Drop pre-fix marker-owned scripts under the other platform's name (on
	// Windows, the extensionless bash form written before .ps1 discovery was
	// understood). Without this, upgrade-seeded worktrees keep the old files
	// as untracked entries once .gitignore is rewritten with only the new
	// names, leaving the worktree dirty and blocking normal teardown.
	// User-authored files at the legacy path (no marker) are never touched.
	for _, spec := range clineManagedHooks {
		legacy := clineLegacyScriptName(spec.Event)
		if legacy == clineHookScriptName(spec.Event) {
			continue
		}
		legacyPath := filepath.Join(hooksDir, legacy)
		if hookutil.FileExists(legacyPath) && isManagedClineHook(legacyPath) {
			if err := os.Remove(legacyPath); err != nil && !errors.Is(err, os.ErrNotExist) {
				return errors.Errorf("cline.GetAgentHooks: remove legacy %s: %w", spec.Event, err)
			}
		}
	}
	if err := hookutil.EnsureWorkspaceGitignore(hooksDir, written...); err != nil {
		return errors.Errorf("cline.GetAgentHooks: gitignore: %w", err)
	}
	return nil
}

// PrepareRuntimeLaunch refreshes workspace hooks after AO assigns the new
// runtime launch ID.
func (p *Plugin) PrepareRuntimeLaunch(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	return p.GetAgentHooks(ctx, cfg)
}

// SaveRuntimeLaunch reads the installed scripts before a relaunch rewrites
// them. The returned function puts them back if the relaunch fails.
func (p *Plugin) SaveRuntimeLaunch(ctx context.Context, cfg ports.WorkspaceHookConfig) (func(context.Context) error, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	hooksDir := clineHooksDir(cfg.WorkspacePath)
	saved := map[string][]byte{}
	for _, spec := range clineManagedHooks {
		path := filepath.Join(hooksDir, clineHookScriptName(spec.Event))
		data, err := os.ReadFile(path) //nolint:gosec // path built from caller-owned workspace dir
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, errors.Errorf("cline.SaveRuntimeLaunch: read %s: %w", spec.Event, err)
		}
		saved[path] = data
	}
	return func(ctx context.Context) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		p.resumedIDs.Delete(cfg.SessionID)
		var failures []error
		for _, spec := range clineManagedHooks {
			path := filepath.Join(hooksDir, clineHookScriptName(spec.Event))
			if hookutil.FileExists(path) && !isManagedClineHook(path) {
				continue
			}
			data, existed := saved[path]
			if existed && strings.Contains(string(data), clineHookMarker) {
				failures = append(failures, hookutil.AtomicWriteFile(path, data, 0o700))
			} else if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				failures = append(failures, err)
			}
		}
		return errors.Join(failures...)
	}, nil
}

// UninstallHooks removes AO's Cline hook scripts from the workspace-local
// `.clinerules/hooks/` directory, leaving user-authored hooks untouched. A
// missing directory is a no-op.
func (p *Plugin) UninstallHooks(ctx context.Context, workspacePath string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return errors.New("cline.UninstallHooks: workspacePath is required")
	}

	hooksDir := clineHooksDir(workspacePath)
	if _, err := os.Stat(hooksDir); errors.Is(err, os.ErrNotExist) {
		return nil
	}

	for _, spec := range clineManagedHooks {
		for _, name := range clineAllScriptNames(spec.Event) {
			scriptPath := filepath.Join(hooksDir, name)
			if !hookutil.FileExists(scriptPath) || !isManagedClineHook(scriptPath) {
				continue
			}
			if err := os.Remove(scriptPath); err != nil && !errors.Is(err, os.ErrNotExist) {
				return errors.Errorf("cline.UninstallHooks: remove %s: %w", spec.Event, err)
			}
		}
	}
	return nil
}

// AreHooksInstalled reports whether any AO Cline hook script is present in the
// workspace-local hooks directory. A missing directory means none.
func (p *Plugin) AreHooksInstalled(ctx context.Context, workspacePath string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return false, errors.New("cline.AreHooksInstalled: workspacePath is required")
	}

	hooksDir := clineHooksDir(workspacePath)
	if _, err := os.Stat(hooksDir); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}

	for _, spec := range clineManagedHooks {
		for _, name := range clineAllScriptNames(spec.Event) {
			scriptPath := filepath.Join(hooksDir, name)
			if hookutil.FileExists(scriptPath) && isManagedClineHook(scriptPath) {
				return true, nil
			}
		}
	}
	return false, nil
}

func clineHooksDir(workspacePath string) string {
	return filepath.Join(workspacePath, clineHooksDirName, clineHooksSubDir)
}

// clineHookScriptName returns the script filename Cline discovers for a hook
// event on the current platform: extensionless on Unix, `<Event>.ps1` on
// Windows (see the package comment for why).
func clineHookScriptName(event string) string {
	if runtime.GOOS == "windows" {
		return event + ".ps1"
	}
	return event
}

// clineLegacyScriptName returns the filename a pre-fix install wrote for the
// event on the other platform: the extensionless bash form on Windows, the
// `.ps1` form on Unix (for Windows-created workspaces moved across platforms).
func clineLegacyScriptName(event string) string {
	if runtime.GOOS == "windows" {
		return event
	}
	return event + ".ps1"
}

// clineAllScriptNames returns every filename AO may have written for the event
// (current platform first, legacy second) so install migration, uninstall, and
// installed-detection all recognize pre-fix workspaces.
func clineAllScriptNames(event string) []string {
	current := clineHookScriptName(event)
	legacy := clineLegacyScriptName(event)
	if legacy == current {
		return []string{current}
	}
	return []string{current, legacy}
}

// renderClineHookScript builds an executable wrapper that forwards the Cline
// hook payload (JSON on stdin) to the AO CLI hook dispatcher and prints the
// no-op continuation result Cline expects ({"cancel": false}). The marker line
// identifies it as AO-owned. The script dialect follows the platform: bash on
// Unix, PowerShell on Windows.
func renderClineHookScript(subcommand, executable string, cfg ports.WorkspaceHookConfig) string {
	if runtime.GOOS == "windows" {
		return renderPowerShellClineHookScript(subcommand, executable, cfg)
	}
	return renderBashClineHookScript(subcommand, executable, cfg)
}

// The scripts only add the folder owner's route: HookRoute decides whether it
// applies. Never pin provider credentials or project env.
func clineHookEnvironment(cfg ports.WorkspaceHookConfig) map[string]string {
	return map[string]string{
		envHookOwnerSession:  cfg.SessionID,
		envHookOwnerLaunch:   cfg.Env["AO_RUNTIME_LAUNCH_ID"],
		envHookOwnerDataDir:  cfg.DataDir,
		envHookOwnerRunFile:  cfg.Env["AO_RUN_FILE"],
		envHookOwnerNativeID: cfg.NativeSessionID,
	}
}

func renderBashClineHookScript(subcommand, executable string, cfg ports.WorkspaceHookConfig) string {
	var b strings.Builder
	b.WriteString("#!/usr/bin/env bash\n")
	b.WriteString(clineHookMarker + "\n")
	env := clineHookEnvironment(cfg)
	for _, key := range slices.Sorted(maps.Keys(env)) {
		b.WriteString(key + "=" + quoteBash(env[key]) + " ")
	}
	// Forward stdin to the AO dispatcher; ignore its exit code so a missing/old
	// `ao` binary can never block Cline's own execution.
	b.WriteString(quoteBash(executable) + " " + clineHookArgumentsPrefix + subcommand + " || true\n")
	// Cline requires a JSON result on stdout; never block the agent.
	b.WriteString(`echo '{"cancel": false}'` + "\n")
	return b.String()
}

func quoteBash(value string) string { return "'" + strings.ReplaceAll(value, "'", `'"'"'`) + "'" }

func renderPowerShellClineHookScript(subcommand, executable string, cfg ports.WorkspaceHookConfig) string {
	var b strings.Builder
	// Windows PowerShell otherwise decodes UTF-8 paths using the ANSI codepage.
	b.WriteString("\ufeff" + clineHookMarker + "\n")
	// Forward raw process-stdin bytes to the AO dispatcher; swallow any error
	// so a missing/old `ao` binary can never block Cline's own execution.
	// Cline spawns `powershell -File <script>` and writes the JSON payload to
	// the child process stdin. Piping a decoded string (`$input`, or
	// `[Console]::In.ReadToEnd()` piped to a native exe) re-encodes it via the
	// pipeline (UTF-16 with BOM trailer/CRLF), which breaks the JSON the `ao`
	// hook dispatcher parses for the native session id. Copying the raw byte
	// stream preserves it exactly.
	b.WriteString("try {\n")
	b.WriteString("  $psi = New-Object System.Diagnostics.ProcessStartInfo\n")
	b.WriteString("  $psi.FileName = " + quotePowerShell(executable) + "\n")
	b.WriteString("  $psi.Arguments = '" + clineHookArgumentsPrefix + subcommand + "'\n")
	b.WriteString("  $psi.UseShellExecute = $false\n")
	b.WriteString("  $psi.CreateNoWindow = $true\n")
	b.WriteString("  $psi.RedirectStandardInput = $true\n")
	env := clineHookEnvironment(cfg)
	for _, key := range slices.Sorted(maps.Keys(env)) {
		b.WriteString("  $psi.EnvironmentVariables['" + key + "'] = " + quotePowerShell(env[key]) + "\n")
	}
	b.WriteString("  $p = [System.Diagnostics.Process]::Start($psi)\n")
	b.WriteString("  if ([Console]::IsInputRedirected) { [Console]::OpenStandardInput().CopyTo($p.StandardInput.BaseStream) }\n")
	b.WriteString("  $p.StandardInput.Close()\n")
	b.WriteString("  $p.WaitForExit()\n")
	b.WriteString("} catch {}\n")
	// Cline requires a JSON result on stdout; never block the agent.
	b.WriteString(`Write-Output '{"cancel": false}'` + "\n")
	return b.String()
}

// PowerShell also ends a single-quoted string at typographic single quotes.
var powerShellQuotes = strings.NewReplacer("'", "''", "\u2018", "\u2018\u2018", "\u2019", "\u2019\u2019", "\u201a", "\u201a\u201a", "\u201b", "\u201b\u201b")

func quotePowerShell(value string) string { return "'" + powerShellQuotes.Replace(value) + "'" }

func isManagedClineHook(scriptPath string) bool {
	data, err := os.ReadFile(scriptPath) //nolint:gosec // path built from caller-owned workspace dir
	if err != nil {
		return false
	}
	return strings.Contains(string(data), clineHookMarker)
}
