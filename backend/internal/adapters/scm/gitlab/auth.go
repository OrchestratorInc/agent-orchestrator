package gitlab

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"gopkg.in/yaml.v3"
)

// TokenSource yields a GitLab private token on demand. Production wires this
// to EnvTokenSource or GLabTokenSource; tests inject StaticTokenSource.
type TokenSource interface {
	Token(ctx context.Context) (string, error)
}

// tokenInvalidator is the optional capability of dropping a cached token so
// the next call re-fetches it. The Client invokes this whenever GitLab
// responds with an auth-class failure.
type tokenInvalidator interface {
	InvalidateToken()
}

// ErrNoToken is returned when no token source could yield a non-empty token.
var ErrNoToken = errors.New("gitlab scm: no token configured")

// ErrAuthFailed is returned when GitLab rejects the supplied token (401/403).
var ErrAuthFailed = errors.New("gitlab scm: authentication failed")

// StaticTokenSource is a literal token, typically used in tests.
type StaticTokenSource string

// Token returns the literal token value, trimmed of whitespace.
func (s StaticTokenSource) Token(context.Context) (string, error) {
	t := strings.TrimSpace(string(s))
	if t == "" {
		return "", ErrNoToken
	}
	return t, nil
}

// EnvTokenSource reads the first non-empty value from the listed env vars,
// falling back to GITLAB_TOKEN. Order matters: a project-scoped variable
// (AO_GITLAB_TOKEN) should win over the global default.
type EnvTokenSource struct {
	EnvVars []string
}

// Token returns the first non-empty value from the configured env vars,
// falling back to GITLAB_TOKEN.
func (s EnvTokenSource) Token(context.Context) (string, error) {
	for _, name := range s.EnvVars {
		if v := strings.TrimSpace(os.Getenv(name)); v != "" {
			return v, nil
		}
	}
	if v := strings.TrimSpace(os.Getenv("GITLAB_TOKEN")); v != "" {
		return v, nil
	}
	return "", ErrNoToken
}

// FallbackTokenSource tries each source in order, returning the first token.
type FallbackTokenSource []TokenSource

// Token tries each source in order, returning the first successful token.
func (s FallbackTokenSource) Token(ctx context.Context) (string, error) {
	var firstErr error
	for _, src := range s {
		if src == nil {
			continue
		}
		tok, err := src.Token(ctx)
		if err == nil {
			return tok, nil
		}
		if errors.Is(err, ErrNoToken) {
			continue
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		return "", firstErr
	}
	return "", ErrNoToken
}

// InvalidateToken clears cached tokens in all sub-sources that support it.
func (s FallbackTokenSource) InvalidateToken() {
	for _, src := range s {
		if inv, ok := src.(tokenInvalidator); ok {
			inv.InvalidateToken()
		}
	}
}

const defaultGLabTokenCacheTTL = 5 * time.Minute

// GLabTokenSource shells out to `glab auth status --show-token` when env vars
// are not configured. It memoizes the result for TokenTTL.
type GLabTokenSource struct {
	GLab     func(ctx context.Context) (string, error)
	TokenTTL time.Duration
	Clock    func() time.Time

	mu        sync.Mutex
	token     string
	expiresAt time.Time
}

// Token returns the cached glab token, re-fetching via `glab auth status` when
// the cache expires.
func (s *GLabTokenSource) Token(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if s.token != "" && now.Before(s.expiresAt) {
		return s.token, nil
	}
	run := s.GLab
	if run == nil {
		run = glabAuthToken
	}
	out, err := run(ctx)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(out)
	if token == "" {
		return "", ErrNoToken
	}
	s.token = token
	s.expiresAt = now.Add(s.ttl())
	return token, nil
}

// InvalidateToken clears the cached glab token so the next call re-fetches.
func (s *GLabTokenSource) InvalidateToken() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.token = ""
	s.expiresAt = time.Time{}
}

func (s *GLabTokenSource) now() time.Time {
	if s.Clock != nil {
		return s.Clock()
	}
	return time.Now()
}

func (s *GLabTokenSource) ttl() time.Duration {
	if s.TokenTTL > 0 {
		return s.TokenTTL
	}
	return defaultGLabTokenCacheTTL
}

// glabAuthToken runs `glab auth status --show-token` and parses the token from
// the output. Unlike `gh auth token` (which prints just the token), glab does not
// have a token-only subcommand — `glab auth status --show-token` prints a
// multi-line status block that includes a line like:
//
//	✓ Token found: glpat-xxxxxxxxxxxxxxxx
//
// If glab is not installed or explicitly reports no configured credentials,
// ErrNoToken is returned so the GitLab provider is silently disabled.
// Transient failures (timeouts, network/CLI errors) fall back to a bounded
// local glab config lookup and otherwise return a non-ErrNoToken error so the
// observer retries instead of permanently disabling.
func glabAuthToken(ctx context.Context) (string, error) {
	return glabAuthTokenWith(ctx, func(ctx context.Context) ([]byte, error) {
		// glab writes auth status output to stderr, not stdout — use CombinedOutput
		// to capture both streams so the token is not lost.
		return aoprocess.CommandContext(ctx, "glab", "auth", "status", "--show-token").CombinedOutput()
	}, glabConfigToken)
}

func glabAuthTokenWith(
	ctx context.Context,
	run func(context.Context) ([]byte, error),
	localFallback func() string,
) (string, error) {
	out, err := run(ctx)
	token := parseGLabTokenLine(string(out))
	if token != "" {
		return token, nil
	}
	if err == nil {
		return "", ErrNoToken
	}
	if isGLabConfirmedNoToken(ctx, out, err) {
		return "", ErrNoToken
	}
	if localFallback != nil {
		if fallbackToken := strings.TrimSpace(localFallback()); fallbackToken != "" {
			return fallbackToken, nil
		}
	}
	return "", fmt.Errorf("gitlab scm: glab auth status probe failed: %w", err)
}

func isGLabConfirmedNoToken(ctx context.Context, out []byte, err error) bool {
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
		return true
	}
	if ctx.Err() != nil {
		return false
	}
	lower := strings.ToLower(string(out))
	for _, marker := range []string{
		"not logged in",
		"no token",
		"no accounts",
		"no hosts",
		"none of the git hosts",
		"not authenticated",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

const maxGLabConfigBytes = 64 * 1024

func glabConfigToken() string {
	for _, path := range glabConfigPaths() {
		if tok := readGLabConfigToken(path); tok != "" {
			return tok
		}
	}
	return ""
}

func glabConfigPaths() []string {
	var paths []string
	if dir := strings.TrimSpace(os.Getenv("GLAB_CONFIG_DIR")); dir != "" {
		paths = append(paths, filepath.Join(dir, "config.yml"))
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
		paths = append(paths, filepath.Join(xdg, "glab-cli", "config.yml"))
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		paths = append(paths, filepath.Join(cfgDir, "glab-cli", "config.yml"))
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		paths = append(paths, filepath.Join(home, ".config", "glab-cli", "config.yml"))
	}
	return paths
}

func readGLabConfigToken(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()

	data, err := io.ReadAll(io.LimitReader(f, maxGLabConfigBytes))
	if err != nil {
		return ""
	}
	var cfg struct {
		Hosts map[string]struct {
			Token      string `yaml:"token"`
			OAuthToken string `yaml:"oauth_token"`
		} `yaml:"hosts"`
	}
	if err := yaml.Unmarshal(data, &cfg); err != nil || len(cfg.Hosts) == 0 {
		return ""
	}

	pick := func(host string) string {
		entry, ok := cfg.Hosts[host]
		if !ok {
			return ""
		}
		if tok := strings.TrimSpace(entry.Token); tok != "" {
			return tok
		}
		return strings.TrimSpace(entry.OAuthToken)
	}

	for _, envKey := range []string{"GITLAB_HOST", "GLAB_HOST"} {
		if host := strings.TrimSpace(os.Getenv(envKey)); host != "" {
			if tok := pick(host); tok != "" {
				return tok
			}
		}
	}
	if tok := pick("gitlab.com"); tok != "" {
		return tok
	}
	hosts := make([]string, 0, len(cfg.Hosts))
	for h := range cfg.Hosts {
		hosts = append(hosts, h)
	}
	sort.Strings(hosts)
	for _, h := range hosts {
		if tok := pick(h); tok != "" {
			return tok
		}
	}
	return ""
}

// parseGLabTokenLine extracts the token value from `glab auth status --show-token`
// output. The token appears on a line containing "Token" followed by a colon
// and the token value (e.g. "✓ Token found: glpat-xxx"). The function scans
// all lines so it is robust against reordering of fields or checkmark prefixes
// in future glab versions.
func parseGLabTokenLine(output string) string {
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		// Match any line containing "Token" — handles both "Token: xxx"
		// and "✓ Token found: xxx" formats across glab versions.
		tokenIdx := strings.Index(line, "Token")
		if tokenIdx < 0 {
			continue
		}
		// Find the colon after "Token" and take everything after it.
		colonIdx := strings.Index(line[tokenIdx:], ":")
		if colonIdx < 0 {
			continue
		}
		val := strings.TrimSpace(line[tokenIdx+colonIdx+1:])
		if val != "" {
			return val
		}
	}
	return ""
}
