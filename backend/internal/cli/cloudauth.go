package cli

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/charmbracelet/x/term"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

// defaultCloudURL is AO Cloud's production API, used when neither --cloud-url,
// AO_CLOUD_URL nor the daemon's settings name another.
const defaultCloudURL = "https://api.aoagents.dev"

const (
	cloudCLIAuthFile = "cloud-cli-auth.json"
	cloudCLIAuthLock = "cloud-cli-auth.lock"
	// An access token this close to expiry is refreshed before it is used.
	cloudTokenRefreshMargin = 60 * time.Second
)

// errCloudSignedOut means there is no usable `ao cloud` sign-in.
var errCloudSignedOut = errors.New("not signed in to Orchestrator Cloud; run `ao cloud login`")

// cloudCLIAuth is the `ao cloud` sign-in, kept apart from the desktop's: WorkOS
// rotates refresh tokens, so two holders of one would sign each other out.
//
// Where AO Cloud offers CLI tokens, the sign-in holds only AO's own: an aoc_
// access token (1 hour) and an aor_ refresh token in CLIRefreshToken that
// rotates on every use; RefreshToken (WorkOS) is then empty. A sign-in
// without them (older files, or an AO Cloud that answers 404
// CLI_AUTH_DISABLED) holds WorkOS tokens as before and moves to CLI tokens
// once AO Cloud offers them.
type cloudCLIAuth struct {
	Version      int    `json:"version,omitempty"`
	CloudURL     string `json:"cloudUrl"`
	ClientID     string `json:"clientId"`
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	UserID       string `json:"userId"`
	UserEmail    string `json:"userEmail"`
	ActiveOrgID  string `json:"activeOrgId"`
	// ActiveOrgKind is the active organization's kind (personal, team,
	// enterprise), kept for usage counts.
	ActiveOrgKind         string    `json:"activeOrgKind,omitempty"`
	AccessTokenExpiresAt  time.Time `json:"accessTokenExpiresAt,omitzero"`
	CLIRefreshToken       string    `json:"cliRefreshToken,omitempty"`
	RefreshTokenExpiresAt time.Time `json:"refreshTokenExpiresAt,omitzero"`
	CLISessionID          string    `json:"cliSessionId,omitempty"`
	// CLIAuthCheckedAt is when a WorkOS sign-in last heard that this AO
	// Cloud has no CLI tokens; it asks again a day later.
	CLIAuthCheckedAt time.Time `json:"cliAuthCheckedAt,omitzero"`
}

// cliTokens reports a sign-in that holds AO CLI tokens.
func (a cloudCLIAuth) cliTokens() bool {
	return strings.HasPrefix(a.AccessToken, cliAccessTokenPrefix) && a.CLIRefreshToken != ""
}

// authKind names how the sign-in authenticates, for usage counts.
func (a cloudCLIAuth) authKind() string {
	if a.cliTokens() {
		return authKindCLIToken
	}
	return authKindWorkOS
}

func workOSClientID() string {
	if id := strings.TrimSpace(os.Getenv("AO_WORKOS_CLIENT_ID")); id != "" {
		return id
	}
	return defaultWorkOSClientID
}

// cloudStateDir is where the `ao cloud` sign-in lives: the AO state root, so
// an isolated AO_DATA_DIR keeps its own.
func cloudStateDir() (string, error) {
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	return cfg.StateDir, nil
}

func cloudAuthPath() (string, error) {
	dir, err := cloudStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, cloudCLIAuthFile), nil
}

// loadCloudAuth reads the saved sign-in; a missing one is errCloudSignedOut.
func loadCloudAuth() (cloudCLIAuth, error) {
	path, err := cloudAuthPath()
	if err != nil {
		return cloudCLIAuth{}, err
	}
	data, err := os.ReadFile(path) // #nosec G304 -- fixed file under the AO state dir.
	if errors.Is(err, os.ErrNotExist) {
		return cloudCLIAuth{}, errCloudSignedOut
	}
	if err != nil {
		return cloudCLIAuth{}, err
	}
	var auth cloudCLIAuth
	if err := json.Unmarshal(data, &auth); err != nil || auth.AccessToken == "" || auth.CloudURL == "" {
		return cloudCLIAuth{}, errCloudSignedOut
	}
	return auth, nil
}

// saveCloudAuth replaces the saved sign-in atomically, readable only by the user.
func saveCloudAuth(auth cloudCLIAuth) error {
	path, err := cloudAuthPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(auth, "", "  ") //nolint:gosec // G117: the CLI's own sign-in, kept in a 0600 file like the GitHub token store.
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), cloudCLIAuthFile+".*.tmp")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func deleteCloudAuth() (bool, error) {
	path, err := cloudAuthPath()
	if err != nil {
		return false, err
	}
	err = os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// withCloudAuthLock runs fn while holding the sign-in's file lock, so parallel
// `ao cloud` commands never use one rotating refresh token twice.
func withCloudAuthLock(ctx context.Context, fn func() error) error {
	dir, err := cloudStateDir()
	if err != nil {
		return err
	}
	lock, err := datadirlock.AcquireNamed(ctx, dir, cloudCLIAuthLock, 30*time.Second)
	if errors.Is(err, datadirlock.ErrUnsupported) {
		return fn()
	}
	if err != nil {
		return err
	}
	defer func() { _ = lock.Release() }()
	return fn()
}

// jwtExpiry reads a JWT's exp claim without verifying it; AO Cloud verifies
// the token, this only decides when to refresh it.
func jwtExpiry(token string) (time.Time, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return time.Time{}, false
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if json.Unmarshal(payload, &claims) != nil || claims.Exp == 0 {
		return time.Time{}, false
	}
	return time.Unix(claims.Exp, 0), true
}

func (c *commandContext) tokenExpiring(token string) bool {
	exp, ok := jwtExpiry(token)
	return ok && !c.now().Add(cloudTokenRefreshMargin).Before(exp)
}

// authExpiring reports a sign-in whose access token is about to expire: a CLI
// token by its recorded expiry, a WorkOS token by its exp claim.
func (c *commandContext) authExpiring(auth cloudCLIAuth) bool {
	if auth.cliTokens() {
		return !c.now().Add(cloudTokenRefreshMargin).Before(auth.AccessTokenExpiresAt)
	}
	return c.tokenExpiring(auth.AccessToken)
}

// cloudAccessToken returns a usable access token for auth, refreshing it under
// the lock when it is about to expire. The refreshed sign-in is saved.
func (c *commandContext) cloudAccessToken(ctx context.Context, auth *cloudCLIAuth) (string, error) {
	if !c.authExpiring(*auth) {
		return auth.AccessToken, nil
	}
	return c.renewCloudAccessToken(ctx, auth, "")
}

// renewCloudAccessToken refreshes the sign-in under its file lock, so
// parallel commands never use one rotating refresh token twice (AO Cloud
// treats that as a reuse and revokes the whole sign-in). With rejected set,
// the token AO Cloud just refused, it refreshes before expiry too, unless
// another command already did.
func (c *commandContext) renewCloudAccessToken(ctx context.Context, auth *cloudCLIAuth, rejected string) (string, error) {
	err := withCloudAuthLock(ctx, func() error {
		// Another command may have refreshed while this one waited.
		current, err := loadCloudAuth()
		if err != nil {
			return err
		}
		// Another sign-in, to another account or AO Cloud, replaced this one
		// while the command ran; its organization may not be this account's.
		if current.CloudURL != auth.CloudURL || current.UserID != auth.UserID {
			return errors.New("you signed in again while this ran; run the command again")
		}
		if current.AccessToken != rejected && !c.authExpiring(current) {
			*auth = current
			return nil
		}
		if current.cliTokens() {
			pair, err := c.refreshCLITokens(ctx, current)
			if err != nil {
				return err
			}
			applyCLITokens(&current, pair)
		} else {
			if current.RefreshToken == "" {
				// A sign-in that cannot be renewed is used until it really expires.
				if exp, ok := jwtExpiry(current.AccessToken); ok && c.now().Before(exp) {
					*auth = current
					return nil
				}
				return errCloudSignedOut
			}
			refreshed, err := refreshCloudCLISession(ctx, current)
			if err != nil {
				return err
			}
			current.AccessToken = refreshed.AccessToken
			if refreshed.RefreshToken != "" {
				current.RefreshToken = refreshed.RefreshToken
			}
			c.upgradeToCLITokens(ctx, &current)
		}
		if err := saveCloudAuth(current); err != nil {
			return err
		}
		*auth = current
		return nil
	})
	if err != nil {
		return "", err
	}
	return auth.AccessToken, nil
}

// upgradeToCLITokens trades a WorkOS sign-in's fresh access token for AO CLI
// tokens, at most once a day while AO Cloud answers that it has none. Any
// other failure keeps the WorkOS sign-in; a later command tries again.
func (c *commandContext) upgradeToCLITokens(ctx context.Context, auth *cloudCLIAuth) {
	now := c.now()
	if now.Sub(auth.CLIAuthCheckedAt) < cliAuthRecheck {
		return
	}
	pair, err := c.exchangeCLIToken(ctx, auth.CloudURL, auth.AccessToken)
	switch {
	case err == nil:
		applyCLITokens(auth, pair)
	case cliAuthUnavailable(err):
		auth.CLIAuthCheckedAt = now
	}
}

// refreshCloudCLISession trades the refresh token for a new access token (and a
// rotated refresh token) as a public client. A refresh token WorkOS no longer
// accepts means the user is signed out.
func refreshCloudCLISession(ctx context.Context, auth cloudCLIAuth) (workOSDeviceSession, error) {
	clientID := auth.ClientID
	if clientID == "" {
		clientID = workOSClientID()
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {auth.RefreshToken},
		"client_id":     {clientID},
	}.Encode()
	client := &http.Client{Timeout: 30 * time.Second}
	var session workOSDeviceSession
	err := workOSPost(ctx, client, "/user_management/authenticate", "application/x-www-form-urlencoded", strings.NewReader(form), &session)
	if session.Error != "" {
		return workOSDeviceSession{}, fmt.Errorf("your Orchestrator Cloud sign-in has ended (%s): %w", session.Error, errCloudSignedOut)
	}
	if err != nil {
		return workOSDeviceSession{}, fmt.Errorf("refresh your Orchestrator Cloud sign-in: %w", err)
	}
	if session.AccessToken == "" {
		return workOSDeviceSession{}, errors.New("refresh your Orchestrator Cloud sign-in: WorkOS returned no access token")
	}
	return session, nil
}

// normalizeCloudURL validates an AO Cloud base URL and returns it without a
// trailing slash. Only https is allowed, except to a loopback host.
func normalizeCloudURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return "", fmt.Errorf("invalid Orchestrator Cloud URL %q", raw)
	}
	if u.Scheme == "http" {
		ip := net.ParseIP(u.Hostname())
		if u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return "", fmt.Errorf("the Orchestrator Cloud URL %q must use https", raw)
		}
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.RawQuery, u.Fragment = "", ""
	return strings.TrimRight(u.String(), "/"), nil
}

// explicitCloudURL is the URL chosen for this command: --cloud-url, else
// AO_CLOUD_URL, else empty.
func explicitCloudURL(flag string) (string, error) {
	raw := strings.TrimSpace(flag)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("AO_CLOUD_URL"))
	}
	if raw == "" {
		return "", nil
	}
	return normalizeCloudURL(raw)
}

// loginCloudURL picks the AO Cloud to sign in to: --cloud-url, AO_CLOUD_URL,
// the running daemon's cloud setting, then production.
func (c *commandContext) loginCloudURL(ctx context.Context, flag string) (string, error) {
	if explicit, err := explicitCloudURL(flag); explicit != "" || err != nil {
		return explicit, err
	}
	var settings struct {
		CloudControlPlaneURL string `json:"cloudControlPlaneUrl"`
	}
	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := c.doJSON(reqCtx, http.MethodGet, "settings", nil, &settings); err == nil && strings.TrimSpace(settings.CloudControlPlaneURL) != "" {
		return normalizeCloudURL(settings.CloudControlPlaneURL)
	}
	return defaultCloudURL, nil
}

// signedInCloud loads the sign-in for a command. A --cloud-url or AO_CLOUD_URL
// naming another AO Cloud is refused rather than sent the token.
func signedInCloud(flag string) (cloudCLIAuth, error) {
	auth, err := loadCloudAuth()
	if err != nil {
		return cloudCLIAuth{}, err
	}
	explicit, err := explicitCloudURL(flag)
	if err != nil {
		return cloudCLIAuth{}, err
	}
	if explicit != "" && explicit != auth.CloudURL {
		return cloudCLIAuth{}, fmt.Errorf("signed in to %s, not %s; run `ao cloud login --cloud-url %s` to sign in there", auth.CloudURL, explicit, explicit)
	}
	return auth, nil
}

// --- AO CLI tokens, service keys and the transport -------------------------
//
// Post-quantum: every token AO mints (aoc_ CLI access, aor_ CLI refresh, aok_
// service key) is 32 random bytes with no signature in it, so a quantum
// computer can neither forge nor recover one (Grover leaves 128 bits of
// security), and AO Cloud keeps only its SHA-256. The transport keeps Go's
// default TLS key exchange, whose first choice is the hybrid
// X25519MLKEM768; cloudTLSConfig must never set CurvePreferences, which
// would drop ML-KEM. The WorkOS access token (an RS256 JWT) is held only for
// the one exchange where AO Cloud offers CLI tokens.

const (
	cliAccessTokenPrefix = "aoc_"
	serviceKeyPrefix     = "aok_"
	// cloudAPIKeyEnv is an organization service key for scripts and CI. It
	// wins over the stored sign-in, the way GH_TOKEN wins over gh's.
	cloudAPIKeyEnv = "AO_API_KEY" // #nosec G101 -- the variable's name, not a credential.

	authKindCLIToken   = "cli_token"
	authKindWorkOS     = "workos"
	authKindServiceKey = "service_key"

	// cliAuthRecheck is how often a WorkOS sign-in asks AO Cloud again
	// whether it offers CLI tokens.
	cliAuthRecheck       = 24 * time.Hour
	cliCloudLoginVersion = 2
)

// cloudClientTTY reports whether the CLI runs in a terminal; a variable so
// tests can stand in either.
var cloudClientTTY = func() bool {
	return term.IsTerminal(os.Stdin.Fd()) && term.IsTerminal(os.Stdout.Fd())
}

// cloudTLSConfig is the TLS configuration of every Orchestrator Cloud call.
// CurvePreferences stays nil so Go's default key exchange applies: hybrid
// post-quantum X25519MLKEM768 first, then X25519 for servers without it.
func cloudTLSConfig() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS12}
}

// newCloudHTTPClient returns an HTTP client for Orchestrator Cloud calls.
func newCloudHTTPClient(timeout time.Duration) *http.Client {
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment, ForceAttemptHTTP2: true}
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		transport = base.Clone()
	}
	transport.TLSClientConfig = cloudTLSConfig()
	return &http.Client{Timeout: timeout, Transport: transport}
}

// cliUserAgent names this CLI to AO Cloud.
func cliUserAgent() string {
	return fmt.Sprintf("ao-cli/%s (%s; %s)", Version, runtime.GOOS, runtime.GOARCH)
}

// cloudClientContext says how this process was run: ci when a known CI
// variable is set, agent inside an AO session or another coding agent,
// script without a terminal, else interactive.
func cloudClientContext(getenv func(string) string, tty bool) string {
	if telemetryadapter.IsCI(getenv) {
		return "ci"
	}
	if strings.TrimSpace(getenv("AO_SESSION_ID")) != "" {
		return "agent"
	}
	if _, ok := registry.DetectCaller(getenv); ok {
		return "agent"
	}
	if !tty {
		return "script"
	}
	return "interactive"
}

// currentClientContext is how this process runs; a variable so tests can
// stand in a person at a terminal.
var currentClientContext = func() string { return cloudClientContext(os.Getenv, cloudClientTTY()) }

// cloudClientHeader names the CLI on every AO Cloud request. AO Cloud counts
// usage by client from it; it authorizes nothing.
func cloudClientHeader() http.Header {
	h := http.Header{}
	h.Set("User-Agent", cliUserAgent())
	h.Set("X-AO-Client", "cli")
	h.Set("X-AO-Client-Version", fitText(Version, 32))
	h.Set("X-AO-Client-Context", currentClientContext())
	return h
}

// cloudAPIClient is an AO Cloud client for base, sending token's answer as
// the bearer (none when token is nil). Redirects may not leave base's origin.
func (c *commandContext) cloudAPIClient(base string, token cloudapi.TokenSource) *cloudapi.Client {
	httpClient := newCloudHTTPClient(60 * time.Second)
	httpClient.CheckRedirect = sameOriginRedirects(base)
	return &cloudapi.Client{BaseURL: base, HTTP: httpClient, Token: token, Header: cloudClientHeader()}
}

// cliTokenPair is AO Cloud's answer to a token exchange or refresh.
type cliTokenPair struct {
	AccessToken           string    `json:"accessToken"`
	AccessTokenExpiresAt  time.Time `json:"accessTokenExpiresAt"`
	RefreshToken          string    `json:"refreshToken"`
	RefreshTokenExpiresAt time.Time `json:"refreshTokenExpiresAt"`
	SessionID             string    `json:"sessionId"`
}

// cliAuthUnavailable reports an answer that means this AO Cloud has no CLI
// tokens: 404 CLI_AUTH_DISABLED, or a 404 from one that predates the routes.
func cliAuthUnavailable(err error) bool {
	var apiErr *cloudapi.Error
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound
}

// exchangeCLIToken trades a WorkOS access token for an AO CLI token pair.
func (c *commandContext) exchangeCLIToken(ctx context.Context, base, workOSAccessToken string) (cliTokenPair, error) {
	hostname, _ := os.Hostname()
	body := map[string]string{"deviceName": or(fitText(strings.TrimSpace(hostname), 100), "ao CLI"), "clientVersion": fitText(Version, 32)}
	client := c.cloudAPIClient(base, func(context.Context) (string, error) { return workOSAccessToken, nil })
	var pair cliTokenPair
	err := client.Call(ctx, "exchangeCliToken", nil, nil, "", body, &pair)
	if err == nil && (!strings.HasPrefix(pair.AccessToken, cliAccessTokenPrefix) || pair.RefreshToken == "") {
		err = errors.New("no CLI sign-in in Orchestrator Cloud's answer")
	}
	return pair, err
}

// refreshCLITokens rotates the refresh token for a new pair. A refused one
// (expired, revoked, or reused after another copy rotated it) ends the
// sign-in.
func (c *commandContext) refreshCLITokens(ctx context.Context, auth cloudCLIAuth) (cliTokenPair, error) {
	var pair cliTokenPair
	err := c.cloudAPIClient(auth.CloudURL, nil).Call(ctx, "refreshCliToken", nil, nil, "", map[string]string{"refreshToken": auth.CLIRefreshToken}, &pair)
	var apiErr *cloudapi.Error
	// AO Cloud holds every refresh to WorkOS: 401 means the sign-in ended for
	// good (revoked, reused, signed out on WorkOS, or no longer a member).
	if errors.As(err, &apiErr) && apiErr.Status == http.StatusUnauthorized {
		return cliTokenPair{}, fmt.Errorf("your Orchestrator Cloud sign-in has ended (%s: revoked, signed out, or no longer in the organization): %w", or(apiErr.Code, "401"), errCloudSignedOut)
	}
	// CLI sign-ins were turned off (a rollback): this one cannot be renewed,
	// and `ao cloud login` signs in again the way this AO Cloud supports.
	if cliAuthUnavailable(err) {
		return cliTokenPair{}, fmt.Errorf("this Orchestrator Cloud has CLI sign-ins turned off (%s): %w", or(apiErr.Code, "404"), errCloudSignedOut)
	}
	// WorkOS could not be asked: the sign-in stands, try again shortly.
	if authUnavailable(err) {
		return cliTokenPair{}, authUnavailableError{err}
	}
	if err != nil {
		return cliTokenPair{}, fmt.Errorf("refresh your Orchestrator Cloud sign-in: %w", err)
	}
	if !strings.HasPrefix(pair.AccessToken, cliAccessTokenPrefix) || pair.RefreshToken == "" {
		return cliTokenPair{}, errors.New("refresh your Orchestrator Cloud sign-in: Orchestrator Cloud returned no tokens")
	}
	return pair, nil
}

// revokeCLITokens signs this CLI sign-in out on AO Cloud.
func (c *commandContext) revokeCLITokens(ctx context.Context, auth cloudCLIAuth) error {
	return c.cloudAPIClient(auth.CloudURL, nil).Call(ctx, "revokeCliToken", nil, nil, "", map[string]string{"refreshToken": auth.CLIRefreshToken}, nil)
}

// applyCLITokens stores a token pair and drops the WorkOS refresh token: from
// here on the sign-in holds only AO's own tokens.
func applyCLITokens(auth *cloudCLIAuth, pair cliTokenPair) {
	auth.Version = cliCloudLoginVersion
	auth.RefreshToken = ""
	auth.AccessToken = pair.AccessToken
	auth.AccessTokenExpiresAt = pair.AccessTokenExpiresAt
	auth.CLIRefreshToken = pair.RefreshToken
	auth.RefreshTokenExpiresAt = pair.RefreshTokenExpiresAt
	auth.CLISessionID = pair.SessionID
	auth.CLIAuthCheckedAt = time.Time{}
}

// cloudAPIKey reads AO_API_KEY, refusing anything that is not a service key.
func cloudAPIKey() (string, error) {
	key := strings.TrimSpace(os.Getenv(cloudAPIKeyEnv))
	if key == "" {
		return "", nil
	}
	if !strings.HasPrefix(key, serviceKeyPrefix) {
		return "", usageError{fmt.Errorf("%s must be an Orchestrator Cloud service key (it starts with %s); make one with `ao cloud key create`", cloudAPIKeyEnv, serviceKeyPrefix)}
	}
	return key, nil
}

// needsUser marks an error a person must resolve (exit 3).
func needsUser(err error) error { return exitError{code: exitNeedsInput, err: err} }

// now is the injected clock, or the wall clock for a bare commandContext.
func (c *commandContext) now() time.Time {
	if c.deps.Now != nil {
		return c.deps.Now()
	}
	return time.Now()
}

// fitText trims text to at most n bytes without splitting a character.
func fitText(text string, n int) string {
	runes := []rune(text)
	for len(string(runes)) > n {
		runes = runes[:len(runes)-1]
	}
	return string(runes)
}

func or(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}
