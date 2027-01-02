package cli

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"rsc.io/qr"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

// The production AuthKit client. It is public configuration.
// Release builds stamp the desktop's VITE_WORKOS_CLIENT_ID here (see
// frontend/scripts/build-daemon.mjs) so the CLI signs in to the same WorkOS
// environment, and so the same AO account, as the desktop it ships with.
// AO_WORKOS_CLIENT_ID overrides it at run time.
var defaultWorkOSClientID = "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X"

// workOSAPIBase is a variable so tests can point it at a fake.
var workOSAPIBase = "https://api.workos.com"

// remoteHostLinkLabelMaxBytes matches AO Cloud's limit on host labels.
const remoteHostLinkLabelMaxBytes = 64

type remoteHostAccountToken struct {
	HostID  string `json:"hostId"`
	Token   string `json:"token"`
	HostKey string `json:"hostKey"`
}

type accountHost struct {
	HostID string `json:"hostId"`
	Label  string `json:"label"`
	URL    string `json:"url"`
	Token  string `json:"token"`
}

type accountHostDirectory struct {
	Hosts          []accountHost `json:"hosts"`
	FixedAddresses bool          `json:"fixedAddresses"`
	HostKeys       bool          `json:"hostKeys"`
}

// cliLogin is what `ao login` keeps so `ao hosts` and --host can reach the
// account's machines later. The refresh token rotates on every use.
type cliLogin struct {
	CloudURL     string        `json:"cloudUrl"`
	ClientID     string        `json:"clientId"`
	RefreshToken string        `json:"refreshToken"`
	UserID       string        `json:"userId"`
	Email        string        `json:"email"`
	Hosts        []accountHost `json:"hosts"`
}

var (
	errNotSignedIn   = hintedError{errors.New("not signed in"), "run `ao login`"}
	errSignInExpired = hintedError{errors.New("your sign-in expired"), "run `ao login`"}
	errLocalOnly     = hintedError{errors.New("this machine does not use Orchestrator Cloud while Local only is on"), "turn it off in Settings > General > Privacy, or run `ao stop`, then `ao serve --local-only=false`"}

	errSignInLinkExpired = errors.New("the sign-in link expired; run `ao login` again")
	errWrongAccount      = errors.New("that is not the account this machine is linked to")
)

// errTunnelNotReady means the wait ran out before the daemon reported an
// address; the tunnel may still come up.
var errTunnelNotReady = errors.New("the tunnel address is not ready; run `ao remote`")

type workOSDeviceAuthorization struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

type workOSDeviceSession struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	User         struct {
		ID    string `json:"id"`
		Email string `json:"email"`
	} `json:"user"`
	Error string `json:"error"`
}

func newLoginCommand(ctx *commandContext) *cobra.Command {
	var noQR, events bool
	var forAccount string
	cmd := &cobra.Command{
		Use:   "login",
		Short: "Sign this CLI in to your Orchestrator account",
		Long: "Sign this CLI in to your Orchestrator account.\n\n" +
			"It prints a sign-in link and a code. Open the link on this machine or any other device\n" +
			"(or scan its QR code with your phone), check the code, and sign in; this CLI keeps the sign-in.\n" +
			"Then `ao hosts` lists your account's machines, and --host runs a command on one of them.\n" +
			"Signing in does not add this machine to your account; `ao remote on` does.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if events != (forAccount != "") {
				return usageError{errors.New("--events and --for-account go together")}
			}
			if events {
				return ctx.runLoginForAccount(cmd, forAccount)
			}
			return ctx.runLogin(cmd, !noQR)
		},
	}
	cmd.Flags().BoolVar(&noQR, "no-qr", false, "Do not print a QR code for the sign-in link")
	cmd.Flags().BoolVar(&events, "events", false, "Print the sign-in as JSON lines, for the daemon")
	cmd.Flags().StringVar(&forAccount, "for-account", "", "Keep the sign-in only if it is for this account")
	_ = cmd.Flags().MarkHidden("events")
	_ = cmd.Flags().MarkHidden("for-account")
	return markJSON(cmd)
}

func newLogoutCommand(ctx *commandContext) *cobra.Command {
	return markJSON(&cobra.Command{
		Use:   "logout",
		Short: "Sign this machine out of your Orchestrator account",
		Long: "Sign this machine out of your Orchestrator account.\n\n" +
			"It forgets this CLI's sign-in and unlinks this machine, so your account's other devices and Cloud agents can no longer open it.\n" +
			"Devices paired with a code or link stay paired. The machine stays linked while the app on it is signed in to the same account.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			link := logoutNotLinked
			if login, err := readCLILogin(); err != nil {
				link = logoutUnreadable
			} else if login != nil {
				if link, err = ctx.unlinkForLogout(cmd.Context(), login.UserID); err != nil {
					return err
				}
			}
			path, err := cliLoginPath()
			if err != nil {
				return err
			}
			unlock, err := lockCLILogin(cmd.Context())
			if err != nil {
				return err
			}
			err = os.Remove(path)
			unlock()
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			return ctx.printResult(cmd.OutOrStdout(), map[string]bool{"signedOut": true, "unlinked": link == logoutUnlinked || link == logoutAppHidden}, strings.TrimSpace("Signed out. "+string(link)))
		},
	})
}

type logoutLink string

const (
	logoutNotLinked  logoutLink = ""
	logoutUnlinked   logoutLink = "Your account's other devices and Cloud agents can no longer open this machine; devices paired with a code or link still can."
	logoutAppHidden  logoutLink = logoutUnlinked + " If the Orchestrator app here is signed in, sign out there too, or it links this machine again."
	logoutAppKeepsIt logoutLink = "This machine stays linked because the Orchestrator app on it is still signed in; signing out there unlinks it."
	logoutUnreadable logoutLink = "This CLI's sign-in could not be read, so this machine was not unlinked. If it is on your account, run `ao remote devices revoke account`."
	logoutUnknown    logoutLink = "Orchestrator is not running, so this machine was not unlinked. If it is on your account, start it with `ao serve`, then run `ao remote devices revoke account`."
)

func (c *commandContext) unlinkForLogout(ctx context.Context, accountID string) (logoutLink, error) {
	var status struct {
		AccountLinked bool   `json:"accountLinked"`
		AccountOwner  string `json:"accountOwner"`
	}
	err := c.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status)
	if errors.Is(err, errDaemonNotRunning) {
		return logoutUnknown, nil
	}
	if err != nil {
		return "", remoteHostDaemonError(err)
	}
	if !status.AccountLinked || (status.AccountOwner != "" && status.AccountOwner != accountID) {
		return logoutNotLinked, nil
	}
	var app struct {
		CloudUserID string `json:"cloudUserId"`
		IsSignedIn  *bool  `json:"isSignedIn"`
	}
	appKnown := c.doJSON(ctx, http.MethodGet, "telemetry/identity", nil, &app) == nil && app.IsSignedIn != nil
	if appKnown && app.CloudUserID == accountID {
		return logoutAppKeepsIt, nil
	}
	if err := c.doJSON(ctx, http.MethodDelete, "mobile/devices/account", nil, nil); err != nil {
		return "", remoteHostDaemonError(err)
	}
	if !appKnown {
		return logoutAppHidden, nil
	}
	return logoutUnlinked, nil
}

type accountLink struct {
	cloudURL  string
	session   workOSDeviceSession
	directory accountHostDirectory
}

// loginEvent is one line of `ao login --events`.
type loginEvent struct {
	Event            string `json:"event"`
	Link             string `json:"link,omitempty"`
	Code             string `json:"code,omitempty"`
	ExpiresInSeconds int    `json:"expiresInSeconds,omitempty"`
	Reason           string `json:"reason,omitempty"`
}

func (c *commandContext) runLoginForAccount(cmd *cobra.Command, account string) error {
	out := json.NewEncoder(cmd.OutOrStdout())
	_, err := c.signIn(cmd.Context(), account, func(device workOSDeviceAuthorization) error {
		return out.Encode(loginEvent{Event: "link", Link: device.link(), Code: device.UserCode, ExpiresInSeconds: max(device.ExpiresIn, 60)})
	})
	if err == nil {
		return out.Encode(loginEvent{Event: "done"})
	}
	reason := "failed"
	switch {
	case errors.Is(err, errWrongAccount):
		reason = "wrong_account"
	case errors.Is(err, errSignInLinkExpired):
		reason = "expired"
	}
	if encodeErr := out.Encode(loginEvent{Event: "failed", Reason: reason}); encodeErr != nil {
		return encodeErr
	}
	return err
}

func (c *commandContext) runLogin(cmd *cobra.Command, showQR bool) error {
	ctx := cmd.Context()
	account, err := c.signInHere(ctx, c.humanOut(cmd), showQR)
	if err != nil {
		return err
	}
	var status remoteHostStatus
	err = c.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status)
	if err != nil && !errors.Is(err, errDaemonNotRunning) {
		return remoteHostDaemonError(err)
	}
	hint := "Run `ao hosts` to list your machines."
	if err == nil && (!status.Enabled || !status.AccountLinked || status.AccountLinkRefused) {
		hint += " To reach this machine from your other devices too, run `ao remote on`."
	}
	return c.printResult(cmd.OutOrStdout(), map[string]any{"signedIn": true, "email": account.session.User.Email, "hosts": len(account.directory.Hosts)}, hint)
}

func (c *commandContext) signInHere(ctx context.Context, out io.Writer, showQR bool) (accountLink, error) {
	account, err := c.signIn(ctx, "", printSignInLink(out, showQR))
	if err != nil {
		return account, err
	}
	_, err = fmt.Fprintf(out, "Signed in as %s.\n", account.session.User.Email)
	return account, err
}

// signIn keeps the sign-in it gets, unless forAccount names an account and it, or a sign-in saved meanwhile, is for another one.
func (c *commandContext) signIn(ctx context.Context, forAccount string, show func(workOSDeviceAuthorization) error) (accountLink, error) {
	if cfg, err := config.Load(); err != nil {
		return accountLink{}, err
	} else if cfg.LocalOnly {
		return accountLink{}, errLocalOnly
	}
	// The daemon's AO Cloud, not this shell's: its connector asks that one for
	// the machine's address.
	var settings struct {
		CloudControlPlaneURL string `json:"cloudControlPlaneUrl"`
	}
	switch err := c.doJSON(ctx, http.MethodGet, "settings", nil, &settings); {
	case errors.Is(err, errDaemonNotRunning):
		cfg, err := config.Load()
		if err != nil {
			return accountLink{}, err
		}
		settings.CloudControlPlaneURL = cfg.CloudControlPlaneURL
	case err != nil:
		return accountLink{}, remoteHostDaemonError(err)
	}
	cloudBase := strings.TrimRight(settings.CloudControlPlaneURL, "/")
	if cloudBase == "" {
		return accountLink{}, errors.New("no Orchestrator Cloud connection is configured on this machine")
	}
	clientID := strings.TrimSpace(os.Getenv("AO_WORKOS_CLIENT_ID"))
	if clientID == "" {
		clientID = defaultWorkOSClientID
	}
	session, err := c.signInWithDeviceCode(ctx, clientID, show)
	if err != nil {
		return accountLink{}, err
	}
	if forAccount != "" && session.User.ID != forAccount {
		return accountLink{}, errWrongAccount
	}
	directory, err := readAccountHosts(ctx, cloudBase, session.AccessToken)
	if err != nil {
		return accountLink{}, err
	}
	login := &cliLogin{
		CloudURL: cloudBase, ClientID: clientID, RefreshToken: session.RefreshToken,
		UserID: session.User.ID, Email: session.User.Email, Hosts: directory.Hosts,
	}
	unlock, err := lockCLILogin(ctx)
	if err != nil {
		return accountLink{}, err
	}
	defer unlock()
	if forAccount != "" {
		saved, err := readCLILogin()
		if err != nil {
			return accountLink{}, err
		}
		if saved != nil && saved.UserID != forAccount {
			return accountLink{}, errors.New("this machine signed in to another account meanwhile")
		}
	}
	err = writeCLILogin(login)
	return accountLink{cloudURL: cloudBase, session: session, directory: directory}, err
}

func (c *commandContext) savedAccount(ctx context.Context) (accountLink, error) {
	login, session, err := c.accountSession(ctx)
	if err != nil {
		return accountLink{}, err
	}
	directory, err := readAccountHosts(ctx, login.CloudURL, session.AccessToken)
	return accountLink{cloudURL: login.CloudURL, session: session, directory: directory}, err
}

// linkThisMachine adds this machine to the signed-in account the way a
// signed-in desktop adds itself, so the account's desktops and phones list it.
func (c *commandContext) linkThisMachine(ctx context.Context, out io.Writer, account accountLink, label string) (string, error) {
	session, directory := account.session, account.directory
	var status remoteHostStatus
	if err := c.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status); err != nil {
		return "", remoteHostDaemonError(err)
	}
	if status.Password == "" || status.HostID == "" {
		return "", errors.New("remote access did not start; run `ao remote`")
	}
	listedLabel, listedToken := "", ""
	for _, host := range directory.Hosts {
		if host.HostID == status.HostID {
			listedLabel, listedToken = host.Label, host.Token
		}
	}
	// The same account gets the token it already holds, so linking again is
	// safe; another account rotates it, taking the machine from the old one.
	var issued remoteHostAccountToken
	headers := map[string]string{"Authorization": "Bearer " + status.Password, "X-AO-Account-ID": session.User.ID}
	if err := c.doJSONPathWithHeaders(ctx, http.MethodPost, "/api/v1/remote-host/account-token", nil, &issued, headers); err != nil {
		return "", remoteHostDaemonError(err)
	}
	// Keep a name set on another device unless --label replaces it.
	if label = fitHostLabel(label); label == "" {
		label = listedLabel
	}
	if label == "" {
		hostname, _ := os.Hostname()
		label = fitHostLabel(hostname)
	}
	if label == "" {
		label = "Remote host"
	}
	registration := map[string]string{"label": label, "token": issued.Token}
	if directory.HostKeys && issued.HostKey != "" {
		registration["hostKey"] = issued.HostKey
	}
	if !directory.FixedAddresses || status.UseTailscale {
		address, err := c.waitForTunnelAddress(ctx, false)
		if err != nil {
			return "", err
		}
		registration["url"] = address
	}
	put := account.cloudURL + "/api/cloud/v1/me/hosts/" + url.PathEscape(issued.HostID)
	// No time limit: AO Cloud may first make or retire the machine's tunnel,
	// which can take more than a minute, and finishes either way.
	putClient := &http.Client{}
	err := cloudJSON(ctx, putClient, http.MethodPut, put, session.AccessToken, "", registration, nil)
	var refused *cloudError
	if errors.As(err, &refused) && noFixedAddressNow(refused.status) && registration["url"] == "" {
		// AO Cloud could not make the fixed address: list the machine at its
		// quick tunnel instead, which AO Cloud follows when the address
		// changes. The machine keeps asking for the fixed address.
		address, waitErr := c.waitForTunnelAddress(ctx, false)
		if waitErr != nil {
			return "", waitErr
		}
		registration["url"] = address
		err = cloudJSON(ctx, putClient, http.MethodPut, put, session.AccessToken, "", registration, nil)
	}
	if err != nil {
		return "", fmt.Errorf("add this machine to your Orchestrator account: %w; run `ao remote on` again", err)
	}
	message := fmt.Sprintf("Linked %q to %s.\n", label, session.User.Email)
	if listedToken == issued.Token && listedLabel == label {
		message = fmt.Sprintf("This machine is already linked to %s.\n", session.User.Email)
	}
	if _, err := io.WriteString(out, message); err != nil {
		return "", err
	}

	// The connector asks AO Cloud for this machine's address now that an
	// account holds it.
	if err := c.doJSON(ctx, http.MethodPost, "mobile/remote-access", nil, &status); err != nil {
		return "", remoteHostDaemonError(err)
	}
	_, err = c.waitForTunnelAddress(ctx, directory.FixedAddresses && registration["url"] == "")
	if errors.Is(err, errTunnelNotReady) {
		_, err = fmt.Fprintln(out, "The fixed address is not ready yet; run `ao remote` in a minute.")
		return label, err
	}
	if err != nil {
		return "", err
	}
	_, err = fmt.Fprintf(out, "Your desktops and phones signed in to %s list this machine within about 30 seconds.\n", session.User.Email)
	return label, err
}

func cliLoginPath() (string, error) {
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	return filepath.Join(cfg.DataDir, "cli-login.json"), nil
}

func readCLILogin() (*cliLogin, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	if cfg.LocalOnly {
		return nil, errLocalOnly
	}
	path := filepath.Join(cfg.DataDir, "cli-login.json")
	data, err := os.ReadFile(path) // #nosec G304 -- fixed file under the AO data dir.
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var login cliLogin
	if err := json.Unmarshal(data, &login); err != nil {
		return nil, fmt.Errorf("read %s: %w; run `ao login`", path, err)
	}
	return &login, nil
}

func writeCLILogin(login *cliLogin) error {
	path, err := cliLoginPath()
	if err != nil {
		return err
	}
	data, err := json.Marshal(login) //nolint:gosec // G117: cliLogin persists the account refresh token to an owner-only 0600 file so --host and ao hosts can renew the sign-in.
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(path, data)
}

// accountSession trades the saved refresh token for a fresh session and saves
// the rotated one.
func (c *commandContext) accountSession(ctx context.Context) (*cliLogin, workOSDeviceSession, error) {
	unlock, err := lockCLILogin(ctx)
	if err != nil {
		return nil, workOSDeviceSession{}, err
	}
	defer unlock()
	login, err := readCLILogin()
	if err != nil {
		return nil, workOSDeviceSession{}, err
	}
	if login == nil {
		return nil, workOSDeviceSession{}, errNotSignedIn
	}
	session, err := refreshWorkOSSession(ctx, login)
	if errors.Is(err, errSignInExpired) {
		// The daemon reads a sign-in with no refresh token as signed out.
		login.RefreshToken = ""
		if saveErr := writeCLILogin(login); saveErr != nil {
			return nil, workOSDeviceSession{}, saveErr
		}
		return nil, workOSDeviceSession{}, err
	}
	if err != nil {
		return nil, workOSDeviceSession{}, err
	}
	login.RefreshToken = session.RefreshToken
	return login, session, writeCLILogin(login)
}

func lockCLILogin(ctx context.Context) (func(), error) {
	path, err := cliLoginPath()
	if err != nil {
		return nil, err
	}
	lock, err := datadirlock.AcquireNamed(ctx, filepath.Dir(path), "cli-login.lock", 30*time.Second)
	switch {
	case errors.Is(err, datadirlock.ErrUnsupported):
		return func() {}, nil
	case errors.Is(err, datadirlock.ErrLocked):
		return nil, errors.New("another ao command is saving this machine's sign-in; try again")
	case err != nil:
		return nil, err
	}
	return func() { _ = lock.Release() }, nil
}

func updateCLILogin(ctx context.Context, from *cliLogin, change func(*cliLogin)) (*cliLogin, error) {
	unlock, err := lockCLILogin(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	latest, err := readCLILogin()
	if err != nil {
		return nil, err
	}
	if latest == nil {
		return nil, errNotSignedIn
	}
	if latest.UserID != from.UserID || latest.CloudURL != from.CloudURL {
		return nil, errors.New("this machine signed in to another account while the command ran; run it again")
	}
	change(latest)
	return latest, writeCLILogin(latest)
}

func refreshWorkOSSession(ctx context.Context, login *cliLogin) (workOSDeviceSession, error) {
	if login.RefreshToken == "" {
		return workOSDeviceSession{}, errSignInExpired
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {login.ClientID},
		"refresh_token": {login.RefreshToken},
	}.Encode()
	var session workOSDeviceSession
	err := workOSPost(ctx, &http.Client{Timeout: 30 * time.Second}, "/user_management/authenticate", "application/x-www-form-urlencoded", strings.NewReader(form), &session)
	switch {
	case session.Error == "invalid_grant":
		return workOSDeviceSession{}, errSignInExpired
	case err != nil:
		return workOSDeviceSession{}, fmt.Errorf("refresh your sign-in: %w", err)
	case session.AccessToken == "" || session.RefreshToken == "":
		return workOSDeviceSession{}, errors.New("refresh your sign-in: WorkOS returned no session")
	}
	return session, nil
}

// refreshAccountHosts reads the account's machines and saves them for --host.
func (c *commandContext) refreshAccountHosts(ctx context.Context) (*cliLogin, error) {
	login, session, err := c.accountSession(ctx)
	if err != nil {
		return nil, err
	}
	directory, err := readAccountHosts(ctx, login.CloudURL, session.AccessToken)
	if err != nil {
		return nil, err
	}
	return updateCLILogin(ctx, login, func(latest *cliLogin) { latest.Hosts = directory.Hosts })
}

func readAccountHosts(ctx context.Context, cloudBase, accessToken string) (accountHostDirectory, error) {
	var directory accountHostDirectory
	client := &http.Client{Timeout: 30 * time.Second}
	if err := cloudJSON(ctx, client, http.MethodGet, cloudBase+"/api/cloud/v1/me/hosts", accessToken, "", nil, &directory); err != nil {
		return directory, fmt.Errorf("read your Orchestrator account's machines: %w", err)
	}
	return directory, nil
}

// noFixedAddressNow reports AO Cloud's answers to a registration without
// `url` that mean it could not make the fixed address: out of fixed
// addresses (409), too many fixed-address writes (429), or Cloudflare failed
// (502). A registration with `url` still lists the machine.
func noFixedAddressNow(status int) bool {
	return status == http.StatusConflict || status == http.StatusTooManyRequests || status == http.StatusBadGateway
}

// waitForTunnelAddress returns the tunnel's https origin once the daemon
// reports one; with fixed, only once it is the fixed address.
func (c *commandContext) waitForTunnelAddress(ctx context.Context, fixed bool) (string, error) {
	deadline := c.deps.Now().Add(90 * time.Second)
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		var status remoteHostStatus
		if err := c.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status); err != nil {
			return "", remoteHostDaemonError(err)
		}
		kind := "tunnel"
		if status.UseTailscale {
			kind, fixed = "tailscale", false
		}
		if !fixed || status.Tunnel.Fixed {
			for _, endpoint := range status.Endpoints {
				if endpoint.Kind == kind && endpoint.Secure {
					origin := "https://" + endpoint.Host
					if endpoint.Port != 443 && endpoint.Port != 0 {
						origin += ":" + strconv.Itoa(endpoint.Port)
					}
					return origin, nil
				}
			}
		}
		if !status.UseTailscale && !status.Tunnel.Supported && !status.Tunnel.Installing {
			return "", errors.New("tunnel unavailable: install cloudflared, then rerun `ao remote on`")
		}
		if !c.deps.Now().Before(deadline) {
			return "", errTunnelNotReady
		}
		c.deps.Sleep(2 * time.Second)
	}
}

func (d workOSDeviceAuthorization) link() string {
	return cmp.Or(d.VerificationURIComplete, d.VerificationURI)
}

func printSignInLink(out io.Writer, showQR bool) func(workOSDeviceAuthorization) error {
	return func(device workOSDeviceAuthorization) error {
		if _, err := fmt.Fprintf(out, "\nTo sign in to your Orchestrator account, open this link on any device:\n\n  %s\n\n", device.link()); err != nil {
			return err
		}
		if showQR {
			if err := writeQR(out, device.link()); err != nil {
				return err
			}
			if _, err := fmt.Fprintln(out, "Or scan this code with your phone's camera."); err != nil {
				return err
			}
		}
		_, err := fmt.Fprintf(out, "Check that the page shows the code %s.\n\nWaiting for you to sign in...\n", device.UserCode)
		return err
	}
}

// signInWithDeviceCode runs WorkOS's device authorization flow: the user
// approves the printed code on any signed-in browser or phone.
func (c *commandContext) signInWithDeviceCode(ctx context.Context, clientID string, show func(workOSDeviceAuthorization) error) (workOSDeviceSession, error) {
	client := &http.Client{Timeout: 30 * time.Second}
	var device workOSDeviceAuthorization
	body, _ := json.Marshal(map[string]string{"client_id": clientID})
	if err := workOSPost(ctx, client, "/user_management/authorize/device", "application/json", bytes.NewReader(body), &device); err != nil {
		return workOSDeviceSession{}, fmt.Errorf("start sign-in: %w", err)
	}
	if err := show(device); err != nil {
		return workOSDeviceSession{}, err
	}

	interval := 5 * time.Second
	if device.Interval > 0 {
		interval = time.Duration(device.Interval) * time.Second
	}
	expires := c.deps.Now().Add(time.Duration(max(device.ExpiresIn, 60)) * time.Second)
	form := url.Values{
		"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
		"device_code": {device.DeviceCode},
		"client_id":   {clientID},
	}.Encode()
	for {
		c.deps.Sleep(interval)
		if err := ctx.Err(); err != nil {
			return workOSDeviceSession{}, err
		}
		var session workOSDeviceSession
		err := workOSPost(ctx, client, "/user_management/authenticate", "application/x-www-form-urlencoded", strings.NewReader(form), &session)
		switch {
		case err == nil && session.AccessToken != "":
			return session, nil
		case session.Error == "authorization_pending":
		case session.Error == "slow_down":
			interval += 5 * time.Second
		case session.Error == "access_denied":
			return workOSDeviceSession{}, errors.New("sign-in was declined")
		case session.Error == "expired_token":
			return workOSDeviceSession{}, errSignInLinkExpired
		case err != nil && session.Error == "":
			// A dropped connection is retried until the code expires.
		default:
			return workOSDeviceSession{}, fmt.Errorf("sign-in failed: %s", session.Error)
		}
		if !c.deps.Now().Before(expires) {
			return workOSDeviceSession{}, errSignInLinkExpired
		}
	}
}

// workOSPost decodes the body into out for any status, so a 400 still yields
// its OAuth error field.
func workOSPost(ctx context.Context, client *http.Client, path, contentType string, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, workOSAPIBase+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Accept", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, out); err != nil && res.StatusCode < 300 {
		return err
	}
	if res.StatusCode >= 300 {
		return fmt.Errorf("WorkOS answered %d", res.StatusCode)
	}
	return nil
}

type cloudError struct {
	status  int
	code    string
	message string
}

func (e *cloudError) Error() string {
	if e.code != "" {
		return fmt.Sprintf("Orchestrator Cloud answered %d (%s)", e.status, e.code)
	}
	return fmt.Sprintf("Orchestrator Cloud answered %d", e.status)
}

func cloudJSON(ctx context.Context, client *http.Client, method, target, bearer, idempotencyKey string, body, out any) error {
	payload, upload := body.(*daemonBody)
	if body != nil && !upload {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = &daemonBody{data: data}
	}
	req, err := newJSONRequest(ctx, method, target, payload, nil)
	if err != nil {
		return err
	}
	if upload {
		uploadTimeouts(client)
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Accept", "application/json")
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxRawResponseBytes))
	if err != nil {
		return err
	}
	if res.StatusCode >= 300 {
		return newCloudError(res.StatusCode, data)
	}
	if out == nil || len(data) == 0 {
		return nil
	}
	return json.Unmarshal(data, out)
}

func newCloudError(status int, data []byte) *cloudError {
	var envelope struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(data, &envelope)
	return &cloudError{status: status, code: envelope.Code, message: envelope.Message}
}

func fitHostLabel(name string) string {
	runes := []rune(strings.TrimSpace(name))
	for len(string(runes)) > remoteHostLinkLabelMaxBytes {
		runes = runes[:len(runes)-1]
	}
	return strings.TrimSpace(string(runes))
}

// writeQR prints text as a QR code in black on white with half-block
// characters, two modules per character row, so it scans on dark and light
// terminals alike.
func writeQR(out io.Writer, text string) error {
	code, err := qr.Encode(text, qr.L)
	if err != nil {
		return err
	}
	const quiet = 4 // the QR spec's minimum margin
	black := func(x, y int) bool {
		x, y = x-quiet, y-quiet
		return x >= 0 && y >= 0 && x < code.Size && y < code.Size && code.Black(x, y)
	}
	size := code.Size + 2*quiet
	var b strings.Builder
	for y := 0; y < size; y += 2 {
		b.WriteString("  \x1b[30;47m")
		for x := 0; x < size; x++ {
			top, bottom := black(x, y), black(x, y+1)
			switch {
			case top && bottom:
				b.WriteString("█")
			case top:
				b.WriteString("▀")
			case bottom:
				b.WriteString("▄")
			default:
				b.WriteString(" ")
			}
		}
		b.WriteString("\x1b[0m\n")
	}
	_, err = io.WriteString(out, b.String())
	return err
}
