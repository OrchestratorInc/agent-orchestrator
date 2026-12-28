package gitlab

import (
	"context"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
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
func normalizeGLabHost(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.Contains(raw, "://") {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			return strings.ToLower(u.Host)
		}
	}
	host, _, _ := strings.Cut(raw, "/")
	return strings.ToLower(strings.TrimSpace(host))
}

func glabTargetHosts() []string {
	for _, envKey := range []string{"GITLAB_HOST", "GLAB_HOST"} {
		if host := normalizeGLabHost(os.Getenv(envKey)); host != "" {
			return []string{host}
		}
	}
	hosts := []string{"gitlab.com"}
	seen := map[string]bool{"gitlab.com": true}
	for _, raw := range strings.Split(os.Getenv("AO_GITLAB_ALLOWED_HOSTS"), ",") {
		host := normalizeGLabHost(raw)
		if host != "" && !seen[host] {
			seen[host] = true
			hosts = append(hosts, host)
		}
	}
	return hosts
}

func glabAuthArgs(hosts []string) []string {
	args := []string{"auth", "status", "--show-token"}
	if len(hosts) == 1 {
		args = append(args, "--hostname", hosts[0])
	}
	return args
}

func glabAuthToken(ctx context.Context) (string, error) {
	args := glabAuthArgs(glabTargetHosts())
	return glabAuthTokenWith(ctx, func(ctx context.Context) ([]byte, error) {
		// glab writes auth status output to stderr, not stdout — use CombinedOutput
		// to capture both streams so the token is not lost.
		return aoprocess.CommandContext(ctx, "glab", args...).CombinedOutput()
	}, glabConfigToken)
}

func glabAuthTokenWith(
	ctx context.Context,
	run func(context.Context) ([]byte, error),
	localFallback func() string,
) (string, error) {
	out, err := run(ctx)
	token, unauthorized := parseGLabTokenStatus(string(out), glabTargetHosts(), err != nil)
	if token != "" {
		return token, nil
	}
	if unauthorized {
		return "", ErrAuthFailed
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
	return "", errors.Errorf("gitlab scm: glab auth status probe failed: %w", err)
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
		"no gitlab instances",
		"none of the git hosts",
		"not authenticated",
		"has not been authenticated",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

const maxGLabConfigBytes = 64 * 1024

func glabConfigToken() string {
	path := effectiveGLabConfigPath()
	if path == "" {
		return ""
	}
	return readGLabConfigToken(path)
}

func effectiveGLabConfigPath() string {
	if dir := strings.TrimSpace(os.Getenv("GLAB_CONFIG_DIR")); dir != "" {
		return filepath.Join(dir, "config.yml")
	}
	var candidates []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates, filepath.Join(home, ".config", "glab-cli", "config.yml"))
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
		candidates = append(candidates, filepath.Join(xdg, "glab-cli", "config.yml"))
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		candidates = append(candidates, filepath.Join(cfgDir, "glab-cli", "config.yml"))
	}
	for _, p := range candidates {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return ""
}

func readGLabConfigToken(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()

	data, err := io.ReadAll(io.LimitReader(f, maxGLabConfigBytes+1))
	if err != nil || len(data) > maxGLabConfigBytes {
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

	for _, host := range glabTargetHosts() {
		if tok := pick(host); tok != "" {
			return tok
		}
	}
	return ""
}

// parseGLabTokenLine extracts the token value from `glab auth status --show-token`
// output. The token appears on a line whose label is "Token:" or "Token found:"
// (e.g. "✓ Token found: glpat-xxx").
func parseGLabTokenLine(output string) string {
	tok, _ := parseGLabTokenStatus(output, nil, false)
	return tok
}

func isGLabUnauthorizedLine(line string) bool {
	lower := strings.ToLower(line)
	return strings.Contains(lower, "401 unauthorized") ||
		strings.Contains(lower, ": 401 ") ||
		strings.Contains(lower, "status 401") ||
		strings.Contains(lower, "invalid_token")
}

func parseGLabTokenStatus(output string, targetHosts []string, rejectUnauthorized bool) (string, bool) {
	allowed := make(map[string]bool, len(targetHosts))
	for _, h := range targetHosts {
		allowed[strings.ToLower(h)] = true
	}
	byHost := make(map[string]string, len(targetHosts))
	unauthByHost := make(map[string]bool, len(targetHosts))
	var hostOrder []string
	var unscopedToken string
	var unscopedUnauth bool
	currentHost := ""
	for _, line := range strings.Split(output, "\n") {
		trimmed := strings.TrimLeftFunc(strings.TrimSpace(line), func(r rune) bool {
			return !unicode.IsLetter(r)
		})
		if rest, ok := strings.CutPrefix(trimmed, "Hostname:"); ok {
			currentHost = strings.ToLower(strings.TrimSpace(rest))
			continue
		}
		if rest, ok := strings.CutPrefix(trimmed, "Logged in to "); ok {
			if fields := strings.Fields(rest); len(fields) > 0 {
				currentHost = strings.ToLower(fields[0])
			}
			continue
		}
		if host, ok := parseGLabBareHostHeading(line); ok {
			currentHost = host
			continue
		}
		if val := parseGLabTokenValue(trimmed); val != "" {
			if currentHost == "" {
				if unscopedToken == "" {
					unscopedToken = val
				}
				continue
			}
			if len(targetHosts) == 0 || allowed[currentHost] {
				if _, exists := byHost[currentHost]; !exists {
					byHost[currentHost] = val
					hostOrder = append(hostOrder, currentHost)
				}
			}
			continue
		}
		if isGLabUnauthorizedLine(trimmed) {
			if currentHost == "" {
				unscopedUnauth = true
			} else if len(targetHosts) == 0 || allowed[currentHost] {
				unauthByHost[currentHost] = true
			}
		}
	}
	if len(targetHosts) == 0 {
		if unscopedToken != "" && (!rejectUnauthorized || !unscopedUnauth) {
			return unscopedToken, false
		}
		for _, h := range hostOrder {
			if rejectUnauthorized && unauthByHost[h] {
				continue
			}
			if tok := byHost[h]; tok != "" {
				return tok, false
			}
		}
		return "", rejectUnauthorized && (unscopedUnauth || len(unauthByHost) > 0)
	}
	sawUnauth := false
	for _, h := range targetHosts {
		key := strings.ToLower(h)
		if rejectUnauthorized && unauthByHost[key] {
			sawUnauth = true
			continue
		}
		if tok := byHost[key]; tok != "" {
			return tok, false
		}
	}
	if unscopedToken != "" && (!rejectUnauthorized || !unscopedUnauth) {
		return unscopedToken, false
	}
	return "", sawUnauth || (rejectUnauthorized && unscopedUnauth)
}

func parseGLabBareHostHeading(line string) (string, bool) {
	if line == "" || line[0] == ' ' || line[0] == '\t' {
		return "", false
	}
	raw := strings.TrimSpace(line)
	if raw == "" || strings.ContainsAny(raw, " \t") {
		return "", false
	}
	host := raw
	if h, port, hasColon := strings.Cut(raw, ":"); hasColon {
		if port == "" {
			return "", false
		}
		for _, r := range port {
			if r < '0' || r > '9' {
				return "", false
			}
		}
		host = h
	}
	if host == "" {
		return "", false
	}
	for i, r := range host {
		isAlphaNum := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
		if !isAlphaNum && r != '.' && r != '-' {
			return "", false
		}
		if i == 0 && !isAlphaNum {
			return "", false
		}
	}
	return strings.ToLower(raw), true
}

func parseGLabTokenValue(trimmed string) string {
	for _, prefix := range []string{"Token found:", "Token:"} {
		if rest, ok := strings.CutPrefix(trimmed, prefix); ok {
			return strings.TrimSpace(rest)
		}
	}
	if rest, ok := strings.CutPrefix(trimmed, "Token found in "); ok {
		if _, val, ok := strings.Cut(rest, ":"); ok {
			return strings.TrimSpace(val)
		}
	}
	return ""
}
