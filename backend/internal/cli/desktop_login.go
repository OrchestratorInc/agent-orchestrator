package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/desktopauth"
)

// An explicit CLI login owns the account choice, even after expiry. Only the
// desktop for this data directory and Cloud URL can stand in for that user.
func (c *commandContext) localCloudAccount(ctx context.Context) (*cloudAccount, *cliLogin, error) {
	login, session, err := c.accountSession(ctx)
	if err != nil && !errors.Is(err, errNotSignedIn) && !errors.Is(err, errSignInExpired) {
		return nil, nil, err
	}
	var account *cloudAccount
	if err == nil {
		account = &cloudAccount{root: strings.TrimRight(login.CloudURL, "/"), token: session.AccessToken, userID: login.UserID}
	}
	if _, key := os.LookupEnv(cloudKeyEnv); key || os.Getenv(agentTokenEnv) != "" || c.hostID != "" || (c.host != "" && !c.onCloud()) || c.daemonHosted() {
		return account, login, err
	}
	cfg, loadErr := config.Load()
	if loadErr != nil {
		return account, login, err
	}
	root := strings.TrimRight(cfg.CloudControlPlaneURL, "/")
	if login != nil && (login.UserID == "" || strings.TrimRight(login.CloudURL, "/") != root) {
		return account, login, err
	}

	if account != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 500*time.Millisecond)
		defer cancel()
	}
	desktop, lookupErr := desktopauth.Lookup(ctx, cfg.DataDir, desktopauth.Request{CloudURL: root, IdentityOnly: true})
	if account != nil {
		account.protectShares = lookupErr != nil || desktop.UserID != ""
	}
	if desktop.UserID == "" {
		return account, login, err
	}
	if login != nil && desktop.UserID != login.UserID {
		cliName, desktopName := cmp.Or(login.Email, login.UserID), cmp.Or(desktop.Email, desktop.UserID)
		if err != nil {
			return nil, nil, fmt.Errorf("%w for %q. The desktop is signed in as %q, a different account", err, cliName, desktopName)
		}
		if c.deps.Err != nil {
			_, _ = fmt.Fprintf(c.deps.Err, "Using ao login for %q. The desktop is signed in as %q.\n", cliName, desktopName)
		}
	}
	if account != nil {
		return account, login, nil
	}
	return &cloudAccount{root: root, userID: desktop.UserID, desktopDir: cfg.DataDir, protectShares: true}, nil, nil
}

// Pin the identity, never the desktop bearer. A sign-out or switch stops even
// a multi-request command before its next Cloud operation.
func (a *cloudAccount) authorize(ctx context.Context, client *http.Client) (string, error) {
	if a.desktopDir == "" {
		return a.token, nil
	}
	credential, lookupErr := desktopauth.Lookup(ctx, a.desktopDir, desktopauth.Request{CloudURL: a.root, UserID: a.userID})
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if lookupErr != nil || credential.AccessToken == "" {
		return "", hintedError{errors.New("the desktop sign-in changed or is unavailable"), "check the desktop account or run `ao login`"}
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return credential.AccessToken, nil
}
