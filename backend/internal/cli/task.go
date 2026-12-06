package cli

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	codexagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// `ao task` is the scripted way for another tool or coding agent to hand
// Orchestrator a task and learn, from the exit code alone, whether it really
// started. It is built only on existing daemon routes and leaves `ao spawn`,
// `ao send` and the session states unchanged.
//
// Exit codes: 0 the task started (running or done), 1 it failed,
// 2 usage error only (the CLI-wide meaning), 3 it is waiting on the user, 4 a
// wait ran out while the task was still queued (it will run; do not resend),
// 5 the daemon refused the request (agent token or grant limit).
// A task outcome never goes through usageError, so these are not counted as
// usage errors.

// Task statuses reported in the `status` field of --json output.
const (
	taskStatusStarting   = "starting"
	taskStatusRunning    = "running"
	taskStatusDone       = "done"
	taskStatusFailed     = "failed"
	taskStatusNeedsInput = "needs_input"
	// taskStatusQueued: the agent accepted the task and will run it after its
	// current turn.
	taskStatusQueued = "queued"
)

// Exit codes for task statuses that are not success.
const (
	taskExitFailed     = 1
	taskExitNeedsInput = 3
	// taskExitStillQueued: a wait timed out while the task was queued. It is
	// accepted and will run, so a caller must not start it again.
	taskExitStillQueued = 4
)

const defaultTaskTimeout = 120 * time.Second

// taskTimeoutDefaults is how --timeout's help names its defaults.
const taskTimeoutDefaults = "2m; 30m with --until done"

// taskGuidanceTimeout bounds the optional sign-in guidance lookup.
var taskGuidanceTimeout = 5 * time.Second

// taskFinalReadTimeout bounds the one extra read a wait makes after its
// deadline, so an exit-4 "still queued" result matches a fresh read.
var taskFinalReadTimeout = 5 * time.Second

// taskPollInterval paces status reads while waiting.
var taskPollInterval = time.Second

// taskRunningSettle is how long a turn must stay running before `wait` calls
// the task started, so an agent that fails right after picking the task up
// (a rejected login, a missing key) still reports the failure.
var taskRunningSettle = 5 * time.Second

// taskTerminalNoReplySettle is how long a terminal session must sit at its
// prompt, after the task's turn, with no reply recorded before the task is
// reported as stopped without a reply. A turn that ends on an error (a usage
// limit, a failed request) records no reply, so without this the task would
// read "running" forever; the wait covers the short lag between the agent
// going idle and its reply reaching the history.
var taskTerminalNoReplySettle = 20 * time.Second

// taskResult is the stable --json shape. Status, TaskID, SessionIDs, Reason
// and Fix are always present; URL only when known, and Agent, Model and
// Effort only when `task start` read the session that runs the task.
type taskResult struct {
	Status     string    `json:"status"`
	TaskID     string    `json:"taskId"`
	SessionIDs []string  `json:"sessionIds"`
	URL        string    `json:"url,omitempty"`
	Reason     string    `json:"reason"`
	Fix        string    `json:"fix"`
	Agent      *taskPick `json:"agent,omitempty"`
	Model      *taskPick `json:"model,omitempty"`
	Effort     *taskPick `json:"effort,omitempty"`
	// phase is the reading behind Status (not printed), so `start --wait`
	// carries what the start already saw into the wait.
	phase string
	// activity is the session's activity state at that reading (not printed).
	activity string
	// turnSince is when the task's turn started, or was requested when the
	// start is unknown (Chat only; not printed).
	turnSince time.Time
	// waitTimedOut marks a result a wait gave up on (not printed).
	waitTimedOut bool
	// waitInterrupted marks a wait its caller stopped (not printed).
	waitInterrupted bool
	// unread marks a status synthesized without a successful read (not printed).
	unread bool
	// reply is the agent's final reply to a done task, as recorded (printed
	// only by `--until done`).
	reply string
	// replyCommand prints the full reply when it had to be shortened.
	replyCommand string
	// replyByOffset: replyCommand selects the reply by its offset from the
	// newest turn, the only selector session history has, so a turn recorded
	// after the wait shifts it.
	replyByOffset bool
	// workers are the workers an orchestrator task started, each at its
	// latest reading (printed only by `--until done`).
	workers []taskWorkerReport
	// untilDoneTimedOut marks a `--until done` wait that ended while the task
	// was still in progress (not printed).
	untilDoneTimedOut bool
	// followUp: the orchestrator turns its workers' reports started after the
	// task's turn (read by `--until done`; not printed).
	followUp taskFollowUp
	// pendingReports names the task's workers whose report has not reached
	// the orchestrator yet; reportsKnown says the daemon reports delivery
	// state at all (read by `--until done`; not printed).
	pendingReports []string
	// unseenReportTurns names workers whose delivered report went into an
	// orchestrator turn the conversation read did not show yet.
	unseenReportTurns []string
	// undeliveredReports names workers whose report the daemon gave up on.
	undeliveredReports []string
	reportsKnown       bool
	// allReported: every worker has a final report the orchestrator received.
	allReported bool
	// reportsTracked: the daemon records the turn each report is delivered
	// into, and the report list was read this time.
	reportsTracked bool
	// reportsAnswered: every worker's final report was delivered into an
	// orchestrator turn this reading's conversation shows finished, so nothing
	// about those reports is still on its way (read by `--until done`).
	reportsAnswered bool
	// reportsReadFailed: the report list could not be read this time.
	reportsReadFailed bool
	// reportsUnknown: no report-list read has succeeded during this wait.
	reportsUnknown bool
	// goneWorkers: the orchestrator finished and the only workers not done
	// can no longer be read (for example deleted sessions); not printed.
	goneWorkers []string
	// route is the line `task start` prints when a coding agent's run sent
	// the task to one worker (not printed in --json).
	route string
	sess  *taskSession
	cause error
}

// taskWorkerReport is one worker of an orchestrator task in `--until done`
// output.
type taskWorkerReport struct {
	SessionID      string `json:"sessionId"`
	Status         string `json:"status"`
	Reason         string `json:"reason"`
	Reply          string `json:"reply"`
	ReplyTruncated bool   `json:"replyTruncated"`
	// replyCommand prints the worker's full reply (not printed).
	replyCommand string
	// replyByOffset: replyCommand selects the reply by its offset from the
	// newest turn, as taskResult.replyByOffset (not printed).
	replyByOffset bool
	// turnSince is when the worker's latest turn started, or was requested
	// when the start is unknown (not printed); zero when unknown. A report
	// counts for that turn only if it was written at or after it.
	turnSince time.Time
}

// taskDoneJSON is the --json shape of `--until done`: the stable task fields
// plus the final reply and the workers. URL, Agent, Model and Effort appear
// as in taskResult; every other field is always present.
type taskDoneJSON struct {
	Status         string             `json:"status"`
	TaskID         string             `json:"taskId"`
	SessionIDs     []string           `json:"sessionIds"`
	URL            string             `json:"url,omitempty"`
	Reason         string             `json:"reason"`
	Fix            string             `json:"fix"`
	Agent          *taskPick          `json:"agent,omitempty"`
	Model          *taskPick          `json:"model,omitempty"`
	Effort         *taskPick          `json:"effort,omitempty"`
	Reply          string             `json:"reply"`
	ReplyTruncated bool               `json:"replyTruncated"`
	Workers        []taskWorkerReport `json:"workers"`
}

// What a wait waits for: the default confirms the task started; done waits
// until it finished, failed or needs the user.
const (
	taskUntilStarted = "started"
	taskUntilDone    = "done"
)

// defaultTaskDoneTimeout is how long `--until done` waits by default: long
// enough for a typical task to finish.
const defaultTaskDoneTimeout = 30 * time.Minute

// taskDonePollInterval paces status reads while waiting for a task to finish.
var taskDonePollInterval = 2 * time.Second

// taskReplyCap and taskWorkerReplyCap bound the replies `--until done`
// prints, in characters; a longer reply keeps its start and end.
var (
	taskReplyCap       = 8000
	taskWorkerReplyCap = 2000
)

// parseTaskUntil validates an --until value.
func parseTaskUntil(cmd *cobra.Command, until string, timeout *time.Duration) (bool, error) {
	switch strings.TrimSpace(until) {
	case taskUntilStarted, "":
		return false, nil
	case taskUntilDone:
		if !cmd.Flags().Changed("timeout") {
			*timeout = defaultTaskDoneTimeout
		}
		return true, nil
	}
	return false, usageError{fmt.Errorf("invalid --until %q: use %q or %q", until, taskUntilStarted, taskUntilDone)}
}

// taskExitError carries a task outcome's exit code to the process entrypoint.
type taskExitError struct {
	code  int
	msg   string
	cause error
}

func (e taskExitError) Error() string { return e.msg }
func (e taskExitError) Unwrap() error { return e.cause }

type taskStartOptions struct {
	project      string
	agent        string
	base         string
	worker       bool
	orchestrator bool
	// agentRouted: no route flag was given and a coding agent ran the
	// command, so the task went to one worker (printed, not in --json).
	agentRouted string
	wait        bool
	until       string
	timeout     time.Duration
	json        bool
}

type taskWaitOptions struct {
	until   string
	timeout time.Duration
	json    bool
}

func newTaskCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "task",
		Short: "Start a task and check whether it really started",
		Long: "Start a task on a project and check whether the agent really picked it up.\n\n" +
			"Run by a person, the project's orchestrator receives the task, plans it, and starts workers.\n" +
			"Run by a coding agent (detected from its environment, AI_AGENT first), one worker session\n" +
			"takes it directly, which skips the orchestrator's planning turn and is much faster.\n" +
			"--worker and --orchestrator pick the route either way.\n\n" +
			"Exit codes: 0 started (running or done) when the command waits; a one-shot read (status, or start\n" +
			"without --wait) also exits 0 while starting or queued, so check status. 1 failed,\n" +
			"2 usage error, 3 waiting on the user,\n" +
			"4 the task was submitted but the wait ended before confirming it (timed out or interrupted); do not start it again,\n" +
			"5 refused by the caller's grant or agent token (level too low, project outside its limit, action not in the catalog,\n" +
			"or an invalid token); do not retry.\n" +
			"--wait and `ao task wait` confirm the task started; add --until done to wait until it finished.\n" +
			"With --until done: 0 done (the agent's reply is printed), 1 failed, 3 waiting on the user,\n" +
			"4 still in progress when the wait ended (default 30m); run `ao task wait <id> --until done` again.\n" +
			"A turn that left a background task running is not done until that task ends.\n" +
			"With --json, stdout is {status, taskId, sessionIds, reason, fix}; status is one of\n" +
			"starting, queued, running, done, failed, needs_input. Once start has read the session, it also prints\n" +
			"agent, model and effort, each {value, source}; an empty value's source is \"agent default\" or \"pending\".\n" +
			"With --until done it also has reply (the agent's final reply, \"\" unless done), replyTruncated, and workers\n" +
			"([{sessionId, status, reason, reply, replyTruncated}] for an orchestrator task, else []).",
		// Runnable so a mistyped subcommand (`ao task statuz`) is a usage
		// error, exit 2, instead of help with exit 0. Bare `ao task` shows help.
		Args: cobra.ArbitraryArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 {
				return usageError{fmt.Errorf("unknown command %q for %q; run `ao task --help`", args[0], cmd.CommandPath())}
			}
			return cmd.Help()
		},
	}
	cmd.AddCommand(newTaskStartCommand(ctx))
	cmd.AddCommand(newTaskStatusCommand(ctx))
	cmd.AddCommand(newTaskWaitCommand(ctx))
	return cmd
}

func newTaskStartCommand(ctx *commandContext) *cobra.Command {
	opts := taskStartOptions{timeout: defaultTaskTimeout}
	cmd := &cobra.Command{
		Use:   "start <brief>",
		Short: "Send a task to one worker (coding agents) or the project's orchestrator (people)",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			brief := strings.TrimSpace(args[0])
			if brief == "" {
				return usageError{fmt.Errorf("task brief must not be empty")}
			}
			if opts.timeout <= 0 {
				return usageError{fmt.Errorf("--timeout must be positive")}
			}
			if cmd.Flags().Changed("until") && !opts.wait {
				return usageError{fmt.Errorf("--until applies only with --wait")}
			}
			worker, routed, err := taskRoute(opts.worker, opts.orchestrator)
			if err != nil {
				return err
			}
			opts.worker, opts.agentRouted = worker, routed
			untilDone, err := parseTaskUntil(cmd, opts.until, &opts.timeout)
			if err != nil {
				return err
			}
			// The orchestrator picks agents and branches for the workers it
			// starts, so nothing could enforce these flags on that path.
			if !opts.worker && (strings.TrimSpace(opts.agent) != "" || strings.TrimSpace(opts.base) != "") {
				return usageError{fmt.Errorf("--agent and --base apply only with --worker; the orchestrator chooses agents and branches for its workers (set project defaults with `ao project set-config <id> --worker-agent <agent> --default-branch <branch>`)")}
			}
			if ctx.onCloud() && strings.TrimSpace(opts.base) != "" {
				return usageError{errors.New("--base is not available on Orchestrator Cloud")}
			}
			// A signal (Ctrl-C, or a calling agent's tool timeout) cancels the
			// work cleanly, so the task id is still printed once a brief was sent.
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			res, cfg, err := ctx.startTask(runCtx, brief, opts)
			if err != nil {
				return err
			}
			if ctx.dry != nil {
				return *ctx.dry
			}
			// A result already settled as "submitted, not confirmed" (exit 4)
			// carries its own instructions; a wait would replace them.
			inProgress := res.Status == taskStatusStarting || res.Status == taskStatusQueued || res.Status == taskStatusRunning
			switch {
			case !opts.wait || res.waitTimedOut:
			case untilDone && (inProgress || res.Status == taskStatusDone ||
				((res.Status == taskStatusNeedsInput || res.Status == taskStatusFailed) && len(res.workers) > 0)):
				// A done start reading still goes through the completion
				// rules (an orchestrator may be answering its workers), and a
				// worker-derived outcome is read again with completion-mode
				// worker attribution (a reused worker's other work is not
				// this task's).
				res = ctx.waitTaskDone(runCtx, res, opts.timeout)
			case inProgress:
				res = ctx.waitTask(runCtx, res, opts.timeout)
			}
			if res.sess != nil {
				agent, model, effort := taskPicks(*res.sess, cfg, opts)
				res.Agent, res.Model, res.Effort = &agent, &model, &effort
				if !opts.json && opts.agentRouted != "" {
					res.route = agentRouteLine(opts.agentRouted)
				}
			}
			if untilDone {
				return ctx.writeTaskDoneResult(cmd, res, opts.json)
			}
			return ctx.writeTaskResult(cmd, res, opts.json)
		},
	}
	f := cmd.Flags()
	f.StringVarP(&opts.project, "project", "p", "", "Project id (default: AO_PROJECT_ID or the registered project that contains the current directory)")
	f.BoolVar(&opts.worker, "worker", false, "Start one worker session on the task instead of sending it to the orchestrator (the default when a coding agent runs this)")
	f.BoolVar(&opts.orchestrator, "orchestrator", false, "Send the task to the project's orchestrator, which plans it and starts workers (the default when a person runs this)")
	f.StringVar(&opts.agent, "agent", "", "Agent for the worker (worker tasks only; default: the project's worker agent)")
	f.StringVar(&opts.base, "base", "", "Base branch for the worker (worker tasks only; default: the project's default branch)")
	f.BoolVar(&opts.wait, "wait", false, "Wait until the task has started, failed, or needs the user")
	f.StringVar(&opts.until, "until", taskUntilStarted, "With --wait: \"started\" returns once the task has started; \"done\" waits until it finished and prints the agent's reply")
	f.DurationVar(&opts.timeout, "timeout", defaultTaskTimeout, "How long --wait waits before failing")
	f.Lookup("timeout").DefValue = taskTimeoutDefaults // one help line for both defaults
	f.BoolVar(&opts.json, "json", false, "Print the result as JSON")
	return cmd
}

func newTaskStatusCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "status <task-id>",
		Short: "Report a task's status once",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := parseTaskID(args[0])
			if err != nil {
				return err
			}
			return ctx.writeTaskResult(cmd, ctx.taskStatus(cmd.Context(), id), asJSON)
		},
	}
	cmd.Flags().BoolVar(&asJSON, "json", false, "Print the result as JSON")
	return cmd
}

func newTaskWaitCommand(ctx *commandContext) *cobra.Command {
	opts := taskWaitOptions{timeout: defaultTaskTimeout}
	cmd := &cobra.Command{
		Use:   "wait <task-id>",
		Short: "Wait until a task has started, failed, or needs the user",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := parseTaskID(args[0])
			if err != nil {
				return err
			}
			if opts.timeout <= 0 {
				return usageError{fmt.Errorf("--timeout must be positive")}
			}
			untilDone, err := parseTaskUntil(cmd, opts.until, &opts.timeout)
			if err != nil {
				return err
			}
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			if untilDone {
				return ctx.writeTaskDoneResult(cmd, ctx.waitTaskDone(runCtx, taskResult{TaskID: id.String()}, opts.timeout), opts.json)
			}
			res := ctx.waitTask(runCtx, taskResult{TaskID: id.String()}, opts.timeout)
			return ctx.writeTaskResult(cmd, res, opts.json)
		},
	}
	cmd.Flags().StringVar(&opts.until, "until", taskUntilStarted, "\"started\" returns once the task has started; \"done\" waits until it finished and prints the agent's reply")
	cmd.Flags().DurationVar(&opts.timeout, "timeout", defaultTaskTimeout, "How long to wait before failing")
	cmd.Flags().Lookup("timeout").DefValue = taskTimeoutDefaults
	cmd.Flags().BoolVar(&opts.json, "json", false, "Print the result as JSON")
	return cmd
}

// taskID names the session that runs a task and, for a task sent to a
// running session (the orchestrator), the conversation turn that carries it.
// It prints as "<session>" or "<session>:<turn>".
type taskID struct {
	session string
	turn    string
	// latest selects the session's most recent turn instead of its first.
	// Used for the workers an orchestrator task started (never printed): an
	// orchestrator can send a worker follow-up work after its first turn.
	latest bool
	// untilDone reads the task as `--until done` does (never printed): the
	// workers its orchestrator's report-answer turns start count too, and a
	// session whose background tasks still run is not done.
	untilDone bool
}

// terminalTaskTurnPrefix marks a task sent to a terminal (TUI) session, which
// has no turn ids: "<session>:tui-<unix ms>" is the first turn the session
// recorded at or after that moment.
const terminalTaskTurnPrefix = "tui-"

// taskTerminalBootWait is how long a freshly started terminal orchestrator
// is given to boot before a brief is typed into it.
var taskTerminalBootWait = 15 * time.Second

func (id taskID) terminalSince() (time.Time, bool) {
	rest, ok := strings.CutPrefix(id.turn, terminalTaskTurnPrefix)
	if !ok {
		return time.Time{}, false
	}
	ms, _, _ := strings.Cut(rest, "-")
	n, err := strconv.ParseInt(ms, 10, 64)
	if err != nil {
		return time.Time{}, false
	}
	return time.UnixMilli(n), true
}

// terminalBriefFingerprint returns the "<len>-<hash>" part of a terminal task
// id, which identifies the brief's own turn in history. Older ids have none.
func (id taskID) terminalBriefFingerprint() (length int, hash string, ok bool) {
	rest, found := strings.CutPrefix(id.turn, terminalTaskTurnPrefix)
	if !found {
		return 0, "", false
	}
	parts := strings.Split(rest, "-")
	if len(parts) != 3 {
		return 0, "", false
	}
	n, err := strconv.Atoi(parts[1])
	if err != nil || n <= 0 {
		return 0, "", false
	}
	return n, parts[2], true
}

// briefFingerprintEdge is how much of each end of a brief its fingerprint
// hashes on its own, so a recorder's shortened copy (its start, a marker, its
// end) can still be recognised.
const briefFingerprintEdge = 1024

// recorderTruncationMarker is what turn recorders put where they cut a long
// request (hooks.go capHookText).
const recorderTruncationMarker = "\n[... truncated by AO ...]\n"

// canonicalBrief is a brief as turn recorders store it, with control
// characters other than tab and newlines removed (as the daemon delivers it)
// and surrounding space trimmed. It trims on both sides of sanitizing, so a
// recorded request canonicalizes to itself.
func canonicalBrief(text string) string {
	return strings.TrimSpace(domain.SanitizeControlChars(strings.TrimSpace(text)))
}

// briefHash is the fingerprint of a canonical brief: a short hash of the whole
// text, then of its first and of its last briefFingerprintEdge bytes.
func briefHash(canonical string) string {
	short := func(s string) string { sum := sha256.Sum256([]byte(s)); return hex.EncodeToString(sum[:4]) }
	head := canonical[:min(len(canonical), briefFingerprintEdge)]
	tail := canonical[len(canonical)-min(len(canonical), briefFingerprintEdge):]
	return short(canonical) + short(head) + short(tail)
}

// turnCarriesBrief reports whether a recorded request is the complete brief:
// the same text, or, for a brief longer than a recorder keeps, a shortened copy
// with the same start and end. A request that only contains the brief, or extends it,
// does not match.
func turnCarriesBrief(request string, length int, hash string) bool {
	_, ok := recordedBrief(request, length, hash)
	return ok
}

// recordedBrief returns the part of a recorded request that carries the
// brief, and whether it does (see turnCarriesBrief).
func recordedBrief(request string, length int, hash string) (string, bool) {
	request = canonicalBrief(request)
	if matchesBriefFingerprint(request, length, hash) {
		return request, true
	}
	// The one header Orchestrator puts in front of a message from another
	// session (`[from <session>] `, as `ao send` writes it) is not the brief.
	if m := senderHeader.FindStringIndex(request); m != nil {
		if rest := request[m[1]:]; matchesBriefFingerprint(rest, length, hash) {
			return rest, true
		}
	}
	if rest := domain.WithoutRelayHeader(request); rest != request && matchesBriefFingerprint(rest, length, hash) {
		return rest, true
	}
	return "", false
}

// senderHeader is the `[from <session-id>]` prefix `ao send` writes.
var senderHeader = regexp.MustCompile(`^\[from [A-Za-z0-9_.-]+\][ \t]*\n?`)

func matchesBriefFingerprint(request string, length int, hash string) bool {
	if len(hash) != 24 {
		return false
	}
	if len(request) == length {
		return briefHash(request) == hash
	}
	// A recorder's shortened copy keeps the brief's start and end around its
	// marker: both ends must match, not a shared start alone.
	if len(request) >= length || length <= 2*briefFingerprintEdge ||
		len(request) < 2*briefFingerprintEdge+len(recorderTruncationMarker) ||
		!strings.Contains(request, recorderTruncationMarker) {
		return false
	}
	got := briefHash(request)
	return got[8:] == hash[8:]
}

func (id taskID) String() string {
	if id.turn == "" {
		return id.session
	}
	return id.session + ":" + id.turn
}

func parseTaskID(raw string) (taskID, error) {
	raw = strings.TrimSpace(raw)
	session, turn, hasTurn := strings.Cut(raw, ":")
	session, turn = strings.TrimSpace(session), strings.TrimSpace(turn)
	if !sessionIDPattern.MatchString(session) || hasTurn && turn == "" {
		return taskID{}, usageError{fmt.Errorf("invalid task id %q: expected <session-id> or <session-id>:<turn-id> as printed by `ao task start`", raw)}
	}
	return taskID{session: session, turn: turn}, nil
}

func (c *commandContext) writeTaskResult(cmd *cobra.Command, res taskResult, asJSON bool) error {
	res.Fix = c.onHost(res.Fix)
	if res.SessionIDs == nil {
		res.SessionIDs = []string{}
	}
	out := cmd.OutOrStdout()
	if asJSON {
		if res.sess != nil {
			res.URL = res.sess.URL
		}
		if err := writeJSON(out, res); err != nil {
			return err
		}
	} else if err := writeTaskLines(out, res); err != nil {
		return err
	}
	return taskResultExit(res)
}

// writeTaskLines prints a task result's status, sessions, route, picks and
// fix lines.
func writeTaskLines(out io.Writer, res taskResult) error {
	line := fmt.Sprintf("task %s: %s", res.TaskID, res.Status)
	if res.TaskID == "" {
		line = "task: " + res.Status
	}
	if res.Reason != "" {
		line += " (" + res.Reason + ")"
	}
	if _, err := fmt.Fprintln(out, line); err != nil {
		return err
	}
	if len(res.SessionIDs) > 0 {
		if _, err := fmt.Fprintf(out, "  sessions: %s\n", strings.Join(res.SessionIDs, ", ")); err != nil {
			return err
		}
	}
	if res.route != "" {
		if _, err := fmt.Fprintf(out, "  %s\n", res.route); err != nil {
			return err
		}
	}
	for _, pick := range []struct {
		what string
		p    *taskPick
	}{{"agent", res.Agent}, {"model", res.Model}, {"effort", res.Effort}} {
		if pick.p == nil {
			continue
		}
		if _, err := fmt.Fprintf(out, "  %s: %s\n", pick.what, pick.p); err != nil {
			return err
		}
	}
	if res.Fix != "" {
		if _, err := fmt.Fprintf(out, "  fix: %s\n", res.Fix); err != nil {
			return err
		}
	}
	return nil
}

// taskResultExit maps a task result to its exit code.
func taskResultExit(res taskResult) error {
	msg := res.Reason
	if res.Fix != "" {
		msg += "; " + res.Fix
	}
	switch res.Status {
	case taskStatusFailed:
		return taskExitError{code: taskExitFailed, msg: "task failed: " + msg, cause: res.cause}
	case taskStatusNeedsInput:
		return taskExitError{code: taskExitNeedsInput, msg: "task is waiting on you: " + msg}
	}
	if res.untilDoneTimedOut {
		// Still in progress when the wait ended: never a retry.
		return taskExitError{code: taskExitStillQueued, msg: "task still in progress: " + msg}
	}
	if res.waitTimedOut {
		// Submitted, not confirmed before --timeout ran out: never a retry.
		return taskExitError{code: taskExitStillQueued, msg: "task not confirmed in time: " + msg}
	}
	if res.waitInterrupted {
		// Same contract as a queued timeout: submitted, not yet confirmed,
		// and must not be started again.
		return taskExitError{code: taskExitStillQueued, msg: "task wait interrupted: " + msg}
	}
	return nil
}

// taskRoute decides whether a task goes to one worker. A route flag wins;
// without one, a coding agent running the command (detected from its
// environment) gets one worker, which skips the orchestrator's planning turn,
// and a person gets the orchestrator. routed names the detected agent when
// that default chose the worker.
func taskRoute(worker, orchestrator bool) (toWorker bool, routed string, err error) {
	switch {
	case worker && orchestrator:
		return false, "", usageError{errors.New("--worker and --orchestrator cannot be used together")}
	case worker:
		return true, "", nil
	case orchestrator:
		return false, "", nil
	}
	if match, ok := registry.DetectCaller(os.Getenv); ok {
		return true, string(match.Harness), nil
	}
	return false, "", nil
}

// agentRouteLine tells a coding agent why its task went to one worker and how
// to have the orchestrator plan it instead.
func agentRouteLine(agent string) string {
	return "route: one worker (the default when a coding agent, here " + agent + ", runs this; pass --orchestrator to have the orchestrator plan it)"
}

func failedTask(id string, sessions []string, reason, fix string) taskResult {
	return taskResult{Status: taskStatusFailed, TaskID: id, SessionIDs: sessions, Reason: reason, Fix: fix}
}

func (r taskResult) withCause(err error) taskResult {
	r.cause = err
	return r
}

func (r taskResult) withSession(known *taskSession) taskResult {
	r.sess = cmp.Or(r.sess, known)
	return r
}

// startTask creates the task and returns its first status. Usage errors
// (such as an ambiguous project) come back as the error; every other failure
// is a failed result so --json callers always get the same shape.
func (c *commandContext) startTask(ctx context.Context, brief string, opts taskStartOptions) (taskResult, *projectConfig, error) {
	project, err := c.resolveTaskProject(ctx, opts.project)
	var ue usageError
	if errors.As(err, &ue) {
		return taskResult{}, nil, err
	}
	if err != nil {
		return failedTask("", nil, err.Error(), "").withCause(err), nil, nil
	}
	return c.createTask(ctx, project, brief, opts), project.Config, nil
}

type taskPick struct {
	Value  string `json:"value"`
	Source string `json:"source"`
}

func (p taskPick) String() string {
	switch {
	case p.Value == "":
		return p.Source
	case p.Source == "":
		return p.Value
	}
	return p.Value + " (" + p.Source + ")"
}

func taskPicks(sess taskSession, cfg *projectConfig, opts taskStartOptions) (agent, model, effort taskPick) {
	if cfg == nil {
		cfg = &projectConfig{}
	}
	role := cfg.Worker
	agent.Value = sess.Harness
	switch {
	case !opts.worker:
	case strings.TrimSpace(opts.agent) != "":
		agent.Source = "--agent"
	case role.Agent == sess.Harness:
		agent.Source = "project worker agent"
	}
	roleApplies := role.Agent == "" || role.Agent == sess.Harness
	pick := func(what, value, roleValue, projectValue string) taskPick {
		p := taskPick{Value: value}
		switch {
		case value == "":
			p.Source = "agent default"
		case !opts.worker:
		case roleApplies && value == roleValue:
			p.Source = "project worker " + what
		case value == projectValue:
			p.Source = "project " + what
		}
		return p
	}
	model = pick("model", sess.Model, role.AgentConfig.Model, cfg.AgentConfig.Model)
	if sess.ModelPending {
		model = taskPick{Source: "pending"}
	}
	return agent, model, pick("effort", sess.Effort, role.AgentConfig.Effort, cfg.AgentConfig.Effort)
}

func (c *commandContext) createTask(ctx context.Context, project projectDetails, brief string, opts taskStartOptions) (created taskResult) {
	workerAgent := strings.TrimSpace(opts.agent)
	if workerAgent == "" && project.Config != nil {
		workerAgent = strings.TrimSpace(project.Config.Worker.Agent)
	}
	probed := map[string]bool{}
	// The fix for an unsupported agent names where that agent came from: the
	// --agent flag (worker path only) or the project setting that supplied it.
	settingFix := func(flag string) string {
		return fmt.Sprintf("pick a supported agent from `ao agent ls` and set it with `ao project set-config %s %s <agent>`", project.ID, flag)
	}
	workerFix := settingFix("--worker-agent")
	if opts.worker && strings.TrimSpace(opts.agent) != "" {
		workerFix = "pick a supported agent from `ao agent ls` and pass it with `--worker --agent <agent>`"
	}
	probe := func(agent, unsupportedFix string) *taskResult {
		if agent == "" || probed[agent] || c.onCloud() {
			return nil
		}
		probed[agent] = true
		if !c.dryRun {
			return c.preflightTaskAgent(ctx, agent, unsupportedFix)
		}
		path := "/api/v1/agents/" + url.PathEscape(agent) + "/probe"
		verdict, err := c.accessVerdict(ctx, http.MethodPost, path, nil, nil)
		if err != nil {
			res := failedTask("", nil, fmt.Sprintf("check agent %s: %s", agent, err.Error()), "").withCause(err)
			return &res
		}
		if !verdict.Allowed {
			_ = c.reportVerdict(http.MethodPost, path, verdict)
			return &taskResult{}
		}
		return nil
	}
	preflight := func(agent string) *taskResult { return probe(agent, workerFix) }

	if opts.worker {
		if res := preflight(workerAgent); res != nil {
			return *res
		}
		var out struct {
			WorkerID string `json:"workerId"`
		}
		req := struct {
			ClientRequestID string `json:"clientRequestId"`
			ProjectID       string `json:"projectId"`
			Brief           string `json:"brief"`
			Agent           string `json:"agent,omitempty"`
			BaseBranch      string `json:"baseBranch,omitempty"`
		}{ClientRequestID: newTaskClientMessageID(), ProjectID: project.ID, Brief: brief, Agent: strings.TrimSpace(opts.agent), BaseBranch: strings.TrimSpace(opts.base)}
		// The desktop's new-task route: one worker, named from the brief.
		err := c.postSetupJSON(ctx, "orchestrators/delegate", req, &out)
		var apiErr apiResponseError
		lostReply := err != nil && !errors.As(err, &apiErr)
		if lostReply && ctx.Err() == nil {
			// The daemon may have started the worker before the reply was
			// lost. The same client request id returns that worker instead of
			// starting a second one.
			err = c.postSetupJSON(ctx, "orchestrators/delegate", req, &out)
		}
		switch {
		case err != nil && lostReply:
			// After a lost reply, even an API error on the retry (such as a
			// request record not yet committed) leaves it unknown whether the
			// worker started, so keep the recovery handle.
			return failedTask("", nil, fmt.Sprintf("could not confirm that the worker started (client request id %s): %s", req.ClientRequestID, err.Error()),
				"check `ao session ls` before starting the task again, so it does not run twice").withCause(err)
		case errors.As(err, &apiErr):
			return c.unsupportedModelFix(ctx, project, "worker", workerAgent, err, c.taskAPIFailure(ctx, nil, workerAgent, "start worker", err))
		case err != nil:
			return failedTask("", nil, fmt.Sprintf("could not confirm that the worker started (client request id %s): %s", req.ClientRequestID, err.Error()),
				"check `ao session ls` before starting the task again, so it does not run twice").withCause(err)
		}
		if strings.TrimSpace(out.WorkerID) == "" {
			return failedTask("", nil, "daemon returned no worker id", "")
		}
		return c.createdTaskStatus(ctx, taskID{session: out.WorkerID})
	}

	// The orchestrator's own agent is checked after POST /orchestrators names
	// the session that will run the brief: an existing orchestrator may run a
	// different agent than the one the project now saves.
	if res := preflight(workerAgent); res != nil {
		return *res
	}
	var ensured struct {
		Orchestrator struct {
			ID string `json:"id"`
		} `json:"orchestrator"`
	}
	if err := c.postSetupJSON(ctx, "orchestrators", spawnOrchestratorAPIRequest{ProjectID: project.ID}, &ensured); err != nil {
		agent := ""
		if project.Config != nil {
			agent = strings.TrimSpace(project.Config.Orchestrator.Agent)
		}
		return c.unsupportedModelFix(ctx, project, "orchestrator", agent, err, c.taskAPIFailure(ctx, nil, agent, "start orchestrator", err))
	}
	orchestratorID := strings.TrimSpace(ensured.Orchestrator.ID)
	if orchestratorID == "" {
		return failedTask("", nil, "daemon returned no orchestrator id", "")
	}
	sessions := []string{orchestratorID}
	sess, err := c.fetchTaskSession(ctx, orchestratorID)
	if err != nil {
		return failedTask("", sessions, err.Error(), "").withCause(err)
	}
	defer func() { created = created.withSession(&sess) }()
	orchestratorFix := settingFix("--orchestrator-agent") + fmt.Sprintf("; the setting applies to new orchestrators only, so archive the running one (`ao session kill %s`) before starting the task again", orchestratorID)
	if res := probe(sess.Harness, orchestratorFix); res != nil {
		res.SessionIDs = sessions
		return *res
	}

	message := brief
	var sent struct {
		TurnID string `json:"turnId"`
	}
	messagePath := "sessions/" + url.PathEscape(orchestratorID) + "/conversation/messages"
	clientMessageID := newTaskClientMessageID()
	body := conversationMessageAPIRequest{Text: message, ClientMessageID: clientMessageID}
	sendErr := c.postJSON(ctx, messagePath, body, &sent)
	var apiErr apiResponseError
	lostReply := sendErr != nil && !errors.As(sendErr, &apiErr)
	if lostReply && ctx.Err() == nil {
		// The daemon may have accepted the message before the reply was lost.
		// The same client message id makes this retry idempotent: it returns
		// the turn the first attempt created instead of starting a second one.
		sendErr = c.postJSON(ctx, messagePath, body, &sent)
	}
	if errors.As(sendErr, &apiErr) && apiErr.ErrorBody.Code == "SESSION_MODE_MISMATCH" {
		// A terminal (TUI) orchestrator has no chat turns: deliver the task as
		// `ao send` does and follow the session's activity instead.
		// Same attribution as `ao send`: an agent inside a session names itself;
		// anything else is the user's own message.
		sender := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
		// A terminal orchestrator that was just started may still be booting,
		// and a brief typed before its prompt is ready is left unsubmitted.
		// Nothing in the session reports readiness, so give a fresh one its
		// boot time first.
		if !sess.CreatedAt.IsZero() {
			if wait := taskTerminalBootWait - c.deps.Now().Sub(sess.CreatedAt); wait > 0 {
				c.deps.Sleep(wait)
				if err := ctx.Err(); err != nil {
					return failedTask("", sessions, "interrupted before the task was sent: "+err.Error(), "").withCause(err)
				}
			}
		}
		sentAt := c.deps.Now()
		// The id carries the send time and the brief's fingerprint, so status
		// matches the brief's own turn, not other work recorded after the send.
		canonical := canonicalBrief(message)
		id := taskID{session: orchestratorID, turn: fmt.Sprintf("%s%d-%d-%s", terminalTaskTurnPrefix, sentAt.UnixMilli(), len(canonical), briefHash(canonical))}
		err := c.postJSON(ctx, "sessions/"+url.PathEscape(orchestratorID)+"/send", sendAPIRequest{Message: message, SenderSessionID: sender, UserAuthored: sender == ""}, nil)
		if errors.As(err, &apiErr) && apiErr.ErrorBody.Code == "SESSION_DELIVERY_UNCONFIRMED" {
			// The brief is in the terminal's composer but not submitted.
			// Sending it again would be refused (composer busy) or doubled.
			fix := fmt.Sprintf("open session %s in the Orchestrator app and submit the brief waiting in its terminal (`ao session get %s` shows it), then follow it with `ao task wait %s`", orchestratorID, orchestratorID, id)
			if sess.Harness != "" {
				fix += "; if " + sess.Harness + " is not signed in, " + strings.TrimSuffix(c.signInFix(ctx, sess.Harness), ", then retry") + " first"
			}
			return taskResult{Status: taskStatusStarting, TaskID: id.String(), SessionIDs: sessions, waitTimedOut: true,
				Reason: fmt.Sprintf("the brief was typed into orchestrator %s's terminal, but the agent did not submit it (%s); it was delivered, so do not start the task again", orchestratorID, err.Error()),
				Fix:    fix, sess: &sess}
		}
		if err != nil && !errors.As(err, &apiErr) {
			// The daemon may have taken the brief before the reply was lost, and
			// this send has no client id to retry it with safely.
			return taskResult{Status: taskStatusStarting, TaskID: id.String(), SessionIDs: sessions, waitTimedOut: true,
				Reason: fmt.Sprintf("could not confirm that orchestrator %s received the task: %s; it may have, so do not start it again", orchestratorID, err.Error()),
				Fix:    fmt.Sprintf("check `ao session history %s` (or follow it with `ao task wait %s`) before starting the task again", orchestratorID, id), sess: &sess}
		}
		if err != nil {
			return c.taskAPIFailure(ctx, sessions, sess.Harness, "send task to orchestrator", err)
		}
		// The task is the first turn the terminal session records from now on.
		return c.createdTaskStatus(ctx, id)
	}
	switch {
	case errors.As(sendErr, &apiErr) && !lostReply:
		return c.taskAPIFailure(ctx, sessions, sess.Harness, "send task to orchestrator", sendErr)
	case sendErr != nil:
		// No task id: a bare session id would name the orchestrator's other turns.
		return failedTask("", sessions, fmt.Sprintf("could not confirm that orchestrator %s received the task (client message id %s): %s", orchestratorID, clientMessageID, sendErr.Error()),
			fmt.Sprintf("check `ao session history %s` before starting the task again, so it is not sent twice", orchestratorID)).withCause(sendErr)
	case strings.TrimSpace(sent.TurnID) == "":
		// Accepted but unnamed: the task may still run, so this must not read as
		// "nothing was created".
		return failedTask("", sessions, fmt.Sprintf("orchestrator %s accepted the task but the daemon returned no turn id, so no task id can be reported; the task may still run (client message id %s)", orchestratorID, clientMessageID),
			fmt.Sprintf("check `ao session history %s` before starting the task again, so it does not run twice", orchestratorID))
	}
	return c.createdTaskStatus(ctx, taskID{session: orchestratorID, turn: strings.TrimSpace(sent.TurnID)})
}

// spawnOrchestratorAPIRequest mirrors the daemon's SpawnOrchestratorRequest
// for POST /orchestrators, which returns the project's orchestrator and
// starts it only when there is none.
type spawnOrchestratorAPIRequest struct {
	ProjectID string `json:"projectId"`
}

func newTaskClientMessageID() string {
	return "ao-task-" + uuid.NewString()
}

func (c *commandContext) resolveTaskProject(ctx context.Context, explicit string) (projectDetails, error) {
	if id := strings.TrimSpace(explicit); id != "" {
		return c.fetchProjectDetails(ctx, id)
	}
	if c.onCloud() {
		return projectDetails{}, usageError{fmt.Errorf("--project is required with --host cloud; list Cloud projects with `ao project ls%s`", c.hostFlags())}
	}
	if id := strings.TrimSpace(os.Getenv("AO_PROJECT_ID")); id != "" {
		return c.fetchProjectDetails(ctx, id)
	}
	project, ok, err := c.resolveProjectFromCWD(ctx)
	if err != nil {
		return projectDetails{}, err
	}
	if !ok {
		cwd, _ := os.Getwd()
		return projectDetails{}, usageError{fmt.Errorf("no registered project contains %s; pass --project or register it with `ao project add --path <repo>`", cwd)}
	}
	return project, nil
}

// signInErrorCodes are daemon error codes that a fresh agent sign-in fixes.
var signInErrorCodes = map[string]bool{
	"AGENT_ACCOUNT_DEFAULT_UNUSABLE": true,
	"AGENT_ACCOUNT_SIGNED_OUT":       true,
	"AGENT_ACCOUNT_KEY_REJECTED":     true,
}

func (c *commandContext) taskAPIFailure(ctx context.Context, sessions []string, agent, action string, err error) taskResult {
	var apiErr apiResponseError
	if errors.As(err, &apiErr) && signInErrorCodes[apiErr.ErrorBody.Code] {
		return failedTask("", sessions, fmt.Sprintf("%s: %s", action, err.Error()), c.signInFix(ctx, agent)).withCause(err)
	}
	return failedTask("", sessions, fmt.Sprintf("%s: %s", action, err.Error()), "").withCause(err)
}

// unsupportedModelFix gives a spawn the daemon refused for its model
// (UNSUPPORTED_MODEL) a fix. No session exists to switch, so it names the
// setting the model came from, with the first model the agent lists for this
// account. A role's own model overrides the project's, so when the role has
// one, changing the project's model would not help.
func (c *commandContext) unsupportedModelFix(ctx context.Context, project projectDetails, role, agent string, err error, res taskResult) taskResult {
	projectID := project.ID
	var apiErr apiResponseError
	if res.Fix != "" || !errors.As(err, &apiErr) || apiErr.ErrorBody.Code != "UNSUPPORTED_MODEL" {
		return res
	}
	agent = strings.TrimSpace(agent)
	// The daemon applies a role's own model only when the role names no agent
	// or names this one (effectiveAgentConfig); otherwise the refused model is
	// the project's.
	roleModel, refused := "", ""
	if project.Config != nil {
		ro := project.Config.Worker
		if role == "orchestrator" {
			ro = project.Config.Orchestrator
		}
		if roleAgent := strings.TrimSpace(ro.Agent); roleAgent == "" || agent == "" || roleAgent == agent {
			roleModel = ro.AgentConfig.Model
		}
		refused = strings.TrimSpace(project.Config.AgentConfig.Model)
	}
	if rm := strings.TrimSpace(roleModel); rm != "" {
		refused = rm
	}
	model := "<model>"
	if agent != "" {
		if catalog, err := c.fetchAgentModels(ctx, agent, projectID); err == nil {
			// Never suggest the model that was just refused.
			if ids := catalog.usable(refused); len(ids) > 0 {
				model = ids[0]
			}
		}
	}
	if roleModel = strings.TrimSpace(roleModel); roleModel != "" {
		res.Fix = fmt.Sprintf("the project's %s model, %s, overrides the project model: change it to one this account can use, such as %s, in the project's settings in the Orchestrator app, then start the task again", role, roleModel, model)
	} else {
		res.Fix = fmt.Sprintf("set a model this account can use with `ao project set-config %s --model %s`, then start the task again", projectID, model)
	}
	if agent != "" {
		res.Fix += fmt.Sprintf("; `ao agent models %s` lists them", agent)
	}
	return res
}

// preflightTaskAgent re-checks an agent's sign-in now. Only a definite answer
// stops the task: "configured" and "unknown" go ahead, and the first turn is
// the authoritative check.
func (c *commandContext) preflightTaskAgent(ctx context.Context, agent, unsupportedFix string) *taskResult {
	var probe struct {
		Agent struct {
			AuthStatus string `json:"authStatus"`
		} `json:"agent"`
		Supported bool `json:"supported"`
		Installed bool `json:"installed"`
	}
	if err := c.postJSON(ctx, "agents/"+url.PathEscape(agent)+"/probe", struct{}{}, &probe); err != nil {
		res := failedTask("", nil, fmt.Sprintf("check agent %s: %s", agent, err.Error()), "").withCause(err)
		return &res
	}
	switch {
	case !probe.Supported:
		res := failedTask("", nil, fmt.Sprintf("agent %q is not supported by this Orchestrator", agent), unsupportedFix)
		return &res
	case !probe.Installed:
		res := failedTask("", nil, fmt.Sprintf("agent %q is not installed", agent), fmt.Sprintf("install the %s CLI, then retry", agent))
		return &res
	case probe.Agent.AuthStatus == "unauthorized":
		res := failedTask("", nil, fmt.Sprintf("agent %q is not signed in", agent), c.signInFix(ctx, agent))
		res.Reason += " (auth_required)"
		return &res
	}
	return nil
}

// signInFix names the agent's own login command from the daemon's auth plans.
func (c *commandContext) signInFix(ctx context.Context, agent string) string {
	agent = strings.TrimSpace(agent)
	if agent == "" {
		return "sign the agent in, then retry"
	}
	var plans struct {
		Plans []struct {
			AgentID          string `json:"agentId"`
			DisplayCommand   string `json:"displayCommand"`
			Guidance         string `json:"guidance"`
			DocumentationURL string `json:"documentationUrl"`
		} `json:"plans"`
	}
	// Guidance is optional and has its own short budget, so it can never use
	// up a wait's deadline and turn a confirmed failure into a timeout.
	planCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), taskGuidanceTimeout)
	defer cancel()
	if err := c.getJSON(planCtx, "agents/auth-plans", &plans); err == nil {
		for _, plan := range plans.Plans {
			if plan.AgentID != agent {
				continue
			}
			switch {
			case strings.TrimSpace(plan.DisplayCommand) != "":
				return fmt.Sprintf("run `%s`, then retry", strings.TrimSpace(plan.DisplayCommand))
			case strings.TrimSpace(plan.Guidance) != "":
				return strings.TrimSpace(plan.Guidance)
			case strings.TrimSpace(plan.DocumentationURL) != "":
				return fmt.Sprintf("sign %s in (see %s), then retry", agent, strings.TrimSpace(plan.DocumentationURL))
			}
		}
	}
	return fmt.Sprintf("sign %s in, then retry", agent)
}

// taskSession is the part of GET /sessions/{id} a task status needs.
type taskSession struct {
	ID             string    `json:"id"`
	ProjectID      string    `json:"projectId"`
	URL            string    `json:"url"`
	CreatedAt      time.Time `json:"createdAt"`
	Harness        string    `json:"harness"`
	Model          string    `json:"model"`
	ModelPending   bool      `json:"modelPending"`
	Effort         string    `json:"effort"`
	Mode           string    `json:"mode"`
	IsTerminated   bool      `json:"isTerminated"`
	ProvisionState string    `json:"provisionState"`
	ProvisionError string    `json:"provisionError"`
	// LastTerminalTurnError is the error a terminal session's newest turn
	// ended on, as the agent reported it ("model_not_found: ..."). An older
	// daemon does not send it.
	LastTerminalTurnError string `json:"lastTerminalTurnError"`
	// Status is the daemon's derived status; "no_signal" marks a terminal
	// session whose agent has reported no activity since it started.
	Status   string `json:"status"`
	Activity struct {
		State          string    `json:"state"`
		LastActivityAt time.Time `json:"lastActivityAt"`
	} `json:"activity"`
}

type taskTurn struct {
	ID            string     `json:"id"`
	State         string     `json:"state"`
	RequestedAt   time.Time  `json:"requestedAt"`
	StartedAt     *time.Time `json:"startedAt"`
	RetryOfTurnID string     `json:"retryOfTurnId"`
	ErrorMessage  string     `json:"errorMessage"`
	FailureCode   string     `json:"failureCode"`
}

type taskActivity struct {
	ID           string         `json:"id"`
	TurnID       string         `json:"turnId"`
	ActivityKind string         `json:"activityKind"`
	Status       string         `json:"status"`
	Detail       map[string]any `json:"detail"`
}

// taskMessage is the part of a conversation message a task's reply needs.
type taskMessage struct {
	ID              string `json:"id"`
	TurnID          string `json:"turnId"`
	Sequence        int64  `json:"sequence"`
	Role            string `json:"role"`
	Origin          string `json:"origin"`
	SenderSessionID string `json:"senderSessionId"`
	Text            string `json:"text"`
}

type taskBatchedDelivery struct {
	TurnID              string `json:"turnId"`
	DeliveredWithTurnID string `json:"deliveredWithTurnId"`
}

// taskConversation is the part of GET /sessions/{id}/conversation a task
// status needs.
type taskConversation struct {
	HasMoreBefore     bool                  `json:"hasMoreBefore"`
	OldestSequence    int64                 `json:"oldestSequence"`
	BatchedDeliveries []taskBatchedDelivery `json:"batchedDeliveries"`
	Turns             []taskTurn            `json:"turns"`
	Messages          []taskMessage         `json:"messages"`
	Activities        []taskActivity        `json:"activities"`
}

// finalReply is the text and sequence of the last assistant message of a
// turn (sequence -1 when there is none).
func (conv *taskConversation) finalReply(turnID string) (string, int64) {
	reply, seq := "", int64(-1)
	for _, msg := range conv.Messages {
		if msg.TurnID == turnID && msg.Role == "assistant" && strings.TrimSpace(msg.Text) != "" && msg.Sequence >= seq {
			reply, seq = msg.Text, msg.Sequence
		}
	}
	return reply, seq
}

// taskFollowUp describes the orchestrator turns that its workers' reports
// started after the task's own turn.
type taskFollowUp struct {
	// pending names a follow-up turn that is still queued or running.
	pending string
	// reply and replySequence are the last reply of a finished follow-up turn.
	reply         string
	replySequence int64
	// failed names a follow-up turn that failed, was interrupted or was
	// cancelled before it answered.
	failed string
	// asks names a running follow-up turn that waits on the user's answer or
	// approval.
	asks string
	// spawned are the workers the follow-up turns started; spawnedCurrent
	// leaves out those of a follow-up attempt a retry superseded.
	spawned, spawnedCurrent []string
	// released are workers that finished their part of this task (a report
	// turn answered their done report) and were then given other work.
	released map[string]bool
}

// workerStartedAfter says whether a worker's latest turn was requested while
// a given orchestrator turn ran: after from and, when until is not zero,
// before until (when the orchestrator's next turn started). ok is false when
// that cannot be read.
type workerStartedAfter func(worker string, from, until time.Time) (during, ok bool)

// workerReportState is what the daemon's report list says about a task's
// workers' reports.
type workerReportState struct {
	// pending: workers with a report not yet delivered to the orchestrator.
	pending []string
	// undelivered: workers whose report the daemon gave up on.
	undelivered []string
	// known: the daemon reports delivery state (some report carries it).
	known bool
	// tracked: the daemon records the turn each report is delivered into.
	tracked bool
	// allReported: every worker has a final report (done, needs input or
	// stuck) that reached the orchestrator.
	allReported bool
	// answered: allReported, and the daemon named the orchestrator turn each
	// of those reports went into, and every such turn has finished.
	answered bool
	// readFailed: the list could not be read.
	readFailed bool
	// unseen: workers whose acknowledged report names an orchestrator turn
	// the conversation read does not show yet (the report list was read
	// after it): that turn may still be answering.
	unseen []string
}

// reportRow is one report in the daemon's report list.
type reportRow struct {
	SessionID     string    `json:"sessionId"`
	State         string    `json:"state"`
	DeliveryState string    `json:"deliveryState"`
	CreatedAt     time.Time `json:"createdAt"`
	// DeliveredTurnID is the orchestrator turn the report went into, once
	// delivered. An older daemon does not send it.
	DeliveredTurnID string `json:"deliveredTurnId"`
}

// reportList is one read of a project's reports.
type reportList struct {
	rows []reportRow
	// read: the list was read. readFailed: the read failed for any reason but
	// a missing route (an older daemon without the route is neither).
	read, readFailed bool
	// tracked: the daemon records each delivered report's turn.
	tracked bool
}

// readReports reads the project's reports once per status reading, only those
// written since the task's turn was requested: earlier ones cannot belong to
// it. Other sessions' reports in that window are kept, since a turn that also
// carries them was shared with other work. An older daemon ignores since and
// returns them all, which reads the same.
func (c *commandContext) readReports(ctx context.Context, projectID string, since time.Time) reportList {
	if projectID == "" {
		return reportList{}
	}
	var out struct {
		Reports              []reportRow `json:"reports"`
		RecordsDeliveredTurn bool        `json:"recordsDeliveredTurn"`
	}
	query := url.Values{"projectId": {projectID}}
	if !since.IsZero() {
		// A margin for timestamps stored at a coarser precision.
		query.Set("since", since.Add(-reportSinceMargin).UTC().Format(time.RFC3339Nano))
	}
	if err := c.getJSON(ctx, "reports?"+query.Encode(), &out); err != nil {
		// A route an older daemon lacks says nothing is tracked. Any other
		// failure (a 503, a refusal, a body that does not decode) says nothing
		// at all, so completion stays provisional until a read succeeds.
		var apiErr apiResponseError
		missingRoute := errors.As(err, &apiErr) && (apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusMethodNotAllowed)
		return reportList{readFailed: !missingRoute}
	}
	return reportList{rows: out.Reports, read: true, tracked: out.RecordsDeliveredTurn}
}

// reportSinceMargin widens the report read's since bound.
const reportSinceMargin = time.Minute

// deliveredTurns maps each orchestrator turn to the reports the daemon
// delivered into it. ok is false when the list does not say this for every
// delivered report of workers (an older daemon that does not record delivery
// state or turns, or reports delivered before it recorded turns): then the
// turns' text is read instead.
func (l reportList) deliveredTurns(workers []string) (map[string][]workerReportLine, bool) {
	if !l.read {
		return nil, false
	}
	turns := map[string][]workerReportLine{}
	for _, r := range l.rows {
		if r.DeliveryState == "" && slices.Contains(workers, r.SessionID) {
			// A worker's row without delivery state (an older daemon) does
			// not say where its report went.
			return nil, false
		}
		if r.DeliveryState != "acknowledged" {
			continue
		}
		if r.DeliveredTurnID == "" {
			if slices.Contains(workers, r.SessionID) {
				return nil, false
			}
			continue
		}
		turns[r.DeliveredTurnID] = append(turns[r.DeliveredTurnID], workerReportLine{state: r.State, worker: r.SessionID})
	}
	return turns, true
}

// doneReporters names the sessions with a done report in the list, or nil
// when the list was not read (then report headers are taken as written).
func (l reportList) doneReporters() map[string]bool {
	if !l.read {
		return nil
	}
	done := map[string]bool{}
	for _, r := range l.rows {
		if r.State == "done" {
			done[r.SessionID] = true
		}
	}
	return done
}

// workerReports sums up the task's workers' reports in the list. An empty
// list, or one without delivery state (an older daemon), is not known, so
// the wait keeps its fixed settle time.
func (l reportList) workerReports(workers []string, readings []taskWorkerReport, conv *taskConversation) workerReportState {
	st := workerReportState{readFailed: l.readFailed, known: l.tracked, tracked: l.tracked}
	if !l.read {
		return st
	}
	since := map[string]time.Time{}
	for _, r := range readings {
		since[r.SessionID] = r.turnSince
	}
	reported := map[string]bool{}
	// answered: workers whose final report went into a turn that has finished.
	answered := map[string]bool{}
	for _, r := range l.rows {
		if r.DeliveryState != "" {
			st.known = true
		}
		if !slices.Contains(workers, r.SessionID) {
			continue
		}
		switch r.DeliveryState {
		case "pending", "claimed":
			if !slices.Contains(st.pending, r.SessionID) {
				st.pending = append(st.pending, r.SessionID)
			}
		case "failed", "abandoned":
			if !slices.Contains(st.undelivered, r.SessionID) {
				st.undelivered = append(st.undelivered, r.SessionID)
			}
		case "acknowledged":
			// A final report counts only for the worker's latest turn: one
			// written for an earlier turn says nothing about this one.
			t := since[r.SessionID]
			if t.IsZero() || r.CreatedAt.Before(t) {
				continue
			}
			// Any report delivered into a turn this reading does not show (a
			// final report or a checkpoint) may still be being answered.
			if r.DeliveredTurnID != "" && (conv == nil || conv.findTurn(r.DeliveredTurnID) < 0) && !slices.Contains(st.unseen, r.SessionID) {
				st.unseen = append(st.unseen, r.SessionID)
			}
			switch r.State {
			case "done", "needs_input", "stuck":
				reported[r.SessionID] = true
				if r.DeliveredTurnID != "" && conv.turnFinished(r.DeliveredTurnID) {
					answered[r.SessionID] = true
				}
			}
		}
	}
	st.allReported = st.known && len(st.pending) == 0
	st.answered = st.allReported
	for _, w := range workers {
		if !reported[w] {
			st.allReported = false
		}
		if !answered[w] {
			st.answered = false
		}
	}
	st.answered = st.answered && st.allReported && len(st.unseen) == 0
	return st
}

// workerReportsHeader starts the message the daemon sends an orchestrator
// with its workers' reports; each report links its worker as
// "(ao://sessions/<project>/<worker>)".
const workerReportsHeader = report.ReportsHeader

// workerReportsEnvelope opens the reports the daemon appends to a person's
// message when one arrives while reports wait for delivery, as
// "\n\n<ao-worker-reports>\n...\n</ao-worker-reports>" at the message's end.
const (
	workerReportsEnvelope      = report.ChatReportOpen
	workerReportsEnvelopeClose = report.ChatReportClose
)

// workerReportLine is one report in a worker-report message: its state and
// the worker it came from.
type workerReportLine struct{ state, worker string }

// parseWorkerReports reads the reports in a worker-report message, from each
// report's header line ("[state] [label](ao://sessions/<project>/<worker>)").
// Links inside a report's note are not headers and do not count.
func parseWorkerReports(text string) []workerReportLine {
	// Reports arrive as their own message, or appended to a person's next
	// message inside a <ao-worker-reports> envelope; only that part counts.
	// The daemon appends the envelope last, so the last opening tag before
	// the closing one at the end is it; an earlier mention of the tag in the
	// person's own text is not.
	if strings.HasSuffix(text, workerReportsEnvelopeClose) {
		if i := strings.LastIndex(text, "\n\n"+workerReportsEnvelope+"\n"); i >= 0 {
			text = text[i+len("\n\n"+workerReportsEnvelope+"\n") : len(text)-len(workerReportsEnvelopeClose)]
		}
	}
	if !strings.HasPrefix(strings.TrimSpace(text), workerReportsHeader) {
		return nil
	}
	var lines []workerReportLine
	for _, m := range workerReportHeaderLine.FindAllStringSubmatch(text, -1) {
		id, err := url.PathUnescape(m[2])
		if err != nil {
			id = m[2]
		}
		lines = append(lines, workerReportLine{state: m[1], worker: id})
	}
	return lines
}

// workerReportHeaderLine matches a report's header line; the label may hold
// escaped brackets.
var workerReportHeaderLine = regexp.MustCompile(`(?m)^\[([a-z_]+)\] \[(?:\\.|[^\]\\])*\]\(ao://sessions/[^/()\s]+/([^/()\s]+)\)`)

// classifyReportMessage says whether msg carries a report from one of
// workers (fromUs), whether it carries anything else (foreign: a person's
// message, or reports from other sessions), and which of workers reported
// done in it (only those confirmedDone lists, when it is not nil).
func classifyReportMessage(msg taskMessage, workers []string, confirmedDone map[string]bool) (fromUs, foreign bool, done []string) {
	if msg.Origin != "human" && slices.Contains(workers, msg.SenderSessionID) {
		fromUs = true
	}
	for _, line := range parseWorkerReports(msg.Text) {
		if !slices.Contains(workers, line.worker) {
			foreign = true
			continue
		}
		fromUs = true
		// A worker's note is copied into the message as written, so a
		// header-shaped line can appear in it; a done header counts only when
		// the report list has a done report from that worker.
		if line.state == "done" && (confirmedDone == nil || confirmedDone[line.worker]) && !slices.Contains(done, line.worker) {
			done = append(done, line.worker)
		}
	}
	if !fromUs || msg.Origin == "human" {
		foreign = true
	}
	return fromUs, foreign, done
}

// deliveredReportTurn reads one orchestrator turn by the reports the daemon
// delivered into it (or into turns batched into it, or the turns it retries): fromUs when it carries a
// report from one of workers, or a message one of them sent; foreign when it
// also carries something else (another session's report, or a person's
// message); done names workers whose done report it carries; reporting names
// every session it carries a report from.
func deliveredReportTurn(turnID string, sources []string, msgs []taskMessage, workers []string, delivered map[string][]workerReportLine) (fromUs, foreign bool, done, reporting []string) {
	lines := slices.Clone(delivered[turnID])
	for _, id := range sources {
		lines = append(lines, delivered[id]...)
	}
	for _, line := range lines {
		reporting = append(reporting, line.worker)
		if !slices.Contains(workers, line.worker) {
			foreign = true
			continue
		}
		fromUs = true
		if line.state == "done" && !slices.Contains(done, line.worker) {
			done = append(done, line.worker)
		}
	}
	for _, msg := range msgs {
		// The report list is read from shortly before the task's turn, so a
		// report written earlier and delivered into this turn has no row
		// here; its header in the turn's text still shows the other work.
		for _, line := range parseWorkerReports(msg.Text) {
			if !slices.Contains(workers, line.worker) {
				foreign = true
			}
		}
		switch {
		case msg.Origin == "human":
			foreign = true
		case slices.Contains(workers, msg.SenderSessionID):
			fromUs = true
		case msg.SenderSessionID != "":
			// Another session's message, even one a worker's report was
			// delivered with: what it starts may be that session's work.
			foreign = true
		case len(lines) == 0:
			// Neither a report nor one of the workers: other work.
			foreign = true
		}
	}
	return fromUs, foreign, done, reporting
}

// workerFollowUps reads the turns after turnID that carry reports from the
// task's workers. Turns that carry none, such as another task's brief, are
// skipped, not a stop: a report turn can come after them. The orchestrator
// often gives its final answer in a report turn. startedAfter tells whether a
// finished worker took up new work after a turn for other work arrived; nil
// releases it as soon as such a turn arrives.
//
// delivered, when not nil, names the reports the daemon delivered into each
// turn, and is what decides which turns carry this task's reports. Without
// it (an older daemon) the turns' text is read for report headers.
func (conv *taskConversation) workerFollowUps(turnID string, workers []string, confirmedDone map[string]bool, delivered map[string][]workerReportLine, startedAfter workerStartedAfter) taskFollowUp {
	out := taskFollowUp{replySequence: -1, released: map[string]bool{}}
	selected := -1
	for i, turn := range conv.Turns {
		if turn.ID == turnID {
			selected = i
		}
	}
	if selected < 0 {
		return out
	}
	// Scan from the first attempt of the task's retry chain: an earlier
	// attempt's report turns (which ran before the selected retry) can start
	// workers that are still this task's. The attempts themselves are the
	// task, not follow-ups.
	attempts := map[string]bool{}
	start := selected
	for i := selected; i >= 0 && !attempts[conv.Turns[i].ID]; {
		attempts[conv.Turns[i].ID] = true
		start = min(start, i)
		if conv.Turns[i].RetryOfTurnID == "" {
			break
		}
		i = conv.findTurn(conv.Turns[i].RetryOfTurnID)
	}
	// A report batched into another turn's input (a steer, or a queue drain)
	// is answered by that host turn: read it with the host's own messages.
	batched := map[string]bool{}
	hosted := map[string][]taskMessage{}
	hostedTurns := map[string][]string{}
	for _, b := range conv.BatchedDeliveries {
		if b.DeliveredWithTurnID == "" {
			continue
		}
		batched[b.TurnID] = true
		hostedTurns[b.DeliveredWithTurnID] = append(hostedTurns[b.DeliveredWithTurnID], b.TurnID)
		for _, msg := range conv.Messages {
			if msg.TurnID == b.TurnID && msg.Role == "user" {
				hosted[b.DeliveredWithTurnID] = append(hosted[b.DeliveredWithTurnID], msg)
			}
		}
	}
	accepted := maps.Clone(attempts)
	spawnedBy := map[string][]string{}
	superseded := map[string]bool{}
	doneIn := map[string][]string{}
	// finished: workers whose done report a completed report turn answered.
	// Once a turn for other work follows and the worker's latest turn started
	// after it, the worker is released: the orchestrator reused it for that
	// work, so its later reports are not this task's. A worker this task sent
	// more work before that turn (an answer to its done report) is still on
	// this task, so it is kept, and so is one whose turns cannot be read.
	finished := map[string]bool{}
	// sources: the turns whose delivered reports a turn carries: those
	// batched into it and, for a retry, the turns it copies. The daemon
	// records a report against the turn it went into, so a retry carries the
	// same reports with none recorded against its own id.
	sources := map[string][]string{}
	var order []string
	for i, turn := range conv.Turns[start+1:] {
		if batched[turn.ID] || attempts[turn.ID] {
			continue
		}
		// A report turn that ran before the selected attempt counts for the
		// workers it started, but its reply and outcome are older than the
		// selected attempt's own.
		earlier := start+1+i < selected
		eligible := slices.DeleteFunc(slices.Clone(workers), func(w string) bool { return out.released[w] })
		// ours: the turn carries a report from this task's workers (or retries
		// one that did). foreign: it also carries something else, so what it
		// starts may belong to that other work.
		ours, foreign := turn.RetryOfTurnID != "" && accepted[turn.RetryOfTurnID], false
		done := slices.Clone(doneIn[turn.RetryOfTurnID])
		msgs := slices.Clone(hosted[turn.ID])
		for _, msg := range conv.Messages {
			if msg.TurnID == turn.ID && msg.Role == "user" {
				msgs = append(msgs, msg)
			}
		}
		var reporting []string
		sources[turn.ID] = slices.Clone(hostedTurns[turn.ID])
		if turn.RetryOfTurnID != "" {
			sources[turn.ID] = append(append(sources[turn.ID], turn.RetryOfTurnID), sources[turn.RetryOfTurnID]...)
		}
		if delivered != nil {
			fromUs, other, d, r := deliveredReportTurn(turn.ID, sources[turn.ID], msgs, eligible, delivered)
			ours, foreign = ours || fromUs, foreign || other
			done = append(done, d...)
			reporting = r
		} else {
			for _, msg := range msgs {
				fromUs, other, d := classifyReportMessage(msg, eligible, confirmedDone)
				ours = ours || fromUs
				foreign = foreign || other
				done = append(done, d...)
				for _, line := range parseWorkerReports(msg.Text) {
					reporting = append(reporting, line.worker)
				}
			}
		}
		if foreign && turn.StartedAt != nil {
			// A turn with other work in it (on its own, or shared with this
			// task's reports) may reassign a finished worker to that work,
			// but only once it runs: a worker given work before then (by a
			// turn of this task still running ahead of it) is still this
			// task's. A queued turn has reassigned nothing yet.
			for w := range finished {
				if out.released[w] || slices.Contains(reporting, w) {
					continue
				}
				if startedAfter == nil {
					out.released[w] = true
				} else if during, ok := startedAfter(w, *turn.StartedAt, conv.nextStart(turn.ID)); ok && during {
					out.released[w] = true
				}
			}
		}
		if !ours {
			continue
		}
		accepted[turn.ID] = true
		doneIn[turn.ID] = done
		order = append(order, turn.ID)
		if turn.RetryOfTurnID != "" {
			superseded[turn.RetryOfTurnID] = true
		}
		for _, act := range conv.Activities {
			// Workers a turn shared with other work starts belong to that work.
			if !foreign && act.TurnID == turn.ID && act.ActivityKind == "ao_action" && detailString(act.Detail, "action") == "session.spawned" {
				if target := detailString(act.Detail, "targetSessionId"); target != "" && !slices.Contains(spawnedBy[turn.ID], target) {
					spawnedBy[turn.ID] = append(spawnedBy[turn.ID], target)
				}
			}
		}
		switch turn.State {
		case "queued", "running":
			if out.pending == "" {
				out.pending = turn.ID
			}
			if turn.State == "running" && out.asks == "" {
				for _, act := range conv.Activities {
					if (act.ActivityKind == "approval" || act.ActivityKind == "user_input") && act.Status == "pending" && act.TurnID == turn.ID {
						out.asks = turn.ID
					}
				}
			}
		case "completed", "recovered":
			if reply, seq := conv.finalReply(turn.ID); reply != "" && !earlier && seq > out.replySequence {
				out.reply, out.replySequence = reply, seq
				out.failed = "" // a later answer supersedes an earlier failure
			}
			for _, w := range done {
				finished[w] = true
			}
		case "failed", "interrupted", "cancelled":
			if !earlier {
				out.failed = turn.ID
			}
		}
	}
	for _, id := range order {
		for _, target := range spawnedBy[id] {
			if !slices.Contains(out.spawned, target) {
				out.spawned = append(out.spawned, target)
			}
			if !superseded[id] && !slices.Contains(out.spawnedCurrent, target) {
				out.spawnedCurrent = append(out.spawnedCurrent, target)
			}
		}
	}
	return out
}

// taskHistoryPageLimit bounds how many older conversation pages a status read
// loads while looking for the task's turn.
const taskHistoryPageLimit = 50

func (c *commandContext) fetchTaskSession(ctx context.Context, id string) (taskSession, error) {
	var res struct {
		Session taskSession `json:"session"`
	}
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(id), &res); err != nil {
		var apiErr apiResponseError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound {
			// Keep the daemon's envelope (message, code, request id).
			return taskSession{}, fmt.Errorf("session %s not found: %w", id, err)
		}
		return taskSession{}, fmt.Errorf("read session %s: %w", id, err)
	}
	return res.Session, nil
}

// workerStartedAfter reads each worker's latest turn once per evaluation. A
// worker counts as started after a time only when its effective turn (the
// latest one not still queued) was requested later: a queued turn is not
// evidence the worker took up other work, and must not hide an approval on
// the turn it is running. A zero time or an unreadable worker proves nothing.
func (c *commandContext) workerStartedAfter(ctx context.Context) workerStartedAfter {
	latest := map[string]time.Time{}
	read := map[string]bool{}
	return func(worker string, from, until time.Time) (bool, bool) {
		if !read[worker] {
			read[worker] = true
			if conv, err := c.fetchTaskConversation(ctx, taskID{session: worker, latest: true}); err == nil {
				putMemoConversation(ctx, worker, conv)
				if t, ok := effectiveWorkerTurn(conv.Turns); ok {
					latest[worker] = t.RequestedAt
				}
			}
		}
		t, ok := latest[worker]
		if !ok || t.IsZero() || from.IsZero() {
			return false, false
		}
		return t.After(from) && (until.IsZero() || t.Before(until)), true
	}
}

// effectiveWorkerTurn is the turn a worker is on: its running turn if it has
// one, else its latest turn that actually started. A queued turn, or one
// cancelled before it started, is not evidence the worker took up other work.
func effectiveWorkerTurn(turns []taskTurn) (taskTurn, bool) {
	for i := len(turns) - 1; i >= 0; i-- {
		if turns[i].State == "running" {
			return turns[i], true
		}
	}
	for i := len(turns) - 1; i >= 0; i-- {
		t := turns[i]
		if t.State == "queued" || (t.StartedAt == nil && (t.State == "cancelled" || t.State == "interrupted")) {
			continue
		}
		return t, true
	}
	return taskTurn{}, false
}

// fetchTaskConversation reads the conversation and pages back until the
// task's turn and all of its activity are loaded: until an earlier turn
// appears too, or history ends. A worker task is its session's first turn, so
// it reads back to the start.
func (c *commandContext) fetchTaskConversation(ctx context.Context, id taskID) (*taskConversation, error) {
	if id.latest {
		if conv, ok := takeMemoConversation(ctx, id.session); ok {
			return conv, nil
		}
	}
	path := "sessions/" + url.PathEscape(id.session) + "/conversation"
	var conv taskConversation
	if err := c.getJSON(ctx, path, &conv); err != nil {
		return nil, err
	}
	for page := 0; page < taskHistoryPageLimit && conv.HasMoreBefore && conv.OldestSequence > 0; page++ {
		if id.latest {
			// The latest page holds the latest turn, but a long turn can
			// leave its last reply on an older page: read back until that
			// reply loads or an earlier turn shows the whole turn is loaded.
			t, ok := effectiveWorkerTurn(conv.Turns)
			if !ok || t.State != "completed" || conv.findTurn(t.ID) > 0 {
				break
			}
			if reply, _ := conv.finalReply(t.ID); reply != "" {
				break
			}
		} else if id.turn != "" && conv.findTurn(id.turn) > 0 {
			// Once an earlier turn is loaded too, the page boundary no longer
			// splits the task's turn, so its earliest activity (such as a
			// worker it spawned) is loaded as well.
			break
		}
		var older taskConversation
		if err := c.getJSON(ctx, path+"?beforeSequence="+strconv.FormatInt(conv.OldestSequence, 10), &older); err != nil {
			return nil, err
		}
		if older.OldestSequence <= 0 || older.OldestSequence >= conv.OldestSequence {
			break
		}
		conv.prepend(older)
	}
	return &conv, nil
}

// laterWorkAt is when the session's first turn after turnID started running:
// a background task started from then on belongs to that later work. Turns
// run one at a time, so a later turn starts only once turnID's own turn has
// ended, and a job that turn started (even after the later turn was queued)
// started before it. While the later turn is still queued nothing after
// turnID has run, so every background task counts and this is zero. A later
// turn that ended without ever starting (cancelled while queued) is skipped. A task
// whose turn started workers (withWorkers) has its own report-answer turns
// after that turn too, so for one every background task counts as well.
func (conv *taskConversation) laterWorkAt(turnID string, withWorkers bool) time.Time {
	if conv == nil || withWorkers {
		return time.Time{}
	}
	i := conv.findTurn(turnID)
	if i < 0 {
		return time.Time{}
	}
	for _, turn := range conv.Turns[i+1:] {
		if turn.RetryOfTurnID == conv.Turns[i].ID {
			continue
		}
		if turn.StartedAt == nil {
			if turn.State == "queued" || turn.State == "running" {
				return time.Time{}
			}
			// Ended without ever running (cancelled while queued): it did
			// no work, so the next turn that ran is the later work.
			continue
		}
		return *turn.StartedAt
	}
	return time.Time{}
}

// turnFinished reports whether the conversation shows turnID (or the turn it
// was batched into) and that turn is no longer queued or running.
func (conv *taskConversation) turnFinished(turnID string) bool {
	if conv == nil {
		return false
	}
	i := conv.findTurn(turnID)
	if i < 0 {
		return false
	}
	switch conv.Turns[i].State {
	case "queued", "running":
		return false
	}
	return true
}

// conversationMemo lets one status reading read a worker's latest
// conversation page once: the page read to tell whether a finished worker
// took up new work is taken, once, by the first read of that worker's
// status. Taking it removes it, so the confirming pass reads afresh.
type conversationMemo struct {
	mu    sync.Mutex
	convs map[string]*taskConversation
}

type conversationMemoKey struct{}

// withConversationMemo returns ctx carrying a fresh memo.
func withConversationMemo(ctx context.Context) context.Context {
	return context.WithValue(ctx, conversationMemoKey{}, &conversationMemo{convs: map[string]*taskConversation{}})
}

func takeMemoConversation(ctx context.Context, session string) (*taskConversation, bool) {
	m, _ := ctx.Value(conversationMemoKey{}).(*conversationMemo)
	if m == nil {
		return nil, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	conv, ok := m.convs[session]
	delete(m.convs, session)
	return conv, ok
}

func putMemoConversation(ctx context.Context, session string, conv *taskConversation) {
	if m, _ := ctx.Value(conversationMemoKey{}).(*conversationMemo); m != nil {
		m.mu.Lock()
		m.convs[session] = conv
		m.mu.Unlock()
	}
}

// chainStart returns when the first attempt of turnID's retry chain was
// requested: turnID's own request time when it retries nothing, zero when
// the turn is not found.
func (conv *taskConversation) chainStart(turnID string) time.Time {
	var since time.Time
	seen := map[string]bool{}
	for i := conv.findTurn(turnID); i >= 0 && !seen[conv.Turns[i].ID]; {
		turn := conv.Turns[i]
		seen[turn.ID] = true
		if !turn.RequestedAt.IsZero() && (since.IsZero() || turn.RequestedAt.Before(since)) {
			since = turn.RequestedAt
		}
		if turn.RetryOfTurnID == "" {
			break
		}
		i = conv.findTurn(turn.RetryOfTurnID)
	}
	return since
}

// nextStart is when the orchestrator's next turn after turnID started, or
// zero if none has. Turns run one at a time, so work requested between a
// turn's start and the next one's came from that turn.
func (conv *taskConversation) nextStart(turnID string) time.Time {
	batched := map[string]bool{}
	for _, b := range conv.BatchedDeliveries {
		if b.DeliveredWithTurnID != "" {
			batched[b.TurnID] = true
		}
	}
	for i := conv.findTurn(turnID) + 1; i > 0 && i < len(conv.Turns); i++ {
		if turn := conv.Turns[i]; !batched[turn.ID] && turn.StartedAt != nil {
			return *turn.StartedAt
		}
	}
	return time.Time{}
}

// findTurn returns the index of the turn that carries turnID, following a
// queued message that was batched into another turn.
func (conv *taskConversation) findTurn(turnID string) int {
	target := turnID
	for _, batched := range conv.BatchedDeliveries {
		if batched.TurnID == target && batched.DeliveredWithTurnID != "" {
			target = batched.DeliveredWithTurnID
		}
	}
	for i, turn := range conv.Turns {
		if turn.ID == target {
			return i
		}
	}
	return -1
}

func (conv *taskConversation) turnEnded(turnID string) bool {
	if conv == nil || turnID == "" {
		return false
	}
	i := conv.findTurn(turnID)
	return i >= 0 && slices.Contains([]string{"completed", "recovered", "failed", "interrupted", "cancelled"}, conv.Turns[i].State)
}

// prepend merges an older page in front of the loaded one.
func (conv *taskConversation) prepend(older taskConversation) {
	seenTurns := map[string]bool{}
	for _, turn := range conv.Turns {
		seenTurns[turn.ID] = true
	}
	turns := make([]taskTurn, 0, len(older.Turns)+len(conv.Turns))
	for _, turn := range older.Turns {
		if !seenTurns[turn.ID] {
			turns = append(turns, turn)
		}
	}
	conv.Turns = append(turns, conv.Turns...)

	seenActs := map[string]bool{}
	for _, act := range conv.Activities {
		if act.ID != "" {
			seenActs[act.ID] = true
		}
	}
	acts := make([]taskActivity, 0, len(older.Activities)+len(conv.Activities))
	for _, act := range older.Activities {
		if act.ID == "" || !seenActs[act.ID] {
			acts = append(acts, act)
		}
	}
	conv.Activities = append(acts, conv.Activities...)

	seenMsgs := map[string]bool{}
	for _, msg := range conv.Messages {
		if msg.ID != "" {
			seenMsgs[msg.ID] = true
		}
	}
	msgs := make([]taskMessage, 0, len(older.Messages)+len(conv.Messages))
	for _, msg := range older.Messages {
		if msg.ID == "" || !seenMsgs[msg.ID] {
			msgs = append(msgs, msg)
		}
	}
	conv.Messages = append(msgs, conv.Messages...)
	conv.BatchedDeliveries = append(older.BatchedDeliveries, conv.BatchedDeliveries...)
	conv.HasMoreBefore = older.HasMoreBefore
	conv.OldestSequence = older.OldestSequence
}

// taskObservation is one status read plus what the wait loop needs from it.
type taskObservation struct {
	result  taskResult
	harness string
	phase   string
	// readFailed: the result is a failed read, not a reading of the task.
	readFailed bool
	// transient: the failed read may succeed if tried again (daemon
	// unreachable, 5xx, 429), so it says nothing about the task.
	transient bool
	// turnID is the turn the status describes (after retries), empty for a
	// terminal session or before the turn exists.
	turnID string
	// activity is the session's reported activity state at this read.
	activity string
	// missing: the read failed because the session does not exist (deleted).
	missing bool
	// ownFix: the evaluation itself named the recovery (for example a
	// terminal turn that stopped without a reply), so result.Fix is not the
	// default "answer the pending request".
	ownFix bool
}

// isTransientReadErr reports whether a status read failed for a reason that a
// later read can clear, as opposed to a permanent lookup error such as 404.
func isTransientReadErr(err error) bool {
	var unavailable daemonUnavailableError
	if errors.As(err, &unavailable) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var apiErr apiResponseError
	return errors.As(err, &apiErr) && (apiErr.StatusCode >= 500 || apiErr.StatusCode == http.StatusTooManyRequests)
}

// createdTaskStatus is the first status of a task that was just created. A
// transient read failure must not turn it into a failed task: the task exists
// and keeps its id, so it reports starting and a wait keeps polling.
func (c *commandContext) createdTaskStatus(ctx context.Context, id taskID) taskResult {
	obs := c.observeTask(ctx, id)
	if obs.readFailed && obs.transient {
		return taskResult{Status: taskStatusStarting, TaskID: id.String(), SessionIDs: []string{id.session}, unread: true, sess: obs.result.sess,
			Reason: "the task was created, but its first status read failed: " + obs.result.Reason}
	}
	if obs.phase == taskPhaseTurnMissing {
		// The daemon just returned this turn id, so it exists even if the
		// first read raced ahead of it.
		return taskResult{Status: taskStatusStarting, TaskID: id.String(), SessionIDs: []string{id.session}, sess: obs.result.sess,
			Reason: "waiting for the agent to pick up the task", phase: taskPhaseAwaitingTurn}
	}
	return obs.result
}

// taskStatus reads the task's session and conversation once.
func (c *commandContext) taskStatus(ctx context.Context, id taskID) taskResult {
	return c.observeTask(ctx, id).result
}

func (c *commandContext) observeTask(ctx context.Context, id taskID) (obs taskObservation) {
	sessions := []string{id.session}
	sess, err := c.fetchTaskSession(ctx, id.session)
	if err != nil {
		var apiErr apiResponseError
		missing := errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
		return taskObservation{result: failedTask(id.String(), sessions, err.Error(), "").withCause(err), readFailed: true, transient: isTransientReadErr(err), missing: missing}
	}
	defer func() { obs.result.sess = &sess }()
	var conv *taskConversation
	// An archived session's history is still read: a turn that finished
	// before the session was archived (normal cleanup after merge) stays done.
	if sess.Mode != "tui" && (sess.ProvisionState != "provisioning" || c.onCloud()) {
		conv, err = c.fetchTaskConversation(ctx, id)
		var apiErr apiResponseError
		switch {
		case err == nil:
		case errors.As(err, &apiErr) && apiErr.ErrorBody.Code == "SESSION_MODE_MISMATCH":
			conv = nil
		case sess.IsTerminated && !isTransientReadErr(err) && !refusedByGrant(err):
			conv = nil // no readable history: report the archive
		default:
			return taskObservation{
				result:     failedTask(id.String(), sessions, fmt.Sprintf("read conversation of %s: %s", id.session, err.Error()), "").withCause(err),
				harness:    sess.Harness,
				readFailed: true,
				transient:  isTransientReadErr(err),
			}
		}
	}
	// A named turn exists only in a Chat conversation. A terminal session's
	// activity says nothing about that turn, so it is not reported for it.
	_, terminalTask := id.terminalSince()
	if id.turn != "" && !terminalTask && conv == nil && sess.ProvisionState != "provisioning" && !sess.IsTerminated {
		return taskObservation{
			result:  failedTask(id.String(), sessions, fmt.Sprintf("session %s is a terminal session and has no chat turn %s; use the session id alone (`ao task status %s`)", id.session, id.turn, id.session), ""),
			harness: sess.Harness,
		}
	}
	var eval taskEvaluation
	if conv == nil && sess.ProvisionState == "ready" {
		// A terminal session has no chat turns, but harnesses that record
		// turns (Claude Code) expose them as history; judge the task by them.
		hist, histErr := c.fetchTaskHistory(ctx, id)
		switch {
		case histErr != nil:
			return taskObservation{
				result:     failedTask(id.String(), sessions, fmt.Sprintf("read history of %s: %s", id.session, histErr.Error()), "").withCause(histErr),
				harness:    sess.Harness,
				readFailed: true,
				transient:  isTransientReadErr(histErr),
			}
		case hist != nil:
			eval = evaluateTerminalHistory(sess, hist, id, c.deps.Now())
		case terminalTask:
			// No recorded turns at all: activity cannot confirm this brief.
			eval = terminalTaskUnconfirmed(sess)
		default:
			eval = evaluateTaskTurn(sess, conv, "", id.latest)
		}
	} else {
		eval = evaluateTaskTurn(sess, conv, id.turn, id.latest)
	}
	if conv == nil && sess.Status == "no_signal" && (eval.status == taskStatusStarting || eval.status == taskStatusRunning) {
		eval = noSignalTask(sess, eval)
	}
	res := taskResult{
		Status:     eval.status,
		TaskID:     id.String(),
		SessionIDs: append([]string{id.session}, eval.spawned...),
		Reason:     eval.reason,
		Fix:        eval.fix,
		reply:      eval.reply,
	}
	if eval.reply != "" {
		if conv != nil && eval.replySequence >= 0 {
			// The reply's own entry: --before is exclusive.
			fullCap := 0
			res.replyCommand = transcriptCommand(id.session, 1, eval.replySequence+1, &fullCap, "", "")
		} else if conv == nil {
			// Select the reply's own turn: the default page holds only the
			// newest turns.
			res.replyCommand = fmt.Sprintf("ao session history %s --offset %d --limit 1", id.session, max(eval.historyOffset, 0))
			res.replyByOffset = true
		}
	}
	switch eval.failureCode {
	case "auth_required":
		res.Fix = c.signInFix(ctx, sess.Harness)
	case "provider_key_missing":
		res.Fix = fmt.Sprintf("set up the API key that %s needs in the Orchestrator app's Agent Harnesses settings, then retry", sess.Harness)
	case "model_not_found":
		res.Fix = switchModelFix(id.session, sess.Harness, c.usableModels(ctx, sess, sess.Model))
	}
	if res.Status == taskStatusFailed {
		if model, ok := codexagent.ParseUnavailableModel(res.Reason); ok {
			res.Reason, res.Fix = unavailableModelResult(model, id.session, c.usableModels(ctx, sess, model))
		}
	}
	if res.Status == taskStatusNeedsInput && res.Fix == "" {
		res.Fix = answerInSessionFix(id.session, id.String())
	}
	// A turn that ended while work it put in the background still runs is not
	// done yet: that work's result is still to come.
	if id.untilDone && conv != nil && res.Status == taskStatusDone {
		switch task, ok, err := c.liveBackgroundTask(ctx, id.session, conv.laterWorkAt(eval.turnID, len(eval.spawned) > 0)); {
		case refusedByGrant(err):
			// A refusal won't clear on the next poll: exit 5 like every other
			// refused read, rather than wait out the timeout.
			res.Status, res.Reason, res.Fix = taskStatusFailed, fmt.Sprintf("read background tasks of %s: %s", id.session, err), ""
			res.cause = err
		case err != nil:
			res.Status = taskStatusRunning
			res.Reason = fmt.Sprintf("the agent finished its turn, but its background tasks could not be read (%s), so it may still have work running", err)
		case ok:
			res.Status = taskStatusRunning
			res.Reason = fmt.Sprintf("the agent finished its turn, but its background task %s is still running", task)
		}
	}
	// An orchestrator task is only as finished as the workers its turn started.
	if id.turn != "" && len(eval.spawned) > 0 && (res.Status == taskStatusRunning || res.Status == taskStatusDone) {
		workers, current := eval.spawned, eval.spawnedNow
		// A worker read while following report turns is not read again by the
		// first pass over the workers below.
		ctx := withConversationMemo(ctx)
		var follow taskFollowUp
		var reports reportList
		if id.untilDone && conv != nil && eval.status == taskStatusDone {
			// Read from the first attempt of the retry chain: a report a
			// worker filed before a retry may be delivered into a later turn.
			since := conv.chainStart(eval.turnID)
			reports = c.readReports(ctx, sess.ProjectID, since)
			// Workers the orchestrator started while answering its workers'
			// reports are part of the task too, and may report in turn. Each
			// pass adds at least one new worker from a finite set, so this
			// ends with every worker found.
			workers = slices.Clone(workers)
			startedAfter := c.workerStartedAfter(ctx)
			for {
				delivered, ok := reports.deliveredTurns(workers)
				if !ok {
					delivered = nil
				}
				follow = conv.workerFollowUps(eval.turnID, workers, reports.doneReporters(), delivered, startedAfter)
				added := false
				for _, w := range follow.spawned {
					if !slices.Contains(workers, w) {
						workers = append(workers, w)
						res.SessionIDs = append(res.SessionIDs, w)
						added = true
					}
				}
				if !added {
					break
				}
			}
			// Only the last pass knows every retry, so it alone decides which
			// follow-up workers are current.
			current = slices.Clone(current)
			for _, w := range follow.spawnedCurrent {
				if !slices.Contains(current, w) {
					current = append(current, w)
				}
			}
		}
		// Workers that finished their part of this task and were then left to
		// other work are done for it; their latest turn is that other work.
		var released []taskWorkerReport
		if len(follow.released) > 0 {
			keep := func(w string) bool { return follow.released[w] }
			for _, w := range workers {
				if follow.released[w] {
					released = append(released, taskWorkerReport{SessionID: w, Status: taskStatusDone,
						Reason: "finished its part of this task (its done report was answered); its later work is not this task's"})
				}
			}
			workers = slices.DeleteFunc(slices.Clone(workers), keep)
			current = slices.DeleteFunc(slices.Clone(current), keep)
		}
		if len(workers) > 0 {
			res = c.foldTaskWorkers(ctx, res, workers, current, id.untilDone)
		}
		if len(released) > 0 && res.Status == taskStatusDone {
			res.Reason = fmt.Sprintf("the orchestrator and its %d worker(s) finished", len(workers)+len(released))
		}
		res.workers = append(res.workers, released...)
		res.followUp = follow
		if id.untilDone && res.Status == taskStatusDone {
			rs := reports.workerReports(workers, res.workers, conv)
			res.pendingReports, res.undeliveredReports = rs.pending, rs.undelivered
			res.reportsKnown, res.allReported, res.reportsReadFailed = rs.known, rs.allReported, rs.readFailed
			res.reportsAnswered = rs.answered && follow.pending == ""
			res.reportsTracked = rs.tracked
			res.unseenReportTurns = rs.unseen
		}
	}
	res.phase = eval.phase
	res.activity = sess.Activity.State
	if conv != nil {
		if i := conv.findTurn(eval.turnID); i >= 0 {
			// From when the turn started: a report the previous turn wrote
			// while this one was still queued is not this turn's.
			res.turnSince = conv.Turns[i].RequestedAt
			if t := conv.Turns[i].StartedAt; t != nil {
				res.turnSince = *t
			}
		}
	}
	return taskObservation{result: res, harness: sess.Harness, turnID: eval.turnID, phase: eval.phase, ownFix: eval.fix != "", activity: sess.Activity.State}
}

// waitingWorkersResult describes the workers that need a person: those with
// a pending request are named as waiting for an answer, with the session to
// answer in; each worker that stopped without a reply keeps its own reason
// and recovery, since it has no request to answer.
func waitingWorkersResult(pass taskWorkerPass, task string) (reason, fix string) {
	var reasons, fixes []string
	if len(pass.asks) > 0 {
		reasons = append(reasons, fmt.Sprintf("worker %s is waiting for your answer or approval", strings.Join(pass.asks, ", ")))
	}
	for _, w := range pass.stopped {
		reasons = append(reasons, fmt.Sprintf("worker %s: %s", w.worker, w.reason))
		fixes = append(fixes, fmt.Sprintf("for worker %s, %s", w.worker, w.fix))
	}
	switch {
	case len(pass.asks) == 1:
		// Name the worker, not the orchestrator, as the session to answer.
		fixes = append(fixes, answerInSessionFix(pass.asks[0], task))
	case len(pass.asks) > 1:
		// Every one of them must be answered before the task can go on.
		fixes = append(fixes, answerInSessionsFix(pass.asks, task))
	default:
		fixes = append(fixes, fmt.Sprintf("then keep following the task with `ao task status %s`", task))
	}
	return strings.Join(reasons, "; "), strings.Join(fixes, "; ")
}

// answerInSessionFix names the session whose pending request the user must
// answer, so a caller opens the right one rather than the orchestrator.
func answerInSessionFix(session, task string) string {
	return fmt.Sprintf("answer the pending request in session %s (open it in the Orchestrator app; `ao session get %s` shows it), then keep waiting with `ao task wait %s`", session, session, task)
}

// answerInSessionsFix is answerInSessionFix for several sessions that each
// have a pending request.
func answerInSessionsFix(sessions []string, task string) string {
	return fmt.Sprintf("answer the pending request in each of sessions %s (open them in the Orchestrator app; `ao session get <id>` shows each), then keep waiting with `ao task wait %s`", strings.Join(sessions, ", "), task)
}

// taskWorkerPass is one read of every worker a task started.
type taskWorkerPass struct {
	needs, active, failed []string
	failReason, failFix   string
	// asks are the waiting workers with a pending request (an approval or
	// question); stopped are the waiting workers with no request to answer
	// (a terminal worker that stopped without a reply), each with its own
	// recovery. needs holds both.
	asks    []string
	stopped []taskStoppedWorker
	// reports is every worker's reading, in order, for `--until done`.
	reports []taskWorkerReport
	// gone holds the unread workers whose session no longer exists (deleted),
	// with the error; they are also in active.
	gone    []string
	refusal error
}

// taskStoppedWorker is a waiting worker whose own evaluation named the
// recovery, so it is not told to answer a request it does not have.
type taskStoppedWorker struct {
	worker, reason, fix string
}

// readTaskWorkers reads each worker at its latest turn. Failures of workers
// from superseded attempts are left out.
func (c *commandContext) readTaskWorkers(ctx context.Context, workers, current []string, untilDone bool) taskWorkerPass {
	var pass taskWorkerPass
	for _, worker := range workers {
		obs := c.observeTask(ctx, taskID{session: worker, latest: true, untilDone: untilDone})
		w := obs.result
		// A refusal ends the read whatever it hit: the worker's session, or a
		// later read (such as its background tasks) on a reading that
		// otherwise succeeded, and for a superseded worker too.
		if refusedByGrant(w.cause) {
			pass.refusal = fmt.Errorf("read worker %s: %w", worker, w.cause)
			return pass
		}
		wr := taskWorkerReport{SessionID: worker, Status: w.Status, Reason: w.Reason, Reply: w.reply, replyCommand: w.replyCommand, replyByOffset: w.replyByOffset, turnSince: w.turnSince}
		if obs.readFailed {
			wr.Status, wr.Reason = taskStatusRunning, "could not be read: "+w.Reason
		} else if w.Status == taskStatusFailed && !slices.Contains(current, worker) {
			wr.Reason += " (superseded by a retry)"
		}
		pass.reports = append(pass.reports, wr)
		if obs.readFailed && obs.missing && !slices.Contains(current, worker) {
			// Deleted, and its attempt was superseded by a retry: like a
			// failed worker of that attempt, it no longer counts.
			wr.Status, wr.Reason = taskStatusFailed, "deleted: "+w.Reason+" (superseded by a retry)"
			pass.reports[len(pass.reports)-1] = wr
			continue
		}
		if obs.readFailed {
			// An unread worker may still be working, whichever attempt started
			// it, so the task cannot be reported done or failed from it.
			pass.active = append(pass.active, fmt.Sprintf("%s (could not be read: %s)", worker, w.Reason))
			if obs.missing {
				pass.gone = append(pass.gone, fmt.Sprintf("%s (%s)", worker, w.Reason))
			}
			continue
		}
		switch w.Status {
		case taskStatusNeedsInput:
			pass.needs = append(pass.needs, worker)
			if obs.ownFix {
				pass.stopped = append(pass.stopped, taskStoppedWorker{worker: worker, reason: w.Reason, fix: w.Fix})
			} else {
				pass.asks = append(pass.asks, worker)
			}
		case taskStatusFailed:
			if !slices.Contains(current, worker) {
				continue // superseded by a retry of the attempt that started it
			}
			pass.failed = append(pass.failed, worker)
			if pass.failReason == "" {
				pass.failReason, pass.failFix = fmt.Sprintf("worker %s failed: %s", worker, w.Reason), w.Fix
			}
		case taskStatusDone:
		default:
			pass.active = append(pass.active, fmt.Sprintf("%s (%s)", worker, w.Status))
		}
	}
	return pass
}

// foldTaskWorkers combines the orchestrator turn's status with the workers its
// turn (and earlier attempts of it) started. Each worker is read at its
// running (otherwise latest) turn, so follow-up work the orchestrator sends it,
// and an approval pending on that work, count. The task needs input if any
// worker does, and is done only once the turn and every worker have finished,
// as seen by two consecutive passes: a worker read as done early in the first
// pass may have been sent follow-up work since. A failed worker fails the task
// once the orchestrator's turn is over, but only a worker of the current
// attempt: a retry that succeeded supersedes an earlier attempt's failures.
// Workers that existed before the task started are not tracked, since nothing
// records which of them the orchestrator messaged for it.
func (c *commandContext) foldTaskWorkers(ctx context.Context, res taskResult, workers, current []string, untilDone bool) taskResult {
	pass := c.readTaskWorkers(ctx, workers, current, untilDone)
	turnDone := res.Status == taskStatusDone
	if turnDone && pass.refusal == nil && len(pass.needs) == 0 && len(pass.failed) == 0 && len(pass.active) == 0 {
		// Everything looked finished: confirm with a second pass, judged by
		// the same rules (needs input, current-attempt failure, still working).
		pass = c.readTaskWorkers(ctx, workers, current, untilDone)
	}
	res.workers = pass.reports
	if turnDone && len(pass.needs) == 0 && len(pass.failed) == 0 && len(pass.gone) > 0 && len(pass.gone) == len(pass.active) {
		// Only workers that can no longer be read are left: no later read
		// will show them finishing.
		res.goneWorkers = pass.gone
	}
	switch {
	case pass.refusal != nil:
		res.Status, res.Reason, res.Fix, res.cause = taskStatusFailed, pass.refusal.Error(), "", pass.refusal
	case len(pass.needs) > 0:
		res.Status = taskStatusNeedsInput
		res.Reason, res.Fix = waitingWorkersResult(pass, res.TaskID)
	case len(pass.failed) > 0 && turnDone:
		res.Status, res.Reason, res.Fix = taskStatusFailed, pass.failReason, pass.failFix
	case len(pass.active) > 0 || len(pass.failed) > 0:
		res.Status = taskStatusRunning
		if turnDone {
			res.Reason = "the orchestrator handed the task to its workers; still working: " + strings.Join(pass.active, ", ")
		} else {
			res.Reason = "the orchestrator is working on it; workers started so far: " + strings.Join(workers, ", ")
		}
	case turnDone:
		res.Reason = fmt.Sprintf("the orchestrator and its %d worker(s) finished", len(workers))
	}
	return res
}

type taskEvaluation struct {
	status      string
	reason      string
	failureCode string
	spawned     []string
	// spawnedNow are the workers the selected attempt itself started; a
	// failure among only earlier, retried attempts' workers is superseded.
	spawnedNow []string
	turnID     string
	// phase says why a task is still starting, so a timeout can name the
	// likely cause instead of always suggesting sign-in.
	phase string
	// fix, when set, is the recovery the evaluation itself knows best; it
	// takes the place of the default for its status.
	fix string
	// reply is the agent's final reply on a done turn; replySequence is its
	// conversation entry's sequence (-1 for a terminal session's history).
	reply         string
	replySequence int64
	// historyOffset is how many newer turns follow the reply's turn in a
	// terminal session's history (`ao session history --offset`).
	historyOffset int
}

// Why a task has not started yet.
const (
	taskPhaseProvisioning   = "provisioning"
	taskPhaseQueued         = "queued"
	taskPhaseAwaitingTurn   = "awaiting_turn"
	taskPhaseTerminalPrompt = "terminal_prompt"
	// taskPhaseTerminalStopped: the agent is back at its prompt and the
	// turn has no reply yet; within taskTerminalNoReplySettle the reply may
	// still be recorded, after it the task needs a person.
	taskPhaseTerminalStopped = "terminal_stopped"
	taskPhaseTerminalIdle    = "terminal_idle"
	taskPhaseTerminalActive  = "terminal_active"
	// taskPhaseTurnMissing: a named turn is absent from the full history.
	taskPhaseTurnMissing = "turn_missing"
)

// evaluateTaskTurn turns a session and its conversation into a task status.
// With no turn id the task is the session's first turn (a worker's prompt), or
// with latest its most recent one.
func evaluateTaskTurn(sess taskSession, conv *taskConversation, turnID string, latest bool) taskEvaluation {
	if !sess.IsTerminated {
		return evaluateLiveTask(sess, conv, turnID, latest)
	}
	// Archived. A turn that finished before then stays done (archiving after a
	// merge is normal cleanup), and a failure keeps its reason; anything that
	// never finished is a failure.
	if conv == nil {
		return taskEvaluation{status: taskStatusFailed, reason: fmt.Sprintf("session %s was archived", sess.ID)}
	}
	live := sess
	live.IsTerminated = false
	eval := evaluateLiveTask(live, conv, turnID, latest)
	switch eval.status {
	case taskStatusDone, taskStatusFailed:
		return eval
	}
	eval.status = taskStatusFailed
	eval.reason = fmt.Sprintf("session %s was archived before the task finished", sess.ID)
	eval.failureCode, eval.phase = "", ""
	return eval
}

// evaluateLiveTask evaluates a session that has not been archived.
func evaluateLiveTask(sess taskSession, conv *taskConversation, turnID string, latest bool) taskEvaluation {
	eval := evaluateLiveTurn(sess, conv, turnID, latest)
	if conv.turnEnded(eval.turnID) {
		return eval
	}
	switch sess.ProvisionState {
	case "failed":
		reason := strings.TrimSpace(sess.ProvisionError)
		if reason == "" {
			reason = "unknown error"
		}
		return taskEvaluation{status: taskStatusFailed, reason: "session failed to start: " + reason}
	case "provisioning":
		return taskEvaluation{status: taskStatusStarting, reason: "preparing the workspace", phase: taskPhaseProvisioning}
	}
	return eval
}

func evaluateLiveTurn(sess taskSession, conv *taskConversation, turnID string, latest bool) taskEvaluation {
	if conv == nil {
		return evaluateTerminalTask(sess)
	}

	idx := -1
	switch {
	case turnID != "":
		idx = conv.findTurn(turnID)
	case latest && len(conv.Turns) > 0:
		// The turn running now is what the worker is doing; a later queued
		// follow-up waits behind it. Preferring it keeps a pending approval on
		// it visible as needs_input instead of hiding it behind "queued".
		idx = len(conv.Turns) - 1
		for i := len(conv.Turns) - 1; i >= 0; i-- {
			if conv.Turns[i].State == "running" {
				idx = i
				break
			}
		}
	case len(conv.Turns) > 0 && !conv.HasMoreBefore:
		idx = 0
	}
	if idx < 0 {
		if turnID != "" && !conv.HasMoreBefore {
			// The whole history is loaded and the named turn is not in it: a
			// mistyped or foreign task id, not an agent that has yet to start
			// or one that must sign in. Checked before any sign-in event.
			return taskEvaluation{status: taskStatusFailed, reason: fmt.Sprintf("turn %s is not in session %s's history", turnID, sess.ID), phase: taskPhaseTurnMissing}
		}
		for _, act := range conv.Activities {
			if act.ActivityKind == "system" && detailString(act.Detail, "event") == "auth.reauth_required" {
				return taskEvaluation{status: taskStatusFailed, reason: "the agent needs to sign in again (auth_required)", failureCode: "auth_required"}
			}
		}
		if conv.HasMoreBefore {
			return taskEvaluation{status: taskStatusStarting, reason: "the task's turn is not in the loaded session history yet", phase: taskPhaseAwaitingTurn}
		}
		return taskEvaluation{status: taskStatusStarting, reason: "waiting for the agent to pick up the task", phase: taskPhaseAwaitingTurn}
	}

	// A failed turn the user retried continues as its retry. The whole chain
	// is the task: its approvals and the workers it started all count.
	chain := map[string]bool{conv.Turns[idx].ID: true}
	for {
		next := -1
		for i, turn := range conv.Turns {
			if turn.RetryOfTurnID != "" && turn.RetryOfTurnID == conv.Turns[idx].ID {
				next = i
			}
		}
		if next < 0 || chain[conv.Turns[next].ID] {
			break
		}
		idx = next
		chain[conv.Turns[idx].ID] = true
	}
	turn := conv.Turns[idx]

	var spawned, spawnedNow []string
	for _, act := range conv.Activities {
		if chain[act.TurnID] && act.ActivityKind == "ao_action" && detailString(act.Detail, "action") == "session.spawned" {
			if target := detailString(act.Detail, "targetSessionId"); target != "" && target != sess.ID && !slices.Contains(spawned, target) {
				spawned = append(spawned, target)
				if act.TurnID == turn.ID {
					spawnedNow = append(spawnedNow, target)
				}
			}
		}
	}
	eval := func(status, reason string) taskEvaluation {
		return taskEvaluation{status: status, reason: reason, spawned: spawned, spawnedNow: spawnedNow, turnID: turn.ID}
	}

	// Only the live attempt can still be answered: an approval left pending on
	// an earlier, failed attempt is stale. The session-wide activity state is
	// not used here, since it is read before the conversation and can describe
	// another turn.
	if turn.State == "running" {
		for _, act := range conv.Activities {
			if (act.ActivityKind == "approval" || act.ActivityKind == "user_input") && act.Status == "pending" && act.TurnID == turn.ID {
				return eval(taskStatusNeedsInput, "the agent is waiting for your answer or approval")
			}
		}
	}

	switch turn.State {
	case "queued":
		res := eval(taskStatusQueued, "queued behind the agent's current turn")
		res.phase = taskPhaseQueued
		return res
	case "running":
		return eval(taskStatusRunning, "the agent is working on it")
	case "completed", "recovered":
		res := eval(taskStatusDone, "the agent finished its turn")
		res.reply, res.replySequence = conv.finalReply(turn.ID)
		return res
	case "failed":
		reason := strings.TrimSpace(turn.ErrorMessage)
		if reason == "" {
			reason = "the agent's turn failed"
		}
		if turn.FailureCode != "" {
			reason += " (" + turn.FailureCode + ")"
		}
		res := eval(taskStatusFailed, reason)
		res.failureCode = turn.FailureCode
		return res
	case "interrupted":
		return eval(taskStatusFailed, "the agent's turn was interrupted before it finished")
	case "cancelled":
		return eval(taskStatusFailed, "the task was cancelled before the agent started it")
	}
	return eval(taskStatusStarting, fmt.Sprintf("turn state %q", turn.State))
}

// evaluateTerminalTask reads a terminal (TUI) session, which has no chat
// turns, from its reported activity. Its prompt state looks the same before
// the agent reads the task and after it finishes, so it is never "done".
func evaluateTerminalTask(sess taskSession) taskEvaluation {
	switch sess.Activity.State {
	case "active":
		return taskEvaluation{status: taskStatusRunning, reason: "the agent is working (terminal session)", phase: taskPhaseTerminalActive}
	case "blocked":
		return taskEvaluation{status: taskStatusNeedsInput, reason: "the agent is waiting for your approval (terminal session)"}
	case "exited":
		return taskEvaluation{status: taskStatusFailed, reason: "the agent process exited (terminal session)"}
	case "waiting_input":
		return taskEvaluation{status: taskStatusStarting, reason: "the agent is at its prompt; a terminal session does not say whether it has taken this task yet", phase: taskPhaseTerminalPrompt}
	}
	return taskEvaluation{status: taskStatusStarting, reason: "waiting for the agent to pick up the task (terminal session)", phase: taskPhaseTerminalIdle}
}

// taskTerminalHistory is a terminal session's recorded turns, oldest first,
// covering at least the task's turn.
type taskTerminalHistory struct {
	turns []domain.HandoffTurn
	// offsets[i] is how many newer turns the session has after turns[i]
	// (`ao session history --offset`); nil when not known.
	offsets []int
	// unresolved: the task's turn could not be located in the history read.
	unresolved bool
}

// fetchTaskHistory reads a terminal session's recorded turns. It returns nil
// when the session's harness records none, or the history cannot be read, so
// the caller falls back to the session's activity.
func (c *commandContext) fetchTaskHistory(ctx context.Context, id taskID) (*taskTerminalHistory, error) {
	path := "sessions/" + url.PathEscape(id.session) + "/history"
	var page sessionHistoryResponse
	if err := c.getJSON(ctx, path+"?limit=50", &page); err != nil {
		// A harness that records no turns has no history to read: fall back to
		// activity. A transient failure is a read failure the wait retries.
		return nil, transientOnly(err)
	}
	if len(page.Turns) == 0 {
		return nil, nil // nothing recorded yet: fall back to activity
	}
	// newest is newest-first, as the route pages it.
	newest := page.Turns
	// oldestOffset is the offset of a separately read oldest turn, or -1.
	oldestOffset := -1
	since, terminalTask := id.terminalSince()
	switch {
	case terminalTask:
		// Page back until a turn from before the send (the boundary) or the
		// start of history is loaded, so the submitted turn is the first one
		// at or after the send, never a later turn on a partial page.
		for len(newest) < page.Total && !newest[len(newest)-1].At.Before(since) {
			if len(newest) >= taskHistoryPageLimit*50 {
				return &taskTerminalHistory{unresolved: true}, nil
			}
			var older sessionHistoryResponse
			if err := c.getJSON(ctx, fmt.Sprintf("%s?offset=%d&limit=50", path, len(newest)), &older); err != nil {
				return nil, err
			}
			if len(older.Turns) == 0 {
				break
			}
			newest = append(newest, older.Turns...)
		}
	case !id.latest && page.Total > len(newest):
		// A worker task is the session's first turn: read the oldest one, and
		// never substitute a later turn if that read fails.
		var first sessionHistoryResponse
		if err := c.getJSON(ctx, fmt.Sprintf("%s?offset=%d&limit=1", path, page.Total-1), &first); err != nil {
			return nil, err
		}
		// A turn recorded between the two reads shifts the offset by one, so a
		// changed total means this is not the oldest turn.
		if len(first.Turns) != 1 || first.Total != page.Total {
			return &taskTerminalHistory{unresolved: true}, nil
		}
		newest = append(newest, first.Turns[0])
		oldestOffset = page.Total - 1
	}
	hist := &taskTerminalHistory{}
	for k := len(newest) - 1; k >= 0; k-- {
		hist.turns = append(hist.turns, newest[k])
		offset := k // contiguous pages from the newest turn
		if oldestOffset >= 0 && k == len(newest)-1 {
			offset = oldestOffset
		}
		hist.offsets = append(hist.offsets, offset)
	}
	return hist, nil
}

// transientOnly keeps err only when a later read could succeed, or when the
// caller's grant refused the read.
func transientOnly(err error) error {
	if isTransientReadErr(err) || refusedByGrant(err) {
		return err
	}
	return nil
}

// noSignalTask fails a terminal task whose agent has reported no activity
// since it started (the session's no_signal status, as `ao session wait`
// reads it): its activity will never say when the task finishes, so waiting
// on it would only run into the timeout. The agent may still have read the
// brief, so the fix is to look, not to resend.
func noSignalTask(sess taskSession, eval taskEvaluation) taskEvaluation {
	eval.status = taskStatusFailed
	eval.reason = fmt.Sprintf("the agent in %s has reported no activity since it started, so the daemon cannot tell when it finishes", sess.ID)
	eval.fix = fmt.Sprintf("check the session with `ao session get %s` or open it in the Orchestrator app; it may have received the task, so do not start it again before checking", sess.ID)
	eval.phase = ""
	return eval
}

// terminalTaskUnconfirmed is a terminal task whose brief has no recorded turn
// yet. The session's activity is reported but never confirms the task.
func terminalTaskUnconfirmed(sess taskSession) taskEvaluation {
	switch {
	case sess.IsTerminated:
		return taskEvaluation{status: taskStatusFailed, reason: fmt.Sprintf("session %s was archived before the task's turn was recorded", sess.ID)}
	case sess.Activity.State == "exited":
		return taskEvaluation{status: taskStatusFailed, reason: "the agent process exited before the task's turn was recorded (terminal session)"}
	case sess.Activity.State == "blocked":
		return taskEvaluation{status: taskStatusNeedsInput, reason: "the agent is waiting for your approval (terminal session)"}
	}
	state := sess.Activity.State
	if state == "" {
		state = "idle"
	}
	return taskEvaluation{status: taskStatusStarting, reason: fmt.Sprintf("the session is %s, but no turn for this task is recorded yet (terminal session)", state), phase: taskPhaseTerminalIdle}
}

// selectTerminalTaskTurn finds a terminal task's turn: recorded at or after the
// send, and, when the id carries the brief's fingerprint, carrying that brief.
// Other work recorded after the send is never taken for the task. -1 when no
// such turn is recorded yet.
//
// The first record of the brief from the send wins. A complete record is
// matched by a hash of its whole text. A record the recorder shortened keeps
// only the brief's two ends, so a different brief of the same length with the
// same ends would match too:
//   - Once a complete record appears, its text decides: the first shortened
//     match before it whose kept start and end agree with that text is the
//     brief's earlier record and wins; shortened matches that disagree were
//     another brief, and with none agreeing the complete record wins.
//   - With no complete record, shortened matches that differ from each other
//     cannot be told apart and none is chosen (the task stays unconfirmed).
//     The same brief recorded twice is not ambiguous; its first turn wins.
func selectTerminalTaskTurn(turns []domain.HandoffTurn, id taskID, since time.Time) int {
	length, hash, fingerprinted := id.terminalBriefFingerprint()
	type shortened struct {
		index int
		text  string
	}
	var matches []shortened
	ambiguous := false
	for i, turn := range turns {
		if turn.At.Before(since) {
			continue
		}
		if !fingerprinted {
			return i
		}
		text, ok := recordedBrief(turn.UserRequest, length, hash)
		if !ok {
			continue
		}
		if len(text) == length {
			// A complete record: the brief itself. An earlier shortened
			// record that agrees with it is the same brief, recorded first.
			for _, m := range matches {
				if shortenedRecordAgrees(m.text, text) {
					return m.index
				}
			}
			return i
		}
		if len(matches) > 0 && text != matches[0].text {
			ambiguous = true
		}
		matches = append(matches, shortened{i, text})
	}
	if ambiguous || len(matches) == 0 {
		return -1
	}
	return matches[0].index
}

// shortenedRecordAgrees reports whether a recorder-shortened record keeps the
// start and end of brief around its marker. The recorder may replace a rune
// it cut through with "?", so one such character at either cut is allowed.
// The brief itself may contain the marker text, so every occurrence is tried
// as the recorder's cut, not only the first.
func shortenedRecordAgrees(record, brief string) bool {
	for from := 0; ; {
		i := strings.Index(record[from:], recorderTruncationMarker)
		if i < 0 {
			return false
		}
		at := from + i
		head, tail := record[:at], record[at+len(recorderTruncationMarker):]
		if (strings.HasPrefix(brief, head) || strings.HasPrefix(brief, strings.TrimSuffix(head, "?"))) &&
			(strings.HasSuffix(brief, tail) || strings.HasSuffix(brief, strings.TrimPrefix(tail, "?"))) {
			return true
		}
		from = at + 1
	}
}

// evaluateTerminalHistory judges a terminal task by the session's recorded
// turns: the first turn from the send time for an orchestrator task, the first
// turn for a worker task, or the latest turn for a worker an orchestrator task
// started. A recorded turn with a reply is done, which a terminal session's
// activity alone cannot show. A turn that recorded no reply needs a person
// once the agent has sat at its prompt past the settle time, or once later
// turns followed it: the later work is not proof the task was done.
func evaluateTerminalHistory(sess taskSession, hist *taskTerminalHistory, id taskID, now time.Time) taskEvaluation {
	var idx int
	since, terminalTask := id.terminalSince()
	switch {
	case hist.unresolved:
		return taskEvaluation{status: taskStatusStarting, reason: "the task's turn could not be located in the session's history yet", phase: taskPhaseAwaitingTurn}
	case terminalTask:
		idx = selectTerminalTaskTurn(hist.turns, id, since)
	case id.latest:
		idx = len(hist.turns) - 1
	default:
		idx = 0
	}
	if idx < 0 {
		if terminalTask {
			// The session's activity cannot show whether it took this brief.
			return terminalTaskUnconfirmed(sess)
		}
		// Not recorded yet: fall back to the session's activity.
		return evaluateTaskTurn(sess, nil, "", false)
	}
	turn := hist.turns[idx]
	latestTurn := idx == len(hist.turns)-1
	replied := strings.TrimSpace(turn.AgentResponse) != ""
	// A recorded reply settles the turn; the session's current activity only
	// matters for the latest turn, which may still be running.
	if !replied && !latestTurn {
		// The session moved on to later work, but this turn never replied:
		// it ended on an error (or was interrupted), and whatever came next
		// is not proof the task was done. Only a person can tell.
		return terminalTurnEndedWithoutReply(sess, "the agent's turn on this task ended without a reply (terminal session) and the session has since moved on to later work; it likely ended on an error such as a usage limit or a failed request, or was interrupted. It was submitted, so do not start it again")
	}
	if replied {
		done := taskEvaluation{status: taskStatusDone, reason: "the agent finished its turn (terminal session history)", reply: turn.AgentResponse, replySequence: -1,
			historyOffset: hist.newerTurns(idx)}
		if terminalTask {
			// Terminal history has no records of the workers the turn started,
			// so this confirms the orchestrator's own turn only.
			done.reason = "the orchestrator finished its turn (terminal session history); a terminal orchestrator does not report the workers it started, so check them with `ao session ls --include-terminated`"
		}
		return done
	}
	switch {
	case sess.IsTerminated:
		return taskEvaluation{status: taskStatusFailed, reason: fmt.Sprintf("session %s was archived before the task finished", sess.ID)}
	case sess.Activity.State == "exited":
		return taskEvaluation{status: taskStatusFailed, reason: "the agent process exited before finishing the task (terminal session)"}
	case sess.Activity.State == "blocked":
		return taskEvaluation{status: taskStatusNeedsInput, reason: "the agent is waiting for your approval (terminal session)"}
	case sess.Activity.State == "active":
		return taskEvaluation{status: taskStatusRunning, reason: "the agent is working on it (terminal session)", phase: taskPhaseTerminalActive}
	}
	switch terminalTurnStop(sess, turn, now) {
	case terminalStopSettled:
		// The agent is back at its prompt and the turn recorded no reply: it
		// ended on an error (a usage limit, a failed request). The daemon
		// keeps the error the agent reported for the session's newest turn.
		if turnError := strings.TrimSpace(sess.LastTerminalTurnError); turnError != "" && hist.newerTurns(idx) == 0 {
			return terminalTurnFailed(sess, turnError)
		}
		return terminalTurnEndedWithoutReply(sess, "the agent stopped without replying to the task (terminal session); its turn likely ended on an error such as a usage limit or a failed request. It was submitted, so do not start it again")
	case terminalStopSettling:
		// Either the reply is still being recorded or the turn failed. Not
		// running: a wait must not confirm the task as started from this.
		return taskEvaluation{status: taskStatusStarting, reason: "the agent is back at its prompt and its reply to the task has not been recorded yet (terminal session)", phase: taskPhaseTerminalStopped}
	}
	return taskEvaluation{status: taskStatusRunning, reason: "the agent took the task and has not replied yet (terminal session)", phase: taskPhaseTerminalActive}
}

// terminalTurnEndedWithoutReply is the needs_input result for a terminal
// task whose turn finished with no recorded reply. Reporting it as running
// would leave the caller waiting forever, as done would let a script carry on
// after a brief that never produced a reply, and as failed would invite a
// resend of a brief the agent may have acted on, so a person has to look.
func terminalTurnEndedWithoutReply(sess taskSession, reason string) taskEvaluation {
	return taskEvaluation{
		status: taskStatusNeedsInput,
		reason: reason,
		fix:    fmt.Sprintf("check the session with `ao session get %s` or open it in the Orchestrator app, then resolve the error there", sess.ID),
	}
}

// terminalTurnFailed is the result for a terminal task whose turn ended on
// an error the agent reported. A model the agent cannot use never ran the
// brief, so the task failed and the fix moves the session to another model;
// any other error (a usage limit mid-turn) may have come after the agent
// acted, so a person still has to look.
func terminalTurnFailed(sess taskSession, turnError string) taskEvaluation {
	// The hook stores "code: message", or the bare code when the agent gave
	// no message.
	if code, message, _ := strings.Cut(turnError, ": "); strings.TrimSpace(code) == "model_not_found" {
		reason := "the agent could not use its model"
		if model := strings.TrimSpace(sess.Model); model != "" {
			reason += " " + model
		}
		reason += " and did not run the task (terminal session)"
		if message = strings.TrimSpace(message); message != "" {
			reason += ": " + message
		}
		return taskEvaluation{status: taskStatusFailed, reason: reason, failureCode: "model_not_found"}
	}
	eval := terminalTurnEndedWithoutReply(sess, fmt.Sprintf("the agent's turn on the task ended on an error (terminal session): %s. It was submitted, so do not start it again", turnError))
	return eval
}

type terminalStop int

const (
	terminalStopNone terminalStop = iota
	// terminalStopSettling: back at the prompt since after the turn began,
	// for less than taskTerminalNoReplySettle.
	terminalStopSettling
	// terminalStopSettled: back at the prompt for at least that long.
	terminalStopSettled
)

// terminalTurnStop reports whether a terminal session has sat at its prompt
// (idle or waiting for input) since after turn began, and for how long,
// while turn recorded no reply.
func terminalTurnStop(sess taskSession, turn domain.HandoffTurn, now time.Time) terminalStop {
	switch sess.Activity.State {
	case "idle", "waiting_input":
	default:
		return terminalStopNone
	}
	at := sess.Activity.LastActivityAt
	if at.IsZero() || now.IsZero() || at.Before(turn.At) {
		return terminalStopNone
	}
	if now.Sub(at) >= taskTerminalNoReplySettle {
		return terminalStopSettled
	}
	return terminalStopSettling
}

func detailString(detail map[string]any, key string) string {
	value, _ := detail[key].(string)
	return strings.TrimSpace(value)
}

// interruptedTask is the result of a wait stopped by its caller (a signal or a
// cancelled context). The task was already submitted, so it keeps its id and
// last known status, and says not to start it again.
func interruptedTask(id taskID, last taskResult) taskResult {
	res := last
	res.TaskID = id.String()
	if res.SessionIDs == nil {
		res.SessionIDs = []string{id.session}
	}
	if res.Status == "" {
		res.Status = taskStatusStarting
	}
	res.waitTimedOut = false
	res.waitInterrupted = true
	res.Reason = "the wait was interrupted before the task was confirmed; it was already submitted, so do not start it again"
	if last.Reason != "" {
		res.Reason += " (last reading: " + last.Reason + ")"
	}
	res.Fix = fmt.Sprintf("follow it with `ao task wait %s` or `ao task status %s`", id, id)
	return res
}

// waitTask polls until the task has started, failed, or needs the user. A
// running turn must stay running for taskRunningSettle, counted from when that
// same turn was first seen running, and must settle before the deadline.
func (c *commandContext) waitTask(ctx context.Context, res taskResult, timeout time.Duration) (waited taskResult) {
	newest := res.sess
	defer func() { waited.sess = cmp.Or(newest, waited.sess) }()
	id, err := parseTaskID(res.TaskID)
	if err != nil {
		return res
	}
	deadline := c.deps.Now().Add(timeout)
	last := res
	// A reading the start already made (such as an agent back at its prompt
	// without a reply) keeps its phase until a later read replaces it.
	harness, phase := "", res.phase
	sawTerminalWork := res.phase == taskPhaseTerminalActive
	// anyRead: a status read succeeded during this wait, or the start already
	// read the task (a standalone wait begins with only the caller's id).
	anyRead := res.Status != "" && !res.unread
	var runningTurn string
	var runningSince time.Time
	for {
		// A cancel during the last sleep is an interruption, not a timeout.
		if err := ctx.Err(); err != nil {
			return interruptedTask(id, last)
		}
		remaining := deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			break
		}
		readCtx, cancel := context.WithTimeout(ctx, remaining)
		// The reading describes the task as of when it began, so settle time is
		// measured from there and cannot count time spent after the deadline.
		readAt := c.deps.Now()
		obs := c.observeTask(readCtx, id)
		readErr := readCtx.Err()
		cancel()
		newest = cmp.Or(obs.result.sess, newest)
		if err := ctx.Err(); err != nil {
			return interruptedTask(id, last)
		}
		if obs.readFailed && readErr != nil {
			break // the read ran into the deadline
		}
		if obs.readFailed && obs.transient {
			// Says nothing about the task: keep the last reading and try again
			// within the wait budget.
			if last.Status == "" || last.Status == taskStatusFailed {
				last.Status = taskStatusStarting
			}
			last.Reason = "the last status read failed: " + obs.result.Reason
			if remaining = deadline.Sub(c.deps.Now()); remaining <= 0 {
				break
			}
			c.deps.Sleep(min(taskPollInterval, remaining))
			continue
		}
		if obs.harness != "" {
			harness = obs.harness
		}
		last, phase = obs.result, obs.phase
		anyRead = true
		now := c.deps.Now()
		if obs.phase == taskPhaseTerminalActive {
			sawTerminalWork = true
		}
		if _, timestamped := id.terminalSince(); !timestamped && obs.phase == taskPhaseTerminalPrompt && sawTerminalWork {
			// The agent worked and is back at its prompt. That work may predate
			// the brief, so this is never "done": report it as started, and say
			// that a terminal session cannot confirm completion.
			last.Status = taskStatusRunning
			last.Reason = "the terminal agent worked and is back at its prompt; a terminal session does not report whether this task is done"
			last.Fix = fmt.Sprintf("check the session with `ao session get %s` or open it in the Orchestrator app", id.session)
			return last
		}
		switch last.Status {
		case taskStatusFailed, taskStatusNeedsInput, taskStatusDone:
			return last
		case taskStatusRunning:
			if runningSince.IsZero() || obs.turnID != runningTurn {
				// Start the clock when the running turn was first seen, at the
				// end of that read; readAt still bounds it by the deadline.
				runningTurn, runningSince = obs.turnID, now
			}
			if readAt.Sub(runningSince) >= taskRunningSettle && readAt.Before(deadline) {
				return last
			}
		default:
			runningSince = time.Time{}
		}
		remaining = deadline.Sub(now)
		if remaining <= 0 {
			break
		}
		c.deps.Sleep(min(taskPollInterval, remaining))
	}

	// Nothing settled in time. A queued task is accepted and will still run,
	// so it is reported apart from a failure: retrying it would send it twice.
	finalReadFailed, finalReadReason := false, ""
	if last.Status == taskStatusQueued {
		// Re-read once, bounded, so the answer matches the task's state now:
		// the queued turn may have started, failed or been cancelled during
		// the last sleep.
		if err := ctx.Err(); err != nil {
			return interruptedTask(id, last)
		}
		finalCtx, cancel := context.WithTimeout(ctx, taskFinalReadTimeout)
		final := c.observeTask(finalCtx, id)
		cancel()
		newest = cmp.Or(final.result.sess, newest)
		// A caller that cancelled during the final read gets an interrupted
		// wait, not exit 4 from the stale observation.
		if err := ctx.Err(); err != nil {
			return interruptedTask(id, last)
		}
		if final.readFailed && refusedByGrant(final.result.cause) {
			return final.result
		}
		finalReadFailed = final.readFailed
		finalReadReason = final.result.Reason
		if !final.readFailed {
			switch final.result.Status {
			case taskStatusFailed, taskStatusNeedsInput, taskStatusDone:
				return final.result
			case taskStatusQueued:
				last = final.result
			default:
				last = final.result
				phase = final.phase
			}
		}
	}
	// A cancel that landed after the last poll is an interruption too, not a
	// timeout of whatever phase was read last.
	if err := ctx.Err(); err != nil {
		return interruptedTask(id, last)
	}
	// Every timeout here is a task that was submitted but not confirmed. It
	// is never reported as a failure to retry: exit 4, do not start it again.
	out := last
	out.TaskID = id.String()
	if out.SessionIDs == nil {
		out.SessionIDs = []string{id.session}
	}
	if out.Status == "" || out.Status == taskStatusFailed {
		out.Status = taskStatusStarting
	}
	out.waitTimedOut = true
	const notAgain = "it was submitted, so do not start it again"
	follow := fmt.Sprintf("follow it with `ao task wait %s`", id)
	check := fmt.Sprintf("`ao session get %s`", id.session)
	switch {
	case last.Status == taskStatusQueued && finalReadFailed:
		out.Reason = fmt.Sprintf("timed out after %s; the task was queued at the last check, but the final status read failed (%s), so its state is unknown; %s", timeout, finalReadReason, notAgain)
		out.Fix = fmt.Sprintf("check `ao task status %s` before doing anything else", id)
	case last.Status == taskStatusQueued:
		out.Reason = fmt.Sprintf("timed out after %s while still queued behind the agent's current turn; the task is accepted and will run, so do not start it again", timeout)
		out.Fix = fmt.Sprintf("wait longer with `ao task wait %s`, or check %s", id, check)
	case last.Status == taskStatusRunning:
		out.Reason = fmt.Sprintf("timed out after %s: the agent had only just started the task; %s", timeout, notAgain)
		out.Fix = follow + ", or check " + check
	case phase == taskPhaseProvisioning:
		out.Reason = fmt.Sprintf("timed out after %s: workspace setup had not finished; %s", timeout, notAgain)
		out.Fix = follow + "; if setup is stuck, check the project's setup steps and " + check
	case phase == taskPhaseTerminalStopped:
		out.Reason = fmt.Sprintf("timed out after %s: the agent went back to its prompt without a recorded reply to the task, so it may have stopped on an error; %s", timeout, notAgain)
		out.Fix = follow + ", or check " + check + " (or open the session in the Orchestrator app)"
	case phase == taskPhaseTerminalPrompt || phase == taskPhaseTerminalIdle:
		out.Reason = fmt.Sprintf("timed out after %s: the terminal session has not shown the task yet; %s", timeout, notAgain)
		out.Fix = follow + ", or check " + check + " (or open the session in the Orchestrator app)"
	default:
		out.Reason = fmt.Sprintf("timed out after %s: the task has not started yet; %s", timeout, notAgain)
		if !anyRead {
			out.Reason = fmt.Sprintf("timed out after %s: no status read succeeded, so the task's state could not be confirmed; %s", timeout, notAgain)
		}
		out.Fix = follow + ", or check " + check
		if harness != "" {
			out.Fix += "; if " + harness + " is not signed in, " + strings.TrimSuffix(c.signInFix(ctx, harness), ", then retry") + " first"
		}
	}
	if last.Reason != "" && last.Status != taskStatusQueued {
		out.Reason += " (last reading: " + last.Reason + ")"
	}
	return out
}

// newerTurns is how many turns the session has after turns[i].
func (h *taskTerminalHistory) newerTurns(i int) int {
	if i < len(h.offsets) {
		return h.offsets[i]
	}
	return len(h.turns) - 1 - i
}

// unavailableModelResult replaces Codex's raw refusal of a model the signed-in
// ChatGPT account cannot use with a plain reason and the commands that move this
// session to another model and resend the brief. A new task would start on the
// same default model, and a project-wide --model would also apply to its other
// agents, so the fix stays on this session. usable names the models the
// account lists, best first; with them the fix is a command to run as is.
func unavailableModelResult(model, session string, usable []string) (reason, fix string) {
	reason = codexagent.UnavailableModelMessage(model, usable)
	resend := fmt.Sprintf("then send the brief again with `ao send --session %s --message \"<brief>\"`", session)
	if len(usable) == 0 {
		fix = fmt.Sprintf("pick a model this account can use (`codex` lists them under /model), switch this session to it with `ao session switch %s --model <model>`, %s", session, resend)
		return reason, fix
	}
	fix = fmt.Sprintf("switch this session to a model this account can use with `ao session switch %s --model %s`, %s", session, usable[0], resend)
	return reason, fix
}

// switchModelFix moves a session whose agent refused its model to one the
// account can use, then resends the brief: a new task would start on the same
// model. usable names the models the agent lists, best first.
func switchModelFix(session, agent string, usable []string) string {
	resend := fmt.Sprintf("then send the brief again with `ao send --session %s --message \"<brief>\"`", session)
	if len(usable) == 0 {
		return fmt.Sprintf("switch this session to a model this account can use with `ao session switch %s --model <model>` (`ao agent models %s` lists them), %s", session, agent, resend)
	}
	return fmt.Sprintf("switch this session to a model this account can use with `ao session switch %s --model %s` (`ao agent models %s` lists them), %s", session, usable[0], agent, resend)
}

// usableModels reads the models the session's agent can start a session on
// for this account, leaving out the refused one, the agent's default first.
// Nil when the list cannot be read: the fix then says where to find them.
func (c *commandContext) usableModels(ctx context.Context, sess taskSession, refused string) []string {
	agent := strings.TrimSpace(sess.Harness)
	if agent == "" {
		return nil
	}
	catalog, err := c.fetchAgentModels(ctx, agent, strings.TrimSpace(sess.ProjectID))
	if err != nil {
		return nil
	}
	return catalog.usable(refused)
}

// taskBackgroundTasks is the part of GET /sessions/{id}/background-tasks a
// task wait reads.
type taskBackgroundTasks struct {
	Tasks []struct {
		ID          string     `json:"id"`
		Description string     `json:"description"`
		Command     string     `json:"command"`
		State       string     `json:"state"`
		StartedAt   *time.Time `json:"startedAt"`
	} `json:"tasks"`
}

// liveBackgroundTask names a background task the session's agent started that
// is still running or paused. A daemon without the route (an older one), or a
// provider that reports none, reads as having none. A task that started at or
// after laterWork (when set: the moment a later turn for other work started
// running) belongs to that work, not this task.
func (c *commandContext) liveBackgroundTask(ctx context.Context, session string, laterWork time.Time) (string, bool, error) {
	var got taskBackgroundTasks
	if err := c.getJSON(ctx, "sessions/"+url.PathEscape(session)+"/background-tasks", &got); err != nil {
		// Only a route an older daemon lacks means no background tasks. Any
		// other failure (a passing one, a refusal, a body that does not
		// decode) says nothing about running work, so the caller keeps the
		// task provisional or stops on the refusal.
		var apiErr apiResponseError
		if errors.As(err, &apiErr) && (apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusNotImplemented) {
			return "", false, nil
		}
		return "", false, err
	}
	for _, t := range got.Tasks {
		if t.State != "running" && t.State != "paused" {
			continue
		}
		if !laterWork.IsZero() && t.StartedAt != nil && !t.StartedAt.Before(laterWork) {
			continue
		}
		name := strings.TrimSpace(t.Description)
		if name == "" {
			name = strings.TrimSpace(t.Command)
		}
		if name == "" {
			name = t.ID
		}
		return strconv.Quote(name), true, nil
	}
	return "", false, nil
}
