// Package gateway reads, writes, and probes the Anthropic-compatible gateway
// configuration. Entries persist through the same resolution chain agent
// processes already read — the user's Claude settings files — so the UI, the
// files, and the launch path can never disagree. A missing, malformed, or
// keyless file is an unconfigured scope, not an error.
package gateway

import (
	"context"
	"net/url"
	"path/filepath"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

// Scope selects which gateway entry a settings surface edits.
type Scope string

const (
	// ScopeApp is the app-wide entry every project inherits.
	ScopeApp Scope = "app"
	// ScopeProject is one project's overriding entry.
	ScopeProject Scope = "project"
)

// ErrInvalidInput marks caller-correctable validation failures; the settings
// controller maps it to HTTP 400 instead of a server error.
var ErrInvalidInput = errors.New("gateway: invalid request")

// The three keys a gateway entry is made of, as the resolver reads them.
const (
	keyBaseURL = "ANTHROPIC_BASE_URL"
	// gosec: env key name, not a credential value.
	keyToken = "ANTHROPIC_AUTH_TOKEN" //nolint:gosec // env key name, not a credential value
	keyModel = "ANTHROPIC_MODEL"
)

// ScopeValue is one scope's stored gateway entry. The token is never
// returned, only whether one is stored.
type ScopeValue struct {
	BaseURL  string `json:"baseUrl,omitempty"`
	TokenSet bool   `json:"tokenSet"`
	Model    string `json:"model,omitempty"`
}

// Effective is what the resolution chain actually yields right now. The
// launch resolver folds scopes per key (present values shadow earlier
// layers, even empty ones), so each field here is folded the same way.
type Effective struct {
	BaseURL string `json:"baseUrl,omitempty"`
	Model   string `json:"model,omitempty"`
	// Source names the scope that supplied the winning values:
	// "project", "app", or "" when no gateway is configured.
	Source string `json:"source,omitempty"`
}

// Config is the GET response: each scope's stored entry plus the effective
// resolution. Project is nil when no project was requested.
type Config struct {
	App       ScopeValue  `json:"app"`
	Project   *ScopeValue `json:"project,omitempty"`
	Effective Effective   `json:"effective"`
}

// SetInput is a PUT payload. Every key is tri-state: nil leaves the stored
// value untouched, a pointer to "" clears the key, a pointer to a value
// writes it. This is what makes a token-only rotation safe.
type SetInput struct {
	Scope     Scope
	ProjectID string
	BaseURL   *string
	Token     *string
	Model     *string
}

// ProbeResult mirrors the validator's verdict plus the gateway's own model
// list, so the settings screen can confirm the credential and offer models.
type ProbeResult struct {
	State  string  `json:"state"` // valid | invalid | unknown
	Detail string  `json:"detail,omitempty"`
	Models []Model `json:"models,omitempty"`
}

// Model is one model ID the gateway reported.
type Model struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName,omitempty"`
}

// ProjectLookup resolves a project ID to its working directory.
type ProjectLookup func(ctx context.Context, projectID string) (string, error)

// WorktreeReach reports whether one project settings file reaches the
// worktrees its session tasks launch in. rel is slash-separated. A nil
// callback assumes everything reaches.
type WorktreeReach func(projectPath, rel string) bool

// Service implements the settings-screen surface on top of the Claude
// settings files and the shared credential validator.
type Service struct {
	// configDir reports Claude Code's config directory — the app-scope home —
	// anchored the same way a launch from workingDir would anchor it, so a
	// relative CLAUDE_CONFIG_DIR resolves identically for the UI and for the
	// agents that read what it saves.
	configDir func(workingDir string) (string, error)
	projects  ProjectLookup
	// reachesWorktrees gates the project scope's claim on Effective per file:
	// a Git project's worktrees only receive untracked workspace files
	// through the project's .worktreeinclude, so a file that would not be
	// copied must not be reported as what tasks run with, even when a sibling
	// file does get copied.
	reachesWorktrees WorktreeReach
	// mu serializes each write's read-modify-replace against concurrent Sets.
	// One daemon instance writes every scope, so a service-level lock is
	// sufficient; the atomic rename protects readers either way.
	mu sync.Mutex
}

// New builds a Service.
func New(configDir func(workingDir string) (string, error), projects ProjectLookup, reachesWorktrees WorktreeReach) *Service {
	return &Service{configDir: configDir, projects: projects, reachesWorktrees: reachesWorktrees}
}

// Get reports the stored entry per scope and the effective resolution.
func (s *Service) Get(ctx context.Context, projectID string) (Config, error) {
	cfg := Config{}
	// Resolve the project's working directory first: it anchors both the
	// project's own settings paths and — for a relative CLAUDE_CONFIG_DIR —
	// the app-scope settings the project's launches would read.
	var workingDir string
	if strings.TrimSpace(projectID) != "" {
		dir, err := s.projects(ctx, projectID)
		if err != nil {
			return Config{}, err
		}
		workingDir = dir
	}
	appDir, err := s.configDir(workingDir)
	if err != nil {
		return Config{}, err
	}
	appEntry := readSettingsEntry(filepath.Join(appDir, "settings.json"))
	cfg.App = scopeValue(appEntry)
	if strings.TrimSpace(projectID) == "" {
		cfg.Effective = effective(appEntry, settingsEntry{})
		return cfg, nil
	}
	mainEntry := readSettingsEntry(filepath.Join(strings.TrimSpace(workingDir), ".claude", "settings.json"))
	localEntry := readSettingsEntry(filepath.Join(strings.TrimSpace(workingDir), ".claude", "settings.local.json"))
	// Stored view: the local file overlays the project file, presence per
	// key, mirroring the resolver's precedence.
	stored := mainEntry
	if localEntry.baseURL != nil {
		stored.baseURL = localEntry.baseURL
	}
	if localEntry.token != nil {
		stored.token = localEntry.token
	}
	if localEntry.model != nil {
		stored.model = localEntry.model
	}
	projectValue := scopeValue(stored)
	cfg.Project = &projectValue
	// Effective view: only the files that actually reach the worktrees. A
	// delivered local file overlays a delivered project file; a file the
	// copier will not deliver is left out, because the task never sees it.
	delivered := settingsEntry{}
	if s.delivered(workingDir, ".claude/settings.json") {
		delivered = mainEntry
	}
	if s.delivered(workingDir, ".claude/settings.local.json") {
		if localEntry.baseURL != nil {
			delivered.baseURL = localEntry.baseURL
		}
		if localEntry.token != nil {
			delivered.token = localEntry.token
		}
		if localEntry.model != nil {
			delivered.model = localEntry.model
		}
	}
	cfg.Effective = effective(appEntry, delivered)
	return cfg, nil
}

// delivered reports whether one project settings file reaches the worktrees
// tasks launch in. A nil callback assumes everything reaches.
func (s *Service) delivered(workingDir, rel string) bool {
	if s.reachesWorktrees == nil {
		return true
	}
	return s.reachesWorktrees(workingDir, rel)
}

// effective folds the two scopes the way the launch resolver does: per key,
// a project value that is present wins over the app value even when empty.
// Source names the scope that supplied the winning base URL, falling back to
// the token/model scope when no scope configures a URL.
func effective(app, project settingsEntry) Effective {
	winner := func(project, app *string) string {
		if project != nil {
			return *project
		}
		if app != nil {
			return *app
		}
		return ""
	}
	source := ""
	switch {
	case project.baseURL != nil || app.baseURL != nil:
		if project.baseURL != nil {
			source = string(ScopeProject)
		} else {
			source = string(ScopeApp)
		}
	case project.token != nil || project.model != nil:
		source = string(ScopeProject)
	case app.token != nil || app.model != nil:
		source = string(ScopeApp)
	}
	return Effective{
		BaseURL: winner(project.baseURL, app.baseURL),
		Model:   winner(project.model, app.model),
		Source:  source,
	}
}

func scopeValue(entry settingsEntry) ScopeValue {
	value := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	return ScopeValue{
		BaseURL:  value(entry.baseURL),
		TokenSet: entry.token != nil && *entry.token != "",
		Model:    value(entry.model),
	}
}

// Set writes the entry into the scope's Claude settings file and returns the
// refreshed config for the same scope. Validation and the project lookup run
// before any write, so a rejected request never changes stored settings.
func (s *Service) Set(ctx context.Context, in SetInput) (Config, error) {
	if in.Scope != ScopeApp && in.Scope != ScopeProject {
		return Config{}, errors.Errorf("%w: unknown scope %q", ErrInvalidInput, in.Scope)
	}
	projectID := strings.TrimSpace(in.ProjectID)
	if in.Scope == ScopeProject && projectID == "" {
		return Config{}, errors.Errorf("%w: projectId is required for the project scope", ErrInvalidInput)
	}
	if in.BaseURL != nil && strings.TrimSpace(*in.BaseURL) != "" {
		parsed, err := url.Parse(strings.TrimSpace(*in.BaseURL))
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			return Config{}, errors.Errorf("%w: base URL must be an http(s) URL", ErrInvalidInput)
		}
	}
	// Resolve the project context before writing anything: an unknown project
	// must fail without touching the app-scope settings it was context for.
	var workingDir string
	if projectID != "" {
		dir, err := s.projects(ctx, projectID)
		if err != nil {
			return Config{}, err
		}
		workingDir = dir
	}
	trimmed := make(map[string]*string, 3)
	for key, update := range map[string]*string{keyBaseURL: in.BaseURL, keyToken: in.Token, keyModel: in.Model} {
		if update == nil {
			continue
		}
		value := strings.TrimSpace(*update)
		trimmed[key] = &value
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// The empty string means "clear the key": a written empty value would
	// shadow inherited settings the way the resolver reads them, so clearing
	// is a deletion, not a write.
	if in.Scope == ScopeApp {
		dir, err := s.configDir(workingDir)
		if err != nil {
			return Config{}, err
		}
		if err := applyToSettingsFile(filepath.Join(dir, "settings.json"), trimmed); err != nil {
			return Config{}, err
		}
	} else {
		// Project tokens are credentials in a potentially shared checkout:
		// they live in the gitignored settings.local.json. Shareable
		// URL/model settings stay in settings.json.
		claudeDir := filepath.Join(strings.TrimSpace(workingDir), ".claude")
		main := nonNil(map[string]*string{keyBaseURL: trimmed[keyBaseURL], keyModel: trimmed[keyModel]})
		local := nonNil(map[string]*string{keyToken: trimmed[keyToken]})
		if in.Token != nil {
			// An explicit token action also scrubs any token from the tracked
			// settings.json — a hand-added or legacy credential must not
			// survive in a file commits share, or GET would keep reporting it
			// as stored after the local file was cleared.
			cleared := ""
			main[keyToken] = &cleared
		}
		// The credential file is written first: if the tracked-file step then
		// fails, the token already lives in the ignored local file, so a
		// failed save never loses the credential entirely.
		if len(local) > 0 {
			if err := applyToSettingsFile(filepath.Join(claudeDir, "settings.local.json"), local); err != nil {
				return Config{}, err
			}
		}
		if len(main) > 0 {
			if err := applyToSettingsFile(filepath.Join(claudeDir, "settings.json"), main); err != nil {
				return Config{}, err
			}
		}
	}
	return s.Get(ctx, projectID)
}

// nonNil drops the nil entries, so a no-op file is never read or rewritten.
func nonNil(updates map[string]*string) map[string]*string {
	filtered := make(map[string]*string, len(updates))
	for key, update := range updates {
		if update != nil {
			filtered[key] = update
		}
	}
	return filtered
}

// Probe validates a base URL + token the way the resolver will use them,
// before anything is saved.
func (s *Service) Probe(ctx context.Context, baseURL, token string) (ProbeResult, error) {
	baseURL = strings.TrimSpace(baseURL)
	token = strings.TrimSpace(token)
	if baseURL == "" || token == "" {
		return ProbeResult{}, errors.Errorf("%w: base URL and token are required to probe", ErrInvalidInput)
	}
	if parsed, err := url.Parse(baseURL); err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return ProbeResult{}, errors.Errorf("%w: base URL must be an http(s) URL", ErrInvalidInput)
	}
	result := agentcreds.New(nil).Validate(ctx, agentcreds.Credential{
		Kind:     agentcreds.KindAuthToken,
		Source:   keyToken,
		Provider: agentcreds.ProviderGateway,
		Secret:   token,
		BaseURL:  baseURL,
	})
	models := make([]Model, 0, len(result.Models))
	for _, model := range result.Models {
		models = append(models, Model{ID: model.ID, DisplayName: model.DisplayName})
	}
	return ProbeResult{State: string(result.State), Detail: result.Detail, Models: models}, nil
}
