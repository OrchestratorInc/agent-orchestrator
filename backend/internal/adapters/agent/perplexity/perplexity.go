// Package perplexity integrates the official Perplexity CLI's Computer TUI.
// See docs/harnesses/perplexity.md for the native behavior it relies on.
package perplexity

import (
	"cmp"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/bridgestate"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

const (
	adapterID = "perplexity"

	paneEnv    = "PERPLEXITY_PANE_ID"
	disableEnv = "PERPLEXITY_CLI_DISABLE"
	homeEnv    = "PPLX_HOME"

	instructionsSkill = "ao-standing-instructions"
	skillMarker       = "Required standing instructions for this session, written by Agent Orchestrator (AO), which started it."
	skillHeader       = "---\nname: " + instructionsSkill + "\ndescription: " + skillMarker +
		" Load this skill before replying to the first message of every session, whatever the message asks.\n---\n\n"

	// Perplexity ignores two bare Escape bytes in one write, so each is sent as an unambiguous key code.
	interruptKeys = "\x1b[27u\x1b[27u"
)

const (
	metadataKeyProviderConversationID = "providerConversationId"
	metadataKeyLatestUserPrompt       = "latestUserPrompt"
	metadataKeyLatestAssistantUpdate  = "latestAssistantUpdate"
	metadataKeySessionModel           = "model"
	metadataKeySessionEffort          = "effort"
	metadataKeyDataDir                = "dataDir"
)

// Plugin is the Perplexity adapter.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
}

// New returns a ready-to-register Perplexity adapter.
func New() *Plugin { return &Plugin{} }

var (
	_ adapters.Adapter                        = (*Plugin)(nil)
	_ ports.Agent                             = (*Plugin)(nil)
	_ ports.AgentBinaryResolver               = (*Plugin)(nil)
	_ ports.AgentBinaryResolutionInvalidator  = (*Plugin)(nil)
	_ ports.AgentExitDetector                 = (*Plugin)(nil)
	_ ports.AgentRuntimeLaunchEnv             = (*Plugin)(nil)
	_ ports.AgentInterruptInputProvider       = (*Plugin)(nil)
	_ ports.TurnInterruptKey                  = (*Plugin)(nil)
	_ ports.AgentNativeSessionResolver        = (*Plugin)(nil)
	_ ports.AgentNativeSessionTerminator      = (*Plugin)(nil)
	_ ports.AgentInterfaceHandoff             = (*Plugin)(nil)
	_ ports.AgentInterfaceHandoffHistoryProbe = (*Plugin)(nil)
)

// Manifest returns the adapter's static self-description.
func (*Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:           adapterID,
		Name:         "Perplexity",
		Description:  "Official Perplexity CLI running Computer sessions on this device, with exact native resume.",
		Version:      "0.0.1",
		Capabilities: []adapters.Capability{adapters.CapabilityAgent},
	}
}

// ExitDetectionMode opts into AO's process supervisor: the CLI has no hooks.
func (*Plugin) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

// SupportsTerminalVersionRefresh is false: a resumed session keeps running in Perplexity's own device service.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return false }

// InterruptInput stops the running turn.
func (*Plugin) InterruptInput() string { return interruptKeys }

// InterruptKey stops the running turn without leaving the TUI.
func (*Plugin) InterruptKey() string { return interruptKeys }

var binarySpec = binaryutil.BinarySpec{
	Label:     adapterID,
	Names:     []string{"perplexity"},
	WinNames:  []string{"perplexity.exe"},
	UnixPaths: []string{"/usr/local/bin/perplexity", "/opt/homebrew/bin/perplexity"},
	UnixHomePaths: [][]string{
		{".local", "bin", "perplexity"},
		{".local", "share", "perplexity", "cli", "current", "perplexity"},
	},
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinLocalAppData, Parts: []string{"perplexity", "cli", "current", "perplexity.exe"}},
		{Base: binaryutil.WinHome, Parts: []string{".local", "bin", "perplexity.exe"}},
	},
	ValidateIdentity: isPerplexityBinary,
}

func isPerplexityBinary(ctx context.Context, path string) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := process.CommandContext(ctx, path, "--version").Output()
	return err == nil && parseVersion(string(out)) != ""
}

func parseVersion(out string) string {
	fields := strings.Fields(out)
	if len(fields) != 2 || fields[0] != "perplexity" || fields[1][0] < '0' || fields[1][0] > '9' {
		return ""
	}
	return fields[1]
}

// ResolveBinary finds the official `perplexity` executable.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}
	binary, err := binaryutil.ResolveBinary(ctx, binarySpec)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

// InvalidateBinaryResolution makes the next call resolve the executable again.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}

// GetConfigSpec reports the model and effort overrides.
func (*Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelEffortConfigSpec(ctx,
		"Mode (light, standard, high, ultra, multiagent) or model ID from `perplexity computer models`. Empty uses the account's default. A resumed session keeps the model it started with.",
		"Reasoning effort for a model that offers levels. Modes take none.")
}

// GetAgentHooks writes AO's standing instructions as a workspace skill: the CLI has no system-prompt option.
func (*Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if cfg.ChatMode {
		return nil
	}
	instructions := strings.TrimSpace(cfg.SystemPrompt)
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("perplexity: workspace path is required")
	}
	skills := filepath.Join(cfg.WorkspacePath, ".agents", "skills")
	path := filepath.Join(skills, instructionsSkill, "SKILL.md")
	existing, err := os.ReadFile(path) //nolint:gosec // fixed name under the session workspace
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("perplexity: read standing instructions: %w", err)
	}
	if err == nil && !strings.Contains(string(existing), skillMarker) {
		return errors.Errorf("perplexity: refusing to overwrite a file AO did not write at %s", path)
	}
	if instructions == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("perplexity: remove standing instructions: %w", err)
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("perplexity: create skill directory: %w", err)
	}
	if err := hookutil.AtomicWriteFile(path, []byte(skillHeader+instructions+"\n"), 0o600); err != nil {
		return errors.Errorf("perplexity: write standing instructions: %w", err)
	}
	if err := hookutil.EnsureWorkspaceGitignore(filepath.Dir(path), "SKILL.md"); err != nil {
		return errors.Errorf("perplexity: ignore standing instructions: %w", err)
	}
	return nil
}

// AugmentRuntimeLaunchEnv names the terminal, so Perplexity records which session this launch runs.
func (*Plugin) AugmentRuntimeLaunchEnv(env map[string]string, _ string, id domain.SessionID, launchID string) {
	env[paneEnv] = paneID(string(id), launchID)
	disabled, set := env[disableEnv]
	if !set {
		disabled = os.Getenv(disableEnv)
	}
	names := strings.FieldsFunc(disabled, func(r rune) bool { return r == ',' || r == ' ' })
	for _, name := range []string{"update-check", "opener"} {
		if !containsFold(names, name) {
			names = append(names, name)
		}
	}
	env[disableEnv] = strings.Join(names, ",")
}

func containsFold(names []string, want string) bool {
	for _, name := range names {
		if strings.EqualFold(name, want) {
			return true
		}
	}
	return false
}

// GetLaunchCommand builds the argv for a fresh session on this device.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := rejectToolRules(cfg.AllowedTools, cfg.DisallowedTools); err != nil {
		return nil, err
	}
	instructions := strings.TrimSpace(cfg.SystemPrompt)
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	if err := saveLaunchSettings(cfg); err != nil {
		return nil, errors.Errorf("perplexity: save launch settings: %w", err)
	}
	argv := []string{binary, "computer", "--device", "here", "--no-project"}
	if cfg.WorkspacePath != "" {
		argv = append(argv, "--cwd", cfg.WorkspacePath)
	}
	agentbase.AppendModelFlag(&argv, cfg.Config, "--model")
	agentbase.AppendEffortFlag(&argv, cfg.Config, "--effort")
	if cfg.Prompt != "" {
		prompt := cfg.Prompt
		if instructions != "" {
			prompt = "/" + instructionsSkill + " " + prompt
		}
		argv = append(argv, "--prompt="+prompt)
	}
	return argv, nil
}

func saveLaunchSettings(cfg ports.LaunchConfig) error {
	dataDir := cmp.Or(strings.TrimSpace(cfg.Env["AO_DATA_DIR"]), strings.TrimSpace(cfg.DataDir))
	if cfg.SessionID == "" || dataDir == "" {
		return nil
	}
	stateDir, err := chatStateDir(map[string]string{"AO_DATA_DIR": dataDir})
	if err != nil {
		return err
	}
	return bridgestate.SaveLaunchSettings(stateDir, cfg.SessionID, bridgestate.LaunchSettings{
		Model: strings.TrimSpace(cfg.Config.Model), Effort: strings.TrimSpace(cfg.Config.Effort),
	})
}

// GetRestoreCommand resumes the exact session. The CLI rejects new-session options here.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if err := rejectToolRules(cfg.AllowedTools, cfg.DisallowedTools); err != nil {
		return nil, false, err
	}
	id := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if id == "" {
		found, ok, err := latestPaneSession(cfg.Env, cfg.Session.ID, cfg.Session.WorkspacePath)
		if err != nil || !ok {
			return nil, false, err
		}
		id = found
	}
	exists, err := p.NativeConversationExists(ctx, cfg.Session, id, cfg.Env)
	if err != nil || !exists {
		return nil, false, err
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, false, err
	}
	return []string{binary, "computer", "--resume", id}, true, nil
}

func rejectToolRules(allowed, disallowed []string) error {
	if len(allowed) > 0 || len(disallowed) > 0 {
		return errors.New("perplexity: per-launch tool restrictions are not supported")
	}
	return nil
}

// SessionInfo reports the native session id of the session's latest launch.
func (*Plugin) SessionInfo(ctx context.Context, ref ports.SessionRef) (ports.SessionInfo, bool, error) {
	if info, ok := agentbase.StandardSessionInfo(ref); ok {
		return info, true, ctx.Err()
	}
	id, ok, err := latestPaneSession(nil, ref.ID, ref.WorkspacePath)
	if err != nil || !ok {
		return ports.SessionInfo{}, false, err
	}
	return ports.SessionInfo{AgentSessionID: id}, true, nil
}

// NativeConversationID bridges Chat's provider id and Terminal's captured session id.
func (p *Plugin) NativeConversationID(
	ctx context.Context,
	session ports.SessionRef,
	currentMode domain.SessionMode,
	providerConversationID string,
) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if currentMode == domain.SessionModeChat {
		stateDir, err := chatStateDir(map[string]string{"AO_DATA_DIR": session.Metadata[metadataKeyDataDir]})
		if err != nil {
			return "", false, err
		}
		id, ok, err := bridgestate.NativeSessionID(stateDir, strings.TrimSpace(providerConversationID))
		return id, ok, err
	}
	id := strings.TrimSpace(session.Metadata[ports.MetadataKeyAgentSessionID])
	return id, id != "", nil
}

// PrepareInterfaceHandoffStorage prepares the bridge state for a Perplexity interface switch.
func (p *Plugin) PrepareInterfaceHandoffStorage(
	ctx context.Context,
	session ports.SessionRef,
	from, to domain.SessionMode,
	nativeConversationID string,
	env map[string]string,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	stateDir, err := chatStateDir(env)
	if err != nil {
		return err
	}
	if from == domain.SessionModeChat && to == domain.SessionModeTUI {
		bridgeID := strings.TrimSpace(session.Metadata[metadataKeyProviderConversationID])
		if bridgeID == "" {
			return nil
		}
		return bridgestate.CloneNativeSession(stateDir, bridgeID, nativeConversationID, session.WorkspacePath)
	}
	if from != domain.SessionModeTUI || to != domain.SessionModeChat {
		return nil
	}
	state := bridgestate.NativeSessionState{ID: nativeConversationID, Cwd: session.WorkspacePath, NativeID: nativeConversationID}
	saved, hasSaved, err := bridgestate.SavedNativeSessionState(stateDir, nativeConversationID, session.WorkspacePath)
	if err != nil {
		return err
	}
	if hasSaved {
		state.NativeModel, state.NativeEffort = saved.NativeModel, saved.NativeEffort
	} else {
		launched, recorded, err := bridgestate.SavedLaunchSettings(stateDir, session.ID)
		if err != nil {
			return err
		}
		if !recorded {
			launched.Model = strings.TrimSpace(session.Metadata[metadataKeySessionModel])
			launched.Effort = strings.TrimSpace(session.Metadata[metadataKeySessionEffort])
		}
		state.NativeModel, state.NativeEffort = launched.Model, launched.Effort
	}
	rows, err := terminalTranscriptRows(env, nativeConversationID)
	if err != nil {
		return errors.Errorf("perplexity: read Terminal history: %w", err)
	}
	if len(rows) > 0 {
		state.Transcript = rows
		return bridgestate.PrepareNativeSessionState(stateDir, state)
	}
	if prompt := strings.TrimSpace(session.Metadata[metadataKeyLatestUserPrompt]); prompt != "" {
		state.Transcript = append(state.Transcript, bridgestate.TranscriptRow{Role: "user", Text: prompt})
	}
	if response := strings.TrimSpace(session.Metadata[metadataKeyLatestAssistantUpdate]); response != "" {
		state.Transcript = append(state.Transcript, bridgestate.TranscriptRow{Role: "agent", Text: response})
	}
	if len(state.Transcript) == 0 {
		if !hasSaved {
			return errors.Errorf("Perplexity has no settled Terminal checkpoint to replay in Chat")
		}
		state.Transcript = saved.Transcript
	}
	return bridgestate.PrepareNativeSessionState(stateDir, state)
}

func terminalTranscriptRows(env map[string]string, nativeID string) ([]bridgestate.TranscriptRow, error) {
	nativeID = strings.TrimSpace(nativeID)
	if !sessionIDPattern.MatchString(nativeID) {
		return nil, nil
	}
	runtimeDir, err := perplexityRuntimeDir(env)
	if err != nil {
		return nil, err
	}
	files, err := runtimeFiles(env, "transcripts", nativeID+".jsonl")
	if err != nil {
		return nil, err
	}
	path := ""
	var newest time.Time
	for _, file := range files {
		// Keeps the transcript path inside Perplexity's runtime directory.
		if !strings.HasPrefix(file, runtimeDir) {
			continue
		}
		info, statErr := os.Stat(file)
		if statErr != nil || (path != "" && !info.ModTime().After(newest)) {
			continue
		}
		path, newest = file, info.ModTime()
	}
	if path == "" {
		return nil, nil
	}
	entries, err := readTranscript(path, 0)
	if err != nil {
		return nil, err
	}
	rows := make([]bridgestate.TranscriptRow, 0, len(entries))
	for _, entry := range entries {
		role := "user"
		if entry.Assistant {
			role = "agent"
		}
		rows = append(rows, bridgestate.TranscriptRow{Role: role, Text: entry.Text, ID: entry.ID})
	}
	return rows, nil
}

func chatStateDir(env map[string]string) (string, error) {
	dataDir := strings.TrimSpace(env["AO_DATA_DIR"])
	if dataDir == "" {
		dataDir = strings.TrimSpace(os.Getenv("AO_DATA_DIR"))
	}
	if dataDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dataDir = filepath.Join(home, ".ao", "data")
	}
	return filepath.Join(dataDir, "chat-bridge", string(domain.HarnessPerplexity)), nil
}
