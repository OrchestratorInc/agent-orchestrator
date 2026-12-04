package cli

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// The agent logins `ao cloud agent connect` runs, the same ones the app runs
// (frontend/src/main/provider-auth-flow.ts): Anthropic's OAuth PKCE loopback
// flow for Claude Code, and `codex login` in a private CODEX_HOME for Codex.
// The credential is uploaded to Orchestrator Cloud and never stored here.

const (
	claudeOAuthClientID     = "9d1c250a-e61b-44d9-88ed-5944d1962f5e" // gitleaks:allow (public OAuth client id, as in provider-auth-flow.ts)
	claudeOAuthAuthorizeURL = "https://claude.com/cai/oauth/authorize"
	claudeOAuthScope        = "user:inference"
	claudeOAuthTokenTTL     = 31_536_000 // one year, matching `claude setup-token`
	maxCodexAuthBytes       = 1 << 20
)

// claudeOAuthTokenURL is a variable so tests can point it at a fake.
var claudeOAuthTokenURL = "https://platform.claude.com/v1/oauth/token" // #nosec G101 -- a public endpoint, not a credential.

func base64URL(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// claudeAuthorizeURL is the authorize link for a PKCE loopback login, with
// the parameters the app sends.
func claudeAuthorizeURL(redirectURI, challenge, state string) string {
	q := url.Values{
		"code":                  {"true"},
		"client_id":             {claudeOAuthClientID},
		"response_type":         {"code"},
		"redirect_uri":          {redirectURI},
		"scope":                 {claudeOAuthScope},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
		"state":                 {state},
	}
	return claudeOAuthAuthorizeURL + "?" + q.Encode()
}

// claudeBrowserLogin signs in with Anthropic in the browser and returns the
// sk-ant-oat setup token.
func (cc *cloudCLI) claudeBrowserLogin(ctx context.Context, status io.Writer, timeout time.Duration) (string, error) {
	verifierBytes := make([]byte, 32)
	stateBytes := make([]byte, 32)
	if _, err := rand.Read(verifierBytes); err != nil {
		return "", err
	}
	if _, err := rand.Read(stateBytes); err != nil {
		return "", err
	}
	verifier := base64URL(verifierBytes)
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64URL(sum[:])
	state := hex.EncodeToString(stateBytes)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", fmt.Errorf("start the local sign-in callback: %w", err)
	}
	addr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		_ = listener.Close()
		return "", errors.New("the local sign-in callback has no TCP port")
	}
	port := addr.Port
	// Bound to 127.0.0.1 but advertised as localhost, as the Claude CLI and
	// the app do: both loopback forms are registered for this client.
	redirectURI := fmt.Sprintf("http://localhost:%d/callback", port)
	type result struct {
		token string
		err   error
	}
	done := make(chan result, 1)
	finish := func(r result) {
		select {
		case done <- r:
		default:
		}
	}
	page := func(w http.ResponseWriter, code int, text string) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(code)
		_, _ = io.WriteString(w, text)
	}
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/callback" {
			http.NotFound(w, r)
			return
		}
		q := r.URL.Query()
		if e := q.Get("error"); e != "" {
			page(w, http.StatusBadRequest, "Sign-in failed. You can close this tab.")
			finish(result{err: fmt.Errorf("the Anthropic sign-in failed: %s", or(q.Get("error_description"), e))})
			return
		}
		if q.Get("code") == "" || q.Get("state") != state {
			page(w, http.StatusBadRequest, "This sign-in link is not valid. You can close this tab.")
			finish(result{err: errors.New("the Anthropic sign-in callback is not valid")})
			return
		}
		token, err := exchangeClaudeCode(r.Context(), q.Get("code"), redirectURI, verifier, state)
		if err != nil {
			page(w, http.StatusBadGateway, "Sign-in failed. You can close this tab.")
			finish(result{err: err})
			return
		}
		page(w, http.StatusOK, "Signed in. You can close this tab and return to the terminal.")
		finish(result{token: token})
	})}
	go func() { _ = server.Serve(listener) }()
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = server.Shutdown(shutdown)
		cancel()
	}()

	if _, err := fmt.Fprintln(status, "Sign in with your Anthropic account in the browser."); err != nil {
		return "", err
	}
	if err := cc.openInBrowser(ctx, status, claudeAuthorizeURL(redirectURI, challenge, state)); err != nil {
		return "", err
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case r := <-done:
		return r.token, r.err
	case <-timer.C:
		return "", needsUser(fmt.Errorf("the Anthropic sign-in was not finished within %s", timeout))
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

// exchangeClaudeCode trades the authorization code for the setup token.
func exchangeClaudeCode(ctx context.Context, code, redirectURI, verifier, state string) (string, error) {
	body, _ := json.Marshal(map[string]any{
		"grant_type":    "authorization_code",
		"code":          code,
		"redirect_uri":  redirectURI,
		"client_id":     claudeOAuthClientID,
		"code_verifier": verifier,
		"state":         state,
		"expires_in":    claudeOAuthTokenTTL,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, claudeOAuthTokenURL, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	client := newCloudHTTPClient(30 * time.Second)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("the Anthropic token exchange: %w", err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("the Anthropic token exchange failed (HTTP %d)", res.StatusCode)
	}
	var tokens struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&tokens); err != nil || !claudeSetupTokenPattern.MatchString(tokens.AccessToken) {
		return "", errors.New("no valid setup token came back from Anthropic")
	}
	return tokens.AccessToken, nil
}

// codexLogin runs `codex login` with a private, temporary CODEX_HOME under the
// AO data dir and returns the auth.json it writes. The folder is removed
// afterwards, so the login does not replace the user's own Codex sign-in.
func (cc *cloudCLI) codexLogin(ctx context.Context, status io.Writer, timeout time.Duration) (string, error) {
	binary, err := cc.ctx.deps.ResolveAgentBinary(ctx, "codex")
	if err != nil || binary == "" {
		return "", needsUser(errors.New("the Codex CLI is not installed; install it, or pipe an API key with --secret -"))
	}
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return "", err
	}
	pending, err := os.MkdirTemp(cfg.DataDir, "codex-cloud-login-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(pending) }()
	home := filepath.Join(pending, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		return "", err
	}
	authPath := filepath.Join(home, "auth.json")
	read := func() string {
		data, err := os.ReadFile(authPath) // #nosec G304 -- the private login folder made above.
		if err != nil || len(data) == 0 || len(data) > maxCodexAuthBytes {
			return ""
		}
		var doc map[string]any
		if json.Unmarshal(data, &doc) != nil {
			return ""
		}
		return string(data)
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if _, err := fmt.Fprintln(status, "Sign in with ChatGPT in the browser Codex opens."); err != nil {
		return "", err
	}
	login := aoprocess.CommandContext(runCtx, binary, "-c", `cli_auth_credentials_store="file"`, "login") // #nosec G204 -- the resolved Codex binary with fixed arguments.
	login.Env = append(os.Environ(), "CODEX_HOME="+home)
	login.Stdout, login.Stderr = status, status
	if err := login.Start(); err != nil {
		return "", fmt.Errorf("start Codex: %w", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- login.Wait() }()
	// codex login can idle after the browser round trip, so the credential is
	// taken as soon as it is on disk, not when the process exits.
	for {
		select {
		case <-exited:
			if secret := read(); secret != "" {
				return secret, nil
			}
			if runCtx.Err() != nil && ctx.Err() == nil {
				return "", needsUser(fmt.Errorf("the Codex sign-in was not finished within %s", timeout))
			}
			return "", errors.New("the Codex sign-in did not complete")
		case <-time.After(time.Second):
			if secret := read(); secret != "" {
				cancel()
				<-exited
				return secret, nil
			}
		}
	}
}
