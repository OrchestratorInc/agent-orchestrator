package crush

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	crushConfigDirName      = ".crush"
	crushConfigFileName     = ".crush.json"
	crushSystemPromptName   = "ao-system-prompt.md"
	crushSystemPromptPath   = crushConfigDirName + "/" + crushSystemPromptName
	crushSystemPromptMarker = "agent-orchestrator: managed crush system prompt"

	// crushModelSeparator splits AO's "<provider>/<model-id>" convention.
	// Crush's config schema (models.large / models.small) requires both a
	// provider id and a model id per selection; AO's AgentConfig.Model is a
	// single string, so Crush is the one adapter that needs a delimiter to
	// recover both parts (see mergeCrushModel).
	crushModelSeparator = "/"

	// crushModelType is the model type AO writes overrides into. Crush's
	// "large" model backs its main coder agent; AO has no equivalent of
	// Crush's separate "small"/task-agent model, so only large is managed.
	crushModelType = "large"
)

// GetAgentHooks installs AO's standing instructions as a Crush context file.
// Crush has no launch-time system-prompt flag, but it reads context_paths from
// project config. AO therefore owns one prompt file under .crush/ and merges
// only that path into the hidden project-local .crush.json.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) == "" {
		return errors.New("crush.GetAgentHooks: WorkspacePath is required")
	}
	if cfg.NativeSessionID != "" && cfg.ImportConfigDir != "" {
		if err := markCrushImportedProjectInitialized(cfg.WorkspacePath); err != nil {
			return err
		}
	}
	prompt, err := crushSystemPromptText(cfg.SystemPrompt, cfg.SystemPromptFile)
	if err != nil {
		return errors.Errorf("crush.GetAgentHooks: %w", err)
	}
	if err := applyCrushModelOverride(cfg.WorkspacePath, cfg.Config.Model); err != nil {
		return errors.Errorf("crush.GetAgentHooks: %w", err)
	}
	if strings.TrimSpace(prompt) == "" {
		if cfg.ChatMode {
			return nil
		}
		skipCrushInitQuestion(cfg.WorkspacePath)
		if !hasCrushInitMarker(cfg.WorkspacePath) {
			return nil
		}
		return ignoreCrushFiles(cfg.WorkspacePath, "init")
	}

	promptPath := crushSystemPromptFile(cfg.WorkspacePath)
	if _, err := os.Stat(promptPath); err == nil {
		managed, err := isAOManagedCrushSystemPrompt(promptPath)
		if err != nil {
			return errors.Errorf("crush.GetAgentHooks: %w", err)
		}
		if !managed {
			return errors.Errorf("crush.GetAgentHooks: refusing to overwrite non-Orchestrator file at %s", promptPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("crush.GetAgentHooks: stat system prompt: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(promptPath), 0o750); err != nil {
		return errors.Errorf("crush.GetAgentHooks: create config dir: %w", err)
	}
	content := "<!-- " + crushSystemPromptMarker + " -->\n\n" + strings.TrimRight(prompt, "\n") + "\n"
	if err := hookutil.AtomicWriteFile(promptPath, []byte(content), 0o600); err != nil {
		return errors.Errorf("crush.GetAgentHooks: write system prompt: %w", err)
	}
	if err := mergeCrushContextPath(crushConfigFile(cfg.WorkspacePath), crushSystemPromptPath); err != nil {
		return errors.Errorf("crush.GetAgentHooks: merge config: %w", err)
	}
	ignored := []string{crushSystemPromptName}
	if !cfg.ChatMode {
		skipCrushInitQuestion(cfg.WorkspacePath)
	}
	if hasCrushInitMarker(cfg.WorkspacePath) {
		ignored = append(ignored, "init")
	}
	return ignoreCrushFiles(cfg.WorkspacePath, ignored...)
}

// ignoreCrushFiles leaves crush.db visible to git: an imported session's only
// current conversation is in it, and ignoring it would let archiving delete it.
func ignoreCrushFiles(workspacePath string, names ...string) error {
	if err := hookutil.EnsureWorkspaceGitignore(filepath.Join(workspacePath, crushConfigDirName), names...); err != nil {
		return errors.Errorf("crush.GetAgentHooks: gitignore: %w", err)
	}
	return nil
}

// UninstallHooks removes AO's Crush context file and context_paths entry. User
// config is preserved; AO removes only its exact path and only deletes the
// prompt file when it carries the AO marker.
func (p *Plugin) UninstallHooks(ctx context.Context, workspacePath string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return errors.New("crush.UninstallHooks: workspacePath is required")
	}
	promptPath := crushSystemPromptFile(workspacePath)
	managed, err := isAOManagedCrushSystemPrompt(promptPath)
	if err != nil {
		return errors.Errorf("crush.UninstallHooks: %w", err)
	}
	if managed {
		if err := os.Remove(promptPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("crush.UninstallHooks: remove system prompt: %w", err)
		}
	}
	if err := removeCrushContextPath(crushConfigFile(workspacePath), crushSystemPromptPath); err != nil {
		return errors.Errorf("crush.UninstallHooks: merge config: %w", err)
	}
	return nil
}

// applyCrushModelOverride writes the role's configured model into
// .crush.json as the large-model selection, if one is set. It runs on every
// Spawn/Restore (prepareWorkspace calls GetAgentHooks before each launch), so
// a role's model config always reflects the project's current value and a
// later change takes effect on the session's next restore. An empty override
// leaves any model the user picked through Crush's own model picker alone.
func applyCrushModelOverride(workspacePath, modelOverride string) error {
	model := strings.TrimSpace(modelOverride)
	if model == "" {
		return nil
	}
	provider, modelID, ok := strings.Cut(model, crushModelSeparator)
	provider, modelID = strings.TrimSpace(provider), strings.TrimSpace(modelID)
	if ok && provider != "" && modelID != "" {
		return mergeCrushModel(crushConfigFile(workspacePath), provider, modelID)
	}
	if ok {
		slog.Default().Warn("crush: skipping model override because provider or model id is empty",
			"model", model)
		return nil
	}
	existingProvider, err := existingCrushModelProvider(crushConfigFile(workspacePath))
	if err != nil {
		return err
	}
	if existingProvider == "" {
		slog.Default().Warn("crush: skipping bare model override because .crush.json has no existing provider to reuse",
			"model", model)
		return nil
	}
	return mergeCrushModel(crushConfigFile(workspacePath), existingProvider, model)
}

// AreHooksInstalled reports whether AO's Crush system-prompt context file is
// present. Crush activity is terminal-derived, so this reports only the prompt
// injection hook surface AO manages for Crush.
func (p *Plugin) AreHooksInstalled(ctx context.Context, workspacePath string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if strings.TrimSpace(workspacePath) == "" {
		return false, errors.New("crush.AreHooksInstalled: workspacePath is required")
	}
	managed, err := isAOManagedCrushSystemPrompt(crushSystemPromptFile(workspacePath))
	if err != nil {
		return false, errors.Errorf("crush.AreHooksInstalled: %w", err)
	}
	return managed, nil
}

func crushSystemPromptFile(workspacePath string) string {
	return filepath.Join(workspacePath, crushConfigDirName, crushSystemPromptName)
}

func crushConfigFile(workspacePath string) string {
	return filepath.Join(workspacePath, crushConfigFileName)
}

func crushSystemPromptText(inline, file string) (string, error) {
	if strings.TrimSpace(file) != "" {
		data, err := os.ReadFile(file) //nolint:gosec // path is AO-owned launch config
		if err != nil {
			return "", errors.Errorf("read system prompt file: %w", err)
		}
		return strings.TrimRight(string(data), "\n"), nil
	}
	return strings.TrimRight(inline, "\n"), nil
}

func isAOManagedCrushSystemPrompt(path string) (bool, error) {
	data, err := os.ReadFile(path) //nolint:gosec // path built from caller-owned workspace dir
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read %s: %w", path, err)
	}
	return strings.Contains(string(data), crushSystemPromptMarker), nil
}

func mergeCrushContextPath(configPath, contextPath string) error {
	cfg, err := readCrushConfig(configPath)
	if err != nil {
		return err
	}
	options := crushConfigObject(cfg, "options")
	paths := crushStringSlice(options["context_paths"])
	if !slices.Contains(paths, contextPath) {
		paths = append(paths, contextPath)
	}
	options["context_paths"] = paths
	cfg["options"] = options
	return writeCrushConfig(configPath, cfg)
}

// mergeCrushModel sets models.large.{model,provider} in the project's
// .crush.json, preserving any other keys already set on that selection (e.g.
// a user's max_tokens or temperature override) and any other top-level config
// (providers, options, other model type). AO owns only the model/provider
// identity fields it writes here.
func mergeCrushModel(configPath, provider, modelID string) error {
	cfg, err := readCrushConfig(configPath)
	if err != nil {
		return err
	}
	models := crushConfigObject(cfg, "models")
	selection := crushConfigObject(models, crushModelType)
	selection["model"] = modelID
	selection["provider"] = provider
	models[crushModelType] = selection
	cfg["models"] = models
	return writeCrushConfig(configPath, cfg)
}

func existingCrushModelProvider(configPath string) (string, error) {
	cfg, err := readCrushConfig(configPath)
	if err != nil {
		return "", err
	}
	models, ok := cfg["models"].(map[string]any)
	if !ok {
		return "", nil
	}
	selection, ok := models[crushModelType].(map[string]any)
	if !ok {
		return "", nil
	}
	provider, ok := selection["provider"].(string)
	if !ok {
		return "", nil
	}
	return strings.TrimSpace(provider), nil
}

func removeCrushContextPath(configPath, contextPath string) error {
	cfg, err := readCrushConfig(configPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	options, ok := cfg["options"].(map[string]any)
	if !ok {
		return nil
	}
	paths := crushStringSlice(options["context_paths"])
	next := paths[:0]
	for _, path := range paths {
		if path != contextPath {
			next = append(next, path)
		}
	}
	options["context_paths"] = next
	cfg["options"] = options
	return writeCrushConfig(configPath, cfg)
}

func readCrushConfig(path string) (map[string]any, error) {
	data, err := os.ReadFile(path) //nolint:gosec // path built from caller-owned workspace dir
	if errors.Is(err, os.ErrNotExist) {
		return map[string]any{}, nil
	}
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(data)) == "" {
		return map[string]any{}, nil
	}
	var cfg map[string]any
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, errors.Errorf("parse %s: %w", path, err)
	}
	return cfg, nil
}

func writeCrushConfig(path string, cfg map[string]any) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	return hookutil.AtomicWriteFile(path, data, 0o600)
}

func crushConfigObject(cfg map[string]any, key string) map[string]any {
	if obj, ok := cfg[key].(map[string]any); ok {
		return obj
	}
	return map[string]any{}
}

func crushStringSlice(v any) []string {
	raw, ok := v.([]any)
	if !ok {
		if typed, ok := v.([]string); ok {
			return slices.Clone(typed)
		}
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// skipCrushInitQuestion leaves the marker that stops Crush's "initialize this
// project?" question from taking the first task as its answer. Failing only
// brings the question back.
func skipCrushInitQuestion(workspacePath string) {
	marker := filepath.Join(workspacePath, crushConfigDirName, "init")
	err := os.MkdirAll(filepath.Dir(marker), 0o750)
	if err == nil {
		var file *os.File
		if file, err = os.OpenFile(marker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600); err == nil {
			err = file.Close()
		}
	}
	if err != nil && !errors.Is(err, os.ErrExist) {
		slog.Default().Warn("crush: could not skip the project initialization question", "error", err)
	}
}

// hasCrushInitMarker reports whether .crush/init is the empty marker file, not
// something of the user's that must stay visible to git.
func hasCrushInitMarker(workspacePath string) bool {
	info, err := os.Lstat(filepath.Join(workspacePath, crushConfigDirName, "init"))
	return err == nil && info.Mode().IsRegular() && info.Size() == 0
}

func markCrushImportedProjectInitialized(workspace string) error {
	// v0.99 skips --session loading while project initialization is shown.
	// This is already an imported conversation, not a new project task.
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	if err := root.Mkdir(".crush", 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	marker := filepath.Join(".crush", "init")
	if info, err := root.Lstat(marker); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("crush imported initialization marker is not a regular file")
		}
	} else if errors.Is(err, os.ErrNotExist) {
		file, err := root.OpenFile(marker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		if err := file.Close(); err != nil {
			return err
		}
	} else {
		return err
	}
	return nil
}
