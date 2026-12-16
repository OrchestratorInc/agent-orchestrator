package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type wakeDoneAPIRequest struct {
	Outcome string `json:"outcome"`
	Reason  string `json:"reason"`
	Message string `json:"message,omitempty"`
	WakeKey string `json:"wakeKey,omitempty"`
}

type wakeDoneAPIResponse struct {
	WakeKey        string `json:"wakeKey"`
	Outcome        string `json:"outcome"`
	DowngradedBy   string `json:"downgradedBy,omitempty"`
	NotificationID string `json:"notificationId,omitempty"`
	DigestItemID   string `json:"digestItemId,omitempty"`
	Held           bool   `json:"held,omitempty"`
	Undelivered    bool   `json:"undelivered,omitempty"`
}

func newWakeCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "wake",
		Short: "End an Orchestrator V2 wake with one outcome (orchestrators)",
	}
	var req wakeDoneAPIRequest
	var asJSON bool
	done := &cobra.Command{
		Use:   "done",
		Short: "Say how this wake ends: silent, digest, tell or act",
		Long: "Every wake ends with exactly one outcome:\n" +
			"  silent  nothing changed for the user\n" +
			"  digest  a line for the user's next \"While you were away\" message (--message required)\n" +
			"  tell    message the user now (--message required); Orchestrator may hold or downgrade it\n" +
			"  act     you already handled it; --message is one line saying what you did",
		Example: `  ao wake done --outcome silent --reason "only checkpoints"
  ao wake done --outcome tell --reason "needs the user's decision" --message "B needs a database choice. I recommend Postgres; reply to confirm."`,
		Args: usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			in := domain.WakeDoneInput{Outcome: domain.WakeOutcome(req.Outcome), Reason: req.Reason, Message: req.Message}
			if err := in.Validate(); err != nil {
				return usageError{errors.New(wakeUsage(in))}
			}
			return ctx.wakeDone(cmd.Context(), cmd.OutOrStdout(), req, asJSON)
		},
	}
	done.Flags().StringVar(&req.Outcome, "outcome", "", "silent, digest, tell or act")
	done.Flags().StringVar(&req.Reason, "reason", "", "A few words on why you chose this outcome")
	done.Flags().StringVar(&req.Message, "message", "", "The text for digest and tell, or what you did for act")
	done.Flags().StringVar(&req.WakeKey, "wake", "", "The wake key to end (default: your oldest wake without an outcome)")
	ctx.bindJSON(done, &asJSON)
	cmd.AddCommand(done)
	return cmd
}

func wakeUsage(in domain.WakeDoneInput) string {
	switch {
	case in.Outcome != domain.WakeOutcomeSilent && in.Outcome != domain.WakeOutcomeDigest && in.Outcome != domain.WakeOutcomeTell && in.Outcome != domain.WakeOutcomeAct:
		return "usage: --outcome must be silent, digest, tell or act"
	case strings.TrimSpace(in.Reason) == "":
		return "usage: --reason is required"
	case in.Outcome == domain.WakeOutcomeAct:
		return "usage: --message is required for act and must be one line"
	default:
		return "usage: --message is required for digest and tell"
	}
}

func (c *commandContext) wakeDone(ctx context.Context, out io.Writer, req wakeDoneAPIRequest, asJSON bool) error {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return usageError{errors.New("usage: AO_SESSION_ID is required; run this from an orchestrator session")}
	}
	var res wakeDoneAPIResponse
	if err := c.postJSON(ctx, "sessions/"+url.PathEscape(sessionID)+"/wake/done", req, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	line := fmt.Sprintf("Wake %s ended: %s", res.WakeKey, res.Outcome)
	switch {
	case res.Held:
		line += " (held until the user stops writing)"
	case res.DowngradedBy == string(domain.WakeDowngradePingCap):
		line += " (shown in the chat without a notification: over the hourly ping limit)"
	case res.DowngradedBy != "" && res.DowngradedBy != string(domain.WakeDowngradeNone):
		line += " (tell downgraded: " + strings.ReplaceAll(res.DowngradedBy, "_", " ") + ")"
	}
	if res.Undelivered {
		line += "; not delivered: the user's digest is off, so they will not see this message"
	}
	_, err := fmt.Fprintln(out, line)
	return err
}
