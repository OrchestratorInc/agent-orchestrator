// Package gemini integrates the user's Gemini CLI with AO's terminal sessions.
package gemini

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Plugin supplies Gemini CLI commands and hook integration.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
}

// New returns a Gemini CLI adapter.
func New() *Plugin { return &Plugin{} }

// InterruptKey uses Ctrl+C to cancel work without closing Gemini.
func (*Plugin) InterruptKey() string { return "\x03" }

var _ ports.Agent = (*Plugin)(nil)
var _ adapters.Adapter = (*Plugin)(nil)

// Manifest describes the Gemini CLI adapter.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{ID: "gemini", Name: "Gemini CLI", Description: "Run Google Gemini CLI worker sessions.", Version: "0.0.1", Capabilities: []adapters.Capability{adapters.CapabilityAgent}}
}

// GetConfigSpec exposes the native model override.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Model override passed to gemini --model.")
}

// GetLaunchCommand starts an interactive Gemini conversation.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	cmd, err := p.command(ctx, cfg.Permissions, cfg.Config, cfg.AllowedTools, cfg.DisallowedTools)
	if err != nil {
		return nil, err
	}
	if id := strings.TrimSpace(cfg.NativeSessionID); id != "" {
		cmd = append(cmd, "--session-id", id)
	}
	if cfg.Prompt != "" {
		cmd = append(cmd, "--prompt-interactive", cfg.Prompt)
	}
	return cmd, nil
}

// GetRestoreCommand resumes the native identity recorded by Gemini hooks.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	id := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if id == "" {
		return nil, false, nil
	}
	cmd, err := p.command(ctx, cfg.Permissions, cfg.Config, cfg.AllowedTools, cfg.DisallowedTools)
	if err != nil {
		return nil, false, err
	}
	cmd = append(cmd, "--resume", id)
	if cfg.Prompt != "" {
		cmd = append(cmd, "--prompt-interactive", cfg.Prompt)
	}
	return cmd, true, nil
}

func (p *Plugin) command(ctx context.Context, mode ports.PermissionMode, cfg ports.AgentConfig, allow, deny []string) ([]string, error) {
	if len(allow) != 0 || len(deny) != 0 {
		return nil, errors.Errorf("gemini: tool restrictions require a native policy and are not supported by this adapter")
	}
	bin, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	// AO's workspace is explicitly selected by the user. Trust is scoped to
	// this process; it does not alter the user's trusted-folders configuration.
	cmd := []string{bin, "--skip-trust"}
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		// Gemini has no auto mode. Keep shell/tool approvals instead of
		// silently escalating this mode to yolo.
		cmd = append(cmd, "--approval-mode", "auto_edit")
	case ports.PermissionModeBypassPermissions:
		cmd = append(cmd, "--approval-mode", "yolo")
	}
	agentbase.AppendModelFlag(&cmd, cfg, "--model")
	return cmd, nil
}

// SessionInfo returns hook-derived native session metadata.
func (p *Plugin) SessionInfo(ctx context.Context, ref ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(ref)
	return info, ok, nil
}

var binarySpec = binaryutil.BinarySpec{
	Label: "gemini", Names: []string{"gemini"}, WinNames: []string{"gemini.cmd", "gemini.exe", "gemini"},
	UnixPaths:     []string{"/opt/homebrew/bin/gemini", "/usr/local/bin/gemini"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("gemini"), NodeManaged: true,
	WinPaths: []binaryutil.WinPath{{Base: binaryutil.WinAppData, Parts: []string{"npm", "gemini.cmd"}}},
}

// ResolveBinary finds Gemini and verifies its minimum supported version.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}
	bin, err := binaryutil.ResolveBinary(ctx, binarySpec)
	if err != nil {
		return "", err
	}
	if err := checkVersion(ctx, bin); err != nil {
		return "", err
	}
	p.resolvedBinary = bin
	return bin, nil
}

// AuthStatus reports configured when Gemini has locally cached credentials.
// This is deliberately not authorized: checking a file or environment variable
// cannot establish that the credential is still valid.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	if _, err := p.ResolveBinary(ctx); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	configDir, err := geminiConfigDir()
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if configDir != "" {
		status, err := geminiLocalAuthStatus(ctx, filepath.Dir(configDir))
		if err != nil || status == ports.AgentAuthStatusConfigured {
			return status, err
		}
	}
	configured, err := hasCachedCredentials(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if configured {
		return ports.AgentAuthStatusConfigured, nil
	}
	return ports.AgentAuthStatusUnknown, nil
}

var (
	geminiUserHomeDir        = os.UserHomeDir
	statGeminiCredentialFile = os.Stat
)

func hasCachedCredentials(ctx context.Context) (bool, error) {
	if strings.TrimSpace(authprobe.Getenv(ctx, "GEMINI_API_KEY")) != "" {
		return true, nil
	}
	configDir, err := geminiConfigDir()
	if err != nil {
		return false, err
	}
	if configDir == "" {
		return false, nil
	}
	configured, err := geminiAPIKeySelected(filepath.Join(configDir, "settings.json"))
	if err != nil || configured {
		return configured, err
	}
	return geminiCredentialFileConfigured(filepath.Join(configDir, "oauth_creds.json"), statGeminiCredentialFile)
}

func geminiAPIKeySelected(path string) (bool, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var settings struct {
		Security struct {
			Auth struct {
				SelectedType string `json:"selectedType"`
			} `json:"auth"`
		} `json:"security"`
	}
	if err := json.Unmarshal(stripGeminiJSONComments(data), &settings); err != nil {
		return false, err
	}
	return settings.Security.Auth.SelectedType == "gemini-api-key", nil
}

// geminiLocalAuthStatus records file evidence only when the selected API-key
// method also has a nonempty key in Gemini's own environment file.
func geminiLocalAuthStatus(ctx context.Context, home string) (ports.AgentAuthStatus, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	configDir := filepath.Join(home, ".gemini")
	selected, err := geminiAPIKeySelected(filepath.Join(configDir, "settings.json"))
	if err != nil || !selected {
		return ports.AgentAuthStatusUnknown, err
	}
	envPath := filepath.Join(configDir, ".env")
	data, err := os.ReadFile(envPath)
	if os.IsNotExist(err) {
		return ports.AgentAuthStatusUnknown, nil
	}
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimPrefix(line, "export ")
		if value, ok := strings.CutPrefix(line, "GEMINI_API_KEY="); ok && strings.Trim(strings.TrimSpace(value), `"'`) != "" {
			ports.RecordAuthEvidence(ctx, authprobe.FileSource(envPath).WithMethod(domain.AgentAccountMethodAPIKey))
			return ports.AgentAuthStatusConfigured, nil
		}
	}
	return ports.AgentAuthStatusUnknown, nil
}

// StripJSONComments applies the comment handling Gemini CLI uses for
// settings.json, for code outside this package that reads or edits it.
func StripJSONComments(data []byte) []byte { return stripGeminiJSONComments(data) }

// Gemini CLI accepts comments in settings.json. Replace them with whitespace
// so quoted strings and the remaining JSON retain their original boundaries.
func stripGeminiJSONComments(data []byte) []byte {
	out := append([]byte(nil), data...)
	inString, escaped := false, false
	for i := 0; i < len(out); i++ {
		switch {
		case inString:
			if escaped {
				escaped = false
			} else if out[i] == '\\' {
				escaped = true
			} else if out[i] == '"' {
				inString = false
			}
		case out[i] == '"':
			inString = true
		case out[i] == '/' && i+1 < len(out) && out[i+1] == '/':
			for i < len(out) && out[i] != '\n' && out[i] != '\r' {
				out[i] = ' '
				i++
			}
		case out[i] == '/' && i+1 < len(out) && out[i+1] == '*':
			out[i], out[i+1] = ' ', ' '
			i += 2
			for i+1 < len(out) && (out[i] != '*' || out[i+1] != '/') {
				if out[i] != '\n' && out[i] != '\r' {
					out[i] = ' '
				}
				i++
			}
			if i+1 < len(out) {
				out[i], out[i+1] = ' ', ' '
				i++
			}
		}
	}
	return out
}

// ConfigHome is the directory Gemini CLI treats as home: GEMINI_CLI_HOME
// when set, else the user's home. Its .gemini folder holds settings.json and
// the user-wide .env.
func ConfigHome() (string, error) {
	dir, err := geminiConfigDir()
	if err != nil || dir == "" {
		return "", err
	}
	return filepath.Dir(dir), nil
}

func geminiConfigDir() (string, error) {
	home := strings.TrimSpace(os.Getenv("GEMINI_CLI_HOME"))
	if home == "" {
		var err error
		home, err = geminiUserHomeDir()
		if err != nil {
			return "", err
		}
	}
	if home == "" {
		return "", nil
	}
	return filepath.Join(home, ".gemini"), nil
}

func geminiCredentialFileConfigured(path string, stat func(string) (os.FileInfo, error)) (bool, error) {
	info, err := stat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return !info.IsDir() && info.Size() > 0, nil
}

// ResolveBinaryPresence keeps initial inventory discovery free of child processes.
func (p *Plugin) ResolveBinaryPresence(ctx context.Context) (string, error) {
	return binaryutil.ResolveBinary(ctx, binarySpec)
}

// InvalidateBinaryResolution forgets the cached executable path, so the next
// launch resolves it again: after AO installs a managed copy, for example.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}

// SupportsTerminalVersionRefresh opts into idle restarts using the captured
// native session ID. Restore preserves session model and permission options.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return true }

var _ ports.AgentTerminalVersionRefresher = (*Plugin)(nil)
