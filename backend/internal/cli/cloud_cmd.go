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
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
)

// Shared helpers of the `ao cloud` commands beyond sign-in, organizations,
// standalone agents and the first session commands (cloud.go): projects,
// automations, GitHub, agent accounts, service keys, limits, usage,
// artifacts and CLI sign-ins.
//
// Every call goes through cloudapi.Client.Do, which accepts only operations
// listed in cloudapi.Operations, so the contract test covers each of them.
//
// Exit codes, as for `ao task`: 0 done, 1 failed, 2 usage error, 3 a person
// must act (sign in, connect GitHub, pick a plan, answer the agent), 4 the
// request was accepted but a wait ended before it was confirmed (do not
// repeat it).

// cloudCLI is what the commands in the cloud_*.go files share.
type cloudCLI struct {
	ctx   *commandContext
	flags *cloudFlags
}

var uuidText = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// conn connects and resolves the organization.
func (cc *cloudCLI) conn(ctx context.Context) (*cloudConn, error) {
	return cc.ctx.connectCloud(ctx, cc.flags, true)
}

// orgPath returns /api/cloud/v1/orgs/<org> plus the formatted suffix, each
// argument path-escaped.
func (cc *cloudCLI) orgPath(ctx context.Context, format string, args ...string) (string, error) {
	conn, err := cc.conn(ctx)
	if err != nil {
		return "", err
	}
	escaped := make([]any, len(args))
	for i, arg := range args {
		escaped[i] = url.PathEscape(arg)
	}
	return "/api/cloud/v1/orgs/" + url.PathEscape(conn.orgID) + fmt.Sprintf(format, escaped...), nil
}

// do calls one AO Cloud operation by method and path.
func (cc *cloudCLI) do(ctx context.Context, method, path string, body, out any) error {
	return cc.doKey(ctx, method, path, "", body, out)
}

// doKey is do with an Idempotency-Key, for creates AO Cloud deduplicates.
func (cc *cloudCLI) doKey(ctx context.Context, method, path, idempotencyKey string, body, out any) error {
	conn, err := cc.ctx.connectCloud(ctx, cc.flags, false)
	if err != nil {
		return err
	}
	err = conn.client.Do(ctx, method, path, nil, idempotencyKey, body, out)
	var apiErr *cloudapi.Error
	if errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden && apiErr.Code == reauthRequiredCode {
		action, ok := reauthAction(method, path)
		if !ok {
			return needsUser(err)
		}
		return cc.reauthAndRetry(ctx, conn, err, action, method, path, idempotencyKey, body, out)
	}
	return cloudCallError(err)
}

// reauthRequiredCode is AO Cloud's 403 for a sensitive change made without a
// WorkOS access token issued in the last 10 minutes (sudo mode, as GitHub's):
// an aoc_ CLI token, or an older WorkOS token, always gets it. A service key
// gets SERVICE_KEY_FORBIDDEN there instead.
const reauthRequiredCode = "REAUTH_REQUIRED"

// reauthRoutes are the changes AO Cloud holds to sudo mode, with the words
// the confirmation prompt uses. Revoking a key is not one of them.
var reauthRoutes = []struct {
	method string
	path   *regexp.Regexp
	action string
}{
	{http.MethodPost, regexp.MustCompile(`^/api/cloud/v1/orgs/[^/]+/service-keys$`), "Creating a service key"},
	{http.MethodPut, regexp.MustCompile(`^/api/cloud/v1/orgs/[^/]+/limits$`), "Changing the organization's limits"},
	{http.MethodPost, regexp.MustCompile(`^/api/cloud/v1/orgs/[^/]+/invitations$`), "Inviting someone"},
	{http.MethodPatch, regexp.MustCompile(`^/api/cloud/v1/orgs/[^/]+/members/[^/]+$`), "Changing a member's role"},
}

// reauthAction names a sudo-mode change, or reports that the request is not
// one AO Cloud confirms sign-ins for.
func reauthAction(method, path string) (string, bool) {
	path, _, _ = strings.Cut(path, "?")
	for _, route := range reauthRoutes {
		if route.method == method && route.path.MatchString(path) {
			return route.action, true
		}
	}
	return "", false
}

// reauthAndRetry is sudo mode: a person confirms their sign-in with the
// device flow, and the refused request is sent once more with that fresh
// WorkOS access token as the bearer. The token is used for this one request
// only and never saved; no WorkOS refresh token is kept either. A service
// key, or a run with no person at a terminal, cannot confirm and exits 3,
// keeping AO Cloud's refusal (code REAUTH_REQUIRED in --json errors).
func (cc *cloudCLI) reauthAndRetry(ctx context.Context, conn *cloudConn, refusal error, action, method, path, idempotencyKey string, body, out any) error {
	lower := strings.ToLower(action[:1]) + action[1:]
	switch {
	case conn.serviceKey:
		return needsUser(fmt.Errorf("%s needs a person to confirm their sign-in, which a service key cannot do; run it as yourself after `ao cloud login`, at a terminal (%w)", lower, refusal))
	case currentClientContext() != "interactive":
		return needsUser(fmt.Errorf("%s needs you to confirm your sign-in in a browser; run the command again at a terminal (%w)", lower, refusal))
	}
	status := cc.ctx.deps.Err
	if _, err := fmt.Fprintf(status, "%s needs you to confirm your sign-in.\n", action); err != nil {
		return err
	}
	session, err := cc.ctx.signInWithDeviceCode(ctx, status, workOSClientID(), false)
	if err != nil {
		return err
	}
	if session.User.ID != conn.auth.UserID {
		return errors.New("you confirmed as a different account than this CLI is signed in as; nothing was changed")
	}
	fresh := session.AccessToken
	client := cc.ctx.cloudAPIClient(conn.auth.CloudURL, func(context.Context) (string, error) { return fresh, nil })
	return cloudCallError(client.Do(ctx, method, path, nil, idempotencyKey, body, out))
}

// me is GET /me, read once per command.
func (cc *cloudCLI) me(ctx context.Context) (cloudapi.CurrentAccount, error) {
	conn, err := cc.ctx.connectCloud(ctx, cc.flags, false)
	if err != nil {
		return cloudapi.CurrentAccount{}, err
	}
	return conn.cloudAccount(ctx)
}

// output prints v as JSON with --json, else runs human.
func (cc *cloudCLI) output(cmd *cobra.Command, v any, human func(io.Writer) error) error {
	if cc.flags.json {
		return writeJSON(cmd.OutOrStdout(), v)
	}
	return human(cmd.OutOrStdout())
}

// openInBrowser opens link for a person at a terminal and always prints it,
// so a script, an agent or a remote shell can pass it on.
func (cc *cloudCLI) openInBrowser(ctx context.Context, out io.Writer, link string) error {
	if !cc.flags.json {
		if _, err := fmt.Fprintf(out, "Open: %s\n", link); err != nil {
			return err
		}
	}
	if currentClientContext() != "interactive" {
		return nil
	}
	var name string
	var args []string
	switch runtime.GOOS {
	case "darwin":
		name, args = "open", []string{link}
	case "windows":
		name, args = "rundll32", []string{"url.dll,FileProtocolHandler", link}
	default:
		name, args = "xdg-open", []string{link}
	}
	_, _ = cc.ctx.deps.CommandOutput(ctx, name, args...)
	return nil
}

// groupCommand is a command that only holds subcommands: bare it shows help,
// and an unknown subcommand is a usage error.
func groupCommand(use, short, long string, children ...*cobra.Command) *cobra.Command {
	cmd := &cobra.Command{
		Use:   use,
		Short: short,
		Long:  long,
		Args:  noArgs,
		RunE:  func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	cmd.AddCommand(children...)
	return cmd
}

// table writes rows under a header, tab-separated and aligned.
func table(out io.Writer, header string, rows [][]string) error {
	w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(w, header); err != nil {
		return err
	}
	for _, row := range rows {
		if _, err := fmt.Fprintln(w, strings.Join(row, "\t")); err != nil {
			return err
		}
	}
	return w.Flush()
}

// kv writes aligned "key: value" lines, skipping empty values.
func kv(out io.Writer, pairs ...string) error {
	w := tabwriter.NewWriter(out, 0, 4, 1, ' ', 0)
	for i := 0; i+1 < len(pairs); i += 2 {
		if pairs[i+1] == "" {
			continue
		}
		if _, err := fmt.Fprintf(w, "%s:\t%s\n", pairs[i], pairs[i+1]); err != nil {
			return err
		}
	}
	return w.Flush()
}

// shortTime renders an RFC 3339 time as local "2006-01-02 15:04", or "-".
func shortTime(raw string) string {
	if raw == "" {
		return "-"
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return raw
	}
	return t.Local().Format("2006-01-02 15:04")
}

// readTextArg reads a value given as text, or from stdin when it is "-".
func readTextArg(cmd *cobra.Command, value string) (string, error) {
	if value != "-" {
		return value, nil
	}
	data, err := io.ReadAll(io.LimitReader(cmd.InOrStdin(), 1<<20))
	if err != nil {
		return "", err
	}
	return strings.TrimRight(string(data), "\r\n"), nil
}

// readFileArg reads a file, or stdin for "-".
func readFileArg(cmd *cobra.Command, path string) (string, error) {
	if path == "-" {
		return readTextArg(cmd, "-")
	}
	data, err := os.ReadFile(path) // #nosec G304 -- a file the user named on the command line.
	if err != nil {
		return "", usageError{err}
	}
	return string(data), nil
}

// optionalInt parses "none" (no limit, JSON null) or a non-negative integer.
func optionalInt(flag, raw string) (*int, error) {
	if strings.EqualFold(strings.TrimSpace(raw), "none") {
		return nil, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < 0 {
		return nil, usageError{fmt.Errorf("--%s must be a whole number or none", flag)}
	}
	return &n, nil
}

// decodeInto converts a loosely typed value (a decoded JSON object) to out.
func decodeInto(in, out any) error {
	data, err := json.Marshal(in)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

// whoamiAuthLabel says in words how the CLI authenticates.
func whoamiAuthLabel(who cloudWhoamiOutput) string {
	switch who.AuthKind {
	case authKindServiceKey:
		if who.ServiceKey != nil && who.ServiceKey.Name != "" {
			return "service key " + who.ServiceKey.Name + " (AO_API_KEY)"
		}
		return "a service key (AO_API_KEY)"
	case authKindCLIToken:
		return "a CLI sign-in"
	}
	return "an account sign-in (this Orchestrator Cloud has no CLI tokens yet)"
}

// checkServiceKeyLogin is `ao cloud login` with AO_API_KEY set: it checks the
// key instead of signing in, since the key wins over any sign-in.
func (c *commandContext) checkServiceKeyLogin(ctx context.Context, out io.Writer, flags *cloudFlags) error {
	conn, err := c.connectCloud(ctx, flags, false)
	if err != nil {
		return err
	}
	account, err := conn.cloudAccount(ctx)
	if err != nil {
		return err
	}
	auth := *conn.auth
	auth.ActiveOrgID = conn.orgID
	if flags.json {
		return writeJSON(out, cloudWhoami(auth, account))
	}
	_, err = fmt.Fprintf(out, "%s is set: `ao cloud` works as %s in %s. Unset it to sign in as yourself.\n",
		cloudAPIKeyEnv, whoamiAuthLabel(cloudWhoami(auth, account)), orgLabel(account.Organizations, conn.orgID))
	return err
}

// sessionIDArg checks a session id argument: AO Cloud's ids are UUIDs, so
// anything else is a usage error (exit 2) rather than a refused request.
func sessionIDArg(arg string) (string, error) {
	id := strings.TrimSpace(arg)
	if id == "" {
		return "", usageError{errors.New("name a session id; see `ao cloud session ls`")}
	}
	if !uuidText.MatchString(id) {
		return "", usageError{fmt.Errorf("%q is not a session id; see `ao cloud session ls`", id)}
	}
	return id, nil
}

// limitRefusal explains a 429 from the organization's or a service key's own
// limits (getOrgLimits, the key's limits): whose limit, how much of it is in
// use and when it frees up, and what a person can do. Other answers give "".
func limitRefusal(apiErr *cloudapi.Error) string {
	whose, raise := "the organization's", "an owner or admin can raise it with `ao cloud limits set`"
	if apiErr.Details["scope"] == "service_key" {
		whose, raise = "this service key's", "an owner or admin can make a key with a higher limit (`ao cloud key create`)"
	}
	number := func(key string) string {
		if n, ok := apiErr.Details[key].(float64); ok {
			return strconv.FormatFloat(n, 'f', -1, 64)
		}
		return "?"
	}
	switch apiErr.Code {
	case "ACTIVE_SESSION_LIMIT_REACHED":
		return fmt.Sprintf("%s limit of %s active sessions is reached (%s active); end one with `ao cloud session kill <id>`, or %s",
			whose, number("limit"), number("active"), raise)
	case "DAILY_MINUTES_LIMIT_REACHED":
		reset := "at the next 00:00 UTC"
		if at, ok := apiErr.Details["resetsAt"].(string); ok && at != "" {
			reset = "at " + at
		} else if apiErr.RetryAfter != "" {
			reset = "in " + apiErr.RetryAfter + " seconds"
		}
		return fmt.Sprintf("%s limit of %s session minutes a day is used (%s used); it resets %s, or %s",
			whose, number("limit"), number("used"), reset, raise)
	}
	return ""
}

// cloudJSONError is the error of a cloud command run with --json: its text is
// one JSON object, {"error": {code, message, requestId, details, status,
// exitCode}}, which the process prints to stderr, so a script reads errors in
// the same form as results. Its exit code is the wrapped error's.
type cloudJSONError struct{ err error }

func (e cloudJSONError) Unwrap() error { return e.err }

func (e cloudJSONError) Error() string {
	body := map[string]any{"code": cliErrorCode(e.err), "message": e.err.Error(), "exitCode": ExitCode(e.err)}
	var apiErr *cloudapi.Error
	if errors.As(e.err, &apiErr) {
		body["status"] = apiErr.Status
		if apiErr.RequestID != "" {
			body["requestId"] = apiErr.RequestID
		}
		if len(apiErr.Details) > 0 {
			body["details"] = apiErr.Details
		}
	}
	var buf strings.Builder
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(map[string]any{"error": body}); err != nil {
		return e.err.Error()
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

// cliErrorCode is AO Cloud's error code, or one for the kind of failure.
func cliErrorCode(err error) string {
	var apiErr *cloudapi.Error
	if errors.As(err, &apiErr) && apiErr.Code != "" {
		return apiErr.Code
	}
	if errors.Is(err, errCloudSignedOut) {
		return "NOT_SIGNED_IN"
	}
	switch ExitCode(err) {
	case 2:
		return "USAGE_ERROR"
	case exitNeedsInput:
		return "NEEDS_USER"
	case exitTimedOut:
		return "TIMED_OUT"
	case exitRefused:
		return "REFUSED"
	}
	return "FAILED"
}

// cloudJSONErrors reports a run whose errors print as JSON: an `ao cloud`
// command, or `ao spawn --cloud` / `ao task start --cloud`, with --json.
func cloudJSONErrors(cmd *cobra.Command, args []string) bool {
	if cmd == nil {
		return false
	}
	asJSON, _ := cmd.Flags().GetBool("json")
	if !asJSON && !slices.Contains(args, "--json") {
		return false
	}
	if strings.HasPrefix(cmd.CommandPath(), "ao cloud") || oacCommandPath(cmd.CommandPath()) {
		return true
	}
	cloud, _ := cmd.Flags().GetBool("cloud")
	return cloud || slices.Contains(args, "--cloud")
}

// sessionArgs checks the argument count with validate and that the first
// argument is a session id, so a mistyped id is a usage error (exit 2)
// before anything is sent.
func sessionArgs(validate cobra.PositionalArgs) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if err := usageArgs(validate)(cmd, args); err != nil {
			return err
		}
		_, err := sessionIDArg(args[0])
		return err
	}
}

// authUnavailableCode is AO Cloud's 503 when it cannot confirm a sign-in or a
// key with WorkOS and has no recent answer. Nothing was revoked: the CLI
// keeps the sign-in and the person tries again.
const authUnavailableCode = "authentication_unavailable"

// authUnavailableText is what the CLI says for it.
const authUnavailableText = "Orchestrator Cloud can't confirm your sign-in right now; try again shortly"

func authUnavailable(err error) bool {
	var apiErr *cloudapi.Error
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusServiceUnavailable && apiErr.Code == authUnavailableCode
}

// authUnavailableError says a 503 authentication_unavailable in words; it
// exits 1, and nothing signs out or deletes the saved sign-in for it.
type authUnavailableError struct{ err error }

func (e authUnavailableError) Error() string { return authUnavailableText + " (" + e.err.Error() + ")" }
func (e authUnavailableError) Unwrap() error { return e.err }

// orgAdminRequiredCode is AO Cloud's 403 for a change only an owner or admin
// may make: a project's admin settings (Setup and Cleanup, rules, repos,
// start and working folder, intake), keys, limits. For a service key its
// message says a key acts with member rights.
const orgAdminRequiredCode = "ORG_ADMIN_REQUIRED"

// adminRequiredError puts AO Cloud's own words first, then who can make the
// change, then the code and request id.
type adminRequiredError struct{ apiErr *cloudapi.Error }

func (e adminRequiredError) Unwrap() error { return e.apiErr }

func (e adminRequiredError) Error() string {
	text := or(strings.TrimSpace(e.apiErr.Message), "Only organization owners and admins can make this change.")
	if strings.TrimSpace(os.Getenv(cloudAPIKeyEnv)) != "" {
		text += " Run it without " + cloudAPIKeyEnv + ", signed in as an owner or admin."
	} else {
		text += " Ask an owner or admin to make it, or sign in as one with `ao cloud login`."
	}
	text += " (" + orgAdminRequiredCode
	if e.apiErr.RequestID != "" {
		text += ", request id " + e.apiErr.RequestID
	}
	return text + ")"
}
