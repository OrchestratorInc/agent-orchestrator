package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
)

type sendOptions struct {
	session         string
	message         string
	steer           bool
	clientMessageID string
	recoverOnly     bool
	wait            bool
	timeout         time.Duration
	// result is set for --json: it is filled in and nothing else is printed.
	result *sendResult
}

// sendResult is what `ao send --json` prints.
type sendResult struct {
	SessionID       string                  `json:"sessionId"`
	URL             string                  `json:"url,omitempty"`
	ClientMessageID string                  `json:"clientMessageId,omitempty"`
	Delivery        *steerOrSendAPIResponse `json:"delivery,omitempty"`
	Wait            *sessionWaitResult      `json:"wait,omitempty"`
	Reply           string                  `json:"reply,omitempty"`
	// Relay is set when the session moved to Orchestrator Cloud and the
	// Orchestrator app relays the message to it there.
	Relay *cloudRelayDTO `json:"relay,omitempty"`
}

// cloudRelayDTO mirrors the daemon's CloudRelayView.
type cloudRelayDTO struct {
	ID             string `json:"id"`
	OrgID          string `json:"orgId"`
	CloudSessionID string `json:"cloudSessionId"`
	QueuedAt       string `json:"queuedAt,omitempty"`
}

// sendAPIRequest mirrors the daemon's SendSessionMessageRequest body for
// POST /api/v1/sessions/{id}/send. The CLI keeps its own copy so it need not
// import httpd.
type sendAPIRequest struct {
	UserAuthored    bool   `json:"userAuthored,omitempty"`
	SenderSessionID string `json:"senderSessionId,omitempty"`
	SenderName      string `json:"senderName,omitempty"`
	Message         string `json:"message"`
	CloudRelay      bool   `json:"cloudRelay,omitempty"`
}

// The steering DTOs mirror the daemon conversation API without coupling the
// thin CLI to the HTTP controller package.
type conversationMessageAPIRequest struct {
	Text            string `json:"text"`
	ClientMessageID string `json:"clientMessageId"`
	SenderSessionID string `json:"senderSessionId,omitempty"`
	SenderName      string `json:"senderName,omitempty"`
	RecoverOnly     bool   `json:"recoverOnly,omitempty"`
}

type steerOrSendAPIResponse struct {
	Outcome        string `json:"outcome"`
	TurnID         string `json:"turnId"`
	ProviderTurnID string `json:"providerTurnId"`
	ActivityID     string `json:"activityId"`
	State          string `json:"state"`
	Duplicate      bool   `json:"duplicate"`
}

func newSendCommand(ctx *commandContext) *cobra.Command {
	var opts sendOptions
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "send",
		Short: "Send a message to a running agent session",
		Long: "Send a message to a running agent session.\n\n" +
			"This messages agents, not shell terminals. To type a command into one of\n" +
			"this session's terminal tabs, use `ao pane run <tab> <command>` or\n" +
			"`ao pane send <tab> <text>`; `ao pane` lists the terminal tab keys.\n\n" +
			"With --wait, block until the session next finishes a turn or asks for an\n" +
			"answer, with the exit codes of `ao session wait`. A state the session was\n" +
			"already in before the message does not count. With --json as well, the\n" +
			"result includes the agent's reply.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if asJSON {
				opts.result = &sendResult{}
			}
			if opts.wait {
				return ctx.sendAndWait(cmd, opts)
			}
			if cmd.Flags().Changed("timeout") {
				return usageError{errors.New("usage: --timeout needs --wait")}
			}
			if err := ctx.sendMessage(cmd.Context(), opts); err != nil || opts.result == nil {
				return err
			}
			if opts.result.URL == "" {
				opts.result.URL = ctx.sessionURL(cmd.Context(), opts.result.SessionID)
			}
			return writeJSON(cmd.OutOrStdout(), opts.result)
		},
	}
	cmd.Flags().StringVar(&opts.session, "session", "", "Session id (required)")
	cmd.Flags().StringVar(&opts.message, "message", "", "Message body (required unless --recover-only)")
	cmd.Flags().BoolVar(&opts.steer, "steer", false, "Steer an active Chat turn, or start the next turn when idle")
	cmd.Flags().StringVar(&opts.clientMessageID, "client-message-id", "", "Stable steering delivery handle")
	cmd.Flags().BoolVar(&opts.recoverOnly, "recover-only", false, "Recover a steering result without contacting the provider")
	cmd.Flags().BoolVar(&opts.wait, "wait", false, "After sending, wait until the session finishes a turn or asks for an answer")
	cmd.Flags().DurationVar(&opts.timeout, "timeout", 10*time.Minute, "With --wait, give up after this long and exit 4")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func (c *commandContext) sendAndWait(cmd *cobra.Command, opts sendOptions) error {
	if opts.recoverOnly {
		return usageError{errors.New("usage: --wait cannot be combined with --recover-only")}
	}
	if err := opts.usage(); err != nil {
		return err
	}
	if opts.timeout <= 0 {
		return usageError{errors.New("usage: --timeout must be above zero")}
	}
	session := strings.TrimSpace(opts.session)
	if session == "" {
		return usageError{errors.New("usage: --session is required")}
	}
	var before sessionResponse
	if err := c.getJSON(cmd.Context(), "sessions/"+url.PathEscape(session), &before); err != nil {
		return err
	}
	if moved := before.Session.MovedTo; moved != nil {
		return c.relayInsteadOfWait(cmd, opts, moved.SessionID)
	}
	if before.Session.Activity.State == "active" && !opts.steer {
		return fmt.Errorf("%[1]s is in the middle of a turn, so --wait would return when that turn ends, before this message is answered; "+
			"run `ao session wait %[1]s` first, or add --steer. The message was not sent", session)
	}
	if err := c.sendMessage(cmd.Context(), opts); err != nil {
		return err
	}
	var wait sessionWaitResult
	waitOpts := sessionWaitOptions{
		timeout: opts.timeout, interval: 2 * time.Second,
		after: map[string]time.Time{session: before.Session.Activity.LastActivityAt},
	}
	if opts.result != nil {
		waitOpts.result = &wait
	}
	err := c.waitForSessions(cmd, []string{session}, waitOpts)
	var outcome exitError
	if err != nil && !errors.As(err, &outcome) {
		err = fmt.Errorf("the message was sent, but waiting for the session failed; do not send it again: %w", err)
	}
	if opts.result == nil {
		return err
	}
	if opts.result.URL == "" {
		opts.result.URL = before.Session.URL
	}
	if wait.SessionID != "" {
		opts.result.Wait = &wait
	}
	if err == nil {
		var history sessionHistoryResponse
		if readErr := c.getJSON(cmd.Context(), "sessions/"+url.PathEscape(session)+"/history?limit=1", &history); readErr != nil {
			err = fmt.Errorf("the message was sent and answered, but reading the reply failed; read it with %s: %w",
				c.onHost(fmt.Sprintf("`ao session history %s --limit 1`", session)), readErr)
		} else if len(history.Turns) > 0 {
			opts.result.Reply = history.Turns[0].AgentResponse
		}
	}
	if writeErr := writeJSON(cmd.OutOrStdout(), opts.result); writeErr != nil {
		return writeErr
	}
	return err
}

func (opts sendOptions) usage() error {
	if opts.recoverOnly && !opts.steer {
		return usageError{errors.New("usage: --recover-only requires --steer")}
	}
	if strings.TrimSpace(opts.clientMessageID) != "" && !opts.steer {
		return usageError{errors.New("usage: --client-message-id requires --steer")}
	}
	if opts.recoverOnly && strings.TrimSpace(opts.clientMessageID) == "" {
		return usageError{errors.New("usage: --recover-only requires --client-message-id")}
	}
	if !opts.recoverOnly && strings.TrimSpace(opts.message) == "" {
		return usageError{errors.New("usage: --message is required")}
	}
	return nil
}

func (c *commandContext) sendMessage(ctx context.Context, opts sendOptions) error {
	if err := opts.usage(); err != nil {
		return err
	}
	session := strings.TrimSpace(opts.session)
	if session == "" {
		return usageError{errors.New("usage: --session is required")}
	}
	if opts.result != nil {
		opts.result.SessionID = session
	}
	message := opts.message
	name, sender := c.sender(ctx)
	prefix := "[from " + sender + "] "
	if sender == "" {
		prefix = "[via " + name + "] "
		if strings.HasPrefix(strings.TrimSpace(opts.message), "/") {
			prefix = ""
		}
	}
	if !opts.recoverOnly {
		message = prefix + message
	}

	// PathEscape: session ids are already "-"/digit safe, but may later come
	// from sanitized issue refs; keep the URL well-formed regardless.
	path := "sessions/" + url.PathEscape(session)
	req := sendAPIRequest{Message: message, SenderSessionID: sender, SenderName: name, UserAuthored: sender == ""}
	if !opts.steer {
		var raw *rawResponse
		var out any
		if opts.result != nil {
			raw = &rawResponse{}
			out = raw
		}
		err := c.retryWhileCode(ctx, []string{"CHAT_INTERFACE_TRANSITION"}, func() error {
			return c.postJSON(ctx, path+"/send", req, out)
		})
		if _, moved := sessionMoved(err); moved {
			return c.relayToCloud(ctx, session, req, opts.result)
		}
		if raw != nil && raw.body != nil {
			var receipt struct {
				URL string `json:"url"`
			}
			_ = json.Unmarshal(raw.body, &receipt)
			opts.result.URL = receipt.URL
			return nil
		}
		return err
	}
	err := c.steerMessage(ctx, path, message, sender, name, strings.TrimSpace(opts.clientMessageID), opts.recoverOnly, opts.result)
	if _, moved := sessionMoved(err); moved && !opts.recoverOnly {
		return c.relayToCloud(ctx, session, req, opts.result)
	}
	return err
}

// sessionMoved reads where a session that moved to Orchestrator Cloud
// continues from the daemon's SESSION_MOVED refusal.
func sessionMoved(err error) (cloudRelayDTO, bool) {
	var refused apiResponseError
	if !errors.As(err, &refused) || refused.ErrorBody.Code != "SESSION_MOVED" {
		return cloudRelayDTO{}, false
	}
	orgID, _ := refused.ErrorBody.Details["orgId"].(string)
	sessionID, _ := refused.ErrorBody.Details["sessionId"].(string)
	return cloudRelayDTO{OrgID: orgID, CloudSessionID: sessionID}, true
}

// relayToCloud sends again to a session that moved to Orchestrator Cloud,
// asking the daemon to queue the message for the Orchestrator app, which is
// signed in to Orchestrator Cloud and posts it to the session there. Without
// the app it says how to reach the session directly.
func (c *commandContext) relayToCloud(ctx context.Context, session string, req sendAPIRequest, into *sendResult) error {
	req.CloudRelay = true
	var res struct {
		Relay *cloudRelayDTO `json:"relay"`
	}
	err := c.postJSON(ctx, "sessions/"+url.PathEscape(session)+"/send", req, &res)
	if moved, ok := sessionMoved(err); ok {
		cloud := moved.CloudSessionID
		if cloud == "" {
			cloud = "<cloud session id>"
		}
		return fmt.Errorf("%w; the message was not sent. Open the Orchestrator app signed in to Orchestrator Cloud and send again, or run `ao send --host cloud --session %s` (needs `ao login` or AO_API_KEY; refused while AO_TOKEN is set)", err, cloud)
	}
	if err != nil {
		return err
	}
	if res.Relay == nil {
		return fmt.Errorf("%s moved to Orchestrator Cloud, and this Orchestrator cannot relay messages to it; update Orchestrator, or run `ao session get %s` to see where it continues", session, session)
	}
	if into != nil {
		into.Relay = res.Relay
		return nil
	}
	_, err = fmt.Fprintf(c.deps.Out, "%s moved to Orchestrator Cloud as session %s. The Orchestrator app relays the message to it there; keep addressing it as %s.\n",
		session, res.Relay.CloudSessionID, session)
	return err
}

// relayInsteadOfWait relays a --wait message to a session that moved to
// Orchestrator Cloud, where the wait cannot follow it.
func (c *commandContext) relayInsteadOfWait(cmd *cobra.Command, opts sendOptions, cloudSessionID string) error {
	if err := c.sendMessage(cmd.Context(), opts); err != nil {
		return err
	}
	err := fmt.Errorf("the message was relayed to session %s in Orchestrator Cloud, but --wait cannot follow a session there; do not send it again", cloudSessionID)
	if opts.result == nil {
		return err
	}
	if writeErr := writeJSON(cmd.OutOrStdout(), opts.result); writeErr != nil {
		return writeErr
	}
	return err
}

func (c *commandContext) sender(ctx context.Context) (name, session string) {
	name = c.fromSession
	if name != "" && c.host == "" {
		return "", name
	}
	if name == "" {
		name = "ao send"
		if match, ok := registry.DetectCaller(os.Getenv); ok {
			name = string(match.Harness)
		}
	}
	if c.host != "" {
		name += " on " + c.machineName(ctx)
	}
	name = strings.Map(func(r rune) rune {
		if r == ']' || r == '#' || r == '\n' {
			return -1
		}
		return r
	}, name)
	if runes := []rune(name); len(runes) > 60 {
		name = string(runes[:60])
	}
	return name, ""
}

func (c *commandContext) machineName(ctx context.Context) string {
	var status remoteHostStatus
	local := &commandContext{deps: c.deps}
	if login, err := readCLILogin(); err == nil && login != nil && local.doJSON(ctx, http.MethodGet, "mobile/status", nil, &status) == nil {
		for _, host := range login.Hosts {
			if host.HostID == status.HostID && host.Label != "" {
				return host.Label
			}
		}
	}
	name, _ := os.Hostname()
	return fitHostLabel(name)
}

func (c *commandContext) steerMessage(
	ctx context.Context,
	sessionPath, message, sender, senderName, clientMessageID string,
	recoverOnly bool,
	into *sendResult,
) error {
	if clientMessageID == "" {
		clientMessageID = uuid.NewString()
	}
	var result steerOrSendAPIResponse
	err := c.postJSON(ctx, sessionPath+"/conversation/steer-or-send", conversationMessageAPIRequest{
		Text: message, ClientMessageID: clientMessageID, SenderSessionID: sender, SenderName: senderName, RecoverOnly: recoverOnly,
	}, &result)
	if err != nil {
		var responseErr apiResponseError
		hasResponseErr := errors.As(err, &responseErr)
		if recoverOnly && hasResponseErr && responseErr.ErrorBody.Code == "CHAT_MESSAGE_NOT_RECEIVED" {
			return fmt.Errorf("%w; nothing was delivered under handle %s, so it is safe to send again with --client-message-id %s",
				err, clientMessageID, clientMessageID)
		}
		if hasResponseErr && responseErr.ErrorBody.Code == "CHAT_STEER_UNCERTAIN" {
			if recoverOnly {
				return fmt.Errorf("%w; delivery handle %s remains unresolved and was not resent", err, clientMessageID)
			}
			return fmt.Errorf("%w; recover this delivery without resending it: %s", err, c.onHost(fmt.Sprintf(
				"`ao send --session %s --steer --recover-only --client-message-id %s`",
				strings.TrimPrefix(sessionPath, "sessions/"), clientMessageID)))
		}
		if errors.Is(err, errDaemonUnavailable) || !hasResponseErr || responseErr.StatusCode >= 500 {
			return fmt.Errorf(
				"%w; outcome is unknown for delivery handle %s; retry safely with --client-message-id %s",
				err, clientMessageID, clientMessageID)
		}
		return err
	}
	if into != nil {
		into.ClientMessageID = clientMessageID
		into.Delivery = &result
		return nil
	}

	if result.Outcome == "steered" {
		if recoverOnly {
			_, _ = fmt.Fprintf(c.deps.Out,
				"Recovered steering receipt for turn %s with delivery handle %s; agent action is not confirmed.\n",
				result.ProviderTurnID, clientMessageID)
			return nil
		}
		_, _ = fmt.Fprintf(c.deps.Out,
			"Steering accepted by provider for active turn %s with delivery handle %s; agent action is not confirmed.\n",
			result.ProviderTurnID, clientMessageID)
		return nil
	}
	if result.Duplicate {
		_, _ = fmt.Fprintln(c.deps.Out, "Message was already accepted; delivery state is unchanged.")
		return nil
	}
	_, _ = fmt.Fprintf(c.deps.Out,
		"No active turn to steer. Message accepted as a normal Chat turn in %s state with delivery handle %s; provider delivery is not confirmed.\n",
		result.State, clientMessageID)
	return nil
}
