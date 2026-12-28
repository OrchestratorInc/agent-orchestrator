package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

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
var errCloudSignedOut = errors.New("not signed in to Orchestrator Cloud; run `ao cloud login` (`ao login` does not sign in `ao cloud`)")

// cloudCLIAuth is the `ao cloud` sign-in, kept apart from the desktop's: WorkOS
// rotates refresh tokens, so two holders of one would sign each other out.
type cloudCLIAuth struct {
	CloudURL     string `json:"cloudUrl"`
	ClientID     string `json:"clientId"`
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	UserID       string `json:"userId"`
	UserEmail    string `json:"userEmail"`
	ActiveOrgID  string `json:"activeOrgId"`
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
	return ok && !c.deps.Now().Add(cloudTokenRefreshMargin).Before(exp)
}

// cloudAccessToken returns a usable access token for auth, refreshing it under
// the lock when it is about to expire. The refreshed sign-in is saved.
func (c *commandContext) cloudAccessToken(ctx context.Context, auth *cloudCLIAuth) (string, error) {
	if !c.tokenExpiring(auth.AccessToken) {
		return auth.AccessToken, nil
	}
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
		if !c.tokenExpiring(current.AccessToken) {
			*auth = current
			return nil
		}
		if current.RefreshToken == "" {
			// A sign-in that cannot be renewed is used until it really expires.
			if exp, ok := jwtExpiry(current.AccessToken); ok && c.deps.Now().Before(exp) {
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
		return workOSDeviceSession{}, fmt.Errorf("your Orchestrator Cloud sign-in has ended (%s); run `ao cloud login`", session.Error)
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
