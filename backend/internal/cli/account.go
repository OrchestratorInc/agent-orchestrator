package cli

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

type agentAccount struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Device   bool   `json:"device"`
	Kind     string `json:"kind,omitempty"`
	Name     string `json:"name,omitempty"`
	KeyHint  string `json:"keyHint,omitempty"`
	Color    string `json:"color,omitempty"`
	Email    string `json:"email,omitempty"`
	Plan     string `json:"plan,omitempty"`
	Default  bool   `json:"default"`
	SignedIn bool   `json:"signedIn"`
	LoggedIn bool   `json:"loggedIn"`
	Problem  string `json:"problem,omitempty"`
	OrgID    string `json:"orgId,omitempty"`
	OrgName  string `json:"orgName,omitempty"`
}

type agentAccountsResponse struct {
	Accounts []agentAccount `json:"accounts"`
}

type sessionAgentAccounts struct {
	Claude   string `json:"claude,omitempty"`
	Codex    string `json:"codex,omitempty"`
	Agy      string `json:"agy,omitempty"`
	Opencode string `json:"opencode,omitempty"`
}

type switchSessionAccountRequest struct {
	AccountID string `json:"accountId"`
	StopTurn  bool   `json:"stopTurn,omitempty"`
	Resume    bool   `json:"resumeUsageLimit,omitempty"`
}

type accountTransition struct {
	ID              string `json:"id"`
	Phase           string `json:"phase"`
	SourceAccountID string `json:"sourceAccountId,omitempty"`
	TargetAccountID string `json:"targetAccountId,omitempty"`
	ErrorCode       string `json:"errorCode,omitempty"`
	ErrorDetail     string `json:"errorDetail,omitempty"`
}

type switchSessionAccountResponse struct {
	SessionID  string            `json:"sessionId"`
	Transition accountTransition `json:"transition"`
	Resumed    bool              `json:"resumed,omitempty"`
}

type sessionTransitionStatus struct {
	Transition *accountTransition `json:"transition,omitempty"`
}

var accountSwitchPoll = time.Second

func newAccountCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "account",
		Short: "List Claude Code, Codex, Antigravity (agy) and OpenCode subscription accounts, set the default, and move a session to another account",
	}
	cmd.AddCommand(newAccountListCommand(ctx), newAccountDefaultCommand(ctx), newAccountShowCommand(ctx), newAccountSwitchCommand(ctx))
	return cmd
}

func accountProvider(agent string) (string, error) {
	switch strings.TrimSpace(agent) {
	case "":
		return "", nil
	case "claude", "claude-code":
		return "claude", nil
	case "codex":
		return "codex", nil
	case "agy":
		return "agy", nil
	case "opencode", "opencode-v2":
		// Both OpenCode harnesses use the same OpenCode account provider.
		return "opencode", nil
	}
	return "", usageError{fmt.Errorf("--agent must be claude-code, codex, agy, or opencode, got %q", agent)}
}

func newAccountListCommand(ctx *commandContext) *cobra.Command {
	var agent string
	var refresh, asJSON bool
	cmd := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List this machine's subscription accounts",
		Args:    noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			provider, err := accountProvider(agent)
			if err != nil {
				return err
			}
			path := "agents/accounts"
			if refresh {
				path += "?refresh=true"
			}
			var res agentAccountsResponse
			if err := ctx.getJSON(cmd.Context(), path, &res); err != nil {
				return err
			}
			accounts := make([]agentAccount, 0, len(res.Accounts))
			for _, account := range res.Accounts {
				if provider == "" || account.Provider == provider {
					accounts = append(accounts, account)
				}
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), agentAccountsResponse{Accounts: accounts})
			}
			return writeAccountList(cmd, accounts)
		},
	}
	cmd.Flags().StringVar(&agent, "agent", "", "Only this agent's accounts: claude-code, codex, agy, or opencode")
	cmd.Flags().BoolVar(&refresh, "refresh", false, "Read each account's sign-in and limits again instead of using cached values")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func writeAccountList(cmd *cobra.Command, accounts []agentAccount) error {
	out := cmd.OutOrStdout()
	if len(accounts) == 0 {
		_, err := fmt.Fprintln(out, "No accounts.")
		return err
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "ID\tAGENT\tACCOUNT\tORG\tPLAN\tSTATE")
	for _, account := range accounts {
		state := "signed in"
		plan := account.Plan
		switch {
		case account.Kind == "api_key" && account.LoggedIn:
			state, plan = "key saved", "API key"
		case account.Kind == "api_key":
			state, plan = "key missing", "API key"
		case account.Kind == "metered" && account.LoggedIn:
			plan = "API billing"
		case account.Kind == "metered":
			state, plan = "signed out", "API billing"
		case account.Kind == "setup_token" && plan == "":
			plan = "Setup token"
			if !account.SignedIn {
				state = "signed out"
			}
		case !account.SignedIn:
			state = "signed out"
		}
		if account.Default {
			state += ", default"
		}
		if account.Problem != "" {
			state += " (" + account.Problem + ")"
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", account.ID, accountAgentLabel(account.Provider), accountLabel(account), accountOrg(account, accounts), dash(plan), state)
	}
	return tw.Flush()
}

func accountAgentLabel(provider string) string {
	if provider == "claude" {
		return "claude-code"
	}
	return provider
}

func accountLabel(account agentAccount) string {
	if account.Kind == "api_key" {
		label := account.Name
		if label == "" {
			label = "Anthropic API key"
		}
		if account.KeyHint != "" {
			label += " (key ending " + account.KeyHint + ")"
		}
		return label
	}
	label := account.Email
	if label == "" {
		// A setup token or metered sign-in can have no email; its name stands in.
		label = account.Name
	}
	if label == "" {
		label = "(no email)"
	}
	if account.Device {
		label += " [this computer's login]"
	}
	return label
}

func accountOrg(account agentAccount, peers []agentAccount) string {
	label := account.OrgName
	for _, peer := range peers {
		if peer.ID == account.ID || account.OrgID == "" || peer.OrgID == account.OrgID || peer.OrgName != account.OrgName || !strings.EqualFold(peer.Email, account.Email) {
			continue
		}
		short := account.OrgID[:min(8, len(account.OrgID))]
		if label == "" {
			return short
		}
		return label + " (" + short + ")"
	}
	return dash(label)
}

func dash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func newAccountDefaultCommand(ctx *commandContext) *cobra.Command {
	return markJSON(&cobra.Command{
		Use:   "default <account-id>",
		Short: "Make an account the default for new sessions of its agent",
		Args:  exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var res agentAccountsResponse
			if err := ctx.postJSON(cmd.Context(), "agents/accounts/"+url.PathEscape(args[0])+"/default", struct{}{}, &res); err != nil {
				return err
			}
			for _, account := range res.Accounts {
				if account.ID == args[0] {
					return ctx.printResult(cmd.OutOrStdout(), account, fmt.Sprintf("%s (%s) is now the default for new %s sessions", account.ID, accountLabel(account), accountAgentLabel(account.Provider)))
				}
			}
			return ctx.printResult(cmd.OutOrStdout(), agentAccount{ID: args[0], Default: true}, args[0]+" is now the default")
		},
	})
}

func newAccountShowCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "show [session-id]",
		Short: "Show the account a session runs on (default: this session)",
		Args:  rangeArgs(0, 1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := accountSessionID(args)
			if err != nil {
				return err
			}
			if _, err := ctx.fetchScopedSession(cmd.Context(), sessionID, ""); err != nil {
				return err
			}
			var res sessionAgentAccounts
			if err := ctx.getJSON(cmd.Context(), "agents/accounts/sessions/"+url.PathEscape(sessionID), &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			out := cmd.OutOrStdout()
			_, err = fmt.Fprintf(out, "claude-code: %s\ncodex: %s\nagy: %s\nopencode: %s\n", dash(res.Claude), dash(res.Codex), dash(res.Agy), dash(res.Opencode))
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func accountSessionID(args []string) (string, error) {
	if len(args) > 0 && strings.TrimSpace(args[0]) != "" {
		return strings.TrimSpace(args[0]), nil
	}
	if id := strings.TrimSpace(os.Getenv("AO_SESSION_ID")); id != "" {
		return id, nil
	}
	return "", usageError{fmt.Errorf("pass a session id, or run inside an Orchestrator session")}
}

func newAccountSwitchCommand(ctx *commandContext) *cobra.Command {
	var stopTurn, wait, resume bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "switch <session-id> <account-id>",
		Short: "Move a session to another account; the agent continues the same conversation there",
		Long: "Move a session to another account. The agent restarts in the same conversation on the new account.\n" +
			"A working agent finishes its turn first, unless --stop-turn stops it now.\n" +
			"An agent that moves its own session without --stop-turn moves after its turn ends, so do not pass --wait then.\n" +
			"--resume waits for the move, then runs the request the old account's usage limit stopped again, ahead of the messages\n" +
			"queued behind it. If the session is already on the account, it only resumes. It keeps the queue, so it does not go with --stop-turn.\n" +
			"An Orchestrator V2 orchestrator moves only itself and its own workers; others are refused with NOT_YOUR_WORKER.",
		Args: exactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, accountID := args[0], args[1]
			switch {
			case resume && stopTurn:
				return usageError{fmt.Errorf("usage: --resume keeps the session's queued messages, so it does not go with --stop-turn")}
			case resume && sessionID == callerSession():
				return usageError{fmt.Errorf("usage: --resume waits for the move, which starts only after this session's own turn ends; move it without --resume")}
			}
			var res switchSessionAccountResponse
			err := ctx.putJSON(cmd.Context(), "agents/accounts/sessions/"+url.PathEscape(sessionID), switchSessionAccountRequest{AccountID: accountID, StopTurn: stopTurn, Resume: resume}, &res)
			out := cmd.OutOrStdout()
			if resume && refusedWithCode(err, "AGENT_ACCOUNT_UNCHANGED") {
				if err := ctx.resumeUsageLimit(cmd.Context(), sessionID); err != nil {
					return fmt.Errorf("%s is already on %s, but its request was not resumed: %w", sessionID, accountID, err)
				}
				return ctx.printResult(out, switchSessionAccountResponse{SessionID: sessionID, Resumed: true},
					fmt.Sprintf("%s is already on %s\nresumed the usage-limited request of %[1]s", sessionID, accountID))
			}
			if err != nil {
				return err
			}
			if !wait && !resume {
				return ctx.printResult(out, res, fmt.Sprintf("moving %s to %s (transition %s, %s)", sessionID, accountID, res.Transition.ID, res.Transition.Phase))
			}
			done, err := ctx.awaitAccountSwitch(cmd.Context(), sessionID, res.Transition, timeout)
			if err != nil {
				return err
			}
			if done.Phase != "completed" {
				detail := done.ErrorDetail
				if detail == "" {
					detail = done.ErrorCode
				}
				return fmt.Errorf("move of %s to %s ended %s: %s", sessionID, accountID, done.Phase, dash(detail))
			}
			moved := fmt.Sprintf("moved %s to %s", sessionID, accountID)
			if resume {
				if err := ctx.resumeUsageLimit(cmd.Context(), sessionID); err != nil {
					return fmt.Errorf("%s, but its request was not resumed: %w", moved, err)
				}
				moved += "\nresumed the usage-limited request of " + sessionID
			}
			return ctx.printResult(out, switchSessionAccountResponse{SessionID: sessionID, Transition: done, Resumed: resume}, moved)
		},
	}
	markJSON(cmd)
	cmd.Flags().BoolVar(&stopTurn, "stop-turn", false, "Stop a turn in progress now instead of waiting for it to finish")
	cmd.Flags().BoolVar(&wait, "wait", false, "Wait until the move completes or fails")
	cmd.Flags().BoolVar(&resume, "resume", false, "Wait for the move, then run the request a usage limit stopped again, keeping the queue")
	cmd.Flags().DurationVar(&timeout, "timeout", 3*time.Minute, "How long --wait and --resume wait")
	return cmd
}

func (c *commandContext) awaitAccountSwitch(ctx context.Context, sessionID string, started accountTransition, timeout time.Duration) (accountTransition, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	current := started
	for {
		switch current.Phase {
		case "completed", "failed", "cancelled", "recovery_required":
			return current, nil
		}
		select {
		case <-ctx.Done():
			return current, fmt.Errorf("move of %s still %s after %s; check it with `ao account show %s`", sessionID, current.Phase, timeout, sessionID)
		case <-time.After(accountSwitchPoll):
		}
		var status sessionTransitionStatus
		if err := c.getJSON(ctx, "sessions/"+url.PathEscape(sessionID)+"/interface-transition", &status); err != nil {
			return current, err
		}
		if status.Transition != nil && status.Transition.ID != started.ID {
			return current, fmt.Errorf("move of %s ended, but a later change (transition %s) replaced it before its outcome was read; check it with `ao account show %s`", sessionID, status.Transition.ID, sessionID)
		}
		if status.Transition != nil {
			current = *status.Transition
		}
	}
}
