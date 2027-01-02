package cli

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// mergePRRequest mirrors the daemon merge action request.
type mergePRRequest struct {
	PRURL           string `json:"prUrl"`
	ExpectedHeadSHA string `json:"expectedHeadSha"`
	Admin           bool   `json:"admin,omitempty"`
}

type mergePRResponse struct {
	OK       bool   `json:"ok"`
	PRNumber int    `json:"prNumber"`
	Method   string `json:"method"`
	// Queue is set when the base branch requires a merge queue: the daemon
	// added the PR to the queue instead of merging it.
	Queue *mergePRQueueEntry `json:"queue,omitempty"`
}

type mergePRQueueEntry struct {
	State    string `json:"state"`
	Position int    `json:"position"`
}

type resolveCommentsRequest struct {
	CommentIDs []string `json:"commentIds,omitempty"`
}

type resolveCommentsResponse struct {
	OK       bool `json:"ok"`
	Resolved int  `json:"resolved"`
}

type createPRSubscriptionRequest struct {
	PR      string   `json:"pr,omitempty"`
	Events  []string `json:"events"`
	Note    string   `json:"note,omitempty"`
	HeadSHA string   `json:"headSha,omitempty"`
}

type prSubscriptionCLIItem struct {
	ID           string     `json:"id"`
	SessionID    string     `json:"sessionId"`
	PRURL        string     `json:"prUrl"`
	PRNumber     int        `json:"prNumber"`
	Events       []string   `json:"events"`
	Note         string     `json:"note,omitempty"`
	HeadSHA      string     `json:"headSha,omitempty"`
	Status       string     `json:"status"`
	FiredEvent   string     `json:"firedEvent,omitempty"`
	FiredSummary string     `json:"firedSummary,omitempty"`
	CreatedAt    time.Time  `json:"createdAt"`
	ClosedAt     *time.Time `json:"closedAt,omitempty"`
}

type prSubscriptionCurrentStateCLI struct {
	CI           string `json:"ci"`
	Review       string `json:"review"`
	Mergeability string `json:"mergeability"`
	HeadSHA      string `json:"headSha,omitempty"`
}

type createPRSubscriptionResponse struct {
	Subscription prSubscriptionCLIItem         `json:"subscription"`
	CurrentState prSubscriptionCurrentStateCLI `json:"currentState"`
	Next         string                        `json:"next"`
}

type listPRSubscriptionsResponse struct {
	Subscriptions []prSubscriptionCLIItem `json:"subscriptions"`
}

type cancelPRSubscriptionResponse struct {
	Subscription prSubscriptionCLIItem `json:"subscription"`
}

func newPRCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "pr",
		Short: "Manage pull requests",
	}
	cmd.AddCommand(newPRMergeCommand(ctx))
	cmd.AddCommand(newPRResolveCommentsCommand(ctx))
	cmd.AddCommand(newPRWatchCommand(ctx))
	return cmd
}

func newPRMergeCommand(ctx *commandContext) *cobra.Command {
	var prURL, expectedHeadSHA string
	var asJSON, admin bool
	cmd := &cobra.Command{
		Use:   "merge <pr-number>",
		Short: "Merge a pull request",
		Long: "Merge a tracked pull request at the exact head you reviewed. Both --url and " +
			"--expected-head-sha are required. The daemon rejects a changed head. By default it checks " +
			"readiness and uses the merge queue where required. With --admin, the CLI first confirms " +
			"admin merge access, then requests a direct merge subject to provider enforcement.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			prNumber, err := normalizePRNumber(args[0])
			if err != nil {
				return err
			}
			req := mergePRRequest{
				PRURL:           strings.TrimSpace(prURL),
				ExpectedHeadSHA: strings.TrimSpace(expectedHeadSHA),
				Admin:           admin,
			}
			if req.PRURL == "" || req.ExpectedHeadSHA == "" {
				return usageError{errors.New("usage: --url and --expected-head-sha are required")}
			}
			path := "prs/" + url.PathEscape(prNumber)
			if admin {
				var access struct {
					CanMergeAsAdmin bool `json:"canMergeAsAdmin"`
				}
				if err := ctx.getJSON(cmd.Context(), path+"/merge-access?prUrl="+url.QueryEscape(req.PRURL), &access); err != nil {
					return err
				}
				if !access.CanMergeAsAdmin {
					return errors.New("could not confirm admin merge access for this pull request")
				}
			}
			var res mergePRResponse
			if err := ctx.postJSON(cmd.Context(), path+"/merge", req, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if res.Queue != nil {
				if res.Queue.Position > 0 {
					_, err = fmt.Fprintf(cmd.OutOrStdout(), "added PR #%d to the merge queue at position %d\n", res.PRNumber, res.Queue.Position)
					return err
				}
				_, err = fmt.Fprintf(cmd.OutOrStdout(), "added PR #%d to the merge queue\n", res.PRNumber)
				return err
			}
			if method := strings.TrimSpace(res.Method); method != "" {
				_, err = fmt.Fprintf(cmd.OutOrStdout(), "merged PR #%d using %s\n", res.PRNumber, method)
				return err
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "merged PR #%d\n", res.PRNumber)
			return err
		},
	}
	cmd.Flags().StringVar(&prURL, "url", "", "Full URL of the tracked pull request (required)")
	cmd.Flags().StringVar(&expectedHeadSHA, "expected-head-sha", "", "Head commit SHA reviewed and approved for merge (required)")
	cmd.Flags().BoolVar(&admin, "admin", false, "Skip readiness checks and the merge queue after confirming admin merge access")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newPRResolveCommentsCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "resolve-comments <pr-number> [comment-id...]",
		Short: "Resolve review threads on a pull request (by comment or thread id)",
		Args:  usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			prNumber, err := normalizePRNumber(args[0])
			if err != nil {
				return err
			}
			commentIDs := make([]string, 0, len(args)-1)
			for _, id := range args[1:] {
				id = strings.TrimSpace(id)
				if id == "" {
					return usageError{errors.New("comment id must not be blank")}
				}
				commentIDs = append(commentIDs, id)
			}
			var res resolveCommentsResponse
			if err := ctx.postJSON(
				cmd.Context(),
				"prs/"+url.PathEscape(prNumber)+"/resolve-comments",
				resolveCommentsRequest{CommentIDs: commentIDs},
				&res,
			); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "resolved %d review thread(s) on PR #%s\n", res.Resolved, prNumber)
			return err
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func normalizePRNumber(raw string) (string, error) {
	raw = strings.TrimPrefix(strings.TrimSpace(raw), "#")
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return "", usageError{errors.New("PR number must be a positive integer")}
	}
	return strconv.Itoa(n), nil
}

func (c *commandContext) resolvePRWatchSessionID(flagValue string) (string, error) {
	if c.onCloud() || c.daemonHosted() {
		return "", usageError{errors.New("PR watches are not available for Orchestrator Cloud sessions")}
	}
	sessionID := strings.TrimSpace(flagValue)
	if sessionID == "" {
		sessionID = strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	}
	if sessionID == "" {
		return "", usageError{errors.New("usage: --session or AO_SESSION_ID is required")}
	}
	return sessionID, nil
}

func parsePREventFlags(raw []string) []string {
	var out []string
	for _, entry := range raw {
		for _, part := range strings.Split(entry, ",") {
			if e := strings.TrimSpace(part); e != "" {
				out = append(out, e)
			}
		}
	}
	return out
}

func newPRWatchCommand(ctx *commandContext) *cobra.Command {
	var events []string
	var prRef, note, headSHA, sessionFlag string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "watch",
		Short: "Subscribe this session to background PR watcher events",
		Long: "Subscribe this session to Orchestrator's background PR watcher for one or more events, then end your turn " +
			"instead of polling or running gh pr checks --watch. Orchestrator wakes this session when an event fires. " +
			"Needs Background CI on (Settings > General > Developer Mode); ls and cancel work either way.\n\n" +
			"Events:\n" +
			"  ci_passed          all CI checks passed\n" +
			"  ci_failed          CI checks failed\n" +
			"  ci_finished        CI checks finished (passed, failed, or no checks after grace period)\n" +
			"  approved           PR was approved\n" +
			"  changes_requested  reviewer requested changes\n" +
			"  review_comment     new review or conversation comment arrived\n" +
			"  merge_conflict     PR has merge conflicts\n" +
			"  ready_to_merge     PR is ready to merge (passing CI, mergeable, no unresolved blockers)\n" +
			"  new_commits        new commits were pushed to the PR\n" +
			"  review_addressed   the author addressed your review: new commits and an answer to each of your comments, or a new review request, then 5 minutes without a push (GitHub only; the PR need not be attached to this session)\n" +
			"  merged             PR was merged\n" +
			"  closed             PR was merged or closed",
		Example: `  ao pr watch --on ci_passed --note "Report green CI to the user"
  ao pr watch --on ci_finished --pr 13494 --note "Merge if green"
  ao pr watch --on ready_to_merge
  ao pr watch --on review_addressed --pr https://github.com/owner/repo/pull/123
  ao pr watch ls
  ao pr watch cancel sub_abc123`,
		Args: usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			sessionID, err := ctx.resolvePRWatchSessionID(sessionFlag)
			if err != nil {
				return err
			}
			parsedEvents := parsePREventFlags(events)
			if len(parsedEvents) == 0 {
				return usageError{errors.New("usage: --on <event>[,<event>...] is required")}
			}
			for _, event := range parsedEvents {
				if !domain.ValidPRSubscriptionEvent(domain.PRSubscriptionEvent(strings.ToLower(event))) {
					return usageError{fmt.Errorf("unknown PR event %q; see `ao pr watch --help`", event)}
				}
			}
			var res createPRSubscriptionResponse
			if err := ctx.postJSON(
				cmd.Context(),
				"sessions/"+url.PathEscape(sessionID)+"/pr/subscriptions",
				createPRSubscriptionRequest{
					PR:      strings.TrimSpace(prRef),
					Events:  parsedEvents,
					Note:    strings.TrimSpace(note),
					HeadSHA: strings.TrimSpace(headSHA),
				},
				&res,
			); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			sub := res.Subscription
			_, err = fmt.Fprintf(
				cmd.OutOrStdout(),
				"watching PR #%d (%s) for %s [%s]\n  current: CI=%s review=%s mergeability=%s\n  %s\n",
				sub.PRNumber, sub.PRURL, strings.Join(sub.Events, ", "), sub.ID,
				res.CurrentState.CI, res.CurrentState.Review, res.CurrentState.Mergeability,
				res.Next,
			)
			return err
		},
	}
	cmd.Flags().StringSliceVar(&events, "on", nil, "PR event(s) to wake on (comma-separated or repeated)")
	cmd.Flags().StringVar(&prRef, "pr", "", "Pull request number or URL (defaults to this session's only open PR)")
	cmd.Flags().StringVar(&note, "note", "", "Short reminder of what to do when woken")
	cmd.Flags().StringVar(&headSHA, "head-sha", "", "Commit SHA to wait for on CI/readiness events (auto-detected when omitted)")
	cmd.Flags().StringVar(&sessionFlag, "session", "", "Session id (defaults to AO_SESSION_ID)")
	ctx.bindJSON(cmd, &asJSON)

	cmd.AddCommand(newPRWatchListCommand(ctx))
	cmd.AddCommand(newPRWatchCancelCommand(ctx))
	return cmd
}

func newPRWatchListCommand(ctx *commandContext) *cobra.Command {
	var all, asJSON bool
	var sessionFlag string
	cmd := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List PR event watches for this session",
		Args:    usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			sessionID, err := ctx.resolvePRWatchSessionID(sessionFlag)
			if err != nil {
				return err
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/pr/subscriptions"
			if all {
				path += "?all=true"
			}
			var res listPRSubscriptionsResponse
			if err := ctx.getJSON(cmd.Context(), path, &res); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Subscriptions) == 0 {
				_, err = fmt.Fprintln(cmd.OutOrStdout(), "No PR watches.")
				return err
			}
			for _, sub := range res.Subscriptions {
				line := fmt.Sprintf("%s  %s  PR #%d  on %s", sub.ID, sub.Status, sub.PRNumber, strings.Join(sub.Events, ","))
				if sub.Note != "" {
					line += "  note: " + sub.Note
				}
				if sub.FiredSummary != "" {
					line += "  (" + sub.FiredSummary + ")"
				}
				if _, err := fmt.Fprintln(cmd.OutOrStdout(), line); err != nil {
					return err
				}
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "Include fired and canceled watches")
	cmd.Flags().StringVar(&sessionFlag, "session", "", "Session id (defaults to AO_SESSION_ID)")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newPRWatchCancelCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	var sessionFlag string
	cmd := &cobra.Command{
		Use:   "cancel <subscription-id>",
		Short: "Cancel an active PR event watch",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := ctx.resolvePRWatchSessionID(sessionFlag)
			if err != nil {
				return err
			}
			subID := strings.TrimSpace(args[0])
			if subID == "" {
				return usageError{errors.New("subscription id must not be blank")}
			}
			var res cancelPRSubscriptionResponse
			if err := ctx.deleteJSON(
				cmd.Context(),
				"sessions/"+url.PathEscape(sessionID)+"/pr/subscriptions/"+url.PathEscape(subID),
				&res,
			); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "canceled PR watch %s (PR #%d)\n", res.Subscription.ID, res.Subscription.PRNumber)
			return err
		},
	}
	cmd.Flags().StringVar(&sessionFlag, "session", "", "Session id (defaults to AO_SESSION_ID)")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}
