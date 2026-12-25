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
	place           string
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
	Place           string                  `json:"place,omitempty"`
	PlaceName       string                  `json:"placeName,omitempty"`
	State           string                  `json:"state,omitempty"`
	ClientMessageID string                  `json:"clientMessageId,omitempty"`
	Delivery        *steerOrSendAPIResponse `json:"delivery,omitempty"`
	// DeliveryState is the daemon's delivery state for a plain send:
	// seen_active, dispatched, queued or accepted. Empty from an older daemon.
	DeliveryState string             `json:"deliveryState,omitempty"`
	Wait          *sessionWaitResult `json:"wait,omitempty"`
	Reply         string             `json:"reply,omitempty"`
}

// sendAPIResponse mirrors the daemon's SendSessionMessageResponse; only the
// session link, the delivery state and, for a session in another place, the
// place are read.
type sendAPIResponse struct {
	URL       string `json:"url"`
	Delivery  string `json:"delivery"`
	Place     string `json:"place"`
	PlaceName string `json:"placeName"`
	State     string `json:"state"`
}

// sendAPIRequest mirrors the daemon's SendSessionMessageRequest body for
// POST /api/v1/sessions/{id}/send. The CLI keeps its own copy so it need not
// import httpd.
type sendAPIRequest struct {
	UserAuthored    bool   `json:"userAuthored,omitempty"`
	SenderSessionID string `json:"senderSessionId,omitempty"`
	SenderName      string `json:"senderName,omitempty"`
	Message         string `json:"message"`
	Place           string `json:"place,omitempty"`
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
		Use:   "send [session] [message]",
		Short: "Send a message to a running agent session",
		Long: "Send a message to a running agent session.\n\n" +
			"Name the session and message as arguments (`ao send <session> \"<message>\"`)\n" +
			"or with --session and --message. Quote the message as one argument: in an\n" +
			"unquoted message, words that look like flags, such as --wait, are read as\n" +
			"flags, and more than two arguments is refused. Put -- before a message that\n" +
			"starts with a dash: ao send <session> -- \"--steer is broken\".\n\n" +
			"A plain send prints what the daemon knew when it answered: the agent was\n" +
			"seen taking the message up, a Chat turn was started with it, it was queued,\n" +
			"or it was only accepted. None of these means the agent acted on it.\n\n" +
			"This messages agents, not shell terminals. To type a command into one of\n" +
			"this session's terminal tabs, use `ao pane run <tab> <command>` or\n" +
			"`ao pane send <tab> <text>`; `ao pane` lists the terminal tab keys.\n\n" +
			"With --wait, block until the session next finishes a turn or asks for an\n" +
			"answer, with the exit codes of `ao session wait`. A state the session was\n" +
			"already in before the message does not count. With --json as well, the\n" +
			"result includes the agent's reply.\n\n" +
			"A session that a linked project runs in Cloud or on another of your\n" +
			"computers gets the message too, unless a session here has the same id.\n" +
			"--place names the place. A computer that is asleep gets the message when it\n" +
			"wakes, for up to 24 hours, if that session's agent is running then. --steer\n" +
			"and --wait reach only sessions here.",
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := opts.applyArgs(cmd, args); err != nil {
				return err
			}
			if asJSON {
				opts.result = &sendResult{}
			}
			if opts.wait {
				return ctx.sendAndWait(cmd, opts)
			}
			if cmd.Flags().Changed("timeout") {
				return usageError{errors.New("usage: --timeout needs --wait")}
			}
			receipt, err := ctx.sendMessage(cmd.Context(), opts)
			if err != nil {
				return err
			}
			if opts.result != nil {
				if opts.result.URL == "" {
					opts.result.URL = ctx.sessionURL(cmd.Context(), opts.result.SessionID)
				}
				return writeJSON(cmd.OutOrStdout(), opts.result)
			}
			ctx.printSendDelivery(opts, receipt)
			return nil
		},
	}
	cmd.Flags().StringVar(&opts.session, "session", "", "Session id (required unless given as the first argument)")
	cmd.Flags().StringVar(&opts.place, "place", "", "Where the session runs: here, cloud, or a computer of a linked project by name or id (default: here, else wherever it runs)")
	cmd.Flags().StringVar(&opts.message, "message", "", "Message body (required unless given as an argument, or with --recover-only)")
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
		return c.onlyHere(cmd.Context(), session, err)
	}
	if before.Session.Activity.State == "active" && !opts.steer {
		return fmt.Errorf("%[1]s is in the middle of a turn, so --wait would return when that turn ends, before this message is answered; "+
			"run `ao session wait %[1]s` first, or add --steer. The message was not sent", session)
	}
	receipt, err := c.sendMessage(cmd.Context(), opts)
	if err != nil {
		return err
	}
	c.printSendDelivery(opts, receipt)
	var wait sessionWaitResult
	waitOpts := sessionWaitOptions{
		timeout: opts.timeout, interval: 2 * time.Second,
		after: map[string]time.Time{session: before.Session.Activity.LastActivityAt},
	}
	if opts.result != nil {
		waitOpts.result = &wait
	}
	err = c.waitForSessions(cmd, []string{session}, waitOpts)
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

// applyArgs fills the session and message from `ao send <session> [message]`.
// The message must be one argument: flags stay interspersed so a trailing
// --wait or --steer works, which means an unquoted `--steer` inside the
// message would be taken as a flag and dropped from the text. More than two
// arguments is that mistake, so it is refused instead of joined. With
// --session, the one argument is the message. A positional value and its flag
// together are refused rather than one silently winning.
func (opts *sendOptions) applyArgs(cmd *cobra.Command, args []string) error {
	if len(args) == 0 {
		return nil
	}
	message := args[len(args)-1]
	if cmd.Flags().Changed("session") {
		// `ao send --session <id> "<message>"`: the one argument is the message.
		if len(args) > 1 {
			return usageError{fmt.Errorf("usage: with --session, ao send takes one message, got %d arguments; "+
				"give the session either as an argument or with --session, and quote the message: "+
				"ao send --session %s \"<message>\"", len(args), opts.session)}
		}
	} else {
		if len(args) > 2 {
			return usageError{fmt.Errorf("usage: ao send takes the session and one message, got %d arguments; "+
				"quote the message: ao send %s \"<message>\"", len(args), args[0])}
		}
		opts.session = args[0]
		if len(args) == 1 {
			return nil
		}
	}
	if cmd.Flags().Changed("message") {
		return usageError{errors.New("usage: give the message either as an argument or with --message, not both")}
	}
	opts.message = message
	return nil
}

// printSendDelivery reports a plain send's success with only the fact the
// daemon reported. No state claims the agent acted on the message, and an
// older daemon that reports none is treated as accepted. Steering prints its
// own receipt, and --json prints only the JSON result. A message to a session
// in another place says where it went, or that it waits for that computer.
func (c *commandContext) printSendDelivery(opts sendOptions, receipt sendAPIResponse) {
	if opts.steer || opts.result != nil {
		return
	}
	session := strings.TrimSpace(opts.session)
	if receipt.Place != "" {
		sent := "Sent to " + session + " " + onPlace(receipt.PlaceName) + "."
		if receipt.State == "waiting" {
			sent = "Message to " + session + " waits for " + receipt.PlaceName + ", for up to 24 hours. It arrives once, unless that session ends or someone stops its agent first."
		}
		_, _ = fmt.Fprintln(c.deps.Out, sent)
		return
	}
	var line string
	switch receipt.Delivery {
	case "seen_active":
		line = "Orchestrator delivered the message to %s, and the agent was seen taking it up."
	case "dispatched":
		line = "Orchestrator started a new turn in %s with the message; the agent has not been seen taking it up yet."
	case "queued":
		line = "Orchestrator queued the message for %s; delivery to the agent is not confirmed."
	default:
		line = "Orchestrator accepted the message for %s; delivery to the agent is not confirmed."
	}
	_, _ = fmt.Fprintf(c.deps.Out, line+"\n", session)
}

func (opts sendOptions) usage() error {
	if place := strings.TrimSpace(opts.place); (opts.steer || opts.wait) && place != "" && !strings.EqualFold(place, "here") {
		return usageError{errors.New("usage: --steer and --wait reach only sessions on this computer; send a plain message to another place")}
	}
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

// sendMessage sends the message and, for a plain send, returns the daemon's
// receipt: the delivery state (empty from a daemon that does not report one)
// or, for a session in another place, the place. Steering reports its own
// receipt and returns an empty one.
func (c *commandContext) sendMessage(ctx context.Context, opts sendOptions) (sendAPIResponse, error) {
	if err := opts.usage(); err != nil {
		return sendAPIResponse{}, err
	}
	session := strings.TrimSpace(opts.session)
	if session == "" {
		return sendAPIResponse{}, usageError{errors.New("usage: --session is required")}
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
	if !opts.steer {
		req := sendAPIRequest{Message: message, SenderSessionID: sender, SenderName: name, UserAuthored: sender == "", Place: strings.TrimSpace(opts.place)}
		if req.Place == "" && opts.wait && c.host == "" {
			req.Place = "here"
		}
		// Read the receipt leniently: an older daemon or a 204 may carry less.
		raw := &rawResponse{}
		err := c.retryWhileCode(ctx, []string{"CHAT_INTERFACE_TRANSITION"}, func() error {
			return c.postJSON(ctx, path+"/send", req, raw)
		})
		if err != nil && !raw.succeeded {
			return sendAPIResponse{}, err
		}
		var receipt sendAPIResponse
		_ = json.Unmarshal(raw.body, &receipt)
		if err != nil {
			// The daemon took the message; failing here would invite a second send.
			receipt.Delivery = "accepted"
		}
		switch receipt.Delivery {
		case "", "seen_active", "dispatched", "queued", "accepted":
			// Empty is an older daemon that reports no state, or a session in another place.
		default:
			// A state this CLI does not know only says the daemon accepted it.
			receipt.Delivery = "accepted"
		}
		if opts.result != nil {
			opts.result.URL, opts.result.DeliveryState = receipt.URL, receipt.Delivery
			opts.result.Place, opts.result.PlaceName, opts.result.State = receipt.Place, receipt.PlaceName, receipt.State
		}
		return receipt, nil
	}
	return sendAPIResponse{}, c.onlyHere(ctx, session, c.steerMessage(ctx, path, message, sender, name, strings.TrimSpace(opts.clientMessageID), opts.recoverOnly, opts.result))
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
