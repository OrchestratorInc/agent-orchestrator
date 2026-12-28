package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"text/tabwriter"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"
)

type subagentStartOptions struct {
	agent, model, effort, permission, name, session string
	worktree, wait, json                            bool
	timeout                                         time.Duration
}

type subagentStartRequest struct {
	ProjectID           string `json:"projectId,omitempty"`
	ParentSessionID     string `json:"parentSessionId"`
	SenderSessionID     string `json:"senderSessionId,omitempty"`
	Kind                string `json:"kind"`
	Prompt              string `json:"prompt"`
	Harness             string `json:"harness,omitempty"`
	Model               string `json:"model,omitempty"`
	Effort              string `json:"effort,omitempty"`
	ApprovalMode        string `json:"approvalMode,omitempty"`
	DisplayName         string `json:"displayName,omitempty"`
	DisplayNameExplicit bool   `json:"displayNameExplicit,omitempty"`
	Isolation           string `json:"isolation,omitempty"`
	AwaitResult         bool   `json:"awaitResult,omitempty"`
}

type subagentResult struct {
	SessionID       string `json:"sessionId"`
	ParentSessionID string `json:"parentSessionId,omitempty"`
	Name            string `json:"name,omitempty"`
	Agent           string `json:"agent,omitempty"`
	Model           string `json:"model,omitempty"`
	ModelPending    bool   `json:"modelPending,omitempty"`
	Effort          string `json:"effort,omitempty"`
	// State is working, needs_input, done, stopped or failed.
	State  string `json:"state"`
	Result string `json:"result,omitempty"`
	// Delivered says the session that started it already had the result.
	Delivered bool `json:"delivered,omitempty"`
}

func workingSubagent(session sessionDTO) subagentResult {
	return subagentResult{SessionID: session.ID, ParentSessionID: session.ParentSessionID, Name: session.DisplayName, Agent: session.Harness,
		Model: session.Model, ModelPending: session.ModelPending, Effort: session.Effort, State: "working"}
}

type subagentListEntry struct {
	sessionListEntry
	ParentSessionID string `json:"parentSessionId"`
	State           string `json:"state"`
	depth           int
}

const subagentWaitExits = `Exit codes: 0 done; 1 one failed or was stopped; 3 one waits for an answer;
4 still working when --timeout ended: wait again; 5 refused by the grant.`

func newSubagentCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "subagent",
		Short: "Start subagents on any agent and collect their results",
		Long: `Start subagents on any agent and collect their results.

A subagent is a helper for one session. It can run any installed agent that
supports Chat, works in that session's folder, and shows in that session's
Subagents tab instead of the sidebar.

A subagent is a session too, so these take its id:
  ao send --session <id> --message "<text>"   Follow up
  ao session history <id>                     Read what it did
  ao session answer <id>                      Answer its question
  ao session interrupt <id>                   Stop its turn
  ao session kill <id>                        End it`,
	}
	cmd.AddCommand(newSubagentStartCommand(ctx))
	cmd.AddCommand(newSubagentListCommand(ctx))
	cmd.AddCommand(newSubagentWaitCommand(ctx))
	return cmd
}

func newSubagentStartCommand(ctx *commandContext) *cobra.Command {
	var opts subagentStartOptions
	cmd := &cobra.Command{
		Use:   "start <brief>",
		Short: "Start a subagent on a task",
		Long: `Start a subagent on a task, for this session or the one --session names. It
knows only the brief, so write a complete one; - reads it from standard input.

Its result goes to whoever starts it. An agent in the session is woken with it.
A script or another program waits for it, with --wait or ` + "`ao subagent wait`" + `;
it does not go to the session.

` + subagentWaitExits,
		Example: `  An agent, inside its session:
    ao subagent start "Review the uncommitted changes for bugs" --agent codex

  A script, anywhere:
    ao subagent start "Review the uncommitted changes for bugs" --agent codex --session my-app-1 --wait`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.startSubagent(cmd, args[0], opts)
		},
	}
	f := cmd.Flags()
	f.StringVar(&opts.agent, "agent", "", "Agent to run, from ao agent ls (default: the session's agent)")
	f.StringVar(&opts.model, "model", "", "Model to use (default: the agent's)")
	f.StringVar(&opts.effort, "effort", "", "Reasoning effort, when the agent has one")
	f.StringVar(&opts.permission, "permission", "", "Permission mode: default, accept-edits, auto, or bypass-permissions; never looser than the session's (default: the session's)")
	f.StringVar(&opts.name, "name", "", "A few words that name the task (default: the brief's first line)")
	f.BoolVar(&opts.worktree, "worktree", false, "Work in its own worktree, at the session's last commit, instead of the session's folder")
	f.StringVar(&opts.session, "session", "", "Session to start it for (default: this session)")
	f.BoolVar(&opts.wait, "wait", false, "Wait for its result and print it")
	f.DurationVar(&opts.timeout, "timeout", 10*time.Minute, "With --wait, give up after this long and exit 4")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) startSubagent(cmd *cobra.Command, brief string, opts subagentStartOptions) error {
	if brief == "-" {
		input, err := io.ReadAll(cmd.InOrStdin())
		if err != nil {
			return err
		}
		brief = string(input)
	}
	if brief = strings.TrimSpace(brief); brief == "" {
		return usageError{errors.New("the brief must not be empty")}
	}
	if !opts.wait && cmd.Flags().Changed("timeout") {
		return usageError{errors.New("--timeout needs --wait")}
	}
	if opts.timeout <= 0 {
		return usageError{errors.New("--timeout must be above zero")}
	}
	name := strings.TrimSpace(opts.name)
	if utf8.RuneCountInString(name) > maxDisplayNameLen {
		return usageError{fmt.Errorf("--name must be %d characters or fewer", maxDisplayNameLen)}
	}
	parent := cmp.Or(strings.TrimSpace(opts.session), strings.TrimSpace(os.Getenv("AO_SESSION_ID")))
	if parent == "" {
		return usageError{errors.New("a subagent works for a session: run this inside one, or name one with --session")}
	}
	req := subagentStartRequest{
		ParentSessionID: parent, SenderSessionID: c.fromSession, Kind: "subagent", Prompt: brief, AwaitResult: opts.wait,
		Harness: strings.TrimSpace(opts.agent), Model: strings.TrimSpace(opts.model), Effort: strings.TrimSpace(opts.effort),
		ApprovalMode: strings.TrimSpace(opts.permission), DisplayName: name, DisplayNameExplicit: name != "",
	}
	if opts.worktree {
		req.Isolation = "worktree"
	}
	if opts.session != "" {
		// A token limited to projects has to name the one it reaches.
		session, err := c.fetchScopedSession(cmd.Context(), parent, "")
		if err != nil {
			return fmt.Errorf("%s: %w", parent, err)
		}
		req.ProjectID = session.ProjectID
	}
	var res sessionResponse
	if err := c.postSetupJSON(cmd.Context(), "sessions", req, &res); err != nil {
		return err
	}
	started := workingSubagent(res.Session)
	started.ParentSessionID = parent
	switch {
	case strings.TrimSpace(started.SessionID) == "":
		return errors.New(c.onHost("missing subagent id. Check `ao subagent ls` before retrying"))
	case res.Session.ProvisionState == "failed" || res.Session.IsTerminated || res.Session.LastTurnError != "":
		started.State = "failed"
		started.Result = cmp.Or(res.Session.ProvisionError, res.Session.LastTurnError, "subagent ended before it started")
		if opts.json {
			if err := writeJSON(cmd.OutOrStdout(), started); err != nil {
				return err
			}
		}
		return fmt.Errorf("subagent %s: %s", started.SessionID, started.Result)
	}
	line := fmt.Sprintf("started subagent %s (%s) for %s", started.SessionID, started.Agent, parent)
	switch {
	case opts.wait:
		_, _ = fmt.Fprintln(cmd.ErrOrStderr(), line)
		var asJSON func([]subagentResult) any
		if opts.json {
			asJSON = func(results []subagentResult) any { return results[0] }
		}
		return c.collectSubagents(cmd, []subagentResult{started}, opts.timeout, true, asJSON)
	case opts.json:
		return writeJSON(cmd.OutOrStdout(), started)
	}
	next := c.onHost(fmt.Sprintf("Get its result with `ao subagent wait %s`.", started.SessionID))
	if parent == c.fromSession {
		next = "Its result arrives in this session on its own: finish other work and end your turn, do not wait or poll."
	}
	_, err := fmt.Fprintf(cmd.OutOrStdout(), "%s. %s\n", line, next)
	return err
}

func newSubagentListCommand(ctx *commandContext) *cobra.Command {
	var includeTerminated, quiet, asJSON bool
	var project string
	cmd := &cobra.Command{
		Use:     "ls [session-id]",
		Aliases: []string{"list"},
		Short:   "List a session's subagents (default: this session's, or every session's outside one)",
		Args:    atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			scope := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			if len(args) == 1 {
				scope = strings.TrimSpace(args[0])
			}
			filter := url.Values{"project": {project}}
			if ctx.onCloud() && scope != "" {
				filter.Set("session", scope)
			}
			if ctx.onCloud() && includeTerminated {
				filter.Set("includeTerminated", "true")
			}
			sessions, err := ctx.fetchSubagents(cmd.Context(), filter)
			if err != nil {
				return err
			}
			entries, hidden := subagentTree(sessions, scope, includeTerminated)
			out := cmd.OutOrStdout()
			switch {
			case asJSON:
				return writeJSON(out, struct {
					Data []subagentListEntry `json:"data"`
				}{entries})
			case quiet:
				for _, entry := range entries {
					if _, err := fmt.Fprintln(out, entry.ID); err != nil {
						return err
					}
				}
				return nil
			}
			return writeSubagentList(out, entries, hidden, ctx.deps.Now())
		},
	}
	f := cmd.Flags()
	addSessionProjectFlag(f, &project, "Filter by project ID")
	f.BoolVar(&includeTerminated, "include-terminated", false, "Include subagents that have ended")
	f.BoolVarP(&quiet, "quiet", "q", false, "Print only ids, one per line")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func (c *commandContext) fetchSubagents(ctx context.Context, filter url.Values) ([]sessionDTO, error) {
	var res sessionListResponse
	filter.Set("kind", "subagent")
	err := c.getJSON(ctx, apiPath("sessions", filter), &res)
	return slices.DeleteFunc(res.Sessions, func(each sessionDTO) bool { return each.StartedByUser }), err
}

// subagentTree lists the subagents below scope, or below every session, each
// followed by its own. It also counts the ended ones it left out.
func subagentTree(sessions []sessionDTO, scope string, includeTerminated bool) ([]subagentListEntry, int) {
	children, isSubagent := map[string][]sessionDTO{}, map[string]bool{}
	for _, session := range sessions {
		children[session.ParentSessionID] = append(children[session.ParentSessionID], session)
		isSubagent[session.ID] = true
	}
	roots := []string{scope}
	if scope == "" {
		roots = nil
		for parent := range children {
			if !isSubagent[parent] {
				roots = append(roots, parent)
			}
		}
		slices.Sort(roots)
	}
	entries, hidden := []subagentListEntry{}, 0
	var add func(parent string, depth int)
	add = func(parent string, depth int) {
		slices.SortFunc(children[parent], func(a, b sessionDTO) int {
			return cmp.Or(a.CreatedAt.Compare(b.CreatedAt), strings.Compare(a.ID, b.ID))
		})
		for _, session := range children[parent] {
			if session.IsTerminated && !includeTerminated {
				hidden++
			} else {
				entries = append(entries, subagentListEntry{
					sessionListEntry: sessionListEntries([]sessionDTO{session}, nil)[0],
					ParentSessionID:  parent, State: subagentState(session), depth: depth,
				})
			}
			add(session.ID, depth+1)
		}
	}
	for _, root := range roots {
		add(root, 0)
	}
	return entries, hidden
}

func subagentState(session sessionDTO) string {
	switch state := settledState(session); state {
	case "":
		return "working"
	case "idle", "exited":
		if session.DisplayStatus == "Interrupted" {
			return "stopped"
		}
		return "done"
	case "turn_failed", "no_signal", "unverified":
		return "failed"
	case "terminated":
		return "ended"
	default:
		return state
	}
}

func writeSubagentList(out io.Writer, entries []subagentListEntry, hidden int, now time.Time) error {
	if len(entries) == 0 {
		if _, err := fmt.Fprintln(out, "(no subagents)"); err != nil {
			return err
		}
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	parent := ""
	for _, entry := range entries {
		if entry.depth == 0 && entry.ParentSessionID != parent {
			if parent != "" {
				_, _ = fmt.Fprintln(table)
			}
			parent = entry.ParentSessionID
			_, _ = fmt.Fprintf(table, "%s:\n  SUBAGENT\tAGENT\tSTATE\tAGE\tNAME\n", parent)
		}
		_, _ = fmt.Fprintf(table, "  %s%s\t%s\t%s\t%s\t%s\n", strings.Repeat("  ", entry.depth), entry.ID, emptyDash(entry.Harness),
			entry.State, sessionAge(now, entry.UpdatedAt), emptyDash(entry.DisplayName))
	}
	if err := table.Flush(); err != nil {
		return err
	}
	if hidden > 0 {
		_, err := fmt.Fprintf(out, "%d ended subagent%s hidden. Use --include-terminated to show.\n", hidden, pluralS(hidden))
		return err
	}
	return nil
}

func newSubagentWaitCommand(ctx *commandContext) *cobra.Command {
	var timeout time.Duration
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "wait [id]...",
		Short: "Wait until subagents finish and print their results",
		Long: `Wait until subagents finish and print their results. With no id, wait for
every subagent of this session whose result has not arrived yet.

It returns early when one waits for an answer.

` + subagentWaitExits,
		RunE: func(cmd *cobra.Command, args []string) error {
			if timeout <= 0 {
				return usageError{errors.New("--timeout must be above zero")}
			}
			parent := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			if len(args) == 0 && parent == "" {
				return usageError{errors.New("name the subagents to wait for; `ao subagent ls` lists them")}
			}
			var sessions []sessionDTO
			all := len(args) == 0
			if all {
				own, err := ctx.fetchSubagents(cmd.Context(), url.Values{"parentSessionId": {parent}, "active": {"true"}})
				if err != nil {
					return err
				}
				sessions = own
			}
			for _, id := range args {
				session, err := ctx.fetchScopedSession(cmd.Context(), strings.TrimSpace(id), "")
				if err != nil {
					return fmt.Errorf("%s: %w", id, err)
				}
				sessions = append(sessions, session)
			}
			waiting := []subagentResult{}
			for _, session := range sessions {
				waiting = append(waiting, workingSubagent(session))
			}
			var asJSON func([]subagentResult) any
			if jsonOutput {
				asJSON = func(results []subagentResult) any {
					return struct {
						Data []subagentResult `json:"data"`
					}{results}
				}
			}
			return ctx.collectSubagents(cmd, waiting, timeout, !all, asJSON)
		},
	}
	f := cmd.Flags()
	f.DurationVar(&timeout, "timeout", 10*time.Minute, "Give up after this long and exit 4")
	ctx.bindJSON(cmd, &jsonOutput)
	return cmd
}

// subagentPollInterval paces the checks for a change the event stream does not carry.
var subagentPollInterval = 3 * time.Second

// collectSubagents waits for each subagent's result and prints it as it comes.
// Unless they were named, it leaves out those whose result had arrived already.
// With asJSON it prints what that makes of them all at the end instead.
func (c *commandContext) collectSubagents(cmd *cobra.Command, subagents []subagentResult, timeout time.Duration, named bool, asJSON func([]subagentResult) any) error {
	ctx, cancel := context.WithTimeout(cmd.Context(), timeout)
	defer cancel()
	ids := make([]string, len(subagents))
	for i, subagent := range subagents {
		ids[i] = subagent.SessionID
	}
	var failed, asks error
	var downSince time.Time
	wake := c.sessionWakes(ctx, ids)
	for {
		working := []string{}
		for i := range subagents {
			subagent := &subagents[i]
			if subagent.State != "working" {
				continue
			}
			var res subagentResult
			err := c.getJSON(ctx, "sessions/"+url.PathEscape(subagent.SessionID)+"/subagent-result?"+url.Values{"callerSessionId": {c.fromSession}}.Encode(), &res)
			switch {
			case err != nil && cmd.Context().Err() != nil:
				return cmd.Context().Err()
			case err != nil && ctx.Err() != nil:
				res.State = "working"
			case err != nil && daemonDown(err):
				if downSince.IsZero() {
					downSince = c.deps.Now()
				}
				if c.deps.Now().Sub(downSince) > restartGrace {
					return err
				}
				res.State = "working"
			case err != nil:
				return err
			default:
				downSince = time.Time{}
			}
			subagent.State, subagent.Result, subagent.Delivered = res.State, res.Result, res.Delivered
			if subagent.Delivered && !named {
				continue
			}
			switch subagent.State {
			case "working":
				working = append(working, subagent.SessionID)
				continue
			case "needs_input":
				asks = exitError{code: exitNeedsInput, err: errors.New(c.onHost(strings.TrimSpace(fmt.Sprintf("%s waits for an answer. Read and answer it with `ao session answer %[1]s`. %s", subagent.SessionID, subagent.Result))))}
			case "done":
			case "failed", "stopped":
				failed = fmt.Errorf("subagent %s: %s", subagent.SessionID, subagent.Result)
			default:
				return fmt.Errorf("subagent %s returned unknown state %q. Check %s", subagent.SessionID, subagent.State, c.onHost("`ao subagent ls`"))
			}
			if asJSON != nil {
				continue
			}
			if err := writeSubagentResult(cmd.OutOrStdout(), *subagent, named && len(subagents) == 1); err != nil {
				return err
			}
		}
		var outcome error
		switch {
		case asks != nil:
			outcome = asks
		case len(working) == 0:
			outcome = failed
		case ctx.Err() != nil:
			outcome = exitError{code: exitTimedOut, err: fmt.Errorf("%s still working after %s", strings.Join(working, ", "), timeout)}
		default:
			select {
			case _, open := <-wake:
				if !open {
					wake = nil
				}
			case <-time.After(subagentPollInterval):
			case <-ctx.Done():
			}
			continue
		}
		if !named {
			subagents = slices.DeleteFunc(subagents, func(subagent subagentResult) bool { return subagent.Delivered })
		}
		if asJSON != nil {
			if err := writeJSON(cmd.OutOrStdout(), asJSON(subagents)); err != nil {
				return err
			}
		} else if len(subagents) == 0 {
			_, _ = fmt.Fprintln(cmd.OutOrStdout(), "(no subagents working)")
		}
		return outcome
	}
}

func daemonDown(err error) bool {
	var down daemonUnavailableError
	var failed apiResponseError
	return errors.As(err, &down) || errors.As(err, &failed) && failed.StatusCode >= http.StatusInternalServerError
}

// writeSubagentResult prints a lone subagent's result as it is, and several under a heading each.
func writeSubagentResult(out io.Writer, subagent subagentResult, alone bool) error {
	if alone {
		if subagent.State != "done" {
			return nil
		}
		_, err := fmt.Fprintln(out, subagent.Result)
		return err
	}
	_, err := fmt.Fprintf(out, "## %s %s (%s): %s\n\n%s\n\n", subagent.SessionID, subagent.Name, subagent.Agent, subagent.State, subagent.Result)
	return err
}
