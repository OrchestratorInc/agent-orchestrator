package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
)

type accessGrantDTO struct {
	Level     string     `json:"level"`
	Projects  []string   `json:"projects,omitempty"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
	Ended     bool       `json:"ended,omitempty"`
}

func (g accessGrantDTO) scope() string {
	if len(g.Projects) == 0 {
		return "every project"
	}
	return strings.Join(g.Projects, ", ")
}

func (g accessGrantDTO) expiry() string {
	switch {
	case g.Ended:
		return "ended"
	case g.ExpiresAt == nil:
		return "never"
	default:
		return g.ExpiresAt.Local().Format("2006-01-02 15:04")
	}
}

type whoamiDTO struct {
	Kind  string          `json:"kind"`
	ID    string          `json:"id,omitempty"`
	Name  string          `json:"name,omitempty"`
	Grant *accessGrantDTO `json:"grant,omitempty"`
}

type accessTokenDTO struct {
	ID         string         `json:"id"`
	Name       string         `json:"name"`
	Grant      accessGrantDTO `json:"grant"`
	CreatedAt  time.Time      `json:"createdAt"`
	LastUsedAt *time.Time     `json:"lastUsedAt,omitempty"`
}

type accessActionDTO struct {
	ID         string           `json:"id"`
	Level      string           `json:"level"`
	Method     string           `json:"method"`
	Path       string           `json:"path"`
	Summary    string           `json:"summary,omitempty"`
	Allowed    bool             `json:"allowed"`
	Parameters []map[string]any `json:"parameters,omitempty"`
	Body       map[string]any   `json:"body,omitempty"`
}

func newWhoamiCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "whoami",
		Short: "Show who the daemon takes this caller to be, and what it may do",
		Long: `Show who the daemon takes this caller to be, and what it may do.

A caller with no agent token on this machine is the user and has no limit. A
caller that sets AO_TOKEN is that token, held to its grant. Inside a session
the caller is always the session, which has no limit, and AO_TOKEN is not used.`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var who whoamiDTO
			if err := ctx.getJSON(cmd.Context(), "access/whoami", &who); err != nil {
				return err
			}
			if os.Getenv(agentTokenEnv) != "" && callerSession() != "" {
				if _, err := fmt.Fprintln(cmd.ErrOrStderr(), agentTokenEnv+" is set but not used: inside a session, the session is the caller"); err != nil {
					return err
				}
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), who)
			}
			out := cmd.OutOrStdout()
			if _, err := fmt.Fprintln(out, strings.TrimSpace(who.Kind+" "+who.Name+" "+who.ID)); err != nil {
				return err
			}
			if who.Grant == nil {
				_, err := fmt.Fprintln(out, "  grant: none, no limit")
				return err
			}
			_, err := fmt.Fprintf(out, "  grant: %s\n  projects: %s\n  expires: %s\n",
				who.Grant.Level, who.Grant.scope(), who.Grant.expiry())
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newTokenCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "token",
		Short: "Make and revoke tokens for agents outside the app",
		Long: `Make and revoke tokens for agents outside the app.

An agent that sets AO_TOKEN to a token is held to the token's grant: a level,
limited to projects when you name them. read looks. operate also runs work:
it starts, messages, forks, restores and stops sessions, answers their
questions, adds projects, runs reviews, creates and edits automations, and
claims and merges PRs. manage also changes setup and deletes. A token limited
to projects is refused every action that reaches all projects at once, such
as listing or adding projects, search, automations and PR merges.
ao actions ls lists every action and the level it needs. With remote access
on, the same token works from another machine as a bearer token.

Only read is a hard limit. A token that can start or message a session can
have that session run any command as you, so give operate or manage only to
an agent you trust with this machine. A grant limits calls to the daemon. It
does not confine a process that runs as your OS user.`,
	}
	cmd.AddCommand(newTokenCreateCommand(ctx), newTokenListCommand(ctx), newTokenRevokeCommand(ctx))
	cmd.PersistentFlags().StringVar(&ctx.host, "host", "", "cloud to make, list and revoke your Orchestrator Cloud API keys instead of this machine's tokens")
	cmd.PersistentFlags().StringVar(&ctx.org, "org", "", "With --host cloud, the Orchestrator Cloud organization to use, by ID, slug or name (default: the desktop's active organization)")
	cmd.PersistentPreRunE = func(cmd *cobra.Command, args []string) error {
		if err := cmd.Root().PersistentPreRunE(cmd, args); err != nil {
			return err
		}
		if ctx.host != "" && !ctx.onCloud() {
			return usageError{errors.New("ao token takes --host cloud only; make a token for another machine on that machine")}
		}
		return nil
	}
	return cmd
}

const (
	maxTokenExpiryDays = 36500
	defaultTokenExpiry = "30d"
)

func parseTokenExpiry(value string, now time.Time) (*time.Time, error) {
	value = strings.TrimSpace(value)
	if value == "never" {
		return nil, nil
	}
	if value == "" {
		value = defaultTokenExpiry
	}
	span, err := time.ParseDuration(value)
	if days, ok := strings.CutSuffix(value, "d"); ok {
		var n int
		n, err = strconv.Atoi(days)
		if err == nil && (n <= 0 || n > maxTokenExpiryDays) {
			err = errors.New("out of range")
		}
		span = time.Duration(n) * 24 * time.Hour
	}
	if err != nil || span <= 0 {
		return nil, usageError{fmt.Errorf("invalid --expires %q; use a span such as 12h or 30d, or never", value)}
	}
	at := now.Add(span).UTC()
	return &at, nil
}

func newTokenCreateCommand(ctx *commandContext) *cobra.Command {
	var (
		level, expires string
		projects       []string
		asJSON         bool
	)
	cmd := &cobra.Command{
		Use:   "create <name>",
		Short: "Make a token and print its secret once",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if ctx.onCloud() {
				if cmd.Flags().Changed("project") {
					return usageError{errors.New("--project is not available with --host cloud; an API key works in its whole organization")}
				}
				if !cmd.Flags().Changed("level") {
					level = cloudKeyLevel
				}
				return ctx.createCloudKey(cmd.Context(), cmd.OutOrStdout(), args[0], level, expires, asJSON)
			}
			if cmd.Flags().Changed("project") && (len(projects) == 0 || slices.ContainsFunc(projects, func(id string) bool { return strings.TrimSpace(id) == "" })) {
				return usageError{errors.New("--project needs a project id; an empty one would mean every project")}
			}
			expiresAt, err := parseTokenExpiry(expires, ctx.deps.Now())
			if err != nil {
				return err
			}
			body := map[string]any{"name": args[0], "level": level, "projects": projects, "expiresAt": expiresAt}
			var res struct {
				Token  accessTokenDTO `json:"token"`
				Secret string         `json:"secret"`
			}
			if err := ctx.postJSON(cmd.Context(), "access/tokens", body, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(),
				"Made token %s (%s): %s on %s, expires %s.\n\n  %s=%s\n\nThis is the only time the secret is shown. Revoke it with `ao token revoke %s`.\n",
				res.Token.Name, res.Token.ID, res.Token.Grant.Level, res.Token.Grant.scope(), res.Token.Grant.expiry(),
				agentTokenEnv, res.Secret, res.Token.Name)
			return err
		},
	}
	f := cmd.Flags()
	f.StringVar(&level, "level", "read", "Grant level: read, operate or manage; with --host cloud the default is operate")
	f.StringSliceVarP(&projects, "project", "p", nil, "Limit the grant to this project id; repeat for more")
	f.StringVar(&expires, "expires", defaultTokenExpiry, "End the token after this span, such as 12h or 30d; never for no end. With --host cloud: 1d to 365d, or never")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newTokenListCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List this machine's agent tokens",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if ctx.onCloud() {
				return ctx.listCloudKeys(cmd.Context(), cmd.OutOrStdout(), asJSON)
			}
			var res struct {
				Tokens []accessTokenDTO `json:"tokens"`
			}
			if err := ctx.getJSON(cmd.Context(), "access/tokens", &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Tokens) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "No agent tokens. Make one with `ao token create <name>`.")
				return err
			}
			writer := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			if _, err := fmt.Fprintln(writer, "ID\tNAME\tGRANT\tPROJECTS\tEXPIRES\tLAST USED"); err != nil {
				return err
			}
			for _, token := range res.Tokens {
				used := "never"
				if token.LastUsedAt != nil {
					used = token.LastUsedAt.Local().Format("2006-01-02 15:04")
				}
				if _, err := fmt.Fprintf(writer, "%s\t%s\t%s\t%s\t%s\t%s\n", token.ID, token.Name, token.Grant.Level, token.Grant.scope(), token.Grant.expiry(), used); err != nil {
					return err
				}
			}
			return writer.Flush()
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newTokenRevokeCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "revoke <id-or-name>",
		Short: "Revoke a token",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if ctx.onCloud() {
				return ctx.revokeCloudKey(cmd.Context(), cmd.OutOrStdout(), args[0], asJSON)
			}
			if err := ctx.deleteJSON(cmd.Context(), "access/tokens/"+url.PathEscape(args[0]), nil); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), struct {
					Revoked string `json:"revoked"`
				}{args[0]})
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "Revoked %s.\n", args[0])
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newActionsCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "actions",
		Short: "List the actions a caller with a grant can run",
		Long: `List the actions a caller with a grant can run.

The catalog is an explicit list. Each action has an id, the level a grant needs
for it, and an existing daemon route. Run one with a typed command where one
exists, or with ` + "`ao call <id>`" + `.`,
	}
	var asJSON bool
	list := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List catalog actions and whether this caller's grant allows each",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var res struct {
				Actions []accessActionDTO `json:"actions"`
			}
			if err := ctx.getJSON(cmd.Context(), "access/actions", &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			writer := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			if _, err := fmt.Fprintln(writer, "ACTION\tLEVEL\tALLOWED\tWHAT IT DOES"); err != nil {
				return err
			}
			for _, action := range res.Actions {
				allowed := "yes"
				if !action.Allowed {
					allowed = "no"
				}
				if _, err := fmt.Fprintf(writer, "%s\t%s\t%s\t%s\n", action.ID, action.Level, allowed, action.Summary); err != nil {
					return err
				}
			}
			return writer.Flush()
		},
	}
	ctx.bindJSON(list, &asJSON)
	show := &cobra.Command{
		Use:   "show <action>",
		Short: "Show one action's input: path and query parameters and the JSON body schema",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			action, err := ctx.catalogAction(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			return writeJSON(cmd.OutOrStdout(), action)
		},
	}
	cmd.AddCommand(list, markJSON(show))
	return cmd
}

func (c *commandContext) catalogAction(ctx context.Context, id string) (accessActionDTO, error) {
	var res struct {
		Action accessActionDTO `json:"action"`
	}
	err := c.getJSON(ctx, "access/actions/"+url.PathEscape(id), &res)
	var apiErr apiResponseError
	if errors.As(err, &apiErr) && apiErr.ErrorBody.Code == "ACTION_NOT_FOUND" {
		return accessActionDTO{}, exitError{code: 2, err: hintedError{fmt.Errorf("unknown action %q: the catalog has no such action", id), "list actions with `ao actions ls`"}}
	}
	return res.Action, err
}

func actionRequest(action accessActionDTO, input map[string]any) (path string, body any, err error) {
	call := access.ActionCall{ID: action.ID, Method: action.Method, Path: action.Path, Parameters: action.Parameters, HasBody: action.Body != nil}
	path, body, err = call.Request(input)
	var bad *access.InputError
	if !errors.As(err, &bad) {
		return path, body, err
	}
	switch {
	case bad.Missing != "":
		return "", nil, usageError{fmt.Errorf("%s needs %q in --input", action.ID, bad.Missing)}
	case bad.NotScalar != "":
		return "", nil, usageError{bad}
	}
	return "", nil, usageError{fmt.Errorf("%s takes no %s; see `ao actions show %s`", action.ID, strings.Join(bad.Unknown, ", "), action.ID)}
}

func callTimeout(action string) time.Duration {
	switch action {
	case "session.spawn", "orchestrator.spawn", "orchestrator.delegate", "session.restore":
		return 0
	}
	return commandTimeout
}

func commandInput(cmd *cobra.Command, input string) (map[string]any, error) {
	raw := []byte(input)
	if input == "-" {
		const maxInput = 32 << 20
		var err error
		if raw, err = io.ReadAll(io.LimitReader(cmd.InOrStdin(), maxInput+1)); err != nil {
			return nil, err
		}
		if len(raw) > maxInput {
			return nil, usageError{errors.New("--input exceeds 32 MiB")}
		}
	}
	fields := map[string]any{}
	if text := strings.TrimSpace(string(raw)); text != "" {
		decoder := json.NewDecoder(strings.NewReader(text))
		decoder.UseNumber()
		if err := decoder.Decode(&fields); err != nil {
			return nil, usageError{fmt.Errorf("--input must be one JSON object: %w", err)}
		}
		if _, err := decoder.Token(); fields == nil || !errors.Is(err, io.EOF) {
			return nil, usageError{errors.New("--input must be one JSON object, with nothing after it")}
		}
	}
	return fields, nil
}

func newCallCommand(ctx *commandContext) *cobra.Command {
	var input string
	cmd := &cobra.Command{
		Use:   "call <action>",
		Short: "Run one catalog action and print its JSON result",
		Long: `Run one catalog action and print its JSON result.

The action must be in the catalog (` + "`ao actions ls`" + `). --input is one JSON object:
keys that name a path or query parameter go there, and the rest form the JSON
body. ` + "`ao actions show <action>`" + ` prints the shape. The daemon applies the same
grant check as for a typed command.

Exit codes: 0 done, 2 wrong usage or unknown action, 5 refused by the grant or
the token, 1 any other failure.`,
		Example: `  ao call session.list --input '{"project":"api"}'
  ao call session.spawn --input '{"projectId":"api","prompt":"Review PR 512"}'
  echo '{"sessionId":"api-3","message":"Run the tests"}' | ao call session.send --input -`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			fields, err := commandInput(cmd, input)
			if err != nil {
				return err
			}
			action, err := ctx.catalogAction(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			path, body, err := actionRequest(action, fields)
			if err != nil {
				return err
			}
			var res rawResponse
			if err := ctx.doJSONPathWithHeadersAndTimeout(cmd.Context(), action.Method, path, body, &res, nil, callTimeout(args[0])); err != nil {
				return err
			}
			if len(res.body) == 0 {
				if ctx.json {
					return writeJSON(cmd.OutOrStdout(), map[string]any{"action": args[0], "done": true})
				}
				return nil
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), strings.TrimRight(string(res.body), "\n"))
			return err
		},
	}
	markJSON(cmd)
	cmd.Flags().StringVar(&input, "input", "", "The action's input as one JSON object, or - to read it from stdin")
	return cmd
}
