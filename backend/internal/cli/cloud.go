package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
)

const (
	cloudDisplayNameMaxRunes = 60
	cloudSpawnWaitTimeout    = 10 * time.Minute
	cloudSpawnPollInterval   = 3 * time.Second
	cloudSessionListDefault  = 50
)

// cloudFlags are shared by every `ao cloud` command.
type cloudFlags struct {
	cloudURL string
	org      string
	json     bool
}

func newCloudCommand(ctx *commandContext) *cobra.Command {
	flags := &cloudFlags{}
	cmd := &cobra.Command{
		Use:   "cloud",
		Short: "Work with Orchestrator Cloud from the terminal: sessions, projects, automations and more",
		Long: "Work with Orchestrator Cloud from the terminal: everything the app does with it.\n\n" +
			"Sign in once with `ao cloud login`, or set AO_API_KEY to a service key for scripts and\n" +
			"CI (`ao cloud key create`). Start standalone agents with `ao cloud agent spawn` and\n" +
			"project sessions with `ao cloud session create`. The sign-in is this CLI's own and does\n" +
			"not affect the desktop app's.\n\n" +
			"Exit codes: 0 done, 1 failed, 2 usage error, 3 a person must act (sign in, connect\n" +
			"GitHub, pick a plan, answer the agent), 4 accepted but a wait ended before it was\n" +
			"confirmed (do not repeat it).",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	cmd.PersistentFlags().StringVar(&flags.cloudURL, "cloud-url", "", "Orchestrator Cloud API URL. login defaults to $AO_CLOUD_URL, then the daemon's setting, then "+defaultCloudURL+"; other commands use the URL you signed in to and refuse a different one")
	cmd.PersistentFlags().StringVar(&flags.org, "org", "", "Organization id or slug to use instead of the active one")
	cmd.PersistentFlags().BoolVar(&flags.json, "json", false, "Print JSON")
	cmd.AddCommand(newCloudLoginCommand(ctx, flags))
	cmd.AddCommand(newCloudLogoutCommand(ctx, flags))
	cmd.AddCommand(newCloudWhoamiCommand(ctx, flags))
	cmd.AddCommand(newCloudOrgCommand(ctx, flags))
	cmd.AddCommand(newCloudAgentCommand(ctx, flags))
	cmd.AddCommand(newCloudSessionCommand(ctx, flags))
	cc := &cloudCLI{ctx: ctx, flags: flags}
	cmd.AddCommand(cc.projectCommand(), cc.automationCommand(), cc.githubCommand(), cc.accountCommand(),
		cc.keyCommand(), cc.limitsCommand(), cc.usageCommand(), cc.artifactCommand(), cc.cliSessionsCommand())
	return cmd
}

// cloudConn is a signed-in AO Cloud client and the organization to act in.
type cloudConn struct {
	client *cloudapi.Client
	auth   *cloudCLIAuth
	orgID  string
	// orgKind is the organization's kind when known (personal, team,
	// enterprise), for usage counts.
	orgKind string
	// serviceKey is set when AO_API_KEY authenticates the command; keyID is
	// the key's id once AO Cloud named it.
	serviceKey bool
	keyID      string
	// account is GET /me, once read.
	account *cloudapi.CurrentAccount
}

func (c *commandContext) cloudClientFor(auth *cloudCLIAuth) *cloudapi.Client {
	client := c.cloudAPIClient(auth.CloudURL, func(ctx context.Context) (string, error) { return c.cloudAccessToken(ctx, auth) })
	// A token AO Cloud refuses before its expiry (rotated by another copy,
	// revoked) is renewed once and the request sent again.
	client.Refresh = func(ctx context.Context, rejected string) (string, error) {
		return c.renewCloudAccessToken(ctx, auth, rejected)
	}
	return client
}

// cloudAccount reads GET /me once per command.
func (conn *cloudConn) cloudAccount(ctx context.Context) (cloudapi.CurrentAccount, error) {
	if conn.account != nil {
		return *conn.account, nil
	}
	account, err := conn.client.CurrentAccount(ctx)
	if err != nil {
		return cloudapi.CurrentAccount{}, cloudCallError(err)
	}
	conn.account = &account
	return account, nil
}

// connectServiceKey connects with AO_API_KEY: AO Cloud as for `ao cloud
// login` (--cloud-url, AO_CLOUD_URL, the daemon's, then production), in the
// key's own organization unless --org names another it may use.
func (c *commandContext) connectServiceKey(ctx context.Context, flags *cloudFlags, key string) (*cloudConn, error) {
	base, err := c.loginCloudURL(ctx, flags.cloudURL)
	if err != nil {
		return nil, err
	}
	auth := &cloudCLIAuth{CloudURL: base, AccessToken: key}
	conn := &cloudConn{auth: auth, serviceKey: true}
	conn.client = c.cloudAPIClient(base, func(context.Context) (string, error) { return key, nil })
	account, err := conn.cloudAccount(ctx)
	if err != nil {
		return nil, err
	}
	if account.ServiceKey != nil {
		conn.keyID, conn.orgID = account.ServiceKey.ID, account.ServiceKey.OrgID
	}
	if org := strings.TrimSpace(flags.org); org != "" {
		found, err := findCloudOrg(account.Organizations, org)
		if err != nil {
			return nil, err
		}
		conn.orgID = found.ID
	}
	if conn.orgID == "" && len(account.Organizations) > 0 {
		conn.orgID = account.Organizations[0].ID
	}
	for _, o := range account.Organizations {
		if o.ID == conn.orgID {
			conn.orgKind = o.Kind
		}
	}
	return conn, nil
}

// sameOriginRedirects refuses a redirect that leaves the AO Cloud origin the
// sign-in is bound to. Go keeps Authorization on a redirect to another scheme
// or port of the same host, which would send the token elsewhere.
func sameOriginRedirects(base string) func(*http.Request, []*http.Request) error {
	origin, _ := url.Parse(base)
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 { // Go's default limit
			return errors.New("stopped after 10 redirects")
		}
		if origin == nil || !strings.EqualFold(req.URL.Scheme, origin.Scheme) || !strings.EqualFold(req.URL.Host, origin.Host) {
			return fmt.Errorf("refused a redirect from %s to %s://%s", base, req.URL.Scheme, req.URL.Host)
		}
		return nil
	}
}

// connectCloud loads the sign-in and resolves the organization; needOrg
// refuses to go on without one.
func (c *commandContext) connectCloud(ctx context.Context, flags *cloudFlags, needOrg bool) (*cloudConn, error) {
	if c.cloud != nil {
		if needOrg && c.cloud.orgID == "" {
			return nil, errors.New("no active organization; run `ao cloud org ls` and `ao cloud org use <org>`")
		}
		return c.cloud, nil
	}
	key, err := cloudAPIKey()
	if err != nil {
		return nil, err
	}
	if key != "" {
		conn, err := c.connectServiceKey(ctx, flags, key)
		if err != nil {
			return nil, err
		}
		c.cloud = conn
		return conn, nil
	}
	auth, err := signedInCloud(flags.cloudURL)
	if errors.Is(err, errCloudSignedOut) {
		return nil, needsUser(fmt.Errorf("%w, or set %s to a service key", err, cloudAPIKeyEnv))
	}
	if err != nil {
		return nil, err
	}
	conn := &cloudConn{auth: &auth, orgID: auth.ActiveOrgID, orgKind: auth.ActiveOrgKind}
	conn.client = c.cloudClientFor(conn.auth)
	if org := strings.TrimSpace(flags.org); org != "" {
		// Ids and slugs both resolve through the membership list: a slug may
		// look like an id.
		account, err := conn.cloudAccount(ctx)
		if err != nil {
			return nil, err
		}
		found, err := findCloudOrg(account.Organizations, org)
		if err != nil {
			return nil, err
		}
		conn.orgID, conn.orgKind = found.ID, found.Kind
	}
	if needOrg && conn.orgID == "" {
		return nil, errors.New("no active organization; run `ao cloud org ls` and `ao cloud org use <org>`")
	}
	c.cloud = conn
	return conn, nil
}

// cloudCallError points a refused sign-in at `ao cloud login`. Answers a
// person must act on (sign in, pick a plan, end a session or raise a limit,
// ask an owner or admin) exit 3. AO Cloud unable to confirm a sign-in (503
// authentication_unavailable) exits 1 and keeps it: nothing was revoked.
func cloudCallError(err error) error {
	var apiErr *cloudapi.Error
	var unavailable authUnavailableError
	switch {
	case errors.As(err, &unavailable):
		return err
	case authUnavailable(err):
		return authUnavailableError{err}
	case errors.As(err, &apiErr) && apiErr.Status == http.StatusUnauthorized:
		if strings.TrimSpace(os.Getenv(cloudAPIKeyEnv)) != "" {
			return needsUser(fmt.Errorf("%w; %s is unknown, expired or revoked, or its creator is no longer an owner or admin", err, cloudAPIKeyEnv))
		}
		return needsUser(fmt.Errorf("%w; run `ao cloud login`", err))
	case errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden && apiErr.Code == orgAdminRequiredCode:
		return needsUser(adminRequiredError{apiErr})
	case errors.As(err, &apiErr) && apiErr.Status == http.StatusPaymentRequired:
		return needsUser(fmt.Errorf("%w; choose a plan with `ao cloud usage upgrade`", err))
	case errors.As(err, &apiErr) && apiErr.Status == http.StatusTooManyRequests && limitRefusal(apiErr) != "":
		return needsUser(fmt.Errorf("%w; %s", err, limitRefusal(apiErr)))
	case errors.Is(err, errCloudSignedOut):
		return needsUser(err)
	}
	return err
}

func findCloudOrg(orgs []cloudapi.Organization, ref string) (cloudapi.Organization, error) {
	for _, org := range orgs {
		if org.ID == ref || strings.EqualFold(org.Slug, ref) {
			return org, nil
		}
	}
	return cloudapi.Organization{}, fmt.Errorf("you are not a member of organization %q; run `ao cloud org ls`", ref)
}

func orgLabel(orgs []cloudapi.Organization, id string) string {
	for _, org := range orgs {
		if org.ID == id {
			return fmt.Sprintf("%s (%s)", org.DisplayName, org.ID)
		}
	}
	if id == "" {
		return "none"
	}
	return id
}

// --- login / logout / whoami ---------------------------------------------

func newCloudLoginCommand(ctx *commandContext, flags *cloudFlags) *cobra.Command {
	var showQR bool
	cmd := &cobra.Command{
		Use:   "login",
		Short: "Sign in to Orchestrator Cloud with a code you approve on any device",
		Long: "Sign in to Orchestrator Cloud with a code you approve on any device.\n\n" +
			"Open the printed link in any browser, or scan the QR code (--qr), and sign in.\n" +
			"Works on a machine with no browser, such as a VM or over SSH.\n" +
			"--org picks the active organization; otherwise the first one is used.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.runCloudLogin(cmd.Context(), cmd.OutOrStdout(), flags, showQR)
		},
	}
	cmd.Flags().BoolVar(&showQR, "qr", false, "Also print the sign-in link as a QR code")
	return cmd
}

func (c *commandContext) runCloudLogin(ctx context.Context, out io.Writer, flags *cloudFlags, showQR bool) (err error) {
	method := "device"
	defer func() { c.emitCloudLogin(ctx, method, err) }()
	key, err := cloudAPIKey()
	if err != nil {
		return err
	}
	if key != "" {
		// AO_API_KEY wins over any sign-in: check it instead of signing in.
		method = "service_key"
		return c.checkServiceKeyLogin(ctx, out, flags)
	}
	cloudURL, err := c.loginCloudURL(ctx, flags.cloudURL)
	if err != nil {
		return err
	}
	// With --json the prompts go to stderr so stdout stays parseable.
	prompts := out
	if flags.json {
		prompts = c.deps.Err
	}
	session, err := c.signInWithDeviceCode(ctx, prompts, workOSClientID(), showQR)
	if err != nil {
		if strings.Contains(err.Error(), "sign-in link expired") {
			return errors.New("the sign-in link expired; run `ao cloud login` again")
		}
		return err
	}
	auth := cloudCLIAuth{
		CloudURL:     cloudURL,
		ClientID:     workOSClientID(),
		AccessToken:  session.AccessToken,
		RefreshToken: session.RefreshToken,
		UserID:       session.User.ID,
		UserEmail:    session.User.Email,
	}
	// Trade the WorkOS session for AO's own CLI tokens and keep only those.
	// Only an AO Cloud without them (404 CLI_AUTH_DISABLED) keeps the WorkOS
	// sign-in. Any other failure stores nothing: a WorkOS refresh token never
	// lands on disk where AO Cloud offers CLI tokens.
	pair, exchangeErr := c.exchangeCLIToken(ctx, cloudURL, session.AccessToken)
	switch {
	case exchangeErr == nil:
		applyCLITokens(&auth, pair)
	case cliAuthUnavailable(exchangeErr):
		auth.CLIAuthCheckedAt = c.now()
	case authUnavailable(exchangeErr):
		return fmt.Errorf("%w; nothing was saved", authUnavailableError{exchangeErr})
	default:
		return fmt.Errorf("could not finish signing in to %s (%w); nothing was saved, run `ao cloud login` again", cloudURL, exchangeErr)
	}
	// The new token as-is: it is not saved yet, so it must not be swapped for
	// a saved sign-in, however near its expiry.
	client := c.cloudAPIClient(cloudURL, func(context.Context) (string, error) { return auth.AccessToken, nil })
	account, err := client.CurrentAccount(ctx)
	if err != nil {
		return fmt.Errorf("read your Orchestrator Cloud account at %s: %w", cloudURL, err)
	}
	if account.User.Email != "" {
		auth.UserEmail = account.User.Email
	}
	// An unknown --org must not throw away the sign-in just approved: it is
	// saved with the usual organization, and the command then exits 2 naming
	// the organizations to choose from.
	var unknownOrg error
	if want := strings.TrimSpace(flags.org); want != "" {
		if org, err := findCloudOrg(account.Organizations, want); err == nil {
			auth.ActiveOrgID = org.ID
		} else {
			unknownOrg = usageError{fmt.Errorf("signed in, but you are not a member of organization %q; yours: %s. Pick one with `ao cloud org use <org>`", want, orgChoices(account.Organizations))}
		}
	}
	if auth.ActiveOrgID == "" {
		// Keep the organization chosen at the last sign-in, if still a member.
		if previous, err := loadCloudAuth(); err == nil && previous.CloudURL == cloudURL {
			if _, err := findCloudOrg(account.Organizations, previous.ActiveOrgID); err == nil {
				auth.ActiveOrgID = previous.ActiveOrgID
			}
		}
		if auth.ActiveOrgID == "" && len(account.Organizations) > 0 {
			auth.ActiveOrgID = account.Organizations[0].ID
		}
	}
	for _, org := range account.Organizations {
		if org.ID == auth.ActiveOrgID {
			auth.ActiveOrgKind = org.Kind
		}
	}
	if err := withCloudAuthLock(ctx, func() error { return saveCloudAuth(auth) }); err != nil {
		return fmt.Errorf("save your Orchestrator Cloud sign-in: %w", err)
	}
	if flags.json {
		if err := writeJSON(out, cloudWhoami(auth, account)); err != nil {
			return err
		}
		return unknownOrg
	}
	_, err = fmt.Fprintf(out, "Orchestrator Cloud: %s\nActive organization: %s\n", cloudURL, orgLabel(account.Organizations, auth.ActiveOrgID))
	if err == nil && len(account.Organizations) > 1 && unknownOrg == nil {
		_, err = fmt.Fprintln(out, "Switch with `ao cloud org use <org>`; list them with `ao cloud org ls`.")
	}
	if err == nil && !auth.cliTokens() && session.RefreshToken == "" {
		_, err = fmt.Fprintln(out, "Note: this sign-in cannot be renewed; run `ao cloud login` again when it expires.")
	}
	if err == nil {
		err = unknownOrg
	}
	return err
}

// orgChoices lists organizations as "slug (id)" for an error message.
func orgChoices(orgs []cloudapi.Organization) string {
	if len(orgs) == 0 {
		return "none"
	}
	parts := make([]string, 0, len(orgs))
	for _, org := range orgs {
		parts = append(parts, fmt.Sprintf("%s (%s)", or(org.Slug, org.DisplayName), org.ID))
	}
	return strings.Join(parts, ", ")
}

func newCloudLogoutCommand(ctx *commandContext, flags *cloudFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "logout",
		Short: "Sign this CLI out of Orchestrator Cloud",
		Long: "Sign this CLI out of Orchestrator Cloud: revoke its CLI sign-in there and forget it\n" +
			"here. AO_API_KEY is not affected; unset it yourself.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			explicit, err := explicitCloudURL(flags.cloudURL)
			if err != nil {
				return err
			}
			removed := false
			var revokeErr error
			err = withCloudAuthLock(cmd.Context(), func() error {
				saved, loadErr := loadCloudAuth()
				if loadErr == nil && explicit != "" && saved.CloudURL != explicit {
					return fmt.Errorf("signed in to %s, not %s; nothing was signed out", saved.CloudURL, explicit)
				}
				if loadErr == nil && saved.cliTokens() {
					revokeErr = ctx.revokeCLITokens(cmd.Context(), saved)
				}
				var err error
				removed, err = deleteCloudAuth()
				return err
			})
			if err != nil {
				return err
			}
			if revokeErr != nil && !cliAuthUnavailable(revokeErr) {
				// Forgotten here either way; unused, it stops working in 30 days.
				_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "Could not revoke the sign-in on Orchestrator Cloud (%v); unused, it stops working within 30 days.\n", revokeErr)
			}
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), map[string]bool{"signedOut": removed})
			}
			message := "Signed out of Orchestrator Cloud."
			if !removed {
				message = "Not signed in to Orchestrator Cloud."
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), message)
			return err
		},
	}
}

type cloudWhoamiOutput struct {
	CloudURL    string                  `json:"cloudUrl"`
	User        cloudapi.CurrentUser    `json:"user"`
	ActiveOrgID string                  `json:"activeOrgId"`
	ActiveOrg   *cloudapi.Organization  `json:"activeOrg,omitempty"`
	Orgs        []cloudapi.Organization `json:"organizations"`
	// AuthKind is how this CLI authenticates: cli_token (AO's CLI tokens),
	// workos (an AO Cloud without CLI tokens), or service_key (AO_API_KEY).
	AuthKind   string                       `json:"authKind"`
	ServiceKey *cloudapi.ServiceKeyIdentity `json:"serviceKey,omitempty"`
	// SignInExpiresAt is when an unused CLI sign-in stops working.
	SignInExpiresAt string `json:"signInExpiresAt,omitempty"`
}

func cloudWhoami(auth cloudCLIAuth, account cloudapi.CurrentAccount) cloudWhoamiOutput {
	out := cloudWhoamiOutput{CloudURL: auth.CloudURL, User: account.User, ActiveOrgID: auth.ActiveOrgID, Orgs: account.Organizations, AuthKind: auth.authKind(), ServiceKey: account.ServiceKey}
	if strings.HasPrefix(auth.AccessToken, serviceKeyPrefix) {
		out.AuthKind = authKindServiceKey
	}
	if auth.cliTokens() && !auth.RefreshTokenExpiresAt.IsZero() {
		out.SignInExpiresAt = auth.RefreshTokenExpiresAt.UTC().Format(time.RFC3339)
	}
	if out.Orgs == nil {
		out.Orgs = []cloudapi.Organization{}
	}
	for i := range account.Organizations {
		if account.Organizations[i].ID == auth.ActiveOrgID {
			out.ActiveOrg = &account.Organizations[i]
		}
	}
	return out
}

func newCloudWhoamiCommand(ctx *commandContext, flags *cloudFlags) *cobra.Command {
	return &cobra.Command{
		Use:   "whoami",
		Short: "Show the signed-in Orchestrator Cloud user, active organization and URL",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			conn, err := ctx.connectCloud(cmd.Context(), flags, false)
			if err != nil {
				return err
			}
			account, err := conn.client.CurrentAccount(cmd.Context())
			if err != nil {
				return cloudCallError(err)
			}
			auth := *conn.auth
			auth.ActiveOrgID = conn.orgID
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), cloudWhoami(auth, account))
			}
			who := cloudWhoami(auth, account)
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "User: %s\nOrganization: %s\nOrchestrator Cloud: %s\nSigned in with: %s\n",
				account.User.Email, orgLabel(account.Organizations, auth.ActiveOrgID), auth.CloudURL, whoamiAuthLabel(who))
			return err
		},
	}
}

// --- org -----------------------------------------------------------------

func newCloudOrgCommand(ctx *commandContext, flags *cloudFlags) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "org",
		Short: "List your Orchestrator Cloud organizations and pick the active one",
		Args:  noArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	cmd.AddCommand(&cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List your organizations",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			conn, err := ctx.connectCloud(cmd.Context(), flags, false)
			if err != nil {
				return err
			}
			account, err := conn.client.CurrentAccount(cmd.Context())
			if err != nil {
				return cloudCallError(err)
			}
			if flags.json {
				orgs := account.Organizations
				if orgs == nil {
					orgs = []cloudapi.Organization{}
				}
				return writeJSON(cmd.OutOrStdout(), orgs)
			}
			tw := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(tw, "\tID\tSLUG\tNAME\tROLE")
			for _, org := range account.Organizations {
				marker := ""
				if org.ID == conn.orgID {
					marker = "*"
				}
				_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", marker, org.ID, org.Slug, org.DisplayName, org.Role)
			}
			return tw.Flush()
		},
	})
	cmd.AddCommand(&cobra.Command{
		Use:   "use <org>",
		Short: "Set the active organization by id or slug",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			conn, err := ctx.connectCloud(cmd.Context(), flags, false)
			if err != nil {
				return err
			}
			if conn.serviceKey {
				return usageError{errors.New("a service key works in its own organization; `ao cloud org use` applies to `ao cloud login`")}
			}
			account, err := conn.client.CurrentAccount(cmd.Context())
			if err != nil {
				return cloudCallError(err)
			}
			org, err := findCloudOrg(account.Organizations, strings.TrimSpace(args[0]))
			if err != nil {
				return err
			}
			err = withCloudAuthLock(cmd.Context(), func() error {
				current, err := loadCloudAuth()
				if err != nil {
					return err
				}
				if current.UserID != conn.auth.UserID || current.CloudURL != conn.auth.CloudURL {
					return errors.New("you signed in again while this ran; run `ao cloud org use` again")
				}
				current.ActiveOrgID, current.ActiveOrgKind = org.ID, org.Kind
				return saveCloudAuth(current)
			})
			if err != nil {
				return err
			}
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), org)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Active organization: %s (%s)\n", org.DisplayName, org.ID)
			return err
		},
	})
	return cmd
}

// idempotencyKeyHelp documents --idempotency-key on commands that create.
const idempotencyKeyHelp = "Idempotency key for this request (default: a new UUID). Choose one on the first attempt and reuse it to retry the same request safely: AO Cloud returns the first result instead of acting twice"

// idempotencyKeyOrNew returns the caller's key, or a new one for this call.
func idempotencyKeyOrNew(key string) string {
	if key = strings.TrimSpace(key); key != "" {
		return key
	}
	return uuid.NewString()
}

// --- agent spawn ---------------------------------------------------------

type cloudSpawnOptions struct {
	harness, model, effort, name, approvalMode, provider, idempotencyKey string
	wait                                                                 bool
}

func newCloudAgentCommand(ctx *commandContext, flags *cloudFlags) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "agent",
		Short: "Start standalone Orchestrator Cloud agents",
		Args:  noArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	opts := &cloudSpawnOptions{}
	spawn := &cobra.Command{
		Use:   "spawn --harness <harness> [flags] <prompt>",
		Short: "Start a standalone agent: one cloud session with no project or repository",
		Long: "Start a standalone agent: one cloud session with no project or repository.\n\n" +
			"The prompt is the rest of the command line. Prints the new project and session ids.",
		Example: `  ao cloud agent spawn --harness claude-code "Summarize the latest Go release notes"
  ao cloud agent spawn --harness codex --model gpt-5 --effort high --wait "Draft a migration plan"`,
		Args: usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runCloudAgentSpawn(cmd.Context(), cmd.OutOrStdout(), flags, opts, strings.Join(args, " "), "cloud_agent_spawn")
		},
	}
	spawn.Flags().StringVar(&opts.harness, "harness", "", "Coding agent to run, e.g. claude-code or codex (required)")
	spawn.Flags().StringVar(&opts.model, "model", "", "Model id (default: the harness default)")
	spawn.Flags().StringVar(&opts.effort, "effort", "", "Reasoning effort: default, none, minimal, low, medium, high, xhigh, max or ultra")
	spawn.Flags().StringVar(&opts.name, "name", "", "Display name (default: taken from the prompt)")
	spawn.Flags().StringVar(&opts.approvalMode, "approval-mode", "", "Approval mode: default, accept-edits, auto or bypass-permissions")
	spawn.Flags().StringVar(&opts.provider, "provider", "", "Sandbox provider (default: the organization's default)")
	spawn.Flags().BoolVar(&opts.wait, "wait", false, "Wait until the session's sandbox is running")
	spawn.Flags().StringVar(&opts.idempotencyKey, "idempotency-key", "", idempotencyKeyHelp)
	cmd.AddCommand(spawn)
	return cmd
}

// defaultCloudDisplayName names an agent after the first line of its prompt.
func defaultCloudDisplayName(prompt string) string {
	for _, line := range strings.Split(prompt, "\n") {
		name := strings.Join(strings.Fields(line), " ")
		if name == "" {
			continue
		}
		if utf8.RuneCountInString(name) > cloudDisplayNameMaxRunes {
			runes := []rune(name)
			name = strings.TrimSpace(string(runes[:cloudDisplayNameMaxRunes-1])) + "…"
		}
		return name
	}
	return "Standalone agent"
}

func (c *commandContext) runCloudAgentSpawn(ctx context.Context, out io.Writer, flags *cloudFlags, opts *cloudSpawnOptions, prompt, entry string) error {
	// Checked here rather than with cobra's MarkFlagRequired, whose error is
	// not a usage error and would exit 1 instead of 2.
	if strings.TrimSpace(opts.harness) == "" {
		return usageError{errors.New(`required flag "harness" not set; pass --harness claude-code, codex, cursor or opencode`)}
	}
	if strings.TrimSpace(prompt) == "" {
		return usageError{errors.New("a prompt is required")}
	}
	conn, err := c.connectCloud(ctx, flags, true)
	if err != nil {
		return err
	}
	name := strings.TrimSpace(opts.name)
	if name == "" {
		name = defaultCloudDisplayName(prompt)
	}
	input := cloudapi.StandaloneAgentInput{
		Harness:         strings.TrimSpace(opts.harness),
		DisplayName:     name,
		Prompt:          prompt,
		Model:           strings.TrimSpace(opts.model),
		ReasoningEffort: strings.TrimSpace(opts.effort),
		ApprovalMode:    strings.TrimSpace(opts.approvalMode),
		Provider:        strings.TrimSpace(opts.provider),
	}
	created, err := conn.client.CreateStandaloneAgent(ctx, conn.orgID, idempotencyKeyOrNew(opts.idempotencyKey), input)
	if err != nil {
		return cloudCallError(err)
	}
	c.emitCloudSessionCreated(ctx, created.Session.Kind, created.Session.Harness, created.Session.InterfaceMode, entry)
	if !flags.json {
		if _, err := fmt.Fprintf(out, "Started standalone agent %q.\n  project: %s\n  session: %s\n", name, created.Project.ID, created.Session.ID); err != nil {
			return err
		}
	}
	if opts.wait {
		if !flags.json {
			_, _ = fmt.Fprintln(out, "Waiting for the session to start...")
		}
		session, err := c.waitForCloudSession(ctx, conn, created.Session.ID)
		if err != nil {
			// The agent exists; a script still needs its ids.
			if flags.json {
				_ = writeJSON(out, created)
			}
			return err
		}
		created.Session = session
		if !flags.json {
			if _, err := fmt.Fprintf(out, "Session is running (status: %s).\n", session.Status); err != nil {
				return err
			}
		}
	}
	if flags.json {
		return writeJSON(out, created)
	}
	follow := "ao cloud session get " + created.Session.ID
	if conn.orgID != conn.auth.ActiveOrgID {
		follow = "ao cloud session get --org " + conn.orgID + " " + created.Session.ID
	}
	_, err = fmt.Fprintf(out, "Follow it with `%s`.\n", follow)
	return err
}

// waitForCloudSession polls the session until its sandbox is connected.
func (c *commandContext) waitForCloudSession(ctx context.Context, conn *cloudConn, sessionID string) (cloudapi.Session, error) {
	deadline := c.deps.Now().Add(cloudSpawnWaitTimeout)
	for {
		session, err := conn.client.GetSession(ctx, conn.orgID, sessionID)
		if err != nil {
			return cloudapi.Session{}, cloudCallError(err)
		}
		if session.IsTerminated {
			return session, fmt.Errorf("session %s ended before it started (status: %s)", sessionID, session.Status)
		}
		// A failed sandbox, or a start AO Cloud will not retry: waiting on
		// would only time out.
		if reason, failed := startFailure(session.RuntimeState, session.RuntimeError, session.RuntimeConnected, session.StartupError); failed {
			return session, fmt.Errorf("session %s could not start (%s)", sessionID, reason)
		}
		if session.RuntimeConnected {
			return session, nil
		}
		remaining := deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			return session, fmt.Errorf("session %s is not running after %s; check it with `ao cloud session get %s`", sessionID, cloudSpawnWaitTimeout, sessionID)
		}
		if err := ctx.Err(); err != nil {
			return session, err
		}
		// Never sleep past the deadline; the last poll lands on it.
		c.deps.Sleep(min(cloudSpawnPollInterval, remaining))
	}
}

// --- session -------------------------------------------------------------

func newCloudSessionCommand(ctx *commandContext, flags *cloudFlags) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "session",
		Short: "List, inspect, message and stop Orchestrator Cloud sessions",
		Args:  noArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}

	var projectID string
	var limit int
	ls := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List the organization's cloud sessions, newest first",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if limit < 0 {
				return usageError{errors.New("--limit must be 0 (all) or more")}
			}
			conn, err := ctx.connectCloud(cmd.Context(), flags, true)
			if err != nil {
				return err
			}
			sessions, err := listCloudSessions(cmd.Context(), conn, strings.TrimSpace(projectID), limit)
			if err != nil {
				return err
			}
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), sessions)
			}
			if len(sessions) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "No cloud sessions.")
				return err
			}
			tw := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(tw, "ID\tNAME\tHARNESS\tSTATUS\tACTIVITY\tCREATED")
			for _, s := range sessions {
				_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", s.ID, s.DisplayName, s.Harness, s.Status, s.ActivityState, s.CreatedAt)
			}
			return tw.Flush()
		},
	}
	ls.Flags().StringVar(&projectID, "project", "", "Only sessions of this cloud project id")
	ls.Flags().IntVar(&limit, "limit", cloudSessionListDefault, "Most sessions to list (0 for all)")
	cmd.AddCommand(ls)

	cmd.AddCommand(&cobra.Command{
		Use:   "get <sessionId>",
		Short: "Show one cloud session",
		Args:  sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			conn, err := ctx.connectCloud(cmd.Context(), flags, true)
			if err != nil {
				return err
			}
			session, err := conn.client.GetSession(cmd.Context(), conn.orgID, strings.TrimSpace(args[0]))
			if err != nil {
				return cloudCallError(err)
			}
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), session)
			}
			return writeCloudSession(cmd.OutOrStdout(), session)
		},
	})

	var sendKey, sendFile string
	var sendWait bool
	var sendTimeout time.Duration
	send := &cobra.Command{
		Use:   "send <sessionId> <message>",
		Short: "Send a message to a cloud session",
		Long: "Send a message to a cloud session. The message is the rest of the command line;\n" +
			"a lone - reads it from stdin, and --file reads it from a file.\n\n" +
			"With --wait it exits once the agent has answered (0), failed (1), needs you (3),\n" +
			"or the wait ended first (4; the message was sent, do not send it again).",
		Args: sessionArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			text := strings.Join(args[1:], " ")
			switch {
			case sendFile != "" && len(args) > 1:
				return usageError{errors.New("pass the message or --file, not both")}
			case sendFile != "":
				read, err := readFileArg(cmd, sendFile)
				if err != nil {
					return err
				}
				text = read
			case len(args) == 2 && args[1] == "-":
				read, err := readTextArg(cmd, "-")
				if err != nil {
					return err
				}
				text = read
			}
			if strings.TrimSpace(text) == "" {
				return usageError{errors.New("a message is required")}
			}
			if sendTimeout <= 0 {
				return usageError{errors.New("--timeout must be positive")}
			}
			conn, err := ctx.connectCloud(cmd.Context(), flags, true)
			if err != nil {
				return err
			}
			sessionID := strings.TrimSpace(args[0])
			event, err := conn.client.SendMessage(cmd.Context(), conn.orgID, sessionID, idempotencyKeyOrNew(sendKey), cloudapi.MessageInput{Text: text})
			if err != nil {
				return cloudCallError(err)
			}
			if sendWait {
				// Give the agent a moment to pick the message up before an
				// idle session counts as answered.
				ctx.deps.Sleep(cloudPollInterval)
				cc := &cloudCLI{ctx: ctx, flags: flags}
				runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
				defer stop()
				return cc.writeWaitResult(cmd, cc.waitSession(runCtx, sessionID, "idle", sendTimeout), "Session")
			}
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), map[string]json.RawMessage{"event": event})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Sent to %s.\n", sessionID)
			return err
		},
	}
	send.Flags().StringVar(&sendKey, "idempotency-key", "", idempotencyKeyHelp)
	send.Flags().StringVar(&sendFile, "file", "", "Read the message from a file (\"-\" reads stdin)")
	send.Flags().BoolVar(&sendWait, "wait", false, "Wait until the agent has answered")
	send.Flags().DurationVar(&sendTimeout, "timeout", defaultCloudWaitTimeout, "How long --wait waits")
	cmd.AddCommand(send)

	var deleteArtifacts bool
	kill := &cobra.Command{
		Use:     "kill <sessionId>",
		Aliases: []string{"end"},
		Short:   "Stop a cloud session and delete its sandbox; its history is kept",
		Long: "Stop a cloud session and delete its sandbox; its history is kept, and\n" +
			"`ao cloud session resume` brings it back.",
		Args: sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			conn, err := ctx.connectCloud(cmd.Context(), flags, true)
			if err != nil {
				return err
			}
			var deleted cloudapi.DeletedSession
			if deleteArtifacts {
				err = conn.client.Do(cmd.Context(), http.MethodDelete, orgSessionPath(conn.orgID, strings.TrimSpace(args[0])), url.Values{"deleteArtifacts": {"true"}}, "", nil, &deleted)
			} else {
				deleted, err = conn.client.DeleteSession(cmd.Context(), conn.orgID, strings.TrimSpace(args[0]))
			}
			if err != nil {
				return cloudCallError(err)
			}
			if flags.json {
				return writeJSON(cmd.OutOrStdout(), deleted)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Stopping session %s.\n", strings.TrimSpace(args[0]))
			return err
		},
	}
	kill.Flags().BoolVar(&deleteArtifacts, "delete-artifacts", false, "Also delete the session's artifact files")
	cmd.AddCommand(kill)
	(&cloudCLI{ctx: ctx, flags: flags}).addSessionCommands(cmd)
	return cmd
}

func orgSessionPath(orgID, sessionID string) string {
	return "/api/cloud/v1/orgs/" + url.PathEscape(orgID) + "/sessions/" + url.PathEscape(sessionID)
}

// listCloudSessions follows cursors until limit sessions (0: all) are read.
func listCloudSessions(ctx context.Context, conn *cloudConn, projectID string, limit int) ([]cloudapi.Session, error) {
	sessions := []cloudapi.Session{}
	cursor := ""
	for {
		pageSize := 100
		if limit > 0 {
			pageSize = min(pageSize, limit-len(sessions))
		}
		page, err := conn.client.ListSessions(ctx, conn.orgID, cloudapi.ListSessionsOptions{ProjectID: projectID, Limit: pageSize, Cursor: cursor})
		if err != nil {
			return nil, cloudCallError(err)
		}
		sessions = append(sessions, page.Items...)
		if limit > 0 && len(sessions) >= limit {
			return sessions[:limit], nil
		}
		if !page.Page.HasMore || page.Page.NextCursor == "" || page.Page.NextCursor == cursor {
			return sessions, nil
		}
		cursor = page.Page.NextCursor
	}
}

func writeCloudSession(out io.Writer, s cloudapi.Session) error {
	model := s.Model
	if model == "" {
		model = "(harness default)"
	}
	_, err := fmt.Fprintf(out, "Session:   %s\nName:      %s\nProject:   %s\nHarness:   %s\nModel:     %s\nStatus:    %s\nActivity:  %s\nRunning:   %t\nCreated:   %s\nUpdated:   %s\n",
		s.ID, s.DisplayName, s.ProjectID, s.Harness, model, s.Status, s.ActivityState, s.RuntimeConnected && !s.IsTerminated, s.CreatedAt, s.UpdatedAt)
	return err
}
