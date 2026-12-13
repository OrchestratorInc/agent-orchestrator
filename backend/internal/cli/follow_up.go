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
	DelaySeconds int64  `json:"delaySeconds,omitempty"`
	WorkerID     string `json:"workerId,omitempty"`
	State        string `json:"state,omitempty"`
	Instruction  string `json:"instruction"`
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
}

type followUpListAPIResponse struct {
	FollowUps []followUpAPIResponse `json:"followUps"`
}

func newFollowUpCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "follow-up",
		Short: "Have Orchestrator wake you later or when a worker reports (Orchestrator V2 orchestrators)",
	}
	var inJSON bool
	var inWorker string
	in := &cobra.Command{
		Use:     "in <duration> <instruction>",
		Short:   "Wake after a delay, such as 30m or 2h",
		Example: `  ao follow-up in 45m --worker ao-12 "Check whether CI passed on the PR"`,
		Args:    usageArgs(cobra.MinimumNArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			delay, err := time.ParseDuration(args[0])
			if err != nil || delay < time.Second {
				return usageError{errors.New("usage: duration must look like 30m or 2h")}
			}
			req := followUpAPIRequest{DelaySeconds: int64(delay / time.Second), WorkerID: strings.TrimSpace(inWorker), Instruction: strings.Join(args[1:], " ")}
			return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, inJSON)
		},
	}
	in.Flags().StringVar(&inWorker, "worker", "", "Worker session the follow-up is about")
	ctx.bindJSON(in, &inJSON)

	var watchJSON bool
	var watchState string
	watch := &cobra.Command{
		Use:     "watch <worker> <instruction>",
		Short:   "Wake as soon as a worker reports a state, even a checkpoint",
		Example: `  ao follow-up watch ao-12 --state done "Review the PR and merge if green"`,
		Args:    usageArgs(cobra.MinimumNArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !domain.ValidFollowUpMatch(watchState) {
				return usageError{errors.New("usage: --state must be checkpoint, needs_input, stuck, done or any")}
			}
			req := followUpAPIRequest{WorkerID: strings.TrimSpace(args[0]), State: watchState, Instruction: strings.Join(args[1:], " ")}
			return ctx.followUpCreate(cmd.Context(), cmd.OutOrStdout(), req, watchJSON)
		},
	}
	watch.Flags().StringVar(&watchState, "state", "", "Report state to wait for: checkpoint, needs_input, stuck, done or any")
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
	when := "when " + f.TargetSessionID + " reports " + f.State
	if f.DueAt != nil {
		when = "at " + f.DueAt.Local().Format("2006-01-02 15:04")
		if f.TargetSessionID != "" {
			when += " about " + f.TargetSessionID
		}
	}
	return fmt.Sprintf("%s  %s  %s  %s", f.ID, f.Status, when, f.Instruction)
}
