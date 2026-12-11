package cli

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// `--until done` waits for a task to finish instead of only confirming that
// it started. It reuses the status reading of `ao task status` and prints the
// agent's final reply once the task is done.
//
// Exit codes: 0 done, 1 failed, 3 waiting on the user, 4 the wait ended while
// the task was still in progress (queued, starting or running) or was
// interrupted; it was submitted, so it must not be started again.

// waitTaskDone polls until the task is done, failed or needs the user, or the
// timeout ends.
func (c *commandContext) waitTaskDone(ctx context.Context, res taskResult, timeout time.Duration) taskResult {
	id, err := parseTaskID(res.TaskID)
	if err != nil {
		return res
	}
	id.untilDone = true
	res = untilDoneView(res)
	switch {
	case res.Status == taskStatusDone && len(res.workers) > 0:
		// An orchestrator's done reading is confirmed below like any other.
	case (res.Status == taskStatusFailed || res.Status == taskStatusNeedsInput) && len(res.workers) > 0:
		// `task start` read this without completion-mode worker attribution:
		// a reused worker's approval or failure for other work may not belong
		// to this task, so read again below before reporting it.
		res.Status, res.Reason, res.Fix = taskStatusRunning, "re-reading the workers for this task", ""
	case res.Status == taskStatusDone && res.sess != nil && res.sess.Mode != "tui":
		// `task start` read this turn without checking background work; a
		// task the agent left running is not done yet.
		switch task, ok, err := c.liveBackgroundTask(ctx, id.session, time.Time{}); {
		case refusedByGrant(err):
			// A refusal won't clear on a later poll: exit 5 now.
			res.Status, res.Reason, res.Fix = taskStatusFailed, fmt.Sprintf("read background tasks of %s: %s", id.session, err), ""
			res.cause = err
			return res
		case err != nil:
			res.Status, res.Reason = taskStatusRunning, fmt.Sprintf("the agent finished its turn, but its background tasks could not be read (%s), so it may still have work running", err)
		case ok:
			res.Status, res.Reason = taskStatusRunning, fmt.Sprintf("the agent finished its turn, but its background task %s is still running", task)
		default:
			return res
		}
	case res.Status == taskStatusDone, res.Status == taskStatusFailed, res.Status == taskStatusNeedsInput:
		return res
	}
	_, timestamped := id.terminalSince()
	deadline := c.deps.Now().Add(timeout)
	last := res
	if res.Status == taskStatusDone && len(res.workers) > 0 {
		last = provisionalDone(res) // not confirmed yet
	}
	// Work the start read already saw counts, but never a prompt-only reading.
	sawTerminalWork := res.phase == taskPhaseTerminalActive || (timestamped && res.activity == "active")
	anyRead := res.Status != "" && !res.unread
	// promptSince: when a timestamped terminal task with no recorded turn was
	// first seen back at the agent's prompt after working.
	var promptSince time.Time
	// heldDone is an orchestrator task's done reading, held until it has
	// stood for settleFor (with no report pending, when the daemon says so):
	// the daemon delivers a worker's report to
	// the orchestrator as a new turn only after a debounce, so it can appear
	// a few seconds after the worker finished.
	var heldDone *taskResult
	var heldSince time.Time
	// reports is what earlier report-list reads said, kept through failed
	// reads.
	var reports reportView
	for {
		if err := ctx.Err(); err != nil {
			if heldDone != nil {
				last = provisionalDone(*heldDone)
			}
			return interruptedDoneWait(id, last)
		}
		remaining := deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			break
		}
		readCtx, cancel := context.WithTimeout(ctx, remaining)
		obs := c.observeTask(readCtx, id)
		reports = carryPendingReports(&obs.result, reports)
		obs.result = untilDoneView(obs.result)
		readErr := readCtx.Err()
		cancel()
		if obs.readFailed && obs.missing {
			// The task's session was deleted: no later read can show it finish.
			return obs.result
		}
		if finishedReading(obs) {
			if obs.result.Status == taskStatusDone && len(obs.result.workers) > 0 {
				if heldDone == nil || !sameWorkers(*heldDone, obs.result) {
					// A new worker's report gets its own full window.
					heldSince = c.deps.Now()
				}
				if !doneSettled(heldDone, obs.result, c.deps.Now().Sub(heldSince)) {
					held := obs.result
					heldDone = &held
					c.deps.Sleep(min(taskDonePollInterval, deadline.Sub(c.deps.Now())))
					continue
				}
			}
			// A final reading is kept even if a cancel arrived meanwhile.
			return obs.result
		}
		if heldDone != nil && obs.readFailed {
			// The read says nothing new: keep holding and polling until a read
			// confirms it or the deadline sends it through the final read.
			c.deps.Sleep(min(taskDonePollInterval, deadline.Sub(c.deps.Now())))
			continue // the loop top handles a cancel or the deadline
		}
		heldDone = nil
		if err := ctx.Err(); err != nil {
			if !obs.readFailed {
				last = obs.result // the newest reading: still in progress
			}
			return interruptedDoneWait(id, last)
		}
		if obs.readFailed && readErr != nil {
			break // the read ran into the deadline
		}
		if obs.readFailed && obs.transient {
			// Says nothing about the task: keep the last reading.
			if last.Status == "" || last.Status == taskStatusFailed {
				last.Status = taskStatusStarting
			}
			last.Reason = "the last status read failed: " + obs.result.Reason
		} else {
			last = obs.result
			anyRead = true
			if obs.phase == taskPhaseTerminalActive {
				sawTerminalWork = true
			}
			if timestamped && obs.phase == taskPhaseTerminalIdle {
				// No turn recorded for the brief yet. Once the agent has worked
				// and sat at its prompt past the settle time with still nothing
				// recorded, its harness records no turn for it (or the turn ended
				// on an error): waiting longer would not tell more.
				switch obs.activity {
				case "active":
					sawTerminalWork, promptSince = true, time.Time{}
				case "idle", "waiting_input":
					now := c.deps.Now()
					if sawTerminalWork && promptSince.IsZero() {
						promptSince = now
					}
					if sawTerminalWork && now.Sub(promptSince) >= taskTerminalNoReplySettle {
						last.Status = taskStatusNeedsInput
						last.Reason = "the terminal agent worked and went back to its prompt, but no turn with a reply was recorded for this task, so it cannot report whether the task is done; it was submitted, so do not start it again"
						last.Fix = fmt.Sprintf("check the session with `ao session get %s` or open it in the Orchestrator app", id.session)
						return last
					}
				}
			}
			if !timestamped && obs.phase == taskPhaseTerminalPrompt && sawTerminalWork {
				// A terminal session with no recorded turns looks the same at
				// its prompt before and after a task, so waiting longer would
				// never tell more. A person has to look.
				last.Status = taskStatusNeedsInput
				last.Reason = "the terminal agent worked and is back at its prompt, but this session records no turns, so it cannot report whether the task is done; it was submitted, so do not start it again"
				last.Fix = fmt.Sprintf("check the session with `ao session get %s` or open it in the Orchestrator app", id.session)
				return last
			}
			switch last.Status {
			case taskStatusDone, taskStatusFailed, taskStatusNeedsInput:
				return last
			}
			if len(last.goneWorkers) > 0 {
				// Waiting longer would only run out the timeout.
				return goneWorkersFailed(id, last)
			}
		}
		remaining = deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			break
		}
		c.deps.Sleep(min(taskDonePollInterval, remaining))
	}

	if heldDone != nil {
		// Not done until a fresh read confirms it: the final read below
		// returns it when it still reads done and has settled.
		last, anyRead = provisionalDone(*heldDone), true
	}
	// Re-read once, bounded, so a task that finished during the last sleep is
	// reported as finished, not as still in progress.
	if err := ctx.Err(); err != nil {
		return interruptedDoneWait(id, last)
	}
	finalCtx, cancel := context.WithTimeout(ctx, taskFinalReadTimeout)
	final := c.observeTask(finalCtx, id)
	carryPendingReports(&final.result, reports)
	final.result = untilDoneView(final.result)
	cancel()
	if final.readFailed && final.missing {
		return final.result
	}
	// The same settlement test as a poll's: an answered report settles it
	// with no held reading; the other branches need a held reading of the
	// same workers. Time after the deadline does not count toward the timed
	// report window: the wait ended inside it.
	var held *taskResult
	var heldFor time.Duration
	if heldDone != nil && sameWorkers(*heldDone, final.result) {
		held, heldFor = heldDone, min(c.deps.Now().Sub(heldSince), deadline.Sub(heldSince))
	}
	unsettled := final.result.Status == taskStatusDone && len(final.result.workers) > 0 &&
		!doneSettled(held, final.result, heldFor)
	if finishedReading(final) && !unsettled {
		return final.result
	}
	if err := ctx.Err(); err != nil {
		return interruptedDoneWait(id, last)
	}
	if unsettled && !final.readFailed {
		final.result = provisionalDone(final.result)
	}
	if !final.readFailed {
		last = final.result
		anyRead = true
		if len(last.goneWorkers) > 0 {
			return goneWorkersFailed(id, last)
		}
	}

	out := last
	out.TaskID = id.String()
	if out.SessionIDs == nil {
		out.SessionIDs = []string{id.session}
	}
	if out.Status == "" || out.Status == taskStatusFailed {
		out.Status = taskStatusStarting
	}
	out.untilDoneTimedOut = true
	out.Reason = fmt.Sprintf("timed out after %s while the task was still %s; it is still in progress, so do not start it again", timeout, out.Status)
	if !anyRead {
		out.Reason = fmt.Sprintf("timed out after %s: no status read succeeded, so the task's state is unknown; it was submitted, so do not start it again", timeout)
	}
	if last.Reason != "" {
		out.Reason += " (last reading: " + last.Reason + ")"
	}
	out.Fix = fmt.Sprintf("keep waiting with `ao task wait %s --until done`, or check `ao task status %s`", id, id)
	return out
}

// sameWorkers reports whether two readings name the same workers, each on
// the same turn: a worker that started another turn may write a new report,
// so its window starts again. A terminal worker's turn is not known, so for
// one this cannot show it stayed on a turn (see turnsUnknown).
func sameWorkers(a, b taskResult) bool {
	if len(a.workers) != len(b.workers) {
		return false
	}
	for i := range a.workers {
		if a.workers[i].SessionID != b.workers[i].SessionID || !a.workers[i].turnSince.Equal(b.workers[i].turnSince) {
			return false
		}
	}
	return true
}

// doneSettled reports whether an orchestrator task's done reading can be
// reported, given the reading held before it and how long done has been held.
//
// A daemon that records the turn each report went into leaves no guess:
//   - every worker's final report is in an orchestrator turn this reading
//     shows finished: done at once;
//   - otherwise (a worker that filed no report for its latest turn) done
//     stands once a second reading of the same worker turns agrees, with no
//     report pending at either, and no delivered report naming a turn the
//     second reading's conversation does not show yet (the report list is
//     read after the conversation, so a report can be acknowledged into a
//     turn that reading missed). Reports are filed only during a turn, and the
//     second reading's report list was read after the first saw those turns
//     finished, so a report from them would show there.
//
// An older daemon falls back to time: the reading must stand for
// settleAfter, and the first reading to show every report delivered is not
// enough on its own, since its conversation was read before its report list.
func doneSettled(held *taskResult, res taskResult, elapsed time.Duration) bool {
	switch {
	case len(res.unseenReportTurns) > 0:
		// A report went into a turn this reading does not show: that turn
		// may still be answering it, whatever the other reports say.
		return false
	case res.reportsAnswered:
		return true
	case res.reportsTracked && !turnsUnknown(res):
		return held != nil && held.reportsTracked && sameWorkers(*held, res) &&
			len(held.pendingReports) == 0 && len(res.pendingReports) == 0
	}
	// From here, a daemon without delivery tracking, or a worker whose turn
	// is not known: the reading must stand for the settle time.
	if res.reportsKnown && res.allReported && (held == nil || !held.allReported) {
		return false
	}
	return elapsed >= settleAfter(held, res)
}

// turnsUnknown reports whether any worker's turn is not known, so two
// readings cannot confirm it stayed on one turn.
func turnsUnknown(res taskResult) bool {
	for _, w := range res.workers {
		if w.turnUnknown {
			return true
		}
	}
	return false
}

// provisionalDone is an orchestrator task's done reading that has not yet
// stood for taskReportSettle: still in progress, since a worker's report may
// yet reach the orchestrator.
func provisionalDone(res taskResult) taskResult {
	res.Status = taskStatusRunning
	res.Reason = "the orchestrator and its workers finished, but a worker's report may still reach the orchestrator (it is delivered after a short delay)"
	return res
}

// settleAfter is how long an orchestrator task's done reading must stand,
// given the reading held before it. When the daemon reports delivery state
// and every worker's final report had already reached the orchestrator at
// the held reading, this reading's conversation was read after that, so it
// shows any answer to those reports: one confirming poll is enough.
// Otherwise a report can still be written after a worker's turn ends, so the
// fixed taskReportSettle applies (a report written in that time reads
// pending).
func settleAfter(held *taskResult, res taskResult) time.Duration {
	if held != nil && held.reportsKnown && held.allReported && res.reportsKnown && res.allReported {
		return taskDonePollInterval
	}
	return taskReportSettle
}

// reportView is what earlier reads of the report list said, carried into
// later reads.
type reportView struct {
	// pending: the last successful read's undelivered reports.
	pending []string
}

// carryPendingReports keeps the task from reading done on a failed
// report-list read: the last known undelivered reports stay pending, and
// with none known the reports' state is unknown (a report may have been
// written since the last successful read). Only a later successful read can
// show them delivered. It returns the view to carry into the next read.
func carryPendingReports(res *taskResult, view reportView) reportView {
	switch {
	case res.reportsReadFailed:
		if len(view.pending) > 0 {
			res.pendingReports = view.pending
		} else {
			res.reportsUnknown = true
		}
		return view
	case res.reportsKnown:
		return reportView{pending: res.pendingReports}
	}
	return view
}

// taskReportSettle is how long an orchestrator task's done reading must
// stand before `--until done` reports it: the daemon's debounce before it
// delivers a worker's done report, plus a margin.
var taskReportSettle = domain.ReportEarlyFlushDebounce + 5*time.Second

// goneWorkersFailed reports an orchestrator task whose only unfinished
// workers were deleted: no later read can show them finishing.
func goneWorkersFailed(id taskID, res taskResult) taskResult {
	res.Status = taskStatusFailed
	res.Reason = "the orchestrator finished, but these workers no longer exist, so they cannot finish: " + strings.Join(res.goneWorkers, ", ")
	res.Fix = fmt.Sprintf("check the workers with `ao session ls` and `ao task status %s`; it was submitted, so do not start it again", id)
	return res
}

// untilDoneView is a reading as `--until done` reports it: an orchestrator
// task whose workers finished is still in progress while the orchestrator
// answers their reports, and its reply is the last answer it gave there.
func untilDoneView(res taskResult) taskResult {
	session, _, _ := strings.Cut(res.TaskID, ":")
	// A request in a report-answer turn needs the user even while a worker
	// that turn started is still running.
	if res.followUp.asks != "" && (res.Status == taskStatusDone || res.Status == taskStatusRunning) {
		res.Status = taskStatusNeedsInput
		res.Reason = fmt.Sprintf("the workers finished; the orchestrator is waiting for your answer or approval while answering their reports (turn %s)", res.followUp.asks)
		res.Fix = fmt.Sprintf("answer the pending request in session %s (open it in the Orchestrator app; `ao session get %s` shows it), then keep waiting with `ao task wait %s --until done`", session, session, res.TaskID)
		return res
	}
	if res.Status != taskStatusDone {
		return res
	}
	if res.reportsUnknown {
		res.Status = taskStatusRunning
		res.Reason = "the workers finished, but whether their reports reached the orchestrator could not be read"
		return res
	}
	if len(res.pendingReports) > 0 {
		res.Status = taskStatusRunning
		res.Reason = "the workers finished; the orchestrator has not received the report from " + strings.Join(res.pendingReports, ", ") + " yet"
		return res
	}
	if len(res.undeliveredReports) > 0 {
		res.Reason += "; the report from " + strings.Join(res.undeliveredReports, ", ") + " could not be delivered to the orchestrator, so the reply may not reflect it"
	}
	if res.followUp.pending != "" {
		res.Status = taskStatusRunning
		res.Reason = fmt.Sprintf("the workers finished; the orchestrator is still answering their reports (turn %s)", res.followUp.pending)
		return res
	}
	if res.followUp.failed != "" {
		res.Reason += fmt.Sprintf("; its turn %s answering their reports did not finish, so the reply may not be its final answer", res.followUp.failed)
	}
	if res.followUp.reply != "" {
		fullCap := 0
		res.reply = res.followUp.reply
		res.replyCommand = transcriptCommand(session, 1, res.followUp.replySequence+1, &fullCap, "", "")
	}
	return res
}

// finishedReading reports whether a status read succeeded and found the task
// done, failed or waiting on the user.
func finishedReading(obs taskObservation) bool {
	if obs.readFailed {
		return false
	}
	switch obs.result.Status {
	case taskStatusDone, taskStatusFailed, taskStatusNeedsInput:
		return true
	}
	return false
}

// interruptedDoneWait is interruptedTask for `--until done`: the follow-up
// command keeps waiting for completion.
func interruptedDoneWait(id taskID, last taskResult) taskResult {
	res := interruptedTask(id, last)
	res.Reason = fmt.Sprintf("the wait was interrupted while the task was still %s; it is still in progress, so do not start it again", res.Status)
	if last.Reason != "" {
		res.Reason += " (last reading: " + last.Reason + ")"
	}
	res.Fix = fmt.Sprintf("keep waiting with `ao task wait %s --until done`, or check `ao task status %s`", id, id)
	return res
}

// untilDoneFollowUp makes a fix's "keep waiting" command keep waiting for
// completion: a bare `ao task wait <id>` would return once the task started.
func untilDoneFollowUp(fix, taskID string) string {
	if taskID == "" {
		return fix
	}
	bare := "`ao task wait " + taskID + "`"
	return strings.ReplaceAll(fix, bare, "`ao task wait "+taskID+" --until done`")
}

// stripC1 drops C1 control characters (U+0080-U+009F), which some terminals
// read as escape sequences, from agent-written text.
func stripC1(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 0x80 && r <= 0x9f {
			return -1
		}
		return r
	}, s)
}

// capTaskReply cleans a reply for printing and keeps its start and end when it
// is longer than maxChars, naming the command that prints it in full.
func capTaskReply(reply string, maxChars int, fullCmd string) (string, bool) {
	reply = strings.TrimSpace(stripC1(sanitizeText(reply)))
	if utf8.RuneCountInString(reply) <= maxChars {
		return reply, false
	}
	return elideWithCommand(reply, maxChars, fullCmd), true
}

// replyMarkerCommand is the command a shortened reply's marker names. A
// terminal reply is selected by its offset from the newest turn, so the
// marker says a later turn shifts it.
func replyMarkerCommand(cmd string, byOffset bool) string {
	if byOffset && cmd != "" {
		return cmd + " (counted from the newest turn as of this wait; a later turn shifts it)"
	}
	return cmd
}

// writeTaskDoneResult prints the result of a `--until done` wait: the usual
// status lines, the workers of an orchestrator task, and the final reply.
func (c *commandContext) writeTaskDoneResult(cmd *cobra.Command, res taskResult, asJSON bool) error {
	res.Fix = c.onHost(untilDoneFollowUp(res.Fix, res.TaskID))
	// The full-reply commands run on the machine that ran the task.
	res.replyCommand = c.onHostCommand(res.replyCommand)
	res.workers = slices.Clone(res.workers)
	for i := range res.workers {
		res.workers[i].replyCommand = c.onHostCommand(res.workers[i].replyCommand)
	}
	// Reasons can carry agent or provider text: clean it for every output,
	// including the exit message on stderr.
	res.Reason = strings.TrimSpace(stripC1(sanitizeText(res.Reason)))
	res.Fix = strings.TrimSpace(stripC1(sanitizeText(res.Fix)))
	if res.SessionIDs == nil {
		res.SessionIDs = []string{}
	}
	doc := taskDoneJSON{
		Status: res.Status, TaskID: res.TaskID, SessionIDs: res.SessionIDs, Reason: res.Reason, Fix: res.Fix,
		Agent: res.Agent, Model: res.Model, Effort: res.Effort, Workers: []taskWorkerReport{},
	}
	if res.sess != nil {
		doc.URL = res.sess.URL
	}
	if res.Status == taskStatusDone {
		doc.Reply, doc.ReplyTruncated = capTaskReply(res.reply, taskReplyCap, replyMarkerCommand(res.replyCommand, res.replyByOffset))
	}
	for _, w := range res.workers {
		w.Reason = strings.TrimSpace(stripC1(sanitizeText(w.Reason)))
		if w.Status == taskStatusDone {
			w.Reply, w.ReplyTruncated = capTaskReply(w.Reply, taskWorkerReplyCap, replyMarkerCommand(w.replyCommand, w.replyByOffset))
		} else {
			w.Reply, w.ReplyTruncated = "", false
		}
		doc.Workers = append(doc.Workers, w)
	}
	out := cmd.OutOrStdout()
	if asJSON {
		if err := writeJSON(out, doc); err != nil {
			return err
		}
		return taskResultExit(res)
	}
	if err := writeTaskLines(out, res); err != nil {
		return err
	}
	var b strings.Builder
	for _, w := range doc.Workers {
		fmt.Fprintf(&b, "  worker %s: %s", w.SessionID, w.Status)
		if w.Reason != "" {
			fmt.Fprintf(&b, " (%s)", w.Reason)
		}
		b.WriteString("\n")
		if w.Reply != "" {
			for _, line := range strings.Split(w.Reply, "\n") {
				b.WriteString("    " + line + "\n")
			}
		}
	}
	switch {
	case doc.Reply != "":
		b.WriteString("reply:\n" + doc.Reply + "\n")
	case res.Status == taskStatusDone:
		b.WriteString("reply: (the agent wrote no reply text)\n")
	}
	if _, err := fmt.Fprint(out, b.String()); err != nil {
		return err
	}
	return taskResultExit(res)
}

// onHostCommand qualifies a bare `ao ...` command (no backticks) for the
// host this command ran against, as onHost does for a hint.
func (c *commandContext) onHostCommand(cmd string) string {
	if cmd == "" {
		return ""
	}
	out := c.onHost("`" + cmd + "`")
	out = strings.TrimPrefix(out, "`")
	return strings.Replace(out, "`", "", 1)
}
