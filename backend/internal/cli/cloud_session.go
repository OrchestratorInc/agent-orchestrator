package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
)

// cloudSession is the part of a cloud Session the CLI reads; --json output
// passes the whole object through.
type cloudSession struct {
	ID             string                 `json:"id"`
	ProjectID      string                 `json:"projectId"`
	Kind           string                 `json:"kind"`
	Harness        string                 `json:"harness"`
	DisplayName    string                 `json:"displayName"`
	Branch         string                 `json:"branch"`
	Model          string                 `json:"model,omitempty"`
	CurrentModel   string                 `json:"currentModel,omitempty"`
	InterfaceMode  string                 `json:"interfaceMode"`
	ActivityState  string                 `json:"activityState"`
	Status         string                 `json:"status"`
	RuntimeConnect bool                   `json:"runtimeConnected"`
	IsTerminated   bool                   `json:"isTerminated"`
	CreatedAt      string                 `json:"createdAt"`
	UpdatedAt      string                 `json:"updatedAt"`
	RuntimeState   string                 `json:"runtimeState,omitempty"`
	RuntimeError   string                 `json:"runtimeError,omitempty"`
	StartupError   *cloudapi.StartupError `json:"startupError,omitempty"`
	ActiveTurn     *struct {
		ID           string `json:"id"`
		State        string `json:"state"`
		ErrorMessage string `json:"errorMessage,omitempty"`
	} `json:"activeTurn,omitempty"`
	ArtifactCount int `json:"artifactCount,omitempty"`
}

// Session wait outcomes, the `status` of --json output.
const (
	cloudStatusStarting   = "starting"
	cloudStatusRunning    = "running"
	cloudStatusIdle       = "idle"
	cloudStatusFailed     = "failed"
	cloudStatusNeedsInput = "needs_input"
	cloudStatusEnded      = "ended"
)

var cloudPollInterval = 2 * time.Second

const defaultCloudWaitTimeout = 10 * time.Minute

type cloudSessionCreateOptions struct {
	project, kind, harness, model, effort, prompt, promptFile string
	branch, iface, name, mode, account, output, provider      string
	approvalMode, idempotencyKey                              string
	wait                                                      bool
	timeout                                                   time.Duration
	// entry names the command for telemetry: cloud_session_create,
	// spawn_cloud or task_cloud.
	entry string
}

// addSessionCommands adds the session commands beyond ls, get, send and
// kill to `ao cloud session`.
func (cc *cloudCLI) addSessionCommands(session *cobra.Command) {
	session.AddCommand(cc.sessionCreateCommand(), cc.sessionInterruptCommand(), cc.sessionWaitCommand(),
		cc.sessionTranscriptCommand(), cc.sessionResumeCommand(), cc.sessionRenameCommand(), cc.sessionOpenCommand())
}

func addCloudSessionCreateFlags(cmd *cobra.Command, o *cloudSessionCreateOptions) {
	f := cmd.Flags()
	f.StringVar(&o.project, "project", "", "Cloud project id or name (required)")
	f.StringVar(&o.kind, "kind", "worker", "worker or orchestrator")
	f.StringVar(&o.harness, "harness", "", "Coding agent: claude-code, codex, cursor or opencode (default: the project's agent for the role)")
	f.StringVar(&o.model, "model", "", "Model id (default: the harness default)")
	f.StringVar(&o.effort, "effort", "", "Reasoning effort: default, none, minimal, low, medium, high, xhigh, max or ultra")
	f.StringVar(&o.prompt, "prompt", "", "The task (\"-\" reads stdin)")
	f.StringVar(&o.promptFile, "prompt-file", "", "Read the task from a file")
	f.StringVar(&o.branch, "branch", "", "Branch to continue, or a new branch name")
	f.StringVar(&o.iface, "interface", "", "Interface to start in: chat or tui (default: AO Cloud's default for the kind)")
	f.StringVar(&o.name, "name", "", "Display name (default: the task's first line)")
	f.StringVar(&o.mode, "mode", "", "What the agent may do: read-only, standard or trusted (default trusted)")
	f.StringVar(&o.approvalMode, "approval-mode", "", "Approval mode for the first turn: default, accept-edits, auto or bypass-permissions")
	f.StringVar(&o.account, "account", "", "Agent account id, as ao cloud account ls lists them (default: the harness's default account)")
	f.StringVar(&o.output, "output", "", "Deliverable: artifact asks for a file instead of a pull request")
	f.StringVar(&o.provider, "provider", "", "Sandbox provider (default: the organization's)")
	f.BoolVar(&o.wait, "wait", false, "Wait until the session has started, failed, or needs you")
	f.DurationVar(&o.timeout, "timeout", defaultCloudWaitTimeout, "How long --wait waits")
	f.StringVar(&o.idempotencyKey, "idempotency-key", "", idempotencyKeyHelp)
	// --agent, as `ao spawn` spells it, is --harness.
	f.SetNormalizeFunc(func(_ *pflag.FlagSet, name string) pflag.NormalizedName {
		if name == "agent" {
			name = "harness"
		}
		return pflag.NormalizedName(name)
	})
}

func (cc *cloudCLI) sessionCreateCommand() *cobra.Command {
	o := cloudSessionCreateOptions{entry: "cloud_session_create"}
	cmd := &cobra.Command{
		Use:   "create --project <project> [flags]",
		Short: "Start a cloud worker or orchestrator on a project",
		Long: "Start a cloud session on a project: a worker that takes the task, or the project's\n" +
			"orchestrator, which plans it and starts workers. For an agent with no project, use\n" +
			"`ao cloud agent spawn`.\n\n" +
			"With --wait it exits 0 once the agent is working, 1 if the start failed, 3 if it\n" +
			"needs you, and 4 if the wait ended first (the session still starts; do not repeat).",
		Example: `  ao cloud session create --project api --prompt "Fix the flaky login test" --wait
  ao cloud session create --project api --kind orchestrator --harness codex --prompt-file brief.md`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return cc.createSession(cmd, o)
		},
	}
	addCloudSessionCreateFlags(cmd, &o)
	return cmd
}

var cloudEfforts = map[string]bool{"default": true, "none": true, "minimal": true, "low": true, "medium": true, "high": true, "xhigh": true, "max": true, "ultra": true}

// createSession validates the options, starts the session and, with --wait,
// follows it until it has started.
func (cc *cloudCLI) createSession(cmd *cobra.Command, o cloudSessionCreateOptions) error {
	ctx := cmd.Context()
	prompt := o.prompt
	switch {
	case o.prompt != "" && o.promptFile != "":
		return usageError{errors.New("pass --prompt or --prompt-file, not both")}
	case o.promptFile != "":
		text, err := readFileArg(cmd, o.promptFile)
		if err != nil {
			return err
		}
		prompt = text
	case o.prompt == "-":
		text, err := readTextArg(cmd, "-")
		if err != nil {
			return err
		}
		prompt = text
	}
	if o.kind != "worker" && o.kind != "orchestrator" {
		return usageError{errors.New(`--kind must be "worker" or "orchestrator"`)}
	}
	if strings.TrimSpace(prompt) == "" && o.kind == "worker" {
		return usageError{errors.New("a worker needs a task: pass --prompt or --prompt-file")}
	}
	if o.iface != "" && o.iface != "chat" && o.iface != "tui" {
		return usageError{errors.New(`--interface must be "chat" or "tui"`)}
	}
	if o.mode != "" && o.mode != "read-only" && o.mode != "standard" && o.mode != "trusted" {
		return usageError{errors.New(`--mode must be "read-only", "standard" or "trusted"`)}
	}
	if o.effort != "" && !cloudEfforts[o.effort] {
		return usageError{fmt.Errorf("--effort %q is not one of default, none, minimal, low, medium, high, xhigh, max, ultra", o.effort)}
	}
	if o.approvalMode != "" && o.approvalMode != "default" && o.approvalMode != "accept-edits" && o.approvalMode != "auto" && o.approvalMode != "bypass-permissions" {
		return usageError{errors.New(`--approval-mode must be "default", "accept-edits", "auto" or "bypass-permissions"`)}
	}
	if o.output != "" && o.output != "artifact" {
		return usageError{errors.New(`--output must be "artifact"`)}
	}
	if o.timeout <= 0 {
		return usageError{errors.New("--timeout must be positive")}
	}
	if strings.TrimSpace(o.project) == "" {
		return usageError{errors.New("--project is required; see `ao cloud project ls` (for an agent with no project, `ao cloud agent spawn`)")}
	}
	name := strings.TrimSpace(o.name)
	if name == "" {
		name = defaultSessionTitle(prompt, o.kind)
	}
	if utf8.RuneCountInString(name) > 100 {
		return usageError{errors.New("--name must be 100 characters or fewer")}
	}

	body := map[string]any{"displayName": name, "prompt": prompt}
	set := func(key, value string) {
		if value != "" {
			body[key] = value
		}
	}
	set("model", o.model)
	set("reasoningEffort", o.effort)
	set("mode", o.mode)
	set("approvalMode", o.approvalMode)
	set("agentAccountId", o.account)
	set("requestedOutput", o.output)
	set("provider", o.provider)
	set("interfaceMode", o.iface)
	set("branch", o.branch)

	projectID, err := cc.resolveProject(ctx, o.project)
	if err != nil {
		return err
	}
	harness := strings.TrimSpace(o.harness)
	if harness == "" {
		_, project, getErr := cc.getProject(ctx, projectID)
		if getErr != nil {
			return getErr
		}
		harness, _, _ = strings.Cut(roleAgent(project.Config, o.kind), " ")
	}
	if harness == "" {
		harness = "claude-code"
	}
	body["projectId"], body["kind"], body["harness"] = projectID, o.kind, harness
	path, err := cc.orgPath(ctx, "/sessions")
	if err != nil {
		return err
	}
	var created struct {
		Session map[string]any `json:"session"`
	}
	if err := cc.doKey(ctx, http.MethodPost, path, idempotencyKeyOrNew(o.idempotencyKey), body, &created); err != nil {
		return err
	}
	var s cloudSession
	_ = decodeInto(created.Session, &s)
	cc.ctx.emitCloudSessionCreated(ctx, s.Kind, s.Harness, s.InterfaceMode, o.entry)
	result := cloudWaitResult{Status: cloudStatusStarting, Session: created.Session, sess: s}
	if o.wait {
		runCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stop()
		result = cc.waitSession(runCtx, s.ID, "started", o.timeout)
	}
	return cc.writeWaitResult(cmd, result, "Started")
}

// defaultSessionTitle names a session after its task, as the app does.
func defaultSessionTitle(prompt, kind string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(prompt), "\n")
	line = strings.TrimSpace(line)
	if line == "" {
		if kind == "orchestrator" {
			return "Orchestrator"
		}
		return "Cloud session"
	}
	runes := []rune(line)
	if len(runes) > 100 {
		runes = runes[:100]
	}
	return strings.TrimSpace(string(runes))
}

// cloudWaitResult is the --json output of create, send, wait and resume.
type cloudWaitResult struct {
	Status  string         `json:"status"`
	Reason  string         `json:"reason,omitempty"`
	Session map[string]any `json:"session,omitempty"`
	sess    cloudSession
	code    int
}

func (cc *cloudCLI) getSession(ctx context.Context, id string) (map[string]any, cloudSession, error) {
	id, err := sessionIDArg(id)
	if err != nil {
		return nil, cloudSession{}, err
	}
	path, err := cc.orgPath(ctx, "/sessions/%s", id)
	if err != nil {
		return nil, cloudSession{}, err
	}
	var res struct {
		Session map[string]any `json:"session"`
	}
	if err := cc.do(ctx, http.MethodGet, path, nil, &res); err != nil {
		return nil, cloudSession{}, err
	}
	var s cloudSession
	err = decodeInto(res.Session, &s)
	return res.Session, s, err
}

// classifySession reads where a session is for a wait: until "started" (its
// sandbox connected) or "idle" (its turn finished). A failed sandbox or a
// start AO Cloud will not retry is a failure, whatever activityState says:
// AO Cloud marks a chat session active as soon as its first turn is queued.
func classifySession(s cloudSession, until string) (status, reason string, done bool) {
	if reason, failed := startFailure(s.RuntimeState, s.RuntimeError, s.RuntimeConnect, s.StartupError); failed {
		return cloudStatusFailed, reason, true
	}
	if s.IsTerminated {
		return cloudStatusEnded, "the session ended", true
	}
	if s.ActivityState == "waiting_input" || s.ActivityState == "blocked" || s.Status == "needs_input" {
		return cloudStatusNeedsInput, "the agent is waiting for you", true
	}
	turn := ""
	if s.ActiveTurn != nil {
		turn = s.ActiveTurn.State
		if turn == "failed" {
			return cloudStatusFailed, or(s.ActiveTurn.ErrorMessage, "the turn failed"), true
		}
	}
	working := s.RuntimeConnect && (s.ActivityState == "active" || turn == "running")
	settled := s.RuntimeConnect && s.ActivityState == "idle" && (turn == "" || turn == "completed")
	switch until {
	case "started":
		if s.RuntimeConnect {
			return cloudStatusRunning, "", true
		}
	case "idle":
		if settled {
			return cloudStatusIdle, "", true
		}
		if working {
			return cloudStatusRunning, "", false
		}
	}
	if s.StartupError != nil {
		return cloudStatusStarting, "waiting (" + s.StartupError.Code + "): " + s.StartupError.Message + "; it starts on its own", false
	}
	return cloudStatusStarting, "", false
}

// startFailure reports a session that failed to start and why, as
// "code: message": its sandbox failed (runtimeState failed, or a
// runtimeError while it is not connected), or it has a startup error AO
// Cloud will not retry. A start waiting for capacity or for the sandbox
// provider (capacity_unavailable or provider_unavailable while runtimeState
// is not terminated) starts on its own, so it is no failure.
func startFailure(runtimeState, runtimeError string, connected bool, startup *cloudapi.StartupError) (string, bool) {
	retrying := startup != nil && (startup.Code == "capacity_unavailable" || startup.Code == "provider_unavailable") &&
		runtimeState != "terminated" && runtimeState != "failed"
	switch {
	case startup != nil && !retrying:
		return strings.TrimSpace(startup.Code + ": " + or(startup.Message, runtimeError)), true
	case runtimeState == "failed":
		return "runtime_failed: " + or(runtimeError, "the sandbox failed"), true
	case runtimeError != "" && !connected && !retrying:
		return "runtime_failed: " + runtimeError, true
	}
	return "", false
}

// waitSession polls a session until it reaches until, fails, needs the user,
// or the timeout passes (exit 4: it is still going).
func (cc *cloudCLI) waitSession(ctx context.Context, id, until string, timeout time.Duration) cloudWaitResult {
	deadline := cc.ctx.deps.Now().Add(timeout)
	last := cloudWaitResult{Status: cloudStatusStarting}
	for {
		raw, s, err := cc.getSession(ctx, id)
		if err != nil {
			var ee exitError
			if errors.As(err, &ee) {
				return cloudWaitResult{Status: cloudStatusFailed, Reason: err.Error(), code: ee.code}
			}
			if ctx.Err() != nil {
				last.Reason, last.code = "the wait was interrupted; the session keeps going", exitTimedOut
				return last
			}
			return cloudWaitResult{Status: cloudStatusFailed, Reason: err.Error(), code: 1}
		}
		status, reason, done := classifySession(s, until)
		last = cloudWaitResult{Status: status, Reason: reason, Session: raw, sess: s}
		if done {
			switch status {
			case cloudStatusFailed, cloudStatusEnded:
				last.code = 1
			case cloudStatusNeedsInput:
				last.code = exitNeedsInput
			}
			return last
		}
		if !cc.ctx.deps.Now().Before(deadline) || ctx.Err() != nil {
			last.Reason, last.code = "the wait ended first; the session keeps going, do not start it again", exitTimedOut
			return last
		}
		cc.ctx.deps.Sleep(cloudPollInterval)
	}
}

func (cc *cloudCLI) writeWaitResult(cmd *cobra.Command, r cloudWaitResult, verb string) error {
	if err := cc.output(cmd, r, func(out io.Writer) error {
		title := or(r.sess.DisplayName, r.sess.ID)
		line := fmt.Sprintf("%s %s (%s): %s", verb, title, r.sess.ID, r.Status)
		if r.Reason != "" {
			line += " - " + r.Reason
		}
		_, err := fmt.Fprintln(out, line)
		return err
	}); err != nil {
		return err
	}
	if r.code != 0 {
		return taskExitError{code: r.code, msg: "cloud session " + r.Status + ": " + or(r.Reason, r.Status)}
	}
	return nil
}

func (cc *cloudCLI) sessionInterruptCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "interrupt <session-id>",
		Short: "Stop the agent's current turn",
		Args:  sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			_, s, err := cc.getSession(ctx, args[0])
			if err != nil {
				return err
			}
			if s.ActiveTurn == nil || (s.ActiveTurn.State != "queued" && s.ActiveTurn.State != "provisioning" && s.ActiveTurn.State != "running") {
				return cc.output(cmd, map[string]any{"status": "idle", "interrupted": false}, func(out io.Writer) error {
					_, err := fmt.Fprintln(out, "Nothing is running.")
					return err
				})
			}
			path, err := cc.orgPath(ctx, "/sessions/%s/turns/%s/cancel", s.ID, s.ActiveTurn.ID)
			if err != nil {
				return err
			}
			if err := cc.doKey(ctx, http.MethodPost, path, uuid.NewString(), nil, nil); err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"status": "interrupting", "interrupted": true, "turnId": s.ActiveTurn.ID}, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Stopping the current turn.")
				return err
			})
		},
	}
}

func (cc *cloudCLI) sessionWaitCommand() *cobra.Command {
	var until string
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "wait <session-id>",
		Short: "Wait until a cloud session has started, or its turn has finished",
		Long: "Wait until a cloud session has started (--until started) or the agent's turn has\n" +
			"finished (--until idle, the default). Exits 0 when it got there, 1 if it failed or\n" +
			"ended, 3 if the agent needs you, 4 if the wait ended first.",
		Args: sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if until != "started" && until != "idle" {
				return usageError{errors.New(`--until must be "started" or "idle"`)}
			}
			if timeout <= 0 {
				return usageError{errors.New("--timeout must be positive")}
			}
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			return cc.writeWaitResult(cmd, cc.waitSession(runCtx, args[0], until, timeout), "Session")
		},
	}
	cmd.Flags().StringVar(&until, "until", "idle", "started or idle")
	cmd.Flags().DurationVar(&timeout, "timeout", defaultCloudWaitTimeout, "How long to wait")
	return cmd
}

// transcriptEvent is the part of a chat event the transcript prints.
type transcriptEvent struct {
	Sequence  int64  `json:"sequence"`
	Type      string `json:"type"`
	CreatedAt string `json:"createdAt"`
	Payload   struct {
		Text         string `json:"text"`
		DisplayText  string `json:"displayText"`
		TurnID       string `json:"turnId"`
		Stream       string `json:"stream"`
		SenderName   string `json:"senderName"`
		ErrorMessage string `json:"errorMessage"`
	} `json:"payload"`
}

func (cc *cloudCLI) sessionTranscriptCommand() *cobra.Command {
	var after int64
	var limit int
	cmd := &cobra.Command{
		Use:   "transcript <session-id>",
		Short: "Print a cloud session's conversation",
		Long: "Print a cloud session's conversation: your messages and the agent's answers.\n" +
			"--json prints the raw events, with nextAfter to continue from.",
		Args: sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			path, err := cc.orgPath(ctx, "/sessions/%s/chat-events", strings.TrimSpace(args[0]))
			if err != nil {
				return err
			}
			var events []json.RawMessage
			next := after
			for range 200 {
				q := url.Values{"after": {strconv.FormatInt(next, 10)}, "limit": {"500"}}
				var page struct {
					Events    []json.RawMessage `json:"events"`
					HasMore   bool              `json:"hasMore"`
					NextAfter int64             `json:"nextAfter"`
				}
				if err := cc.do(ctx, http.MethodGet, path+"?"+q.Encode(), nil, &page); err != nil {
					return err
				}
				events = append(events, page.Events...)
				next = page.NextAfter
				if !page.HasMore || (limit > 0 && len(events) >= limit) {
					break
				}
			}
			if limit > 0 && len(events) > limit {
				events = events[:limit]
			}
			return cc.output(cmd, map[string]any{"events": events, "nextAfter": next}, func(out io.Writer) error {
				return writeTranscript(out, events)
			})
		},
	}
	cmd.Flags().Int64Var(&after, "after", 0, "Start after this event sequence")
	cmd.Flags().IntVar(&limit, "limit", 0, "At most this many events (default: all)")
	return cmd
}

// writeTranscript renders user messages and assistant output, joining the
// assistant's streamed frames per turn.
func writeTranscript(out io.Writer, events []json.RawMessage) error {
	var b strings.Builder
	inAnswer := false
	for _, raw := range events {
		var ev transcriptEvent
		if json.Unmarshal(raw, &ev) != nil {
			continue
		}
		switch ev.Type {
		case "chat.user_message":
			if inAnswer {
				b.WriteString("\n")
				inAnswer = false
			}
			who := or(ev.Payload.SenderName, "You")
			fmt.Fprintf(&b, "\n%s:\n%s\n", who, or(ev.Payload.DisplayText, ev.Payload.Text))
		case "chat.assistant_delta":
			if ev.Payload.Stream == "stderr" {
				continue
			}
			if !inAnswer {
				b.WriteString("\nAgent:\n")
				inAnswer = true
			}
			b.WriteString(ev.Payload.Text)
		case "chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted":
			if inAnswer {
				b.WriteString("\n")
				inAnswer = false
			}
			if ev.Type != "chat.turn_completed" {
				fmt.Fprintf(&b, "[turn %s]\n", strings.TrimPrefix(ev.Type, "chat.turn_"))
			}
		}
	}
	if inAnswer {
		b.WriteString("\n")
	}
	text := strings.TrimLeft(b.String(), "\n")
	if text == "" {
		text = "No messages yet.\n"
	}
	_, err := io.WriteString(out, text)
	return err
}

func (cc *cloudCLI) sessionResumeCommand() *cobra.Command {
	var wait bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "resume <session-id>",
		Short: "Wake a paused cloud session, or restore an ended one",
		Args:  sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			_, s, err := cc.getSession(ctx, args[0])
			if err != nil {
				return err
			}
			action := "resume"
			if s.IsTerminated {
				action = "restore"
			}
			path, err := cc.orgPath(ctx, "/sessions/%s/%s", s.ID, action)
			if err != nil {
				return err
			}
			if err := cc.do(ctx, http.MethodPost, path, nil, nil); err != nil {
				return err
			}
			result := cloudWaitResult{Status: cloudStatusStarting, sess: s}
			if wait {
				runCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
				defer stop()
				result = cc.waitSession(runCtx, s.ID, "started", timeout)
			}
			verb := map[string]string{"resume": "Resuming", "restore": "Restoring"}[action]
			return cc.writeWaitResult(cmd, result, verb)
		},
	}
	cmd.Flags().BoolVar(&wait, "wait", false, "Wait until the session runs again")
	cmd.Flags().DurationVar(&timeout, "timeout", defaultCloudWaitTimeout, "How long --wait waits")
	return cmd
}

func (cc *cloudCLI) sessionRenameCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "rename <session-id> <title>",
		Short: "Rename a cloud session",
		Args:  sessionArgs(cobra.ExactArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			title := strings.TrimSpace(args[1])
			if title == "" || utf8.RuneCountInString(title) > 100 {
				return usageError{errors.New("the title must be 1 to 100 characters")}
			}
			path, err := cc.orgPath(cmd.Context(), "/sessions/%s", strings.TrimSpace(args[0]))
			if err != nil {
				return err
			}
			var res struct {
				Session map[string]any `json:"session"`
			}
			if err := cc.do(cmd.Context(), http.MethodPatch, path, map[string]string{"displayName": title}, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintf(out, "Renamed to %q.\n", title)
				return err
			})
		},
	}
}

func (cc *cloudCLI) sessionOpenCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "open <session-id>",
		Short: "Open a cloud session in the Orchestrator app",
		Long: "Open a cloud session in the Orchestrator app through its ao:// link. The link is\n" +
			"printed too, to open on a machine with the app.",
		Args: sessionArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			_, s, err := cc.getSession(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			link := "ao://sessions/" + url.PathEscape(s.ProjectID) + "/" + url.PathEscape(s.ID)
			if cc.flags.json {
				return writeJSON(cmd.OutOrStdout(), map[string]string{"url": link})
			}
			return cc.openInBrowser(cmd.Context(), cmd.OutOrStdout(), link)
		},
	}
}
