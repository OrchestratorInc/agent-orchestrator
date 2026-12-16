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

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	External       string `json:"external,omitempty"`
	Subject        string `json:"subject,omitempty"`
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
	Attempts        int        `json:"attempts,omitempty"`
	MaxAttempts     int        `json:"maxAttempts,omitempty"`
	MatchSource     string     `json:"matchSource,omitempty"`
	Kinds           string     `json:"kinds,omitempty"`
	Subject         string     `json:"subject,omitempty"`
	FiredEventID    string     `json:"firedEventId,omitempty"`
	ClosedReason    string     `json:"closedReason,omitempty"`
}

type followUpListAPIResponse struct {
	FollowUps []followUpAPIResponse `json:"followUps"`
}

func newFollowUpCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "follow-up",
		Short: "Have Orchestrator wake you later or when a worker reports (Orchestrator V2 orchestrators)",
	}
	var inJSON, inUser bool
	var inWorker, inState, inUnless, inAbout string
	var inMaxAttempts int
	in := &cobra.Command{
		Use:   "in <duration> <instruction>",
		Short: "Wake after a delay, such as 30m or 2h",
		Long: "With --worker and --state done (or needs_input, stuck, silent), the timer closes early and wakes you as soon as that worker reports it.\n" +
			"With --user the follow-up is with the user. Add --unless <event> to make it a nudge that fires only if the user has not\n" +
			"replied (user_replied), answered (question_answered) or come back (user_returned) by then; --max-attempts nudges at most that often.",
		Example: `  ao follow-up in 45m --worker ao-12 --state done "Review the PR and merge if green"
  ao follow-up in 2h --user --unless question_answered --about ntf_123 "Nudge the user about B's schema question"`,
		Args: usageArgs(cobra.MinimumNArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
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
			}
			return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, inJSON)
		},
	}
	in.Flags().StringVar(&inWorker, "worker", "", "Worker session the follow-up is about")
	in.Flags().StringVar(&inState, "state", "", "With --worker: a report state that closes the timer early and wakes you now (done, needs_input, stuck, silent)")
	in.Flags().BoolVar(&inUser, "user", false, "Follow up with the user instead of a worker")
	in.Flags().StringVar(&inUnless, "unless", "", "With --user: fire only if this has not happened by then: user_replied, question_answered or user_returned")
	in.Flags().IntVar(&inMaxAttempts, "max-attempts", 0, "With --unless: nudge at most this many times (default 1), then move it to the digest")
	in.Flags().StringVar(&inAbout, "about", "", "With --user: the notification, question or digest item this follows up on")
	ctx.bindJSON(in, &inJSON)

	var watchJSON, watchUser bool
	var watchState, watchAbout, watchExternal, watchSubject string
	var watchTimeout time.Duration
	watch := &cobra.Command{
		Use:   "watch <worker> <instruction or condition>  |  watch --user --state <event> <instruction>  |  watch --external <kinds> --subject <item> <instruction>",
		Short: "Wake when a worker reports done, needs input or stuck, confirms a condition, or an outside item changes",
		Long: "With --state done, needs_input or stuck the text is your instruction, and any such report from the worker fires the watch.\n" +
			"With --state checkpoint or any the text is a condition. The worker is asked to confirm it with ao report --follow-up,\n" +
			"and only that report fires the watch. If it has not fired by --timeout (default 2h), you are woken anyway.\n" +
			"With --external and --subject there is no worker: the watch fires on the first event of those kinds about that item (ao subscribe connectors lists the kinds).",
		Example: `  ao follow-up watch ao-12 --state done "Review the PR and merge if green"
  ao follow-up watch ao-12 --state checkpoint --timeout 3h "CI passes on your PR"
  ao follow-up watch --user --state user_returned "Give the user the release summary"
  ao follow-up watch --external commits_pushed,thread_resolved --subject github:acme/api#412 "Check whether the feedback was addressed"`,
		Args: usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if watchExternal != "" || watchSubject != "" {
				req, err := externalWatchRequest(watchExternal, watchSubject, watchState, watchUser, watchTimeout, args)
				if err != nil {
					return err
				}
				return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
			}
			if watchUser {
				if !domain.ValidFollowUpEvent(domain.FollowUpEvent(watchState)) || watchTimeout != 0 {
					return usageError{errors.New("usage: with --user, --state must be user_replied, question_answered or user_returned, and there is no --timeout")}
				}
				req := followUpAPIRequest{User: true, State: watchState, Instruction: strings.Join(args, " "), RelatedRef: strings.TrimSpace(watchAbout)}
				return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
			}
			if len(args) < 2 {
				return usageError{errors.New("usage: ao follow-up watch <worker> <instruction or condition>")}
			}
			if !domain.ValidFollowUpMatch(watchState) {
				return usageError{errors.New("usage: --state must be checkpoint, needs_input, stuck, done, silent or any")}
			}
			if watchTimeout < 0 || (watchTimeout > 0 && watchTimeout < time.Minute) {
				return usageError{errors.New("usage: --timeout must be at least 1m, such as 90m or 3h")}
			}
			req := followUpAPIRequest{
				WorkerID: strings.TrimSpace(args[0]), State: watchState, Instruction: strings.Join(args[1:], " "),
				TimeoutSeconds: int64(watchTimeout / time.Second),
			}
			return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
		},
	}
	watch.Flags().StringVar(&watchState, "state", "", "Report state to wait for: checkpoint, needs_input, stuck, done, silent (stopped mid-task without reporting) or any")
	watch.Flags().BoolVar(&watchUser, "user", false, "Watch for the user instead of a worker; --state is then user_replied, question_answered or user_returned")
	watch.Flags().StringVar(&watchAbout, "about", "", "With --user: the notification, question or digest item this follows up on")
	watch.Flags().StringVar(&watchExternal, "external", "", "Watch an outside item instead of a worker: event kinds to wait for, comma-separated, or any")
	watch.Flags().StringVar(&watchSubject, "subject", "", "With --external: the item, <connector>:<ref>, such as github:owner/repo#412")
	watch.Flags().DurationVar(&watchTimeout, "timeout", 0, "Wake anyway if the watch has not fired by then, such as 90m or 3h (default 2h for checkpoint and any)")
	ctx.bindJSON(watch, &watchJSON)

	var listJSON, listAll bool
	list := &cobra.Command{
		Use:   "list",
		Short: "List open follow-ups",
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

func externalWatchRequest(kinds, subject, state string, user bool, timeout time.Duration, args []string) (followUpAPIRequest, error) {
	kinds, subject = strings.TrimSpace(kinds), strings.TrimSpace(subject)
	if kinds == "" || subject == "" {
		return followUpAPIRequest{}, usageError{errors.New("usage: ao follow-up watch --external <kind,...|any> --subject <connector:ref> <instruction>")}
	}
	if state != "" || user {
		return followUpAPIRequest{}, usageError{errors.New("usage: --external cannot be used with --state or --user")}
	}
	if connector, ref, ok := strings.Cut(subject, ":"); !ok || connector == "" || ref == "" {
		return followUpAPIRequest{}, usageError{fmt.Errorf("usage: --subject must be <connector>:<ref>, such as github:owner/repo#123, not %s", subject)}
	}
	if timeout < 0 || (timeout > 0 && timeout < time.Minute) {
		return followUpAPIRequest{}, usageError{errors.New("usage: --timeout must be at least 1m, such as 90m or 3h")}
	}
	return followUpAPIRequest{External: kinds, Subject: subject, Instruction: strings.Join(args, " "), TimeoutSeconds: int64(timeout / time.Second)}, nil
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
	_, err = fmt.Fprintln(out, followUpLine(res))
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
	if f.TargetKind == string(domain.FollowUpTargetUser) {
		return fmt.Sprintf("%s  %s  %s  %s", f.ID, f.Status, userFollowUpWhen(f), f.Instruction)
	}
	if f.MatchSource == string(domain.FollowUpMatchExternal) {
		return fmt.Sprintf("%s  %s  %s  %s", f.ID, followUpStatus(f), externalFollowUpWhen(f), f.Instruction)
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
	return fmt.Sprintf("%s  %s  %s  %s", f.ID, followUpStatus(f), when, f.Instruction)
}

func followUpStatus(f followUpAPIResponse) string {
	if f.ClosedReason != "" {
		return f.Status + " (" + f.ClosedReason + ")"
	}
	return f.Status
}

func externalFollowUpWhen(f followUpAPIResponse) string {
	when := "when " + f.Subject + " has " + f.Kinds
	if f.Kinds == domain.ExternalMatchAny {
		when = "when " + f.Subject + " changes"
	}
	if f.DueAt != nil {
		when += ", times out " + f.DueAt.Local().Format("2006-01-02 15:04")
	}
	return when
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
