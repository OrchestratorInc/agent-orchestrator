package cli

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type slackSendRequest struct {
	To   string `json:"to"`
	Text string `json:"text"`
}

type slackSendResponse struct {
	To string `json:"to"`
}

func newSlackCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "slack",
		Short: "Send a message in Slack when the user asks for it (Orchestrator V2 orchestrators)",
	}
	var to string
	var asJSON bool
	send := &cobra.Command{
		Use:   "send --to <#channel|me> <text>",
		Short: "Send a message as this orchestrator's Slack bot",
		Long: "Only when the user asked for this message to go to Slack. A message they wrote in Slack is answered there by your reply, without this command.\n" +
			"--to is a channel the bot is in, by name or ID, or me for the user's own direct messages. The chat shows them what was sent and where.",
		Example: `  ao slack send --to "#dev" "The release is out."
  ao slack send --to me "Your daily report: ..."`,
		Args: usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			req := slackSendRequest{To: strings.TrimSpace(to), Text: strings.Join(args, " ")}
			if req.To == "" {
				return usageError{errors.New("usage: --to is required: a channel such as \"#dev\", or me")}
			}
			if strings.TrimSpace(req.Text) == "" {
				return usageError{errors.New("usage: a message is required")}
			}
			id := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
			if id == "" {
				return usageError{errors.New("slack messages can only be sent from inside an orchestrator session")}
			}
			var sent slackSendResponse
			if err := ctx.postJSON(cmd.Context(), "sessions/"+url.PathEscape(id)+"/slack-messages", req, &sent); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), sent)
			}
			_, err := fmt.Fprintln(cmd.OutOrStdout(), domain.SlackSent{To: sent.To}.Summary())
			return err
		},
	}
	send.Flags().StringVar(&to, "to", "", "Required: a channel the bot is in, such as \"#dev\", or me for the user's direct messages")
	ctx.bindJSON(send, &asJSON)
	cmd.AddCommand(send)
	return cmd
}
