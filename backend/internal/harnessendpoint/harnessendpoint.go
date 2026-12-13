// Package harnessendpoint stores a user-chosen API endpoint (base URL and API
// key) per harness and maps it onto environment variables. Most harnesses read
// those variables natively; a harness that takes its endpoint from launch
// flags instead names AO-owned variables, and its adapter turns them into
// flags. The registry is generic: a harness gains support by adding one Spec.
// Nothing here special-cases a provider.
//
// Configs live under AO's data dir beside its provider keys (never an
// OS-default app-data location), one owner-only JSON file per harness. The API key is never returned to
// clients; Status exposes only whether one is stored.
package harnessendpoint

import (
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// AuthStyle selects which of a harness's credential variables carries the key.
type AuthStyle string

const (
	// AuthBearer sends the key as an Authorization bearer token. Most
	// third-party gateways expect this form.
	AuthBearer AuthStyle = "bearer"
	// AuthAPIKey sends the key in the provider's API-key header.
	AuthAPIKey AuthStyle = "api-key"
)

// Spec names the environment variables one harness reads for a custom endpoint.
type Spec struct {
	AgentID string
	// BaseURLEnv receives the endpoint URL.
	BaseURLEnv string
	// KeyEnv maps each supported auth style to the variable carrying the key.
	KeyEnv map[AuthStyle]string
	// DefaultAuthStyle is used when a request leaves the style empty.
	DefaultAuthStyle AuthStyle
	// ModelEnv optionally receives a model override; empty means unsupported.
	ModelEnv string
	// ModelListEnv carries the model IDs the user added for an endpoint that
	// does not list its own, comma-separated, to model discovery and chat
	// launches. It is AO's own variable; the harness ignores it.
	ModelListEnv string
	// ClearEnv are variables blanked while the endpoint is in use: competing
	// credentials the harness would prefer over KeyEnv, and switches that route
	// it away from BaseURLEnv. Without this a subscription token from a bound
	// account or the daemon's environment could reach the custom endpoint.
	ClearEnv []string
	// ModelsPath is the endpoint's model listing under the base URL, a
	// read-only GET that needs the key and answers {"data":[{"id":...}]}. AO
	// asks it on save to learn the auth style the endpoint accepts and its
	// models, and when the model picker refreshes. Empty means no listing.
	ModelsPath string
	// ModelsHeaders are sent with the model listing beside the key.
	ModelsHeaders map[string]string
	// ReservedModelIDs are names the harness resolves as its own model
	// aliases, compared without case. One can never name an endpoint model:
	// the harness would pick its own model for it, so a save refuses it and
	// ModelList leaves it out, as the harness's launch does.
	ReservedModelIDs []string
}

// reservedModel reports whether id is one of the harness's own model aliases.
func (s Spec) reservedModel(id string) bool {
	for _, reserved := range s.ReservedModelIDs {
		if strings.EqualFold(id, reserved) {
			return true
		}
	}
	return false
}

// apiVersionSegment is the leading path segment the harness puts before every
// request path, such as "/v1" for ModelsPath "/v1/models", or "" when its
// requests start right under the base URL.
func (s Spec) apiVersionSegment() string {
	segment, rest, ok := strings.Cut(strings.TrimPrefix(s.ModelsPath, "/"), "/")
	if !ok || segment == "" || rest == "" {
		return ""
	}
	return "/" + segment
}

// AuthStyles returns the spec's supported auth styles in stable order.
func (s Spec) AuthStyles() []AuthStyle {
	out := make([]AuthStyle, 0, len(s.KeyEnv))
	for style := range s.KeyEnv {
		out = append(out, style)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// Codex reads a custom endpoint from a model provider in its config, not from
// environment variables. Its spec carries the endpoint in these AO-owned
// variables, and the Codex adapter turns them into `-c model_providers...`
// launch overrides whose env_key names CodexAPIKeyEnv, so the key itself
// never appears on a command line.
const (
	CodexBaseURLEnv = "AO_CODEX_ENDPOINT_BASE_URL"
	CodexAPIKeyEnv  = "AO_CODEX_ENDPOINT_API_KEY" //nolint:gosec // G101: an environment variable name, not a credential.
	CodexModelEnv   = "AO_CODEX_ENDPOINT_MODEL"
)

// The model IDs a user added for an endpoint that does not list its own.
const (
	ClaudeModelListEnv = "AO_CLAUDE_ENDPOINT_MODELS"
	CodexModelListEnv  = "AO_CODEX_ENDPOINT_MODELS"
)

// MaxModels caps the model IDs one endpoint keeps.
const MaxModels = 50

// specs is the reviewed registry. Variable names come from each harness's own
// documentation; clients can never supply variable names.
var specs = map[string]Spec{
	"claude-code": {
		AgentID:    "claude-code",
		BaseURLEnv: "ANTHROPIC_BASE_URL",
		KeyEnv: map[AuthStyle]string{ //nolint:gosec // G101: environment variable names, not credentials.
			AuthBearer: "ANTHROPIC_AUTH_TOKEN",
			AuthAPIKey: "ANTHROPIC_API_KEY",
		},
		ClearEnv: []string{ //nolint:gosec // G101: environment variable names, not credentials.
			"CLAUDE_CODE_OAUTH_TOKEN",
			"CLAUDE_CODE_USE_BEDROCK",
			"CLAUDE_CODE_USE_VERTEX",
			"CLAUDE_CODE_USE_FOUNDRY",
		},
		DefaultAuthStyle: AuthBearer,
		ModelEnv:         "ANTHROPIC_MODEL",
		ModelListEnv:     ClaudeModelListEnv,
		// Claude Code's gateway check lists models the same way.
		ModelsPath:    "/v1/models",
		ModelsHeaders: map[string]string{"anthropic-version": "2023-06-01"},
		// Claude Code's model aliases, as its chat driver lists them.
		ReservedModelIDs: []string{"default", "sonnet", "opus", "haiku", "fable", "opus[1m]"},
	},
	"codex": {
		AgentID:    "codex",
		BaseURLEnv: CodexBaseURLEnv,
		// A Codex model provider sends its env_key as a bearer token.
		KeyEnv: map[AuthStyle]string{
			AuthBearer: CodexAPIKeyEnv,
		},
		// Credentials Codex would otherwise sign in with. A custom provider
		// ignores them, but blanking keeps a saved account's key out of the
		// session either way.
		ClearEnv: []string{ //nolint:gosec // G101: environment variable names, not credentials.
			"OPENAI_API_KEY",
			"CODEX_API_KEY",
			"CODEX_ACCESS_TOKEN",
		},
		DefaultAuthStyle: AuthBearer,
		ModelEnv:         CodexModelEnv,
		ModelListEnv:     CodexModelListEnv,
		// The base URL carries the API version, as Codex expects, so the
		// OpenAI-compatible listing sits right under it.
		ModelsPath: "/models",
	},
}

func (s Spec) envNames() []string {
	names := []string{s.BaseURLEnv}
	for _, style := range s.AuthStyles() {
		names = append(names, s.KeyEnv[style])
	}
	if s.ModelEnv != "" {
		names = append(names, s.ModelEnv)
	}
	return append(names, s.ClearEnv...)
}

// WithProjectEnv resolves endpoint settings from the store and project. A
// saved endpoint arrives already resolved by ProjectEnv, project values
// included and validated, and is returned as is, so the project is never
// read twice and the URL checked there is the URL the process runs with.
// Without one, the project's own endpoint variables apply. An active endpoint
// always blanks competing credentials and provider switches.
func (s Spec) WithProjectEnv(stored, project map[string]string, caseInsensitive bool) map[string]string {
	env := make(map[string]string, len(stored))
	maps.Copy(env, stored)
	if stored != nil {
		for _, name := range s.ClearEnv {
			env[name] = ""
		}
		return env
	}
	for _, name := range s.envNames() {
		if value, ok := project[name]; ok {
			env[name] = value
			continue
		}
		if caseInsensitive {
			for key, value := range project {
				if strings.EqualFold(key, name) {
					env[name] = value
					break
				}
			}
		}
	}
	if s.activeIn(env) {
		for _, name := range s.ClearEnv {
			env[name] = ""
		}
	}
	return env
}

func (s Spec) activeIn(env map[string]string) bool {
	if strings.TrimSpace(env[s.BaseURLEnv]) == "" {
		return false
	}
	for _, name := range s.KeyEnv {
		if strings.TrimSpace(env[name]) != "" {
			return true
		}
	}
	return false
}

// Lookup returns the spec for agentID.
func Lookup(agentID string) (Spec, bool) {
	spec, ok := specs[agentID]
	return spec, ok
}

// ProbeTarget is what an auth-style probe for a save would use.
type ProbeTarget struct {
	BaseURL string
	Key     string
	// SavedStyle is set when the save keeps the saved base URL and key: the
	// style that already works is kept, so a save that changes only the model
	// never re-probes, and a gateway that is briefly down cannot reset it.
	SavedStyle AuthStyle
	// SavedModel is the saved default model when the save keeps the saved base
	// URL, so editing the key keeps the model the user chose.
	SavedModel string
}

// AgentIDs lists every harness with a custom endpoint spec, sorted.
func AgentIDs() []string {
	ids := make([]string, 0, len(specs))
	for id := range specs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// UnusableMessage is the display-safe reason a saved endpoint cannot be used.
// Launches of the harness stop until the user replaces or removes it.
const UnusableMessage = "The saved custom endpoint can't be used. Edit it with a new API key, or remove it."

// Config is one harness's stored endpoint.
type Config struct {
	BaseURL   string    `json:"baseUrl"`
	AuthStyle AuthStyle `json:"authStyle"`
	APIKey    string    `json:"apiKey"`
	Model     string    `json:"model,omitempty"`
	// Models are model IDs the user added for an endpoint that does not list
	// its own. The default Model need not be among them.
	Models    []string  `json:"models,omitempty"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// Input is a requested change. An empty APIKey keeps the stored key, so the
// UI can edit the URL or model without the key ever round-tripping.
type Input struct {
	BaseURL   string    `json:"baseUrl" description:"Absolute http(s) provider endpoint URL."`
	AuthStyle AuthStyle `json:"authStyle,omitempty" enum:"bearer,api-key" description:"Credential form; defaults per harness."`
	APIKey    string    `json:"apiKey,omitempty" description:"API key; omit to keep the stored key."`
	Model     string    `json:"model,omitempty" description:"Default model. Omit it to keep the saved model or use the first model the endpoint lists."`
	Models    []string  `json:"models,omitempty" description:"Model IDs to offer for an endpoint that does not list its own. Omit it to keep the saved list while the base URL stays the same; an empty list clears it."`
}

// Status is the display-safe view of one harness's endpoint support.
type Status struct {
	Configured       bool        `json:"configured"`
	BaseURL          string      `json:"baseUrl,omitempty"`
	AuthStyle        AuthStyle   `json:"authStyle,omitempty" enum:"bearer,api-key"`
	Model            string      `json:"model,omitempty"`
	Models           []string    `json:"models,omitempty"`
	HasAPIKey        bool        `json:"hasApiKey"`
	AuthStyles       []AuthStyle `json:"authStyles"`
	DefaultAuthStyle AuthStyle   `json:"defaultAuthStyle" enum:"bearer,api-key"`
	Error            string      `json:"error,omitempty"`
	SupportsModel    bool        `json:"supportsModel"`
}

// ErrUnsupported reports a harness without a custom-endpoint spec.
var ErrUnsupported = errors.New("custom endpoint is not supported for this harness")

// ValidationError reports user-correctable input problems.
type ValidationError struct{ Message string }

func (e *ValidationError) Error() string { return e.Message }

// Store persists endpoint configs under root/<agentID>/endpoint.json.
type Store struct {
	root string
}

// ForDataDir returns the store under AO's data directory. An empty dataDir
// yields a disabled store rather than one rooted at a relative path.
func ForDataDir(dataDir string) *Store {
	if strings.TrimSpace(dataDir) == "" {
		return NewStore("")
	}
	return NewStore(filepath.Join(dataDir, "harness-endpoints"))
}

// NewStore returns a store rooted at root. A nil or empty-root store reports
// nothing configured and refuses writes.
func NewStore(root string) *Store {
	return &Store{root: strings.TrimSpace(root)}
}

const fileName = "endpoint.json"

func (s *Store) path(agentID string) (string, error) {
	if s == nil || s.root == "" {
		return "", errors.New("harness endpoint store is unavailable")
	}
	if _, ok := specs[agentID]; !ok {
		return "", ErrUnsupported
	}
	return filepath.Join(s.root, agentID, fileName), nil
}

// Load returns the stored config for agentID.
func (s *Store) Load(agentID string) (Config, bool, error) {
	if s == nil || s.root == "" {
		return Config{}, false, nil
	}
	path, err := s.path(agentID)
	if errors.Is(err, ErrUnsupported) {
		return Config{}, false, nil
	}
	if err != nil {
		return Config{}, false, err
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return Config{}, false, nil
	}
	if err != nil {
		return Config{}, false, errors.Errorf("read %s endpoint: %w", agentID, err)
	}
	var cfg Config
	if err := json.Unmarshal(data, &cfg); err != nil {
		return Config{}, false, errors.Errorf("parse %s endpoint: %w", agentID, err)
	}
	if strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.APIKey) == "" {
		return Config{}, false, errors.Errorf("parse %s endpoint: base URL and API key are required", agentID)
	}
	return cfg, true, nil
}

// Status returns the display-safe view for agentID. ok is false when the
// harness has no spec.
func (s *Store) Status(agentID string) (Status, bool, error) {
	spec, ok := specs[agentID]
	if !ok {
		return Status{}, false, nil
	}
	status := Status{
		AuthStyles:       spec.AuthStyles(),
		DefaultAuthStyle: spec.DefaultAuthStyle,
		SupportsModel:    spec.ModelEnv != "",
	}
	cfg, found, err := s.Load(agentID)
	if err != nil {
		// Launches stop on this config, so say so: the user can replace it
		// with a new key or remove it.
		status.Error = UnusableMessage
		return status, true, err
	}
	if found {
		status.Configured = true
		status.BaseURL = cfg.BaseURL
		status.AuthStyle = cfg.AuthStyle
		status.Model = cfg.Model
		status.Models = cfg.Models
		status.HasAPIKey = true
		if !secureEndpoint(cfg.BaseURL) {
			status.Error = UnusableMessage
		}
	}
	return status, true, nil
}

// ProbeTarget validates in for agentID and returns the base URL and key a save
// would store: the key from in, or the saved one when in leaves it empty. ok
// is false when there is no key to probe with.
func (s *Store) ProbeTarget(agentID string, in Input) (ProbeTarget, bool, error) {
	spec, supported := specs[agentID]
	if !supported {
		return ProbeTarget{}, false, ErrUnsupported
	}
	cfg, err := normalize(spec, in)
	if err != nil {
		return ProbeTarget{}, false, err
	}
	// Load reports nothing saved when the saved file is unreadable too: there
	// is no key to probe with, and Save itself reports the missing key.
	existing, saved, _ := s.Load(agentID)
	sameURL := saved && canonicalBaseURL(existing.BaseURL) == cfg.BaseURL
	if cfg.APIKey != "" {
		target := ProbeTarget{BaseURL: cfg.BaseURL, Key: cfg.APIKey}
		if sameURL {
			target.SavedModel = existing.Model
		}
		return target, true, nil
	}
	if !saved {
		return ProbeTarget{}, false, nil
	}
	// The saved key was given for the saved endpoint's host. A new host gets
	// it only when the user types it again, so nothing is sent to it first.
	if !sameOrigin(existing.BaseURL, cfg.BaseURL) {
		return ProbeTarget{}, false, errKeyForNewOrigin()
	}
	target := ProbeTarget{BaseURL: cfg.BaseURL, Key: existing.APIKey}
	if sameURL {
		target.SavedStyle = existing.AuthStyle
		target.SavedModel = existing.Model
	}
	return target, true, nil
}

// pathLocks serializes writes to one endpoint file. Callers build a new Store
// per request, so the lock is keyed by file path, not held on the Store.
var pathLocks sync.Map // map[string]*sync.Mutex

// lockPath locks path for a whole read-modify-write and returns its unlock.
func lockPath(path string) func() {
	key := filepath.Clean(path)
	if abs, err := filepath.Abs(key); err == nil {
		key = abs
	}
	mu, _ := pathLocks.LoadOrStore(key, &sync.Mutex{})
	m, ok := mu.(*sync.Mutex)
	if !ok {
		panic("harnessendpoint: path lock is not a *sync.Mutex")
	}
	m.Lock()
	return m.Unlock
}

// Save validates in and stores it for agentID, keeping the stored key when
// in.APIKey is empty.
func (s *Store) Save(agentID string, in Input, now time.Time) (Status, error) {
	spec, ok := specs[agentID]
	if !ok {
		return Status{}, ErrUnsupported
	}
	path, err := s.path(agentID)
	if err != nil {
		return Status{}, err
	}
	// Hold the lock from reading the stored key to writing, so an update that
	// keeps the key cannot write back one a concurrent save just rotated.
	defer lockPath(path)()
	cfg, err := normalize(spec, in)
	if err != nil {
		return Status{}, err
	}
	existing, found, err := s.Load(agentID)
	if err != nil {
		// An unreadable config only blocks an update that must keep its key;
		// a complete replacement with a new key repairs it.
		if cfg.APIKey == "" {
			return Status{}, err
		}
		found = false
	}
	if cfg.APIKey == "" {
		if !found {
			return Status{}, &ValidationError{Message: "An API key is required."}
		}
		// Checked again under the lock: another save may have changed the
		// saved endpoint since the caller probed it.
		if !sameOrigin(existing.BaseURL, cfg.BaseURL) {
			return Status{}, errKeyForNewOrigin()
		}
		cfg.APIKey = existing.APIKey
	}
	// A save that leaves the list out keeps it while the base URL stays: the
	// IDs name models of that endpoint.
	if in.Models == nil && found && strings.TrimRight(existing.BaseURL, "/") == cfg.BaseURL {
		cfg.Models = existing.Models
	}
	cfg.UpdatedAt = now.UTC()
	data, err := json.MarshalIndent(cfg, "", "  ") //nolint:gosec // G117: Config intentionally persists the user's API key to an owner-only 0600 file so launches can pass it to the harness.
	if err != nil {
		return Status{}, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return Status{}, errors.Errorf("create %s endpoint dir: %w", agentID, err)
	}
	if err := writeFileAtomic(path, data); err != nil {
		return Status{}, errors.Errorf("write %s endpoint: %w", agentID, err)
	}
	status, _, err := s.Status(agentID)
	return status, err
}

// Delete removes agentID's stored endpoint. Deleting a missing config is not
// an error.
func (s *Store) Delete(agentID string) error {
	path, err := s.path(agentID)
	if err != nil {
		return err
	}
	defer lockPath(path)()
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return errors.Errorf("delete %s endpoint: %w", agentID, err)
	}
	return nil
}

// Configured reports whether agentID has a usable stored endpoint.
func (s *Store) Configured(agentID string) (bool, error) {
	_, found, err := s.Load(agentID)
	return found, err
}

// Env returns the variables a session of agentID should receive for its
// configured endpoint, or nil when none is configured. The key variable of
// every other auth style and each ClearEnv variable map to "" so a credential
// from the daemon's environment or a bound account is not used instead of, or
// sent alongside, the configured one. WithProjectEnv applies project overrides
// while preserving the ClearEnv blanks.
func (s *Store) Env(agentID string) (map[string]string, error) {
	spec, ok := specs[agentID]
	if !ok {
		return nil, nil
	}
	cfg, found, err := s.Load(agentID)
	if err != nil || !found {
		return nil, err
	}
	if !secureEndpoint(cfg.BaseURL) {
		return nil, errors.Errorf("%s endpoint would send its key in cleartext", agentID)
	}
	style := cfg.AuthStyle
	if _, ok := spec.KeyEnv[style]; !ok {
		style = spec.DefaultAuthStyle
	}
	env := map[string]string{
		spec.BaseURLEnv:    cfg.BaseURL,
		spec.KeyEnv[style]: cfg.APIKey,
	}
	for other, name := range spec.KeyEnv {
		if other != style {
			env[name] = ""
		}
	}
	for _, name := range spec.ClearEnv {
		env[name] = ""
	}
	if spec.ModelEnv != "" && cfg.Model != "" {
		env[spec.ModelEnv] = cfg.Model
	}
	if spec.ModelListEnv != "" && len(cfg.Models) > 0 {
		env[spec.ModelListEnv] = strings.Join(cfg.Models, ",")
	}
	return env, nil
}

// ModelList returns the model IDs an endpoint offers when it lists none of
// its own: the default model first, then the IDs the user added, without
// duplicates or the harness's own aliases. env is the endpoint's launch
// environment.
func (s Spec) ModelList(env map[string]string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] || s.reservedModel(id) {
			return
		}
		seen[id] = true
		out = append(out, id)
	}
	if s.ModelEnv != "" {
		add(env[s.ModelEnv])
	}
	if s.ModelListEnv != "" {
		for _, id := range strings.Split(env[s.ModelListEnv], ",") {
			add(id)
		}
	}
	return out
}

// ErrIncompleteOverride reports a project that points a harness at a different
// endpoint than the one the user saved, without the credential that endpoint
// needs. The launch stops rather than send the saved key, or any other
// credential, to that gateway.
var ErrIncompleteOverride = errors.New("project overrides the custom endpoint's base URL without an API key")

// ProjectEnv returns the complete endpoint environment a launch of agentID
// receives with the project's env, already resolved: callers apply it as is,
// over everything else, and never look the project's values up again. That
// way the URL validated here is the URL the process runs with.
//
// The project may set the endpoint's own variables (URL, key, model). Another
// origin than the saved one needs a key of its own, so the saved key never
// reaches a gateway it was not given for; without one the launch stops with
// ErrIncompleteOverride. ClearEnv variables stay blank whatever the project
// sets, so a provider switch such as CLAUDE_CODE_USE_BEDROCK cannot route the
// harness away from the endpoint. With caseInsensitive (Windows), two
// spellings of one variable with different values stop the launch too, since
// the process could receive either.
func (s *Store) ProjectEnv(agentID string, projectEnv map[string]string, caseInsensitive bool) (map[string]string, error) {
	env, err := s.Env(agentID)
	if err != nil || len(env) == 0 {
		return env, err
	}
	spec := specs[agentID]
	lookup := func(name string) (string, bool, error) {
		value, set := "", false
		for key, configured := range projectEnv {
			if key != name && (!caseInsensitive || !strings.EqualFold(key, name)) {
				continue
			}
			if set && configured != value {
				return "", false, errors.Errorf("%w: the project sets %s more than once with different letter case; keep one spelling", ErrIncompleteOverride, name)
			}
			value, set = configured, true
		}
		return value, set, nil
	}
	projectURL, urlSet, err := lookup(spec.BaseURLEnv)
	if err != nil {
		return nil, err
	}
	keys := make(map[string]string, len(spec.KeyEnv))
	hasKey := false
	for _, name := range spec.KeyEnv {
		value, set, err := lookup(name)
		if err != nil {
			return nil, err
		}
		if set {
			keys[name] = value
			hasKey = hasKey || strings.TrimSpace(value) != ""
		}
	}
	if urlSet && !sameOrigin(projectURL, env[spec.BaseURLEnv]) {
		if !hasKey {
			return nil, errors.Errorf("%w: set %s for %s or remove %s from the project", ErrIncompleteOverride, keyEnvNames(spec), agentID, spec.BaseURLEnv)
		}
		// Another gateway: only the project's own key goes with it, and the
		// saved endpoint's model, which names a model of the saved gateway.
		for _, name := range spec.KeyEnv {
			env[name] = ""
		}
		if spec.ModelEnv != "" {
			delete(env, spec.ModelEnv)
		}
		if spec.ModelListEnv != "" {
			delete(env, spec.ModelListEnv)
		}
	}
	// The added model IDs name models of the saved base URL, so another path
	// on the same host drops them too, as Save does; the key may still go there.
	if urlSet && spec.ModelListEnv != "" && strings.TrimRight(strings.TrimSpace(projectURL), "/") != strings.TrimRight(env[spec.BaseURLEnv], "/") {
		delete(env, spec.ModelListEnv)
	}
	for name, value := range keys {
		env[name] = value
	}
	if urlSet {
		env[spec.BaseURLEnv] = projectURL
	}
	if spec.ModelEnv != "" {
		model, set, err := lookup(spec.ModelEnv)
		if err != nil {
			return nil, err
		}
		if set {
			env[spec.ModelEnv] = model
		}
	}
	for _, name := range spec.ClearEnv {
		env[name] = ""
	}
	return env, nil
}

// errKeyForNewOrigin refuses to move a saved key to another scheme, host or
// port without the user entering it again.
func errKeyForNewOrigin() error {
	return &ValidationError{Message: "Enter the API key again to use it with a different host."}
}

// sameOrigin reports whether two base URLs reach the same scheme, host and
// port, where a key saved for one is safe to send to the other.
func sameOrigin(a, b string) bool {
	left, errA := url.Parse(strings.TrimSpace(a))
	right, errB := url.Parse(strings.TrimSpace(b))
	if errA != nil || errB != nil || left.Host == "" || right.Host == "" {
		return false
	}
	return strings.EqualFold(left.Scheme, right.Scheme) &&
		strings.EqualFold(left.Hostname(), right.Hostname()) &&
		effectivePort(left) == effectivePort(right)
}

func effectivePort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	}
	return ""
}

func keyEnvNames(spec Spec) string {
	names := make([]string, 0, len(spec.KeyEnv))
	for _, name := range spec.KeyEnv {
		names = append(names, name)
	}
	sort.Strings(names)
	return strings.Join(names, " or ")
}

func normalize(spec Spec, in Input) (Config, error) {
	baseURL := strings.TrimSpace(in.BaseURL)
	apiKey := strings.TrimSpace(in.APIKey)
	model := strings.TrimSpace(in.Model)
	for _, value := range []string{baseURL, apiKey, model} {
		if strings.ContainsAny(value, "\r\n\x00") {
			return Config{}, &ValidationError{Message: "Values must be a single line."}
		}
	}
	if baseURL == "" {
		return Config{}, &ValidationError{Message: "A base URL is required."}
	}
	parsed, err := url.Parse(baseURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return Config{}, &ValidationError{Message: "The base URL must be an absolute http:// or https:// URL."}
	}
	if parsed.Scheme == "http" && !isLoopbackHost(parsed.Hostname()) {
		return Config{}, &ValidationError{Message: "Use https:// for a remote endpoint. http:// is allowed only for localhost, so the API key never crosses the network in cleartext."}
	}
	if parsed.User != nil {
		return Config{}, &ValidationError{Message: "Put credentials in the API key field, not the base URL."}
	}
	// A harness whose requests start with an API version adds it itself, so a
	// base URL that already ends with it sends every request to a doubled path
	// such as /v1/v1/messages, which no endpoint serves.
	if version := spec.apiVersionSegment(); version != "" && strings.HasSuffix(strings.TrimRight(parsed.Path, "/"), version) {
		return Config{}, &ValidationError{Message: fmt.Sprintf("Remove %s from the end of the base URL. This harness adds %s to every request itself.", version, version)}
	}
	style := in.AuthStyle
	if style == "" {
		style = spec.DefaultAuthStyle
	}
	if _, ok := spec.KeyEnv[style]; !ok {
		return Config{}, &ValidationError{Message: fmt.Sprintf("Unsupported auth style %q.", style)}
	}
	if model != "" && spec.ModelEnv == "" {
		return Config{}, &ValidationError{Message: "This harness does not support a model override here."}
	}
	if strings.ContainsAny(model, " \t") {
		return Config{}, &ValidationError{Message: "The model name must not contain spaces."}
	}
	models, err := normalizeModels(spec, in.Models)
	if err != nil {
		return Config{}, err
	}
	return Config{
		BaseURL:   canonicalBaseURL(baseURL),
		AuthStyle: style,
		APIKey:    apiKey,
		Model:     model,
		Models:    models,
	}, nil
}

// normalizeModels trims and de-duplicates the added model IDs, keeping their
// order. nil stays nil, so a save that leaves the list out keeps the saved one.
func normalizeModels(spec Spec, in []string) ([]string, error) {
	if in == nil {
		return nil, nil
	}
	out := make([]string, 0, len(in))
	if len(in) > 0 && spec.ModelListEnv == "" {
		return nil, &ValidationError{Message: "This harness does not support a model list here."}
	}
	seen := make(map[string]bool, len(in))
	for _, raw := range in {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			continue
		}
		if strings.IndexFunc(id, unicode.IsSpace) >= 0 || strings.ContainsAny(id, "\x00,") {
			return nil, &ValidationError{Message: "A model ID must be one word, without spaces or commas."}
		}
		if len(id) > 256 {
			return nil, &ValidationError{Message: "A model ID must be at most 256 characters."}
		}
		if spec.reservedModel(id) {
			return nil, &ValidationError{Message: fmt.Sprintf("%q is the harness's own model alias. Add the endpoint's model ID instead.", id)}
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) > MaxModels {
		return nil, &ValidationError{Message: fmt.Sprintf("Add at most %d model IDs.", MaxModels)}
	}
	return out, nil
}

// secureEndpoint reports whether baseURL keeps a key off the network in
// cleartext: https anywhere, or http to a loopback host.
func secureEndpoint(baseURL string) bool {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	switch parsed.Scheme {
	case "https":
		return parsed.Host != ""
	case "http":
		return isLoopbackHost(parsed.Hostname())
	}
	return false
}

// canonicalBaseURL drops trailing slashes and the empty query or fragment
// marker a copied URL can end with ("…/v1?", "…/v1#"). Request paths are
// appended to the base URL as text, so a kept marker would turn "/models" into
// the query or fragment instead of the path. Non-empty components are kept.
func canonicalBaseURL(baseURL string) string {
	for {
		trimmed := strings.TrimRight(baseURL, "/")
		if parsed, err := url.Parse(trimmed); err == nil {
			switch {
			case strings.HasSuffix(trimmed, "#") && parsed.Fragment == "":
				trimmed = strings.TrimSuffix(trimmed, "#")
			case strings.HasSuffix(trimmed, "?") && parsed.RawQuery == "" && parsed.Fragment == "":
				trimmed = strings.TrimSuffix(trimmed, "?")
			}
		}
		if trimmed == baseURL {
			return baseURL
		}
		baseURL = trimmed
	}
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// writeFileAtomic writes data owner-only via a same-directory temp file and
// rename, so a crash cannot leave a truncated config and the key is never
// readable by other users, even briefly (CreateTemp opens files 0600).
func writeFileAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".endpoint-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }() // no-op once renamed
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
