package cli

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/spf13/cobra"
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
	switch res.Status {
	case taskStatusDone, taskStatusFailed, taskStatusNeedsInput:
		return res
	}
	_, timestamped := id.terminalSince()
	deadline := c.deps.Now().Add(timeout)
	last := res
	sawTerminalWork := res.phase == taskPhaseTerminalActive
	anyRead := res.Status != "" && !res.unread
	// promptSince: when a timestamped terminal task with no recorded turn was
	// first seen back at the agent's prompt after working.
	var promptSince time.Time
	for {
		if err := ctx.Err(); err != nil {
			return interruptedDoneWait(id, last)
		}
		remaining := deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			break
		}
		readCtx, cancel := context.WithTimeout(ctx, remaining)
		obs := c.observeTask(readCtx, id)
		readErr := readCtx.Err()
		cancel()
		if finishedReading(obs) {
			// A final reading is kept even if a cancel arrived meanwhile.
			return obs.result
		}
		if err := ctx.Err(); err != nil {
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
		}
		remaining = deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			break
		}
		c.deps.Sleep(min(taskDonePollInterval, remaining))
	}

	// Re-read once, bounded, so a task that finished during the last sleep is
	// reported as finished, not as still in progress.
	if err := ctx.Err(); err != nil {
		return interruptedDoneWait(id, last)
	}
	finalCtx, cancel := context.WithTimeout(ctx, taskFinalReadTimeout)
	final := c.observeTask(finalCtx, id)
	cancel()
	if finishedReading(final) {
		return final.result
	}
	if err := ctx.Err(); err != nil {
		return interruptedDoneWait(id, last)
	}
	if !final.readFailed {
		last = final.result
		anyRead = true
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
	res.Fix = fmt.Sprintf("keep waiting with `ao task wait %s --until done`, or check `ao task status %s`", id, id)
	return res
}

// capTaskReply cleans a reply for printing and keeps its start and end when it
// is longer than maxChars, naming the command that prints it in full.
func capTaskReply(reply string, maxChars int, fullCmd string) (string, bool) {
	reply = strings.TrimSpace(sanitizeText(reply))
	if utf8.RuneCountInString(reply) <= maxChars {
		return reply, false
	}
	return elideWithCommand(reply, maxChars, fullCmd), true
}

// writeTaskDoneResult prints the result of a `--until done` wait: the usual
// status lines, the workers of an orchestrator task, and the final reply.
func writeTaskDoneResult(cmd *cobra.Command, res taskResult, asJSON bool) error {
	if res.SessionIDs == nil {
		res.SessionIDs = []string{}
	}
	doc := taskDoneJSON{
		Status: res.Status, TaskID: res.TaskID, SessionIDs: res.SessionIDs, Reason: res.Reason, Fix: res.Fix,
		Workers: []taskWorkerReport{},
	}
	if res.Status == taskStatusDone {
		doc.Reply, doc.ReplyTruncated = capTaskReply(res.reply, taskReplyCap, res.replyCommand)
	}
	for _, w := range res.workers {
		if w.Status == taskStatusDone {
			w.Reply, w.ReplyTruncated = capTaskReply(w.Reply, taskWorkerReplyCap, w.replyCommand)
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
	if doc.Reply != "" {
		b.WriteString("reply:\n" + doc.Reply + "\n")
	}
	if _, err := fmt.Fprint(out, b.String()); err != nil {
		return err
	}
	return taskResultExit(res)
}
