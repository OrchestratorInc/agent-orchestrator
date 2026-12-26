package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
)

type sessionWaitResult struct {
	SessionID     string `json:"sessionId"`
	URL           string `json:"url,omitempty"`
	State         string `json:"state"`
	Status        string `json:"status,omitempty"`
	WaitedSeconds int    `json:"waitedSeconds"`
	TimedOut      bool   `json:"timedOut,omitempty"`
}

type sessionWaitOptions struct {
	timeout, interval time.Duration
	json              bool
	after             map[string]time.Time
	// result, when set, receives the outcome and nothing is printed.
	result *sessionWaitResult
	turn   string
	reply  *string
}

const (
	startupGrace       = 2 * time.Minute
	restartGrace       = 2 * time.Minute
	waitStreamFallback = 10 * time.Second
)

func settledState(session sessionDTO) string {
	switch {
	case session.ProvisionState == "failed":
		return "failed"
	case session.IsTerminated:
		return "terminated"
	case session.ProvisionState != "" && session.ProvisionState != "ready":
		return ""
	case session.StatusReadiness == "unavailable":
		return "unverified"
	case session.StatusReadiness != "" && session.StatusReadiness != "ready":
		return ""
	case session.Status == "no_signal":
		return "no_signal"
	case session.Activity.State == "active":
		return ""
	case session.Activity.State == "waiting_input" || session.Activity.State == "blocked":
		return "needs_input"
	case session.Activity.State == "idle" && session.LastTurnError != "" && session.Mode != "tui":
		return "turn_failed"
	default:
		return session.Activity.State
	}
}

func newSessionWaitCommand(ctx *commandContext) *cobra.Command {
	var opts sessionWaitOptions
	cmd := &cobra.Command{
		Use:   "wait <id>...",
		Short: "Block until a session stops working or asks for an answer",
		Long: `Block until the first of the given sessions stops working, then print which
one and why. One call replaces a loop of ` + "`ao session get`" + ` checks.

A session that is idle when the command starts settles at once, unless it has
not completed a turn yet: a new session reads as idle until its agent starts,
so it settles as idle only after the command has seen it work, or has watched
it for two minutes.
An agent that never reports its activity cannot be waited on: the command
fails with no_signal instead of calling it idle. To message a
session and wait for its reply, use ` + "`ao send --wait`" + `: a message can reach
the agent after ` + "`ao send`" + ` returns, so a wait started then can see the
idle state from before the message. ` + "`ao send --host`" + ` takes no --wait: run
this command with the same --host after it.

Exit codes: 0 the agent finished its turn or exited; 3 the session waits for
an answer or an approval; 4 no session settled before --timeout; 5 refused by
the grant; 1 the agent's turn failed, the session was terminated or failed to
start, its agent reports no activity, the daemon could not verify it after a
restart, or any other failure.`,
		Args: usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.waitForSessions(cmd, args, opts)
		},
	}
	f := cmd.Flags()
	f.DurationVar(&opts.timeout, "timeout", 10*time.Minute, "Give up after this long and exit 4")
	f.DurationVar(&opts.interval, "interval", 2*time.Second, "Time between checks when the daemon cannot stream session changes")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) waitForSessions(cmd *cobra.Command, ids []string, opts sessionWaitOptions) error {
	if opts.timeout <= 0 || opts.interval <= 0 {
		return usageError{errors.New("--timeout and --interval must be above zero")}
	}
	if c.host != "" && !cmd.Flags().Changed("interval") && c.daemonHosted() {
		opts.interval = 10 * time.Second
	}
	for i, arg := range ids {
		id, err := normalizeSessionID(arg)
		if err != nil {
			return err
		}
		ids[i] = id
	}
	started := c.deps.Now()
	idleSince, failingSince := map[string]time.Time{}, map[string]time.Time{}
	worked, polled := map[string]bool{}, map[string]bool{}
	var link string
	waitCtx, cancel := context.WithTimeout(cmd.Context(), opts.timeout)
	defer cancel()
	emit := func(result sessionWaitResult) error {
		result.WaitedSeconds = int(c.deps.Now().Sub(started).Seconds())
		if opts.result != nil {
			*opts.result = result
			return nil
		}
		if opts.json {
			return writeJSON(cmd.OutOrStdout(), result)
		}
		state := result.State
		if result.TimedOut {
			state = "still working"
		}
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "%s: %s after %ds\n", result.SessionID, state, result.WaitedSeconds)
		return err
	}
	timedOut := func() error {
		if err := emit(sessionWaitResult{SessionID: strings.Join(ids, ", "), URL: link, State: "active", TimedOut: true}); err != nil {
			return err
		}
		return exitError{code: exitTimedOut, err: fmt.Errorf("no session settled within %s", opts.timeout)}
	}
	get := func(id, path string, out any) error {
		err := c.getJSON(waitCtx, "sessions/"+url.PathEscape(id)+path, out)
		if err != nil && waitCtx.Err() != nil && cmd.Context().Err() == nil {
			return timedOut()
		}
		if err != nil && len(ids) > 1 {
			return fmt.Errorf("%s: %w", id, err)
		}
		return err
	}
	passing := func(id string, err error) bool {
		var down daemonUnavailableError
		var failed apiResponseError
		if !polled[id] || !errors.As(err, &down) && (!errors.As(err, &failed) || failed.StatusCode < http.StatusInternalServerError) {
			return false
		}
		if failingSince[id].IsZero() {
			failingSince[id] = c.deps.Now()
		}
		return c.deps.Now().Sub(failingSince[id]) < restartGrace
	}
	wake := c.sessionWakes(waitCtx, ids)
	for {
		pause := waitStreamFallback
		for _, id := range ids {
			var res sessionResponse
			if err := get(id, "", &res); err != nil {
				if passing(id, err) {
					pause = min(pause, opts.interval)
					continue
				}
				return err
			}
			polled[id] = true
			delete(failingSince, id)
			if len(ids) == 1 {
				link = res.Session.URL
			}
			state := settledState(res.Session)
			if res.Session.StatusReadiness == "checking" {
				pause = min(pause, opts.interval)
			}
			before, sent := opts.after[id]
			moved := sent && res.Session.Activity.LastActivityAt.After(before)
			if sent && !moved {
				pause = min(pause, opts.interval)
			}
			if res.Session.Activity.State == "active" {
				worked[id] = true
			}
			if _, seen := idleSince[id]; state == "idle" && !seen {
				idleSince[id] = c.deps.Now()
			}
			if state == "idle" && !sent && !worked[id] && c.deps.Now().Sub(idleSince[id]) < startupGrace {
				var history sessionHistoryResponse
				if err := get(id, "/history?limit=1", &history); err != nil {
					if passing(id, err) {
						pause = min(pause, opts.interval)
						continue
					}
					return err
				}
				if history.Total == 0 {
					state = ""
					pause = min(pause, opts.interval, startupGrace-c.deps.Now().Sub(idleSince[id]))
				}
			}
			if sent && !moved && (state == "idle" || state == "turn_failed" || state == "needs_input" || state == "unverified") {
				state = ""
			}
			if opts.turn != "" && (state == "" || state == "idle" || state == "turn_failed" || state == "needs_input") {
				conv, err := c.fetchTaskConversation(waitCtx, taskID{session: id, turn: opts.turn})
				if err != nil {
					if waitCtx.Err() != nil && cmd.Context().Err() == nil {
						return timedOut()
					}
					if passing(id, err) {
						pause = min(pause, opts.interval)
						continue
					}
					return fmt.Errorf("%s: %w", id, err)
				}
				index := conv.findTurn(opts.turn)
				if index < 0 || !conv.turnEnded(opts.turn) {
					if state != "needs_input" {
						state = ""
						pause = min(pause, opts.interval)
					}
				} else {
					turn := conv.Turns[index]
					if turn.State == "completed" || turn.State == "recovered" {
						state = "idle"
						if opts.reply != nil {
							*opts.reply = conv.finalReply(turn.ID)
						}
					} else {
						if err := emit(sessionWaitResult{SessionID: id, URL: res.Session.URL, State: "turn_failed", Status: res.Session.Status}); err != nil {
							return err
						}
						return exitError{code: 1, err: fmt.Errorf("the sent turn %s in %s ended %s: %s", turn.ID, id, turn.State, readableTurnError(turn.ErrorMessage))}
					}
				}
			}
			if state == "" {
				continue
			}
			if err := emit(sessionWaitResult{SessionID: id, URL: res.Session.URL, State: state, Status: res.Session.Status}); err != nil {
				return err
			}
			switch state {
			case "needs_input":
				return exitError{code: exitNeedsInput, err: fmt.Errorf("%s waits for an answer", id)}
			case "turn_failed":
				return exitError{code: 1, err: fmt.Errorf("the agent's turn in %s failed: %s", id, readableTurnError(res.Session.LastTurnError))}
			case "terminated":
				return fmt.Errorf("%s was terminated", id)
			case "failed":
				if reason := strings.TrimSpace(res.Session.ProvisionError); reason != "" {
					return fmt.Errorf("%s failed to start: %s", id, reason)
				}
				return fmt.Errorf("%s failed to start", id)
			case "unverified":
				return fmt.Errorf("the daemon could not verify %s after it restarted, so its recorded state may be stale", id)
			case "no_signal":
				return fmt.Errorf("the agent in %s has reported no activity since it started, so the daemon cannot tell when it finishes", id)
			}
			return nil
		}
		remaining := opts.timeout - c.deps.Now().Sub(started)
		if remaining <= 0 {
			return timedOut()
		}
		if wake == nil {
			c.deps.Sleep(min(opts.interval, remaining))
			continue
		}
		select {
		case _, open := <-wake:
			if !open {
				wake = nil
			}
		case <-time.After(min(pause, remaining)):
		}
	}
}

func (c *commandContext) sessionWakes(ctx context.Context, ids []string) <-chan struct{} {
	if c.onCloud() {
		return nil
	}
	send := c.sendToDaemon
	if c.host != "" {
		send = c.sendToHost
	}
	return cdc.OpenSessionWakes(ctx, ids, func(ctx context.Context) (io.ReadCloser, error) {
		resp, err := send(ctx, http.MethodGet, "/api/v1/events?after=latest", nil, nil, 0)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("daemon returned HTTP %d", resp.StatusCode)
		}
		return resp.Body, nil
	})
}
