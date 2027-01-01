package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type followUpAPIRequest struct {
	DelaySeconds   int64  `json:"delaySeconds,omitempty"`
	WorkerID       string `json:"workerId,omitempty"`
	State          string `json:"state,omitempty"`
	Instruction    string `json:"instruction"`
	TimeoutSeconds int64  `json:"timeoutSeconds,omitempty"`
	User           bool   `json:"user,omitempty"`
	Unless         string `json:"unless,omitempty"`
	MaxAttempts    int    `json:"maxAttempts,omitempty"`
	RelatedRef     string `json:"relatedRef,omitempty"`
	PR             string `json:"pr,omitempty"`
	RequestedBy    string `json:"requestedBy,omitempty"`
}

type followUpAPIResponse struct {
	ID              string     `json:"id"`
	Kind            string     `json:"kind"`
	Status          string     `json:"status"`
	TargetSessionID string     `json:"targetSessionId,omitempty"`
	DueAt           *time.Time `json:"dueAt,omitempty"`
	State           string     `json:"state,omitempty"`
	Instruction     string     `json:"instruction"`
	CreatedAt       time.Time  `json:"createdAt"`
	ClosedAt        *time.Time `json:"closedAt,omitempty"`
	FiredReportID   string     `json:"firedReportId,omitempty"`
	TargetKind      string     `json:"targetKind,omitempty"`
	Event           string     `json:"event,omitempty"`
	FireMode        string     `json:"fireMode,omitempty"`
	RelatedRef      string     `json:"relatedRef,omitempty"`
	Outcome         string     `json:"outcome,omitempty"`
	Attempts        int        `json:"attempts,omitempty"`
	MaxAttempts     int        `json:"maxAttempts,omitempty"`
	RequestedBy     string     `json:"requestedBy,omitempty"`
}

type followUpListAPIResponse struct {
	FollowUps []followUpAPIResponse `json:"followUps"`
}

const followUpRequesterHelp = "--requested-by is required and says whose idea this reminder or watch is:\n" +
	"  user          the user asked for it (\"remind me at 5\", \"tell me when CI finishes\"); it shows in their app\n" +
	"  orchestrator  you want it for your own work, such as checking on a worker or nudging for an answer; it stays hidden\n" +
	"Being asked to do the work is not being asked for the reminder. Both wake you the same way"

func bindFollowUpRequester(cmd *cobra.Command, value *string) {
	cmd.Flags().StringVar(value, "requested-by", "", "Required: user if the user asked for this reminder or watch, orchestrator if it is your own check")
}

func checkFollowUpRequester(value string) error {
	if value == "" || !domain.FollowUpRequester(value).Valid() {
		return usageError{errors.New("usage: " + followUpRequesterHelp)}
	}
	return nil
}

func newFollowUpCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "follow-up",
		Short: "Have Orchestrator wake you later or when a worker reports (Orchestrator V2 orchestrators)",
	}
	var inJSON, inUser bool
	var inWorker, inState, inUnless, inAbout, inRequestedBy string
	var inMaxAttempts int
	in := &cobra.Command{
		Use:   "in <duration> <instruction>",
		Short: "Wake after a delay, such as 30m or 2h",
		Long: "With --worker and --state done (or blocked, silent), the timer closes early and wakes you as soon as that worker reports it.\n" +
			"With --user the follow-up is with the user. Add --unless <event> to make it a nudge that fires only if the user has not\n" +
			"replied (user_replied), answered (question_answered) or come back (user_returned) by then; --max-attempts nudges at most that often.\n\n" + followUpRequesterHelp,
		Example: `  ao follow-up in 45m --requested-by orchestrator --worker ao-12 --state done "Review the PR and merge if green"
  ao follow-up in 3h --requested-by user "Remind the user to call the bank"
  ao follow-up in 2h --requested-by orchestrator --user --unless question_answered --about ntf_123 "Nudge the user about B's schema question"`,
		Args: usageArgs(cobra.MinimumNArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := checkFollowUpRequester(inRequestedBy); err != nil {
				return err
			}
			delay, err := time.ParseDuration(args[0])
			if err != nil || delay < time.Second {
				return usageError{errors.New("usage: duration must look like 30m or 2h")}
			}
			if inUser && inWorker != "" {
				return usageError{errors.New("usage: --user and --worker cannot be used together")}
			}
			if !inUser && (inUnless != "" || inMaxAttempts != 0) {
				return usageError{errors.New("usage: --unless and --max-attempts need --user")}
			}
			req := followUpAPIRequest{
				DelaySeconds: int64(delay / time.Second), WorkerID: strings.TrimSpace(inWorker), State: inState, Instruction: strings.Join(args[1:], " "),
				User: inUser, Unless: inUnless, MaxAttempts: inMaxAttempts, RelatedRef: strings.TrimSpace(inAbout),
				RequestedBy: inRequestedBy,
			}
			return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, inJSON)
		},
	}
	in.Flags().StringVar(&inWorker, "worker", "", "Worker session the follow-up is about")
	in.Flags().StringVar(&inState, "state", "", "With --worker: a report state that closes the timer early and wakes you now (done, blocked, silent; needs_input and stuck also match blocked)")
	in.Flags().BoolVar(&inUser, "user", false, "Follow up with the user instead of a worker")
	in.Flags().StringVar(&inUnless, "unless", "", "With --user: fire only if this has not happened by then: user_replied, question_answered or user_returned")
	in.Flags().IntVar(&inMaxAttempts, "max-attempts", 0, "With --unless: nudge at most this many times (default 1), then move it to the digest")
	in.Flags().StringVar(&inAbout, "about", "", "With --user: the notification, question or digest item this follows up on")
	bindFollowUpRequester(in, &inRequestedBy)
	ctx.bindJSON(in, &inJSON)

	var watchJSON, watchUser bool
	var watchState, watchAbout, watchPR, watchRequestedBy string
	var watchTimeout time.Duration
	watch := &cobra.Command{
		Use:   "watch <worker> <instruction or condition>  |  watch --user --state <event> <instruction>  |  watch --pr <owner/repo#N> --state <event> <instruction>",
		Short: "Wake when a worker reports, the user does something, or a pull request changes",
		Long: "With --state done or blocked the text is your instruction, and any such report from the worker fires the watch.\n" +
			"With --state checkpoint or any the text is a condition. The worker is asked to confirm it with ao report --follow-up,\n" +
			"and only that report fires the watch. If it has not fired by --timeout (default 2h), you are woken anyway.\n\n" +
			"With --pr, Orchestrator looks at a GitHub pull request about every 5 minutes, less often when you follow many, and --state is one of:\n" +
			"  addressed         every review comment of the user is replied to, resolved or outdated, or their review is requested again\n" +
			"  review_requested  the user's review is requested\n" +
			"  new_commits       new commits were pushed\n" +
			"  ci_finished       the checks of the latest commit finished\n" +
			"  closed            it was merged or closed; this ends every other watch on it without a wake\n" +
			"  needs_user        a person has to act: it is ready for review, ready to merge, or stuck\n" +
			"Orchestrator already sets needs_user on each PR your workers are fixing. Your own watch on such a PR, for anything but\n" +
			"closed, joins that one instead of adding another.\n\n" + followUpRequesterHelp,
		Example: `  ao follow-up watch ao-12 --requested-by orchestrator --state done "Review the PR and merge if green"
  ao follow-up watch ao-12 --requested-by orchestrator --state checkpoint --timeout 3h "CI passes on your PR"
  ao follow-up watch --requested-by user --user --state user_returned "Give the user the release summary"
  ao follow-up watch --requested-by user --pr acme/web#42 --state ci_finished "Tell the user whether CI passed"`,
		Args: usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := checkFollowUpRequester(watchRequestedBy); err != nil {
				return err
			}
			if pr := strings.TrimSpace(watchPR); pr != "" {
				if !domain.ValidPRWatchEvent(domain.FollowUpEvent(watchState)) || watchUser || watchAbout != "" || watchTimeout != 0 {
					return usageError{errors.New("usage: with --pr, only set --state to addressed, review_requested, new_commits, ci_finished, closed or needs_user")}
				}
				req := followUpAPIRequest{PR: pr, State: watchState, Instruction: strings.Join(args, " "), RequestedBy: watchRequestedBy}
				return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
			}
			if watchUser {
				if !domain.ValidFollowUpEvent(domain.FollowUpEvent(watchState)) || watchTimeout != 0 {
					return usageError{errors.New("usage: with --user, --state must be user_replied, question_answered or user_returned, and there is no --timeout")}
				}
				req := followUpAPIRequest{User: true, State: watchState, Instruction: strings.Join(args, " "), RelatedRef: strings.TrimSpace(watchAbout), RequestedBy: watchRequestedBy}
				return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
			}
			if len(args) < 2 {
				return usageError{errors.New("usage: ao follow-up watch <worker> <instruction or condition>")}
			}
			if !domain.ValidFollowUpMatch(watchState) {
				return usageError{errors.New("usage: --state must be checkpoint, blocked, needs_input, stuck, done, silent or any")}
			}
			if watchTimeout < 0 || (watchTimeout > 0 && watchTimeout < time.Minute) {
				return usageError{errors.New("usage: --timeout must be at least 1m, such as 90m or 3h")}
			}
			req := followUpAPIRequest{
				WorkerID: strings.TrimSpace(args[0]), State: watchState, Instruction: strings.Join(args[1:], " "),
				TimeoutSeconds: int64(watchTimeout / time.Second), RequestedBy: watchRequestedBy,
			}
			return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
		},
	}
	watch.Flags().StringVar(&watchState, "state", "", "Report state to wait for: checkpoint, blocked, needs_input, stuck, done, silent (stopped mid-task without reporting) or any")
	watch.Flags().BoolVar(&watchUser, "user", false, "Watch for the user instead of a worker; --state is then user_replied, question_answered or user_returned")
	watch.Flags().StringVar(&watchPR, "pr", "", "Watch a GitHub pull request, as owner/repo#12 or its link; --state is then addressed, review_requested, new_commits, ci_finished, closed or needs_user")
	watch.Flags().StringVar(&watchAbout, "about", "", "With --user: the notification, question or digest item this follows up on")
	watch.Flags().DurationVar(&watchTimeout, "timeout", 0, "Wake anyway if the watch has not fired by then, such as 90m or 3h (default 2h for checkpoint and any)")
	bindFollowUpRequester(watch, &watchRequestedBy)
	ctx.bindJSON(watch, &watchJSON)

	var listJSON, listAll bool
	list := &cobra.Command{
		Use:   "list",
		Short: "List open follow-ups and who asked for each",
		Long:  "Each line says whether the user asked for it. The user sees all but those marked \"your own\".",
		Args:  usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.followUpList(cmd.Context(), cmd.OutOrStdout(), listAll, listJSON)
		},
	}
	list.Flags().BoolVar(&listAll, "all", false, "Include fired and canceled follow-ups")
	ctx.bindJSON(list, &listJSON)

	var cancelJSON bool
	cancel := &cobra.Command{
		Use:   "cancel <id>",
		Short: "Cancel an open follow-up",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.followUpCancel(cmd.Context(), cmd.OutOrStdout(), strings.TrimSpace(args[0]), cancelJSON)
		},
	}
	ctx.bindJSON(cancel, &cancelJSON)
	cmd.AddCommand(in, watch, list, cancel)
	return cmd
}

func followUpPath() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", usageError{errors.New("usage: AO_SESSION_ID is required; run this from an orchestrator session")}
	}
	return "sessions/" + url.PathEscape(sessionID) + "/follow-ups", nil
}

func (c *commandContext) followUpCreate(ctx context.Context, out io.Writer, req followUpAPIRequest, asJSON bool) error {
	if strings.TrimSpace(req.Instruction) == "" {
		return usageError{errors.New("usage: an instruction is required")}
	}
	path, err := followUpPath()
	if err != nil {
		return err
	}
	var res followUpAPIResponse
	if err := c.postJSON(ctx, path, req, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	if _, err = fmt.Fprintln(out, followUpLine(res)); err != nil {
		return err
	}
	if req.PR != "" && res.Event != "" && res.Event != req.State {
		_, err = fmt.Fprintf(out, "A worker is already on this PR and gets its CI failures, reviews and conflicts, so no %s watch was added. "+
			"You are woken when the PR is ready for review, ready to merge, or stuck.\n", req.State)
	}
	return err
}

func (c *commandContext) followUpList(ctx context.Context, out io.Writer, all, asJSON bool) error {
	path, err := followUpPath()
	if err != nil {
		return err
	}
	if all {
		path += "?all=true"
	}
	var res followUpListAPIResponse
	if err := c.getJSON(ctx, path, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	if len(res.FollowUps) == 0 {
		_, err = fmt.Fprintln(out, "No follow-ups.")
		return err
	}
	for _, f := range res.FollowUps {
		if _, err := fmt.Fprintln(out, followUpLine(f)); err != nil {
			return err
		}
	}
	return nil
}

func (c *commandContext) followUpCancel(ctx context.Context, out io.Writer, id string, asJSON bool) error {
	path, err := followUpPath()
	if err != nil {
		return err
	}
	var res followUpAPIResponse
	if err := c.postJSON(ctx, path+"/"+url.PathEscape(id)+"/cancel", struct{}{}, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	_, err = fmt.Fprintln(out, followUpLine(res))
	return err
}

func followUpLine(f followUpAPIResponse) string {
	asked := "requester not recorded"
	switch domain.FollowUpRequester(f.RequestedBy) {
	case domain.FollowUpRequestedByUser:
		asked = "asked for by the user"
	case domain.FollowUpRequestedByOrchestrator:
		asked = "your own, hidden from the user"
	}
	return followUpText(f) + "  [" + asked + "]"
}

func followUpText(f followUpAPIResponse) string {
	if f.TargetKind == string(domain.FollowUpTargetUser) {
		return fmt.Sprintf("%s  %s  %s  %s", f.ID, f.Status, userFollowUpWhen(f), f.Instruction)
	}
	if f.TargetKind == string(domain.FollowUpTargetPR) {
		when := "is " + f.Event
		if f.Event == string(domain.PRWatchNeedsUser) {
			when = "needs the user"
		}
		line := fmt.Sprintf("%s  %s  when %s %s  %s", f.ID, f.Status, f.RelatedRef, when, f.Instruction)
		if f.Outcome != "" {
			line += "  (" + f.Outcome + ")"
		}
		return line
	}
	when := "when " + f.TargetSessionID + " reports " + f.State
	if f.Kind == string(domain.FollowUpEventWatch) && (f.State == string(domain.ReportCheckpoint) || f.State == domain.FollowUpMatchAny) {
		when = "when " + f.TargetSessionID + " confirms"
	}
	switch {
	case f.Kind == string(domain.FollowUpEventWatch) && f.DueAt != nil:
		when += ", times out " + f.DueAt.Local().Format("2006-01-02 15:04")
	case f.DueAt != nil:
		when = "at " + f.DueAt.Local().Format("2006-01-02 15:04")
		if f.TargetSessionID != "" {
			when += " about " + f.TargetSessionID
			if f.State != "" {
				when += ", early if it reports " + f.State
			}
		}
	}
	return fmt.Sprintf("%s  %s  %s  %s", f.ID, f.Status, when, f.Instruction)
}

func userFollowUpWhen(f followUpAPIResponse) string {
	when := "with you"
	switch {
	case f.FireMode == string(domain.FollowUpUnlessEventBy) && f.DueAt != nil:
		when += fmt.Sprintf(" at %s unless %s (nudge %d of %d)", f.DueAt.Local().Format("2006-01-02 15:04"), f.Event, min(f.Attempts+1, f.MaxAttempts), f.MaxAttempts)
	case f.FireMode == string(domain.FollowUpOnEvent):
		when += " on " + f.Event
	case f.DueAt != nil:
		when += " at " + f.DueAt.Local().Format("2006-01-02 15:04")
	}
	if f.RelatedRef != "" {
		when += " about " + f.RelatedRef
	}
	return when
}
