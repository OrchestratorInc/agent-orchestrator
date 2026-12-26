package cli

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type reportOptions struct {
	note                                string
	noteSet                             bool
	artifacts, prsCreated, prsReviewed  []string
	checkpoint, needsInput, stuck, done bool
	waiting, blocked                    bool
	waitingFor                          string
	followUp                            string
	json                                bool
}

type reportAPIOutput struct {
	Kind      string `json:"kind"`
	Reference string `json:"reference"`
}

type reportAPIRequest struct {
	SessionID  string            `json:"sessionId"`
	State      string            `json:"state,omitempty"`
	Note       string            `json:"note,omitempty"`
	Message    string            `json:"message,omitempty"`
	Outputs    []reportAPIOutput `json:"outputs,omitempty"`
	FollowUpID string            `json:"followUpId,omitempty"`
	WaitingFor string            `json:"waitingFor,omitempty"`
}

type reportAPIResponse struct {
	ID string `json:"id"`
}

func newReportCommand(ctx *commandContext) *cobra.Command {
	var o reportOptions
	cmd := &cobra.Command{Use: "report <free-form text>", Short: "Report worker progress to the orchestrator", Args: cobra.ArbitraryArgs, RunE: func(cmd *cobra.Command, args []string) error {
		o.noteSet = cmd.Flags().Changed("note")
		return ctx.report(cmd.Context(), args, o)
	}}
	f := cmd.Flags()
	f.StringVar(&o.note, "note", "", "Structured state note (maximum 1000 characters; a routine worker's done note up to 4000)")
	f.StringArrayVar(&o.artifacts, "artifact", nil, "Attach an opaque artifact reference (repeatable)")
	f.StringArrayVar(&o.prsCreated, "pr-created", nil, "Attach a created GitHub PR or GitLab MR (repeatable)")
	f.StringArrayVar(&o.prsReviewed, "pr-reviewed", nil, "Attach a reviewed GitHub PR or GitLab MR (repeatable)")
	f.BoolVar(&o.checkpoint, "checkpoint", false, "Report a checkpoint (Orchestrator V1 only)")
	f.BoolVar(&o.needsInput, "needs-input", false, "Report that input is needed (V2 records it as --blocked)")
	f.BoolVar(&o.stuck, "stuck", false, "Report that work is stuck (V2 records it as --blocked)")
	f.BoolVar(&o.blocked, "blocked", false, "Report that you have a question or cannot proceed; wakes the orchestrator")
	f.BoolVar(&o.done, "done", false, "Report that work is done; wakes the orchestrator")
	f.BoolVar(&o.waiting, "waiting", false, "Report that you are waiting on something, such as CI, so your quiet spell is expected; does not wake the orchestrator")
	f.StringVar(&o.waitingFor, "for", "", "With --waiting (Orchestrator V2): how long the wait should take, such as 30m; you are flagged if still quiet after it")
	f.StringVar(&o.followUp, "follow-up", "", "Close the follow-up the orchestrator set about you, by its id, or confirm its condition")
	ctx.bindJSON(cmd, &o.json)
	cmd.AddCommand(newReportLogCommand(ctx))
	return cmd
}

type reportDeliveryEventItem struct {
	ID         int64     `json:"id"`
	ReportID   string    `json:"reportId"`
	SessionID  string    `json:"sessionId"`
	ProjectID  string    `json:"projectId"`
	FromState  string    `json:"fromState,omitempty"`
	ToState    string    `json:"toState"`
	Cause      string    `json:"cause"`
	Reason     string    `json:"reason,omitempty"`
	OccurredAt time.Time `json:"occurredAt"`
}

func newReportLogCommand(ctx *commandContext) *cobra.Command {
	var reportID, sessionID, projectID string
	var limit int
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "log",
		Short: "Show report delivery log transitions",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if limit < 0 || limit > 500 {
				return usageError{errors.New("usage: --limit must be between 1 and 500")}
			}
			q := url.Values{}
			if strings.TrimSpace(reportID) != "" {
				q.Set("reportId", strings.TrimSpace(reportID))
			}
			if strings.TrimSpace(sessionID) != "" {
				q.Set("sessionId", strings.TrimSpace(sessionID))
			}
			if strings.TrimSpace(projectID) != "" {
				q.Set("projectId", strings.TrimSpace(projectID))
			}
			if limit > 0 {
				q.Set("limit", strconv.Itoa(limit))
			}
			path := "reports/deliveries/events"
			if encoded := q.Encode(); encoded != "" {
				path += "?" + encoded
			}
			var out struct {
				Events []reportDeliveryEventItem `json:"events"`
			}
			if err := ctx.getJSON(cmd.Context(), path, &out); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), out)
			}
			if len(out.Events) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "No report delivery events found.")
				return err
			}
			for _, ev := range out.Events {
				transition := ev.ToState
				if ev.FromState != "" {
					transition = ev.FromState + " -> " + ev.ToState
				}
				line := fmt.Sprintf("%s  %s  %s  %s (%s)", ev.OccurredAt.UTC().Format(time.RFC3339), ev.ReportID, ev.SessionID, transition, ev.Cause)
				if ev.Reason != "" {
					line += ": " + ev.Reason
				}
				if _, err := fmt.Fprintln(cmd.OutOrStdout(), line); err != nil {
					return err
				}
			}
			return nil
		},
	}
	f := cmd.Flags()
	f.StringVar(&reportID, "report", "", "Filter events to a specific report ID")
	f.StringVar(&sessionID, "session", "", "Filter events to a worker session ID")
	f.StringVar(&projectID, "project", "", "Filter events to a project ID")
	f.IntVar(&limit, "limit", 0, "Maximum number of recent events to show (default 100, max 500)")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func (c *commandContext) report(ctx context.Context, args []string, o reportOptions) error {
	states := []struct {
		on    bool
		state domain.ReportState
	}{{o.checkpoint, domain.ReportCheckpoint}, {o.needsInput, domain.ReportNeedsInput}, {o.stuck, domain.ReportStuck}, {o.done, domain.ReportDone}, {o.waiting, domain.ReportWaiting}, {o.blocked, domain.ReportBlocked}}
	selected := domain.ReportState("")
	count := 0
	for _, candidate := range states {
		if candidate.on {
			selected = candidate.state
			count++
		}
	}
	if count > 1 {
		return usageError{errors.New("usage: state flags are mutually exclusive")}
	}

	outputs := make([]domain.ReportOutput, 0, len(o.artifacts)+len(o.prsCreated)+len(o.prsReviewed))
	for _, reference := range o.artifacts {
		outputs = append(outputs, domain.ReportOutput{Kind: domain.ReportOutputArtifact, Reference: reference})
	}
	for _, reference := range o.prsCreated {
		outputs = append(outputs, domain.ReportOutput{Kind: domain.ReportOutputPRCreated, Reference: reference})
	}
	for _, reference := range o.prsReviewed {
		outputs = append(outputs, domain.ReportOutput{Kind: domain.ReportOutputPRReviewed, Reference: reference})
	}

	if len(args) == 1 && legacyReportStatus(args[0]) {
		return usageError{errors.New("usage: positional report status is unsupported; use a state flag and --note")}
	}
	message := strings.Join(args, " ")
	if len(args) > 0 && (selected != "" || o.noteSet || len(outputs) > 0) {
		return usageError{errors.New("usage: free-form text cannot be combined with --note, a state flag, or output options")}
	}
	if selected != "" && strings.TrimSpace(o.note) == "" {
		return usageError{errors.New("usage: --note is required for structured state reports")}
	}
	if strings.TrimSpace(o.followUp) != "" && selected == "" {
		return usageError{errors.New("usage: --follow-up requires a state flag and --note, such as --done --note \"CI passed\"")}
	}
	if strings.TrimSpace(o.waitingFor) != "" {
		if selected != domain.ReportWaiting {
			return usageError{errors.New("usage: --for goes only with --waiting")}
		}
		d, err := time.ParseDuration(strings.TrimSpace(o.waitingFor))
		if err != nil || d < domain.MinReportWaitingFor || d > domain.MaxReportWaitingFor {
			return usageError{errors.New("usage: --for takes a duration from 1m to 24h, such as 30m or 2h")}
		}
	}
	if selected == "" && o.noteSet {
		return usageError{errors.New("usage: --note requires a structured state flag")}
	}
	if strings.TrimSpace(message) == "" && selected == "" && len(outputs) == 0 {
		return usageError{errors.New("usage: free-form text, a state flag, or at least one output option is required")}
	}
	// A routine worker's done note carries its whole result; the daemon holds every other note to the usual limit.
	maxNote := domain.MaxReportTextCharacters
	if selected == domain.ReportDone {
		maxNote = domain.MaxReportNoteCharacters
	}
	if utf8.RuneCountInString(message) > domain.MaxReportTextCharacters || utf8.RuneCountInString(o.note) > maxNote {
		return usageError{errors.New("usage: report text must be at most 1000 characters (a routine's done note up to 4000)")}
	}
	for _, output := range outputs {
		if strings.TrimSpace(output.Reference) == "" {
			return usageError{errors.New("usage: output references must be non-empty")}
		}
		if output.Kind == domain.ReportOutputPRCreated || output.Kind == domain.ReportOutputPRReviewed {
			if _, err := domain.ParseChangeRequestURL(output.Reference); err != nil {
				return usageError{errors.New("usage: --pr-created and --pr-reviewed require complete GitHub PR or GitLab MR URLs")}
			}
		}
	}

	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return usageError{errors.New("usage: AO_SESSION_ID is required")}
	}
	apiOutputs := make([]reportAPIOutput, len(outputs))
	for i, output := range outputs {
		apiOutputs[i] = reportAPIOutput{Kind: string(output.Kind), Reference: output.Reference}
	}
	var response reportAPIResponse
	if err := c.postJSON(ctx, "reports", reportAPIRequest{SessionID: sessionID, State: string(selected), Note: o.note, Message: message, Outputs: apiOutputs, FollowUpID: strings.TrimSpace(o.followUp), WaitingFor: strings.TrimSpace(o.waitingFor)}, &response); err != nil || !o.json {
		return err
	}
	return writeJSON(c.deps.Out, response)
}

func legacyReportStatus(value string) bool {
	switch strings.ToLower(strings.ReplaceAll(value, "-", "_")) {
	case "working", "checkpoint", "needs_input", "stuck", "blocked", "waiting", "done", "pr_created", "pr_reviewed", "artifact":
		return true
	default:
		return false
	}
}
