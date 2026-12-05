package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// GitHub ---------------------------------------------------------------------

type cloudInstallation struct {
	ID                   string `json:"id"`
	GitHubInstallationID string `json:"githubInstallationId"`
	AccountLogin         string `json:"accountLogin"`
	AccountType          string `json:"accountType"`
	Status               string `json:"status"`
	RepositorySelection  string `json:"repositorySelection"`
	SyncStatus           string `json:"syncStatus"`
}

func (cc *cloudCLI) githubCommand() *cobra.Command {
	return groupCommand("github", "The organization's GitHub App: status, connect, repositories", "",
		cc.githubStatusCommand(), cc.githubConnectCommand(), cc.githubReposCommand())
}

func (cc *cloudCLI) installations(ctx context.Context) ([]cloudInstallation, error) {
	path, err := cc.orgPath(ctx, "/github/installations")
	if err != nil {
		return nil, err
	}
	var res struct {
		Installations []cloudInstallation `json:"installations"`
	}
	err = cc.do(ctx, http.MethodGet, path, nil, &res)
	return res.Installations, err
}

func activeInstallations(list []cloudInstallation) []cloudInstallation {
	var active []cloudInstallation
	for _, i := range list {
		if i.Status == "active" {
			active = append(active, i)
		}
	}
	return active
}

func (cc *cloudCLI) githubStatusCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show which GitHub accounts the organization's GitHub App is installed on",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			list, err := cc.installations(cmd.Context())
			if err != nil {
				return err
			}
			connected := len(activeInstallations(list)) > 0
			return cc.output(cmd, map[string]any{"connected": connected, "installations": list}, func(out io.Writer) error {
				if !connected {
					_, err := fmt.Fprintln(out, "GitHub is not connected. Run `ao cloud github connect`.")
					return err
				}
				rows := make([][]string, 0, len(list))
				for _, i := range list {
					rows = append(rows, []string{i.AccountLogin, i.AccountType, i.Status, i.RepositorySelection, i.SyncStatus})
				}
				return table(out, "ACCOUNT\tTYPE\tSTATUS\tREPOSITORIES\tSYNC", rows)
			})
		},
	}
}

var githubConnectPoll = 2500 * time.Millisecond

func (cc *cloudCLI) githubConnectCommand() *cobra.Command {
	var wait bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "connect",
		Short: "Install the GitHub App for the organization (opens your browser)",
		Long: "Install Orchestrator's GitHub App on a GitHub account or organization, or change which\n" +
			"repositories it reaches. At a terminal it opens your browser and waits until GitHub\n" +
			"reports the install. Elsewhere it prints the link and exits 3: a person must open it.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			before, err := cc.installations(ctx)
			if err != nil {
				return err
			}
			path, err := cc.orgPath(ctx, "/github/installations/start")
			if err != nil {
				return err
			}
			var start struct {
				InstallationURL string `json:"installationUrl"`
				ExpiresAt       string `json:"expiresAt"`
			}
			if err := cc.do(ctx, http.MethodPost, path, nil, &start); err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			if err := cc.openInBrowser(ctx, out, start.InstallationURL); err != nil {
				return err
			}
			if !wait && currentClientContext() != "interactive" {
				if cc.flags.json {
					if err := writeJSON(out, map[string]any{"status": "needs_user", "url": start.InstallationURL, "expiresAt": start.ExpiresAt}); err != nil {
						return err
					}
				}
				return taskExitError{code: exitNeedsInput, msg: "open the link to install the GitHub App, then run `ao cloud github status`"}
			}
			known := map[string]string{}
			for _, i := range before {
				known[i.ID] = i.Status + "|" + i.RepositorySelection
			}
			if !cc.flags.json {
				if _, err := fmt.Fprintln(out, "Waiting for GitHub..."); err != nil {
					return err
				}
			}
			deadline := cc.ctx.deps.Now().Add(timeout)
			for cc.ctx.deps.Now().Before(deadline) && ctx.Err() == nil {
				cc.ctx.deps.Sleep(githubConnectPoll)
				list, err := cc.installations(ctx)
				if err != nil {
					return err
				}
				for _, i := range list {
					if i.Status == "active" && known[i.ID] != i.Status+"|"+i.RepositorySelection {
						if sync, err := cc.orgPath(ctx, "/github/installations/%s/sync", i.ID); err == nil {
							_ = cc.do(ctx, http.MethodPost, sync, nil, nil)
						}
						return cc.output(cmd, map[string]any{"status": "connected", "installation": i}, func(out io.Writer) error {
							_, err := fmt.Fprintf(out, "Connected GitHub account %s. List repositories with `ao cloud github repos`.\n", i.AccountLogin)
							return err
						})
					}
				}
			}
			return taskExitError{code: exitTimedOut, msg: "GitHub did not report an install before the wait ended; run `ao cloud github status`"}
		},
	}
	cmd.Flags().BoolVar(&wait, "wait", false, "Wait for the install even when not at a terminal")
	cmd.Flags().DurationVar(&timeout, "timeout", 5*time.Minute, "How long to wait for the install")
	return cmd
}

func (cc *cloudCLI) githubReposCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "repos",
		Short: "List the repositories the organization's GitHub App can reach",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			repos, err := cc.listRepositories(cmd.Context())
			if err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"repositories": repos}, func(out io.Writer) error {
				if len(repos) == 0 {
					_, err := fmt.Fprintln(out, "No repositories. Run `ao cloud github connect`.")
					return err
				}
				rows := make([][]string, 0, len(repos))
				for _, r := range repos {
					rows = append(rows, []string{r.FullName, r.Visibility, r.DefaultBranch, r.Access})
				}
				return table(out, "REPOSITORY\tVISIBILITY\tBRANCH\tACCESS", rows)
			})
		},
	}
}

// Agent accounts ---------------------------------------------------------------

var cloudAgents = map[string]bool{"claude-code": true, "codex": true, "cursor": true, "opencode": true}

// cloudCredentialTypes is the credential types each agent takes, as AO
// Cloud's per-harness specs accept them (the contract's credentialType enum
// is their union), so a wrong --type is a usage error, not a 422.
var cloudCredentialTypes = map[string][]string{
	"claude-code": {"oauth_token", "api_key"},
	"codex":       {"api_key", "access_token", "auth_json"},
	"cursor":      {"api_key"},
	"opencode":    {"opencode_api_key", "anthropic_api_key", "openai_api_key", "openrouter_api_key"},
}

func (cc *cloudCLI) accountCommand() *cobra.Command {
	return groupCommand("account", "Your coding-agent accounts for cloud sessions (Claude, ChatGPT, keys)",
		"Your coding-agent accounts for cloud sessions, as in the app's Settings: list them,\nconnect one (browser sign-in, or a key from stdin), pick the default, rename, remove.",
		cc.agentLsCommand(), cc.agentConnectCommand(), cc.agentDefaultCommand(), cc.agentRenameCommand(), cc.agentRemoveCommand())
}

func (cc *cloudCLI) agentLsCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "ls",
		Short: "List your connected agent accounts",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			me, err := cc.me(ctx)
			if err != nil {
				return err
			}
			if me.AgentAccounts {
				var res struct {
					AgentAccounts []map[string]any `json:"agentAccounts"`
				}
				if err := cc.do(ctx, http.MethodGet, "/api/cloud/v1/me/agent-accounts", nil, &res); err != nil {
					return err
				}
				return cc.output(cmd, res, func(out io.Writer) error {
					rows := make([][]string, 0, len(res.AgentAccounts))
					for _, a := range res.AgentAccounts {
						var acct struct {
							ID, Agent, Name, CredentialType, ValidationState, Plan string
							IsDefault                                              bool
						}
						_ = decodeInto(a, &acct)
						def := ""
						if acct.IsDefault {
							def = "default"
						}
						rows = append(rows, []string{acct.Agent, or(acct.Name, "-"), acct.CredentialType, acct.ValidationState, or(acct.Plan, "-"), def, acct.ID})
					}
					if len(rows) == 0 {
						_, err := fmt.Fprintln(out, "No agent accounts. Run `ao cloud account connect claude-code` (or codex, cursor, opencode).")
						return err
					}
					return table(out, "AGENT\tNAME\tTYPE\tSTATE\tPLAN\tDEFAULT\tID", rows)
				})
			}
			var res struct {
				ProviderConnections []map[string]any `json:"providerConnections"`
			}
			if err := cc.do(ctx, http.MethodGet, "/api/cloud/v1/me/providers", nil, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				rows := make([][]string, 0, len(res.ProviderConnections))
				for _, p := range res.ProviderConnections {
					var conn struct{ Provider, Label, ValidationState string }
					_ = decodeInto(p, &conn)
					rows = append(rows, []string{conn.Provider, or(conn.Label, "-"), conn.ValidationState})
				}
				if len(rows) == 0 {
					_, err := fmt.Fprintln(out, "No agent accounts. Run `ao cloud account connect claude-code` (or codex, cursor, opencode).")
					return err
				}
				return table(out, "AGENT\tLABEL\tSTATE", rows)
			})
		},
	}
}

func (cc *cloudCLI) agentConnectCommand() *cobra.Command {
	var secretSource, credentialType, account, name string
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "connect <claude-code|codex|cursor|opencode>",
		Short: "Connect a coding-agent login for cloud sessions",
		Long: "Connect a coding-agent login for your cloud sessions, the way the app does.\n\n" +
			"  claude-code  signs in with Anthropic in your browser (no Claude Code needed)\n" +
			"  codex        runs `codex login` in a private folder and uploads its auth.json\n" +
			"  any agent    --secret - reads an API key or token from stdin; --type names its kind\n\n" +
			"The credential goes straight to Orchestrator Cloud, which validates and encrypts it.\n" +
			"It is never printed or saved on this machine. --account new adds another account;\n" +
			"--account ID signs that account in again.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			agent := args[0]
			if !cloudAgents[agent] {
				return usageError{fmt.Errorf("unknown agent %q: use claude-code, codex, cursor or opencode", agent)}
			}
			if credentialType != "" && !slices.Contains(cloudCredentialTypes[agent], credentialType) {
				return usageError{fmt.Errorf("%s takes --type %s, not %q", agent, strings.Join(cloudCredentialTypes[agent], ", "), credentialType)}
			}
			ctx := cmd.Context()
			var secret string
			switch {
			case secretSource != "":
				text, err := readSecretSource(cmd, secretSource)
				if err != nil {
					return err
				}
				secret = strings.TrimSpace(text)
				if secret == "" {
					return usageError{errors.New("the secret is empty")}
				}
				if credentialType == "" {
					credentialType = guessCredentialType(agent, secret)
				}
				if credentialType == "" {
					return usageError{fmt.Errorf("pass --type for %s: %s", agent, strings.Join(cloudCredentialTypes[agent], ", "))}
				}
			case agent == "claude-code":
				if currentClientContext() != "interactive" {
					return needsUser(errors.New("signing in with Anthropic needs a browser on this machine; run it at a terminal, or pipe a setup token with --secret -"))
				}
				token, err := cc.claudeBrowserLogin(ctx, cmd.ErrOrStderr(), timeout)
				if err != nil {
					return err
				}
				secret, credentialType = token, "oauth_token" // #nosec G101 -- a credential type name, not a credential.
			case agent == "codex":
				if currentClientContext() != "interactive" {
					return needsUser(errors.New("signing in with ChatGPT needs a browser on this machine; run it at a terminal, or pipe an API key with --secret -"))
				}
				authJSON, err := cc.codexLogin(ctx, cmd.ErrOrStderr(), timeout)
				if err != nil {
					return err
				}
				secret, credentialType = authJSON, "auth_json"
			default:
				return usageError{fmt.Errorf("%s connects with a key: pipe it with --secret -", agent)}
			}
			return cc.uploadAgentCredential(cmd, agent, account, name, credentialType, secret)
		},
	}
	cmd.Flags().StringVar(&secretSource, "secret", "", "Read an API key or token: - for stdin, or a file path")
	cmd.Flags().StringVar(&credentialType, "type", "", "Kind of --secret (guessed when left out): claude-code oauth_token or api_key; codex api_key, access_token or auth_json; cursor api_key; opencode opencode_api_key, anthropic_api_key, openai_api_key or openrouter_api_key")
	cmd.Flags().StringVar(&account, "account", "", "new adds another account; an account id signs that one in again")
	cmd.Flags().StringVar(&name, "name", "", "Name for a new account (with --account new)")
	cmd.Flags().DurationVar(&timeout, "timeout", 5*time.Minute, "How long the browser sign-in may take")
	return cmd
}

// readSecretSource reads a secret from stdin ("-") or a file. A secret is
// never taken from the command line, where shell history and process
// listings would keep it.
func readSecretSource(cmd *cobra.Command, source string) (string, error) {
	if source == "-" {
		data, err := io.ReadAll(io.LimitReader(cmd.InOrStdin(), 1<<20))
		return string(data), err
	}
	return readFileArg(cmd, source)
}

// guessCredentialType picks the credential kind the app would for a pasted
// secret, or "" when the agent has no single obvious kind.
func guessCredentialType(agent, secret string) string {
	switch agent {
	case "claude-code":
		if claudeSetupTokenPattern.MatchString(secret) {
			return "oauth_token"
		}
		return "api_key"
	case "codex":
		if strings.HasPrefix(secret, "{") && json.Valid([]byte(secret)) {
			return "auth_json"
		}
		return "api_key"
	case "cursor":
		return "api_key"
	}
	return ""
}

// uploadAgentCredential stores the credential where the app would: the
// agent's login (PUT /me/providers/{agent}), a new account, or an existing
// account's new credential.
func (cc *cloudCLI) uploadAgentCredential(cmd *cobra.Command, agent, account, name, credentialType, secret string) error {
	ctx := cmd.Context()
	var res map[string]any
	var err error
	switch {
	case account == "new":
		body := map[string]any{"agent": agent, "credentialType": credentialType, "secret": secret}
		if name != "" {
			body["name"] = name
		}
		err = cc.do(ctx, http.MethodPost, "/api/cloud/v1/me/agent-accounts", body, &res)
	case account != "":
		if !uuidText.MatchString(account) {
			return usageError{fmt.Errorf("--account must be new or an account id from `ao cloud account ls`")}
		}
		err = cc.do(ctx, http.MethodPut, "/api/cloud/v1/me/agent-accounts/"+strings.ToLower(account)+"/credential", map[string]string{"credentialType": credentialType, "secret": secret}, &res)
	default:
		err = cc.do(ctx, http.MethodPut, "/api/cloud/v1/me/providers/"+agent, map[string]string{"credentialType": credentialType, "secret": secret}, &res)
	}
	if err != nil {
		return err
	}
	state := ""
	for _, key := range []string{"providerConnection", "agentAccount"} {
		if obj, ok := res[key].(map[string]any); ok {
			state, _ = obj["validationState"].(string)
		}
	}
	if err := cc.output(cmd, res, func(out io.Writer) error {
		_, err := fmt.Fprintf(out, "Connected %s (%s).\n", agent, or(state, "saved"))
		return err
	}); err != nil {
		return err
	}
	if state == "invalid" {
		return fmt.Errorf("the %s login was refused by Orchestrator Cloud; check it and connect again", agent)
	}
	return nil
}

func (cc *cloudCLI) agentDefaultCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "default <account-id>",
		Short: "Make an agent account the one new sessions use",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !uuidText.MatchString(args[0]) {
				return usageError{fmt.Errorf("%q is not an account id; see `ao cloud account ls`", args[0])}
			}
			var res map[string]any
			if err := cc.do(cmd.Context(), http.MethodPost, "/api/cloud/v1/me/agent-accounts/"+strings.ToLower(args[0])+"/default", nil, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "New sessions of that agent now use this account.")
				return err
			})
		},
	}
}

func (cc *cloudCLI) agentRenameCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "rename <account-id> <name>",
		Short: "Rename an agent account",
		Args:  usageArgs(cobra.ExactArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !uuidText.MatchString(args[0]) {
				return usageError{fmt.Errorf("%q is not an account id; see `ao cloud account ls`", args[0])}
			}
			var res map[string]any
			if err := cc.do(cmd.Context(), http.MethodPatch, "/api/cloud/v1/me/agent-accounts/"+strings.ToLower(args[0]), map[string]string{"name": args[1]}, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Renamed.")
				return err
			})
		},
	}
}

func (cc *cloudCLI) agentRemoveCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "remove <account-id|agent>",
		Short: "Remove an agent account (or an agent's only login)",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			path := "/api/cloud/v1/me/agent-accounts/" + strings.ToLower(args[0])
			switch {
			case cloudAgents[args[0]]:
				path = "/api/cloud/v1/me/providers/" + args[0]
			case !uuidText.MatchString(args[0]):
				return usageError{fmt.Errorf("%q is neither an account id nor an agent", args[0])}
			}
			if err := cc.do(cmd.Context(), http.MethodDelete, path, nil, nil); err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"removed": args[0]}, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Removed.")
				return err
			})
		},
	}
}

// Service keys -----------------------------------------------------------------

type cloudServiceKey struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Last4      string `json:"last4"`
	CreatedBy  string `json:"createdBy"`
	CreatedAt  string `json:"createdAt"`
	ExpiresAt  string `json:"expiresAt"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
	RevokedAt  string `json:"revokedAt,omitempty"`
	Limits     *struct {
		MaxActiveSessions       *int `json:"maxActiveSessions,omitempty"`
		MaxSessionMinutesPerDay *int `json:"maxSessionMinutesPerDay,omitempty"`
	} `json:"limits,omitempty"`
}

func (cc *cloudCLI) keyCommand() *cobra.Command {
	return groupCommand("key", "Service keys for scripts and CI (owners and admins)",
		"Service keys let scripts and CI use Orchestrator Cloud: set AO_API_KEY to one. A key acts\n"+
			"as a member of one organization, cannot manage keys, members, billing or settings, and\n"+
			"expires (1 to 365 days, default 90). Sessions it starts belong to its creator.",
		cc.keyLsCommand(), cc.keyCreateCommand(), cc.keyRevokeCommand())
}

func limitText(n *int) string {
	if n == nil {
		return "none"
	}
	return strconv.Itoa(*n)
}

func (cc *cloudCLI) keyLsCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "ls",
		Short: "List the organization's service keys",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, err := cc.orgPath(cmd.Context(), "/service-keys")
			if err != nil {
				return err
			}
			// --json prints AO Cloud's answer as it is, every field and null.
			var raw map[string]any
			if err := cc.do(cmd.Context(), http.MethodGet, path, nil, &raw); err != nil {
				return err
			}
			if raw["keys"] == nil {
				raw["keys"] = []any{}
			}
			var res struct {
				Keys []cloudServiceKey `json:"keys"`
			}
			if err := decodeInto(raw, &res); err != nil {
				return err
			}
			return cc.output(cmd, raw, func(out io.Writer) error {
				if len(res.Keys) == 0 {
					_, err := fmt.Fprintln(out, "No service keys. Make one with `ao cloud key create --name ci`.")
					return err
				}
				rows := make([][]string, 0, len(res.Keys))
				for _, k := range res.Keys {
					state := "active"
					if k.RevokedAt != "" {
						state = "revoked"
					}
					rows = append(rows, []string{k.Name, "..." + k.Last4, state, shortTime(k.ExpiresAt), shortTime(k.LastUsedAt), k.ID})
				}
				return table(out, "NAME\tKEY\tSTATE\tEXPIRES\tLAST USED\tID", rows)
			})
		},
	}
}

func (cc *cloudCLI) keyCreateCommand() *cobra.Command {
	var name, maxSessions, maxMinutes string
	var days int
	cmd := &cobra.Command{
		Use:   "create",
		Short: "Make a service key (its secret is shown once)",
		Long: "Make a service key. Its secret is printed once, on stdout; store it in your CI's secret\n" +
			"store as AO_API_KEY. --max-sessions and --max-minutes-per-day cap what the key may run.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(name) == "" {
				return usageError{errors.New("--name is required")}
			}
			if days < 1 || days > 365 {
				return usageError{errors.New("--expires-in-days must be 1 to 365")}
			}
			body := map[string]any{"name": strings.TrimSpace(name), "expiresInDays": days}
			limits := map[string]any{}
			for flag, pair := range map[string]struct {
				raw string
				key string
			}{"max-sessions": {maxSessions, "maxActiveSessions"}, "max-minutes-per-day": {maxMinutes, "maxSessionMinutesPerDay"}} {
				if !cmd.Flags().Changed(flag) {
					continue
				}
				n, err := optionalInt(flag, pair.raw)
				if err != nil {
					return err
				}
				limits[pair.key] = n
			}
			if len(limits) > 0 {
				body["limits"] = limits
			}
			path, err := cc.orgPath(cmd.Context(), "/service-keys")
			if err != nil {
				return err
			}
			var raw map[string]any
			if err := cc.do(cmd.Context(), http.MethodPost, path, body, &raw); err != nil {
				return err
			}
			var res struct {
				Key    cloudServiceKey `json:"key"`
				Secret string          `json:"secret"`
			}
			if err := decodeInto(raw, &res); err != nil {
				return err
			}
			return cc.output(cmd, raw, func(out io.Writer) error {
				if _, err := fmt.Fprintln(cmd.ErrOrStderr(), "Service key "+res.Key.Name+" ("+res.Key.ID+") expires "+shortTime(res.Key.ExpiresAt)+". Store it now; it is not shown again:"); err != nil {
					return err
				}
				_, err := fmt.Fprintln(out, res.Secret)
				return err
			})
		},
	}
	cmd.Flags().StringVar(&name, "name", "", "What the key is for, for example github-actions")
	cmd.Flags().IntVar(&days, "expires-in-days", 90, "Days until the key expires, 1 to 365")
	cmd.Flags().StringVar(&maxSessions, "max-sessions", "", "Most sessions the key may have at once (none for no cap)")
	cmd.Flags().StringVar(&maxMinutes, "max-minutes-per-day", "", "Most session minutes the key may run per UTC day (none for no cap)")
	return cmd
}

func (cc *cloudCLI) keyRevokeCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "revoke <key-id>",
		Short: "Revoke a service key at once",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !uuidText.MatchString(args[0]) {
				return usageError{fmt.Errorf("%q is not a key id; see `ao cloud key ls`", args[0])}
			}
			path, err := cc.orgPath(cmd.Context(), "/service-keys/%s", strings.ToLower(args[0]))
			if err != nil {
				return err
			}
			if err := cc.do(cmd.Context(), http.MethodDelete, path, nil, nil); err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"id": args[0], "revoked": true}, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Revoked.")
				return err
			})
		},
	}
}

// Limits -------------------------------------------------------------------------

type cloudLimits struct {
	MaxActiveSessions       *int `json:"maxActiveSessions"`
	MaxSessionMinutesPerDay *int `json:"maxSessionMinutesPerDay"`
}

func (cc *cloudCLI) limitsCommand() *cobra.Command {
	get := &cobra.Command{
		Use:   "get",
		Short: "Show the organization's own session limits",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, err := cc.orgPath(cmd.Context(), "/limits")
			if err != nil {
				return err
			}
			var limits cloudLimits
			if err := cc.do(cmd.Context(), http.MethodGet, path, nil, &limits); err != nil {
				return err
			}
			return cc.output(cmd, limits, func(out io.Writer) error { return writeLimits(out, limits) })
		},
	}
	var maxSessions, maxMinutes string
	set := &cobra.Command{
		Use:   "set",
		Short: "Change the organization's session limits (owners and admins)",
		Long: "Change the organization's own limits, on top of its plan. They apply to the app,\n" +
			"the CLI and service keys alike. none removes a limit.\n\n" +
			"  ao cloud limits set --max-sessions 5 --max-minutes-per-day 600",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			f := cmd.Flags()
			if !f.Changed("max-sessions") && !f.Changed("max-minutes-per-day") {
				return usageError{errors.New("pass --max-sessions and/or --max-minutes-per-day")}
			}
			path, err := cc.orgPath(cmd.Context(), "/limits")
			if err != nil {
				return err
			}
			var limits cloudLimits
			if err := cc.do(cmd.Context(), http.MethodGet, path, nil, &limits); err != nil {
				return err
			}
			if f.Changed("max-sessions") {
				if limits.MaxActiveSessions, err = optionalInt("max-sessions", maxSessions); err != nil {
					return err
				}
			}
			if f.Changed("max-minutes-per-day") {
				if limits.MaxSessionMinutesPerDay, err = optionalInt("max-minutes-per-day", maxMinutes); err != nil {
					return err
				}
			}
			var saved cloudLimits
			if err := cc.do(cmd.Context(), http.MethodPut, path, limits, &saved); err != nil {
				return err
			}
			return cc.output(cmd, saved, func(out io.Writer) error { return writeLimits(out, saved) })
		},
	}
	set.Flags().StringVar(&maxSessions, "max-sessions", "", "Most sessions at once, running or paused (none for no limit)")
	set.Flags().StringVar(&maxMinutes, "max-minutes-per-day", "", "Most session minutes per UTC day (none for no limit)")
	return groupCommand("limits", "The organization's own session limits", "", get, set)
}

func writeLimits(out io.Writer, l cloudLimits) error {
	return kv(out, "Sessions at once", limitText(l.MaxActiveSessions), "Session minutes per day", limitText(l.MaxSessionMinutesPerDay))
}

// Usage and billing ----------------------------------------------------------------

func (cc *cloudCLI) usageCommand() *cobra.Command {
	show := func(cmd *cobra.Command) error {
		path, err := cc.orgPath(cmd.Context(), "/billing")
		if err != nil {
			return err
		}
		var billing map[string]any
		if err := cc.do(cmd.Context(), http.MethodGet, path, nil, &billing); err != nil {
			return err
		}
		return cc.output(cmd, billing, func(out io.Writer) error { return writeBilling(out, billing) })
	}
	cmd := &cobra.Command{
		Use:   "usage",
		Short: "Show the organization's plan and session minutes",
		Long: "Show the organization's plan, its limits and the session minutes used against them.\n" +
			"`ao cloud usage upgrade` opens checkout in your browser.",
		Args: cobra.ArbitraryArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 {
				return usageError{fmt.Errorf("unknown command %q for %q", args[0], cmd.CommandPath())}
			}
			return show(cmd)
		},
	}
	var plan string
	var yearly bool
	upgrade := &cobra.Command{
		Use:   "upgrade",
		Short: "Choose or change the plan (opens checkout in your browser)",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			if strings.TrimSpace(plan) == "" {
				return usageError{errors.New("--plan is required; `ao cloud usage` lists the plans")}
			}
			body := map[string]any{"plan": strings.TrimSpace(plan)}
			if yearly {
				body["interval"] = "year"
			}
			return cc.billingLink(cmd, "/billing/checkout", body)(ctx)
		},
	}
	upgrade.Flags().StringVar(&plan, "plan", "", "Plan id or name, as ao cloud usage lists them")
	upgrade.Flags().BoolVar(&yearly, "yearly", false, "Pay yearly")
	var cancel bool
	portal := &cobra.Command{
		Use:   "portal",
		Short: "Manage billing: payment method, invoices, cancel (opens your browser)",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			body := map[string]any{}
			if cancel {
				body["flow"] = "cancel"
			}
			return cc.billingLink(cmd, "/billing/portal", body)(cmd.Context())
		},
	}
	portal.Flags().BoolVar(&cancel, "cancel", false, "Go straight to cancelling the subscription")
	reset := &cobra.Command{
		Use:   "reset",
		Short: "Use one of the plan's manual resets of the usage window",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, err := cc.orgPath(cmd.Context(), "/billing/usage/reset")
			if err != nil {
				return err
			}
			var billing map[string]any
			if err := cc.do(cmd.Context(), http.MethodPost, path, map[string]any{}, &billing); err != nil {
				return err
			}
			return cc.output(cmd, billing, func(out io.Writer) error { return writeBilling(out, billing) })
		},
	}
	cmd.AddCommand(upgrade, portal, reset)
	return cmd
}

// billingLink asks for a Stripe page and opens it.
func (cc *cloudCLI) billingLink(cmd *cobra.Command, suffix string, body map[string]any) func(context.Context) error {
	return func(ctx context.Context) error {
		path, err := cc.orgPath(ctx, suffix)
		if err != nil {
			return err
		}
		var link struct {
			URL string `json:"url"`
		}
		if err := cc.do(ctx, http.MethodPost, path, body, &link); err != nil {
			return err
		}
		if cc.flags.json {
			return writeJSON(cmd.OutOrStdout(), link)
		}
		return cc.openInBrowser(ctx, cmd.OutOrStdout(), link.URL)
	}
}

func writeBilling(out io.Writer, billing map[string]any) error {
	var b struct {
		BillingMode        string `json:"billingMode"`
		Plan               string `json:"plan"`
		SubscriptionStatus string `json:"subscriptionStatus"`
		Entitled           bool   `json:"entitled"`
		CurrentPeriodEnd   string `json:"currentPeriodEnd"`
		CancelAt           string `json:"cancelAt"`
		Usage              *struct {
			WindowUsedMinutes   int    `json:"windowUsedMinutes"`
			WindowLimitMinutes  int    `json:"windowLimitMinutes"`
			WindowHours         int    `json:"windowHours"`
			WindowResetsAt      string `json:"windowResetsAt"`
			WeeklyUsedMinutes   int    `json:"weeklyUsedMinutes"`
			WeeklyLimitMinutes  int    `json:"weeklyLimitMinutes"`
			ManualResetsAllowed int    `json:"manualResetsAllowed"`
			ManualResetsUsed    int    `json:"manualResetsUsed"`
			RunningWorkers      int    `json:"runningWorkers"`
			RunningOrchestrator int    `json:"runningOrchestrators"`
		} `json:"usage"`
		Plans []struct {
			Name       string `json:"name"`
			ID         string `json:"id"`
			UnitAmount int64  `json:"unitAmount"`
			Currency   string `json:"currency"`
			Interval   string `json:"interval"`
			TrialDays  int    `json:"trialDays"`
		} `json:"plans"`
	}
	_ = decodeInto(billing, &b)
	if b.BillingMode != "self_serve" {
		return kv(out, "Plan", or(b.Plan, "none"), "Billing", "plans do not apply to this organization")
	}
	pairs := []string{"Plan", or(b.Plan, "free"), "Subscription", b.SubscriptionStatus, "Can run sessions", map[bool]string{true: "yes", false: "no (choose a plan: `ao cloud usage upgrade`)"}[b.Entitled],
		"Renews", map[bool]string{true: shortTime(b.CurrentPeriodEnd)}[b.CurrentPeriodEnd != "" && b.CancelAt == ""], "Ends", map[bool]string{true: shortTime(b.CancelAt)}[b.CancelAt != ""]}
	if u := b.Usage; u != nil {
		pairs = append(pairs,
			fmt.Sprintf("Minutes (%dh window)", u.WindowHours), fmt.Sprintf("%d of %d, resets %s", u.WindowUsedMinutes, u.WindowLimitMinutes, shortTime(u.WindowResetsAt)),
			"Minutes this week", fmt.Sprintf("%d of %d", u.WeeklyUsedMinutes, u.WeeklyLimitMinutes),
			"Manual resets", fmt.Sprintf("%d of %d used", u.ManualResetsUsed, u.ManualResetsAllowed),
			"Running now", fmt.Sprintf("%d workers, %d orchestrators", u.RunningWorkers, u.RunningOrchestrator))
	}
	if err := kv(out, pairs...); err != nil {
		return err
	}
	if len(b.Plans) == 0 {
		return nil
	}
	rows := make([][]string, 0, len(b.Plans))
	for _, p := range b.Plans {
		price := fmt.Sprintf("%.2f %s/%s", float64(p.UnitAmount)/100, strings.ToUpper(p.Currency), p.Interval)
		trial := ""
		if p.TrialDays > 0 {
			trial = fmt.Sprintf("%d-day trial", p.TrialDays)
		}
		rows = append(rows, []string{p.Name, price, trial})
	}
	if _, err := fmt.Fprintln(out); err != nil {
		return err
	}
	return table(out, "PLAN\tPRICE\tTRIAL", rows)
}

// CLI sign-ins ---------------------------------------------------------------------

func (cc *cloudCLI) cliSessionsCommand() *cobra.Command {
	ls := &cobra.Command{
		Use:   "ls",
		Short: "List your CLI sign-ins",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var res struct {
				Sessions []struct {
					ID            string `json:"id"`
					DeviceName    string `json:"deviceName"`
					ClientVersion string `json:"clientVersion"`
					CreatedAt     string `json:"createdAt"`
					LastUsedAt    string `json:"lastUsedAt,omitempty"`
					Current       bool   `json:"current"`
				} `json:"sessions"`
			}
			if err := cc.do(cmd.Context(), http.MethodGet, "/api/cloud/v1/me/cli-sessions", nil, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				rows := make([][]string, 0, len(res.Sessions))
				for _, s := range res.Sessions {
					mark := ""
					if s.Current {
						mark = "*"
					}
					rows = append(rows, []string{mark, s.DeviceName, s.ClientVersion, shortTime(s.CreatedAt), shortTime(s.LastUsedAt), s.ID})
				}
				return table(out, " \tDEVICE\tVERSION\tSIGNED IN\tLAST USED\tID", rows)
			})
		},
	}
	revoke := &cobra.Command{
		Use:   "revoke <id>",
		Short: "Sign one CLI sign-in out",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !uuidText.MatchString(args[0]) {
				return usageError{fmt.Errorf("%q is not a sign-in id; see `ao cloud cli-sessions ls`", args[0])}
			}
			if err := cc.do(cmd.Context(), http.MethodDelete, "/api/cloud/v1/me/cli-sessions/"+strings.ToLower(args[0]), nil, nil); err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"id": args[0], "revoked": true}, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Signed out.")
				return err
			})
		},
	}
	return groupCommand("cli-sessions", "Your CLI sign-ins on every machine", "", ls, revoke)
}
