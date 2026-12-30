// Package deepseek implements the DeepSeek Harness (dsh) agent adapter: running
// one-shot terminal tasks and rebuilding the argv that continues a persisted
// Harness session.
//
// DeepSeek Harness (binary "dsh", installed with `npm install -g @deepseek-ai/dsh`)
// is a profile launcher rather than a single application: `dsh --profile <name>`
// boots an ordered stack of plugin bundles, and the profile decides what actually
// runs. Two shipped profiles matter to AO:
//
//   - "headless" — one-shot task mode. `dsh --profile headless "<task>"` answers
//     one task, prints the answer, and exits. This is the terminal launch AO
//     drives, in the same shape as other one-shot harnesses.
//   - "acp" — an automation-only Agent Client Protocol stdio server. AO's Chat
//     driver binds to it (see internal/adapters/chatdriver/deepseekacp), which is
//     where per-session model and reasoning-effort selection live.
//
// Launch shape:
//
//	dsh --profile headless <task>
//
// The task is a positional argument; DeepSeek Harness joins multiple words with
// spaces. It falls back to reading the task from stdin both when no task is
// given and when the task is exactly "-", and AO never writes to that stdin, so
// a headless launch requires a task and rejects that literal instead of leaving
// the session blocked until the supervisor kills it.
//
// --session-id adopts an already persisted Harness session and is rejected for
// an id Harness has not seen, so it belongs to the restore path only. A fresh
// launch omits it and lets Harness mint its own id; AO's own SessionID is never
// passed, because it is the AO-internal id, not a Harness-native one.
//
// Model selection: the headless profile exposes no model or reasoning-effort
// flag — its model route comes from the profile's own configuration. Both are
// therefore Chat-only surfaces, advertised by the ACP session as the "model" and
// "reasoning_effort" config options, and the model field AO reports is the value
// that Chat path delivers back to the session. A terminal launch uses the
// profile's route, which the field description states rather than implying the
// override applies everywhere.
//
// Hooks/activity: DeepSeek Harness has no workspace hook file for AO to merge
// into, so GetAgentHooks is a no-op and no activity deriver is registered for
// this harness. Session activity is reported by the ACP Chat stream instead.
package deepseekharness

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/browsertool"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const adapterID = "deepseek-harness"

// headlessProfile is the shipped DeepSeek Harness profile that answers a single
// task and exits.
const headlessProfile = "headless"

// stdioTaskLiteral is the task text DeepSeek Harness treats as "read the task
// from stdin" rather than as a prompt.
const stdioTaskLiteral = "-"

// Plugin is the DeepSeek Harness agent adapter. It is safe for concurrent use;
// the binary path is resolved once and cached under binaryMu.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
	importVersion  func(context.Context) (string, error)
}

// New returns a ready-to-register DeepSeek Harness adapter.
func New() *Plugin {
	return &Plugin{}
}

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:          adapterID,
		Name:        "DeepSeek",
		Description: "Run DeepSeek Harness (dsh) worker sessions.",
		Version:     "0.0.1",
		Capabilities: []adapters.Capability{
			adapters.CapabilityAgent,
		},
	}
}

// GetConfigSpec reports the DeepSeek Harness model override. The value is the
// opaque choice the session advertises — Harness encodes each one as a JSON
// array string such as ["deepseek-official","deepseek-v4-flash"] — and AO passes
// it back unchanged when it opens a Chat session. A terminal (headless) launch
// has no model flag, so it uses the model route configured in the Harness
// profile instead; the description says so rather than implying otherwise.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx,
		"Model override for DeepSeek Harness Chat sessions, using the value the session advertises (for example [\"deepseek-official\",\"deepseek-v4-flash\"]). Terminal launches use the model route configured in the Harness profile.")
}

// GetLaunchCommand builds the argv to run one headless task:
//
//	dsh --profile headless <task>
//
// No --session-id is passed: DeepSeek Harness reads that flag as "adopt this
// already persisted session" and rejects an id it has not seen, and cfg.SessionID
// is the AO-internal id rather than a Harness-native one. A fresh launch
// therefore lets Harness mint its own id, which GetRestoreCommand resumes by
// once AO has captured it.
//
// AO standing instructions have no native DeepSeek Harness surface (no
// system-prompt flag and no workspace hook file), so they are prepended to the
// headless task with a delimiter rather than passed as a separate argument.
// The headless profile takes a single positional task, which is the only
// channel that reaches the model on this path.
// The resolved binary may be the npm `.cmd` batch shim on Windows, which
// cmd.exe caps near 8,191 characters — shorter than a task that carries the
// standing instructions. resolveWindowsShimArgv rewrites that argv to start the
// shim's Node target directly so the longer CreateProcess limit applies.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) (cmd []string, err error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	binary, err := p.deepseekBinary(ctx)
	if err != nil {
		return nil, err
	}
	standing, err := standingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile)
	if err != nil {
		return nil, err
	}
	task, err := headlessTask(cfg.Prompt, standing)
	if err != nil {
		return nil, err
	}
	args, err := ProfileArgs(headlessProfile, cfg.DataDir, cfg.SessionID, cfg.BrowserRunCommand)
	if err != nil {
		return nil, err
	}
	cmd = append([]string{binary}, args...)
	return resolveWindowsShimArgv(append(cmd, task), exec.LookPath), nil
}

// GetRestoreCommand rebuilds the argv that continues a persisted DeepSeek
// Harness session when its id is known:
//
//	dsh --profile headless --session-id <id> <task>
//
// A terminal launch only has that id when AO captured one into session metadata,
// which needs a hook surface DeepSeek Harness does not expose; in practice the id
// is empty and ok is false, letting callers fall back to a fresh launch. Chat
// sessions resume through the ACP driver instead.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	agentSessionID := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if agentSessionID == "" {
		if cfg.Session.Metadata[ports.MetadataKeyImportSourceNativeID] != "" {
			return nil, false, ports.ErrNativeHistoryUnavailable
		}
		return nil, false, nil
	}
	if cfg.Session.Metadata[ports.MetadataKeyImportSourceNativeID] != "" {
		if _, err := validatePrivateImport(ctx, cfg.Session.Metadata[ports.MetadataKeyImportConfigDir], agentSessionID, cfg.Session.WorkspacePath); err != nil {
			return nil, false, err
		}
	}

	binary, err := p.deepseekBinary(ctx)
	if err != nil {
		return nil, false, err
	}
	standing, err := standingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile)
	if err != nil {
		return nil, false, err
	}
	task, err := headlessTask(cfg.Prompt, standing)
	if err != nil {
		return nil, false, err
	}
	args, err := ProfileArgs(headlessProfile, cfg.DataDir, cfg.Session.ID, cfg.BrowserRunCommand)
	if err != nil {
		return nil, false, err
	}
	cmd = append([]string{binary}, args...)
	return resolveWindowsShimArgv(append(cmd, "--session-id", agentSessionID, task), exec.LookPath), true, nil
}

// ProfileArgs adds only the script server. DSH's ACP mapping does not
// expose the MCP client's toolCallTimeoutMs, which defaults to 60 seconds.
// Its native --patch layer accepts JSON as YAML and inherits the environment.
func ProfileArgs(profile, dataDir, sessionID, exe string) ([]string, error) {
	args := []string{"--profile", profile}
	if exe == "" {
		return args, nil
	}
	dir := browsertool.SessionDir(dataDir, sessionID)
	if dir == "" {
		return nil, errors.New("deepseek: missing browser profile directory")
	}
	server := browsertool.Server(exe)
	entry := map[string]any{
		"id": "ao-browser", "name": "@deepseek-ai/dsh-mcp-client",
		"config": map[string]any{
			"serverName": "ao-browser", "transport": "stdio", "command": server.Command,
			"args": server.Args, "toolCallTimeoutMs": 630_000,
		},
	}
	patch, err := json.Marshal([]map[string]any{{"insert": []any{entry}}})
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, errors.Errorf("deepseek: create browser profile directory: %w", err)
	}
	path := filepath.Join(dir, "browser.yaml")
	if err := hookutil.AtomicWriteFile(path, patch, 0o600); err != nil {
		return nil, errors.Errorf("deepseek: write browser profile: %w", err)
	}
	return append(args, "--patch", path), nil
}

// SessionInfo surfaces the standard hook-derived session metadata. DeepSeek
// Harness reports its session id through ACP rather than a workspace callback, so
// terminal sessions normally carry nothing here.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// standingInstructions resolves AO's standing instructions: inline wins, else
// the file is read. Empty means no standing context to attach.
func standingInstructions(inline, file string) (string, error) {
	if strings.TrimSpace(inline) != "" {
		return strings.TrimSpace(inline), nil
	}
	if strings.TrimSpace(file) == "" {
		return "", nil
	}
	data, err := os.ReadFile(file) //nolint:gosec // path is AO-owned launch config
	if err != nil {
		return "", errors.Errorf("%s: read system prompt file: %w", adapterID, err)
	}
	return strings.TrimSpace(string(data)), nil
}

// headlessTask validates the positional task argument and prepends standing
// instructions when present. DeepSeek Harness reads
// the task from stdin both when the argument is absent and when it is exactly
// "-", and a terminal launch never writes to that stdin, so both cases are
// rejected with an actionable error instead of blocking until the supervisor
// kills the session. AO's --prompt is optional, which makes the empty case the
// reachable one.
func headlessTask(prompt, standing string) (string, error) {
	switch strings.TrimSpace(prompt) {
	case "":
		return "", errors.Errorf("%s: a terminal session needs a task; DeepSeek Harness reads stdin when the %s profile is launched without one", adapterID, headlessProfile)
	case stdioTaskLiteral:
		return "", errors.Errorf("%s: refusing to pass %q as a task; DeepSeek Harness would read stdin instead of running it", adapterID, stdioTaskLiteral)
	}
	if strings.TrimSpace(standing) == "" {
		return prompt, nil
	}
	return "Standing instructions from Agent Orchestrator. Follow them for this whole session:\n<ao_standing_instructions>\n" +
		strings.TrimSpace(standing) + "\n</ao_standing_instructions>\n\nTask:\n" + prompt, nil
}

var deepseekBinarySpec = binaryutil.BinarySpec{
	Label:         "dsh",
	Names:         []string{"dsh"},
	WinNames:      []string{"dsh.cmd", "dsh.exe", "dsh"},
	UnixPaths:     []string{"/usr/local/bin/dsh", "/opt/homebrew/bin/dsh"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("dsh"),
	NodeManaged:   true,
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "dsh.cmd"}},
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "dsh.exe"}},
	},
}

// ResolveDeepSeekBinary finds the `dsh` binary, searching PATH then common
// install locations. It returns a wrapped ports.ErrAgentBinaryNotFound when
// DeepSeek Harness is absent.
func ResolveDeepSeekBinary(ctx context.Context) (string, error) {
	return binaryutil.ResolveBinary(ctx, deepseekBinarySpec)
}

func (p *Plugin) deepseekBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()

	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}

	binary, err := ResolveDeepSeekBinary(ctx)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

// InvalidateBinaryResolution forgets the cached executable path, so the next
// launch resolves it again: after AO installs a managed copy, for example.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}
