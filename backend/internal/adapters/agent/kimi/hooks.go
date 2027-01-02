package kimi

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"

	"github.com/pelletier/go-toml/v2"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var (
	kimiAPIKeyLineRE     = regexp.MustCompile(`(?m)^\s*api_key\s*=\s*("([^"]*)"|'([^']*)'|([^\s#]+))`)
	kimiProviderAssignRE = regexp.MustCompile(`(?m)^[ \t]*providers[ \t]*=`)
	kimiProviderHeaderRE = regexp.MustCompile(`^\s*\[+\s*providers\s*\.\s*(?:"([^"]*)"|'([^']*)'|([^\s.\]]+))`)
)

// kimiConfigMu serializes the read-modify-write of AO's managed Kimi config.
var kimiConfigMu sync.Mutex

const (
	kimiInstructionsDirName = ".kimi"
	// kimiCodeInstructionsDirName is where Kimi Code looks for project AGENTS.md.
	kimiCodeInstructionsDirName = ".kimi-code"
	kimiInstructionsFileName    = "AGENTS.md"
	kimiInstructionsSentinel    = "<!-- managed by agent-orchestrator: kimi system prompt -->"
	kimiInstructionsEnd         = "<!-- /managed by agent-orchestrator: kimi system prompt -->"

	kimiHooksSentinelStart = "# managed by agent-orchestrator: kimi hooks"
	kimiHooksSentinelEnd   = "# /managed by agent-orchestrator: kimi hooks"
)

// GetAgentHooks installs AO's standing system prompt through Kimi's
// project-level instruction file. Kimi has no system-prompt argv flag, and its
// user-level config lives outside AO's data dir, so a gitignored worktree-local
// instruction file is the least invasive session-scoped injection point. It
// also installs Kimi lifecycle hooks into the AO-managed Kimi config so AO can
// capture Kimi's native session id for true resume without mutating the user's
// global Kimi profile.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if cfg.ImportConfigDir != "" && cfg.NativeSessionID != "" {
		return errors.New("kimi: imported conversations require Chat mode")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("kimi.GetAgentHooks: WorkspacePath is required")
	}

	if IsImportedHome(cfg.Env[kimiCodeHomeEnv], cfg.DataDir) {
		prompt, err := kimiSystemPromptText(cfg.SystemPrompt, cfg.SystemPromptFile)
		if err != nil {
			return err
		}
		return PrepareACPInstructions(ctx, cfg.WorkspacePath, prompt)
	}
	if err := installKimiConfigHooks(cfg); err != nil {
		return errors.Errorf("kimi.GetAgentHooks: %w", err)
	}

	systemPrompt, err := kimiSystemPromptText(cfg.SystemPrompt, cfg.SystemPromptFile)
	if err != nil {
		return errors.Errorf("kimi.GetAgentHooks: %w", err)
	}
	if err := PrepareACPInstructions(ctx, cfg.WorkspacePath, systemPrompt); err != nil {
		return errors.Errorf("kimi.GetAgentHooks: %w", err)
	}
	return nil
}

// PrepareACPInstructions installs AO's standing instructions where Kimi Code
// discovers project-level AGENTS.md files. Chat sessions call this immediately
// before launching `kimi acp`; unlike TUI sessions, they do not run
// GetAgentHooks during workspace preparation.
func PrepareACPInstructions(ctx context.Context, workspacePath, systemPrompt string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(systemPrompt) == "" {
		return nil
	}
	if strings.TrimSpace(workspacePath) == "" {
		return errors.New("kimi: workspace path is required for ACP instructions")
	}
	// Kimi Code reads <project>/.kimi-code/AGENTS.md; the older Kimi CLI read
	// .kimi/AGENTS.md. Both are written, so either finds AO's instructions.
	for _, dir := range []string{kimiCodeInstructionsDirName, kimiInstructionsDirName} {
		if projectOwnsInstructions(ctx, workspacePath, dir) {
			continue // The chat driver sends them with the first prompt instead.
		}
		path := filepath.Join(workspacePath, dir, kimiInstructionsFileName)
		if err := writeKimiInstructions(ctx, path, systemPrompt); err != nil {
			return err
		}
	}
	return nil
}

func writeKimiInstructions(ctx context.Context, instructionsPath, systemPrompt string) error {
	var existing []byte
	existing, err := os.ReadFile(instructionsPath) //nolint:gosec // path built from caller-owned workspace dir
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("kimi: read ACP instructions %s: %w", instructionsPath, err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(instructionsPath), 0o750); err != nil {
		return errors.Errorf("kimi: create ACP instruction dir: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	body := mergeKimiInstructionFile(string(existing), systemPrompt)
	if err := hookutil.AtomicWriteFile(instructionsPath, []byte(body), 0o600); err != nil {
		return errors.Errorf("kimi: write ACP instructions %s: %w", instructionsPath, err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := hookutil.EnsureWorkspaceGitignore(filepath.Dir(instructionsPath), kimiInstructionsFileName); err != nil {
		return errors.Errorf("kimi: gitignore ACP instructions: %w", err)
	}
	return ctx.Err()
}

func kimiInstructionsPath(workspacePath string) string {
	return filepath.Join(workspacePath, kimiInstructionsDirName, kimiInstructionsFileName)
}

func installKimiConfigHooks(cfg ports.WorkspaceHookConfig) error {
	home, ok := kimiCodeHomeFromEnv(cfg.Env)
	if !ok {
		return errors.New("kimi: Orchestrator-managed Kimi Code home is unavailable")
	}
	if err := seedKimiCredentials(home); err != nil {
		return err
	}
	kimiConfigMu.Lock()
	defer kimiConfigMu.Unlock()
	path := filepath.Join(home, "config.toml")
	data, err := os.ReadFile(path) //nolint:gosec // path is the AO-managed Kimi config under KIMI_CODE_HOME.
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("read %s: %w", path, err)
	}
	onDisk := data
	if seeded, ok, err := kimiSeedConfig(path, data); err != nil {
		return err
	} else if ok {
		data = seeded
	}
	body := mergeKimiHooksConfig(string(data))
	if toml.Unmarshal([]byte(body), &map[string]any{}) != nil {
		// Inline `hooks = [...]` cannot coexist with `[[hooks]]`; rewrite it as tables.
		var parsed map[string]any
		if err := toml.Unmarshal([]byte(removeKimiManagedHooks(string(data))), &parsed); err != nil {
			return errors.Errorf("%s is not valid TOML; fix it or remove the AO-managed copy: %w", path, err)
		}
		if list, ok := parsed["hooks"].([]any); ok && len(list) == 0 {
			delete(parsed, "hooks")
		}
		normalized, err := toml.Marshal(parsed)
		if err != nil {
			return errors.Errorf("normalize hooks in %s: %w", path, err)
		}
		body = mergeKimiHooksConfig(string(normalized))
		if err := toml.Unmarshal([]byte(body), &map[string]any{}); err != nil {
			return errors.Errorf("%s cannot be merged with AO hooks; fix its hooks entry or remove the AO-managed copy: %w", path, err)
		}
	}
	if body == string(onDisk) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return errors.Errorf("create Kimi config dir: %w", err)
	}
	if err := hookutil.AtomicWriteFile(path, []byte(body), 0o600); err != nil {
		return errors.Errorf("write %s: %w", path, err)
	}
	return nil
}

// ShareCredentials gives the Kimi home AO runs Kimi chats in the user's own
// Kimi login, as a terminal session's hooks do. It also seeds the provider
// tables that point at the shared credential, so Kimi can resolve the login
// AO's scoped credential file holds.
func ShareCredentials(dataDir string) error {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	targetHome := kimiCodeHomeDir(dataDir)
	if err := seedKimiCredentials(targetHome); err != nil {
		return err
	}
	seedKimiProviderConfig(targetHome)
	return nil
}

func seedKimiCredentials(targetHome string) error {
	sourceHome, ok := kimiCodeHome()
	if !ok {
		return nil
	}
	if shared, err := shareKimiCredentialStore(sourceHome, targetHome); err != nil || shared {
		return err
	}
	sourceConfigPath := filepath.Join(sourceHome, "config.toml")
	sourcePaths, err := kimiConfigOAuthCredentialPaths(sourceConfigPath)
	if err != nil {
		return errors.Errorf("read source Kimi config %s: %w", sourceConfigPath, err)
	}
	if len(sourcePaths) == 0 {
		// Preserve the legacy credential-only seed path for profiles created by
		// Kimi versions that did not persist an OAuth reference in config.toml.
		sourcePaths = []string{filepath.Join(sourceHome, "credentials", "kimi-code.json")}
	}
	for _, sourcePath := range sourcePaths {
		targetPath := filepath.Join(targetHome, "credentials", filepath.Base(sourcePath))
		if err := seedKimiCredential(sourcePath, targetPath); err != nil {
			return err
		}
	}
	return nil
}

// shareKimiCredentialStore links AO's Kimi home's credentials to the user's
// own: Kimi rotates its refresh token, so a copy goes stale and two copies can
// sign each other out. It reports false where the user has no Kimi login or a
// link cannot be made (Windows without the privilege), leaving the copy below.
func shareKimiCredentialStore(sourceHome, targetHome string) (bool, error) {
	authorized, err := kimiCredentialStoreAuthorized(sourceHome)
	if err != nil || !authorized {
		return false, nil //nolint:nilerr // No usable login to share; the seeded copy stays.
	}
	return shareKimiNativeDirectory(sourceHome, targetHome, "credentials")
}

// kimiCredentialStoreAuthorized reports whether the user's Kimi credential
// store holds a usable login, including scoped kimi-code-env-*.json tokens.
func kimiCredentialStoreAuthorized(home string) (bool, error) {
	dir := filepath.Join(home, "credentials")
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var firstErr error
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if name != "kimi-code.json" && !isKimiScopedCredential(name) {
			continue
		}
		status, ok, err := kimiCredentialsAuthStatus(filepath.Join(dir, name))
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if ok && status == ports.AgentAuthStatusAuthorized {
			return true, nil
		}
	}
	return false, firstErr
}

func isKimiScopedCredential(name string) bool {
	return strings.HasPrefix(name, "kimi-code-env-") && strings.HasSuffix(name, ".json")
}

// Both ordinary credential sharing and imported OAuth use this same link
// operation. Imports refuse its copy fallback so rotating tokens stay shared.
func shareKimiNativeDirectory(sourceHome, targetHome, name string) (bool, error) {
	source := filepath.Join(sourceHome, name)
	target := filepath.Join(targetHome, name)
	if sameKimiConfigPath(source, target) {
		return true, nil
	}
	if link, err := os.Readlink(target); err == nil && sameKimiConfigPath(link, source) {
		return true, nil
	}
	if err := os.MkdirAll(targetHome, 0o700); err != nil {
		return false, errors.Errorf("create Orchestrator Kimi home: %w", err)
	}
	// AO's folder only held seeded copies; it is restored if the link fails.
	aside := target + ".seeded"
	_ = os.RemoveAll(aside)
	if err := os.Rename(target, aside); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, errors.Errorf("set aside Orchestrator's Kimi credentials: %w", err)
	}
	if err := os.Symlink(source, target); err != nil {
		_ = os.Rename(aside, target)
		return false, nil //nolint:nilerr // No link (e.g. Windows without the privilege); the copy is restored.
	}
	_ = os.RemoveAll(aside)
	return true, nil
}

// seedKimiProviderConfig writes only the provider tables whose OAuth login AO
// shares into the AO-managed Kimi config, so Kimi resolves the same credential
// file. It is best-effort: an unreadable source config, credential, or write
// failure leaves the chat launch to report sign-in needed instead of failing to
// start.
func seedKimiProviderConfig(targetHome string) {
	sourceHome, ok := kimiCodeHome()
	if !ok {
		return
	}
	targetPath := filepath.Join(targetHome, "config.toml")
	sourcePath := filepath.Join(sourceHome, "config.toml")
	if sameKimiConfigPath(sourcePath, targetPath) {
		return
	}
	source, err := os.ReadFile(sourcePath) //nolint:gosec // user Kimi config seeds AO's isolated home.
	if err != nil {
		return
	}
	providers := kimiSharedOAuthProviders(sourceHome, source)
	if len(providers) == 0 {
		return
	}
	kimiConfigMu.Lock()
	defer kimiConfigMu.Unlock()
	existing, err := os.ReadFile(targetPath) //nolint:gosec // path is the AO-managed Kimi config.
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return
	}
	body, err := mergeKimiProviderConfig(string(existing), providers)
	if err != nil || body == string(existing) {
		return
	}
	var parsed map[string]any
	if err := toml.Unmarshal([]byte(body), &parsed); err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o750); err != nil {
		slog.Default().Warn("kimi: failed to create config dir for provider seed", "dir", filepath.Dir(targetPath), "err", err)
		return
	}
	if err := hookutil.AtomicWriteFile(targetPath, []byte(body), 0o600); err != nil {
		slog.Default().Warn("kimi: failed to write seeded provider config", "path", targetPath, "err", err)
		return
	}
}

func kimiSharedOAuthProviders(sourceHome string, data []byte) map[string]any {
	var config map[string]any
	if err := toml.Unmarshal(data, &config); err != nil {
		return nil
	}
	providers, ok := config["providers"].(map[string]any)
	if !ok {
		return nil
	}
	shared := make(map[string]any)
	for id, value := range providers {
		table, ok := value.(map[string]any)
		if !ok {
			continue
		}
		oauth, ok := table["oauth"].(map[string]any)
		if !ok {
			continue
		}
		key, _ := oauth["key"].(string)
		credentialPath := kimiOAuthCredentialPath(sourceHome, key)
		if credentialPath == "" {
			continue
		}
		status, found, err := kimiCredentialsAuthStatus(credentialPath)
		if err != nil || !found || status != ports.AgentAuthStatusAuthorized {
			continue
		}
		shared[id] = table
	}
	return shared
}

func mergeKimiProviderConfig(existing string, providers map[string]any) (string, error) {
	if kimiProvidersAlreadySeeded(existing, providers) {
		return existing, nil
	}
	if kimiProviderAssignRE.MatchString(existing) {
		return mergeKimiInlineProviderConfig(existing, providers)
	}
	block, err := toml.Marshal(map[string]any{"providers": providers})
	if err != nil {
		return "", errors.Errorf("encode Kimi providers: %w", err)
	}
	body := joinKimiConfigParts(stripKimiProviderSections(existing, providers), kimiRemoveProvidersParent(string(block)), "")
	var parsed map[string]any
	if err := toml.Unmarshal([]byte(body), &parsed); err != nil {
		return mergeKimiInlineProviderConfig(existing, providers)
	}
	return body, nil
}

// kimiRemoveProvidersParent drops the parent [providers] header so appending
// the block cannot define a table the existing config already declares.
func kimiRemoveProvidersParent(block string) string {
	lines := strings.Split(block, "\n")
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == "[providers]" {
		return strings.Join(lines[1:], "\n")
	}
	return block
}

// kimiProvidersAlreadySeeded reports whether every shared provider is already
// present in the AO-managed config and points at the same OAuth key.
func kimiProvidersAlreadySeeded(existing string, providers map[string]any) bool {
	var config map[string]any
	if err := toml.Unmarshal([]byte(existing), &config); err != nil {
		return false
	}
	current, ok := config["providers"].(map[string]any)
	if !ok {
		return false
	}
	for id, value := range providers {
		seeded, ok := current[id]
		if !ok || !reflect.DeepEqual(seeded, value) {
			return false
		}
	}
	return true
}

// mergeKimiInlineProviderConfig updates providers by parsing and re-marshaling
// the config when text-based section replacement cannot produce valid TOML.
func mergeKimiInlineProviderConfig(existing string, providers map[string]any) (string, error) {
	hadHooks := strings.Contains(existing, kimiHooksSentinelStart)
	text := removeKimiManagedHooks(existing)
	config := map[string]any{}
	if strings.TrimSpace(text) != "" {
		if err := toml.Unmarshal([]byte(text), &config); err != nil {
			return existing, nil //nolint:nilerr // Leave an invalid AO config for terminal seeding to replace.
		}
	}
	if hadHooks {
		if list, ok := config["hooks"].([]any); ok && len(list) == 0 {
			delete(config, "hooks")
		}
	}
	current, _ := config["providers"].(map[string]any)
	if current == nil {
		current = map[string]any{}
	}
	for id, table := range providers {
		current[id] = table
	}
	config["providers"] = current
	encoded, err := toml.Marshal(config)
	if err != nil {
		return "", errors.Errorf("encode Kimi config: %w", err)
	}
	body := string(encoded)
	if hadHooks {
		body = joinKimiConfigParts(body, kimiHooksConfigBlock(), "")
	}
	return body, nil
}

// stripKimiProviderSections drops the provider tables being reseeded so they
// replace them without touching unrelated providers or other config text.
func stripKimiProviderSections(existing string, providers map[string]any) string {
	lines := strings.Split(existing, "\n")
	kept := make([]string, 0, len(lines))
	skip := false
	inString := false
	var stringDelim string
	for _, line := range lines {
		if inString {
			if strings.Contains(line, stringDelim) {
				inString = false
			}
		} else {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "[") {
				skip = isManagedProviderHeader(trimmed, providers)
			}
			if trimmed == kimiHooksSentinelStart {
				skip = false
			}
			if delim, open := kimiMultilineStringStart(line); open {
				inString = true
				stringDelim = delim
			}
		}
		if skip {
			continue
		}
		kept = append(kept, line)
	}
	return strings.TrimRight(strings.Join(kept, "\n"), "\n")
}

// kimiMultilineStringStart reports whether line opens a TOML multiline string
// that does not close on the same line. Delimiters inside basic strings,
// literal strings, or comments do not open one.
func kimiMultilineStringStart(line string) (string, bool) {
	for i := 0; i < len(line); {
		switch line[i] {
		case '#':
			return "", false
		case '"':
			if strings.HasPrefix(line[i:], `"""`) {
				rest := line[i+3:]
				if idx := strings.Index(rest, `"""`); idx >= 0 {
					i += 3 + idx + 3
					continue
				}
				return `"""`, true
			}
			i++
			for i < len(line) {
				if line[i] == '\\' {
					i += 2
					continue
				}
				if line[i] == '"' {
					i++
					break
				}
				i++
			}
		case '\'':
			if strings.HasPrefix(line[i:], `'''`) {
				rest := line[i+3:]
				if idx := strings.Index(rest, `'''`); idx >= 0 {
					i += 3 + idx + 3
					continue
				}
				return `'''`, true
			}
			i++
			for i < len(line) {
				if line[i] == '\'' {
					i++
					break
				}
				i++
			}
		default:
			i++
		}
	}
	return "", false
}

func isManagedProviderHeader(header string, providers map[string]any) bool {
	id, ok := kimiProviderHeaderID(header)
	if !ok {
		return false
	}
	_, managed := providers[id]
	return managed
}

func kimiProviderHeaderID(header string) (string, bool) {
	match := kimiProviderHeaderRE.FindStringSubmatch(header)
	if match == nil {
		return "", false
	}
	for _, id := range match[1:] {
		if id != "" {
			return id, true
		}
	}
	return "", false
}

func seedKimiCredential(sourcePath, targetPath string) error {
	if sameKimiConfigPath(sourcePath, targetPath) {
		return nil
	}
	// A newer login replaces the copy, which went stale once Kimi renewed it.
	if target, err := os.Stat(targetPath); err == nil {
		if source, err := os.Stat(sourcePath); err != nil || !source.ModTime().After(target.ModTime()) {
			return nil //nolint:nilerr // No newer login to copy; the existing one stays.
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("stat target Kimi credentials %s: %w", targetPath, err)
	}
	status, ok, err := kimiCredentialsAuthStatus(sourcePath)
	if err != nil {
		return errors.Errorf("read source Kimi credentials %s: %w", sourcePath, err)
	}
	if !ok || status != ports.AgentAuthStatusAuthorized {
		return nil
	}
	data, err := os.ReadFile(sourcePath) //nolint:gosec // user Kimi credentials copied into AO's isolated Kimi home.
	if err != nil {
		return errors.Errorf("read source Kimi credentials %s: %w", sourcePath, err)
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o700); err != nil {
		return errors.Errorf("create target Kimi credentials dir: %w", err)
	}
	if err := hookutil.AtomicWriteFile(targetPath, data, 0o600); err != nil {
		return errors.Errorf("write target Kimi credentials %s: %w", targetPath, err)
	}
	return nil
}

func kimiCodeHomeFromEnv(env map[string]string) (string, bool) {
	if env != nil {
		if home := strings.TrimSpace(env[kimiCodeHomeEnv]); home != "" {
			return home, true
		}
	}
	return "", false
}

func kimiSeedConfig(targetPath string, existing []byte) ([]byte, bool, error) {
	if kimiConfigHasAPIKey(existing) {
		return nil, false, nil
	}
	if !kimiConfigCanSeed(existing) {
		return nil, false, nil
	}
	sourceHome, ok := kimiCodeHome()
	if !ok {
		return nil, false, nil
	}
	sourcePath := filepath.Join(sourceHome, "config.toml")
	if sameKimiConfigPath(sourcePath, targetPath) {
		return nil, false, nil
	}
	source, err := os.ReadFile(sourcePath) //nolint:gosec // user/process Kimi config used only as a seed for AO-managed home.
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, errors.Errorf("read source Kimi config %s: %w", sourcePath, err)
	}
	if !kimiConfigHasAPIKey(source) {
		// Device-code logins leave api_key empty and keep their tokens in the
		// credential file. The full config is still required for default_model,
		// the provider/OAuth mapping, model aliases, services, and permissions.
		authorized, err := kimiSourceOAuthAuthorized(sourceHome)
		if err != nil {
			return nil, false, err
		}
		if !authorized {
			return nil, false, nil
		}
	}
	return source, true, nil
}

func kimiSourceOAuthAuthorized(sourceHome string) (bool, error) {
	configPath := filepath.Join(sourceHome, "config.toml")
	paths, err := kimiConfigOAuthCredentialPaths(configPath)
	if err != nil {
		return false, errors.Errorf("read source Kimi config %s: %w", configPath, err)
	}
	for _, path := range paths {
		status, ok, err := kimiCredentialsAuthStatus(path)
		if err != nil {
			return false, errors.Errorf("read source Kimi credentials %s: %w", path, err)
		}
		if ok && status == ports.AgentAuthStatusAuthorized {
			return true, nil
		}
	}
	return false, nil
}

func kimiConfigCanSeed(existing []byte) bool {
	text := strings.TrimSpace(string(existing))
	if text == "" {
		return true
	}
	remaining := strings.TrimSpace(removeKimiManagedHooks(text))
	if remaining == "" {
		return true
	}
	// AO seeds this provider-only file for chats before the first terminal
	// session. The user's own config still replaces it so terminal setup can
	// seed default_model and model aliases.
	var config map[string]any
	if err := toml.Unmarshal([]byte(remaining), &config); err != nil {
		return false
	}
	for key := range config {
		if key != "providers" {
			return false
		}
	}
	return true
}

func removeKimiManagedHooks(existing string) string {
	start := strings.Index(existing, kimiHooksSentinelStart)
	if start < 0 {
		return existing
	}
	afterStart := existing[start+len(kimiHooksSentinelStart):]
	endRel := strings.Index(afterStart, kimiHooksSentinelEnd)
	if endRel < 0 {
		return strings.TrimRight(existing[:start], "\n")
	}
	end := start + len(kimiHooksSentinelStart) + endRel + len(kimiHooksSentinelEnd)
	return existing[:start] + existing[end:]
}

func kimiConfigHasAPIKey(data []byte) bool {
	for _, match := range kimiAPIKeyLineRE.FindAllStringSubmatch(string(data), -1) {
		for _, group := range match[2:] {
			if strings.TrimSpace(group) != "" {
				return true
			}
		}
	}
	return false
}

func sameKimiConfigPath(a, b string) bool {
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	if errA == nil && errB == nil {
		return absA == absB
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func mergeKimiHooksConfig(existing string) string {
	block := kimiHooksConfigBlock()
	start := strings.Index(existing, kimiHooksSentinelStart)
	if start < 0 {
		return joinKimiConfigParts(existing, block, "")
	}
	afterStart := existing[start+len(kimiHooksSentinelStart):]
	endRel := strings.Index(afterStart, kimiHooksSentinelEnd)
	if endRel < 0 {
		return joinKimiConfigParts(existing[:start], block, "")
	}
	end := start + len(kimiHooksSentinelStart) + endRel + len(kimiHooksSentinelEnd)
	return joinKimiConfigParts(existing[:start], block, existing[end:])
}

// kimiHooksConfigBlock lists the hooks AO installs into the AO-managed Kimi
// config. The tool-use trio keeps the activity state active mid-turn: without
// it the Stop of a prior step parks the session on idle for the rest of the
// turn even while the agent keeps executing tools. Kimi's PermissionResult is
// installed as AO's canonical permission-resolved event so the shared deriver
// reports active and lifecycle clears waiting_input as soon as the approval
// dialog resolves; permission-request keeps the session on waiting_input until
// then, and lifecycle's sticky suppression stops the trio from clearing it.
//
// Kimi checks each hook's event against its own list and refuses the whole
// config on an unknown one, so an event is added only when every release that
// accepts this block already knows it. StopFailure predates PermissionRequest;
// Interrupt (an Esc'd turn) stays out because releases before 0.14 refuse it.
func kimiHooksConfigBlock() string {
	return kimiHooksSentinelStart + "\n\n" +
		kimiHookEntry("SessionStart", "startup", "ao hooks kimi session-start") +
		kimiHookEntry("UserPromptSubmit", "", "ao hooks kimi user-prompt-submit") +
		kimiHookEntry("PreToolUse", "", "ao hooks kimi pre-tool-use") +
		kimiHookEntry("PostToolUse", "", "ao hooks kimi post-tool-use") +
		kimiHookEntry("PostToolUseFailure", "", "ao hooks kimi post-tool-use-failure") +
		kimiHookEntry("PermissionRequest", "", "ao hooks kimi permission-request") +
		kimiHookEntry("PermissionResult", "", "ao hooks kimi permission-resolved") +
		kimiHookEntry("Stop", "", "ao hooks kimi stop") +
		// Kimi fires StopFailure instead of Stop when a provider error (an
		// invalid API key, a rate limit) ends the turn. Without it that turn
		// leaves the session active, reading "working" forever.
		kimiHookEntry("StopFailure", "", "ao hooks kimi stop-failure") +
		// Kimi runs hooks per agent with no agent id, so a child's
		// StopFailure reads like the parent's. These bracket each child so
		// lifecycle can tell them apart. Both predate PermissionRequest.
		kimiHookEntry("SubagentStart", "", "ao hooks kimi subagent-start") +
		kimiHookEntry("SubagentStop", "", "ao hooks kimi subagent-stop") +
		kimiHooksSentinelEnd + "\n"
}

func kimiHookEntry(event, matcher, command string) string {
	var b strings.Builder
	b.WriteString("[[hooks]]\n")
	b.WriteString("event = ")
	b.WriteString(quoteTOMLString(event))
	b.WriteByte('\n')
	if matcher != "" {
		b.WriteString("matcher = ")
		b.WriteString(quoteTOMLString(matcher))
		b.WriteByte('\n')
	}
	b.WriteString("command = ")
	b.WriteString(quoteTOMLString(command))
	b.WriteByte('\n')
	b.WriteString("timeout = 5\n\n")
	return b.String()
}

func quoteTOMLString(s string) string {
	return fmt.Sprintf("%q", s)
}

func joinKimiConfigParts(prefix, block, suffix string) string {
	var b strings.Builder
	prefix = strings.TrimRight(prefix, "\n")
	if prefix != "" {
		b.WriteString(prefix)
		b.WriteString("\n\n")
	}
	b.WriteString(block)
	suffix = strings.TrimLeft(suffix, "\n")
	if suffix != "" {
		b.WriteString("\n")
		b.WriteString(suffix)
	}
	return b.String()
}

func kimiSystemPromptText(inline, file string) (string, error) {
	if strings.TrimSpace(inline) != "" {
		return strings.TrimRight(inline, "\n"), nil
	}
	if strings.TrimSpace(file) == "" {
		return "", nil
	}
	data, err := os.ReadFile(file) //nolint:gosec // path is AO-owned launch config
	if err != nil {
		return "", errors.Errorf("read system prompt file: %w", err)
	}
	return strings.TrimRight(string(data), "\n"), nil
}

func kimiInstructionFile(systemPrompt string) string {
	return kimiInstructionsSentinel + "\n\n" +
		"# Agent Orchestrator Session Instructions\n\n" +
		strings.TrimRight(systemPrompt, "\n") + "\n\n" +
		kimiInstructionsEnd + "\n"
}

func mergeKimiInstructionFile(existing, systemPrompt string) string {
	block := kimiInstructionFile(systemPrompt)
	start := strings.Index(existing, kimiInstructionsSentinel)
	if start < 0 {
		return joinKimiInstructionParts(existing, block, "")
	}

	afterStart := existing[start+len(kimiInstructionsSentinel):]
	endRel := strings.Index(afterStart, kimiInstructionsEnd)
	if endRel < 0 {
		// Older AO-managed files did not have an end marker. Treat the marker as
		// owning the rest of the file so stale AO instructions are replaced.
		return joinKimiInstructionParts(existing[:start], block, "")
	}

	end := start + len(kimiInstructionsSentinel) + endRel + len(kimiInstructionsEnd)
	return joinKimiInstructionParts(existing[:start], block, existing[end:])
}

func joinKimiInstructionParts(prefix, block, suffix string) string {
	var b strings.Builder
	prefix = strings.TrimRight(prefix, "\n")
	if prefix != "" {
		b.WriteString(prefix)
		b.WriteString("\n\n")
	}
	b.WriteString(block)
	suffix = strings.TrimLeft(suffix, "\n")
	if suffix != "" {
		b.WriteString("\n")
		b.WriteString(suffix)
	}
	return b.String()
}

// CodeInstructionsOwnedByProject reports whether AO must leave Kimi Code's
// project instructions file alone, so its standing instructions need another
// way in.
func CodeInstructionsOwnedByProject(ctx context.Context, workspacePath string) bool {
	return projectOwnsInstructions(ctx, workspacePath, kimiCodeInstructionsDirName)
}

// projectOwnsInstructions: a committed file would carry AO's block into the
// project's commits, and a linked folder would take the write outside the
// workspace.
func projectOwnsInstructions(ctx context.Context, workspacePath, dir string) bool {
	if info, err := os.Lstat(filepath.Join(workspacePath, dir)); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return true
	}
	return gitTracked(ctx, filepath.Join(workspacePath, dir, kimiInstructionsFileName))
}

// gitTracked reports whether git tracks path. Any failure (no git, no
// repository) reads as untracked.
func gitTracked(ctx context.Context, path string) bool {
	cmd := aoprocess.CommandContext(ctx, "git", "--no-optional-locks", "-C", filepath.Dir(path), "ls-files", "--error-unmatch", "--", filepath.Base(path))
	return cmd.Run() == nil
}
