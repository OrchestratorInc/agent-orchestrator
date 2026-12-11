package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync/atomic"
	"testing"

	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// decodeTaskDoneResult checks the `--until done` JSON shape: the stable task
// fields plus reply, replyTruncated and workers, and nothing else.
func decodeTaskDoneResult(t *testing.T, out string) map[string]any {
	t.Helper()
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("stdout is not JSON: %v\n%s", err, out)
	}
	// Every stable field is always present; url, agent, model and effort
	// appear only when known.
	keys := make([]string, 0, len(res))
	for k := range res {
		if !slices.Contains([]string{"url", "agent", "model", "effort"}, k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	want := []string{"fix", "reason", "reply", "replyTruncated", "sessionIds", "status", "taskId", "workers"}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("JSON keys = %v, want %v: %s", keys, want, out)
	}
	return res
}

func chatSession(id, activity string) string {
	return `{"session":{"id":"` + id + `","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"` + activity + `"}}}`
}

// Each exit path of `ao task wait --until done` on a Chat worker task.
func TestTaskWaitUntilDoneExitPaths(t *testing.T) {
	running := `{"turns":[{"id":"t1","state":"running"}],"messages":[{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"fix calc"}]}`
	cases := []struct {
		name       string
		final      string // conversation once the task has run a while
		args       []string
		wantExit   int
		wantStatus string
		wantReply  string
		wantReason []string
		wantFix    string
	}{
		{
			name: "done with the final reply",
			final: `{"turns":[{"id":"t1","state":"completed"}],"messages":[
				{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"fix calc"},
				{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"Looking at calc.go"},
				{"id":"m3","turnId":"t1","sequence":5,"role":"assistant","text":"Fixed the overflow in calc.go and added a test."}]}`,
			wantExit: 0, wantStatus: "done", wantReply: "Fixed the overflow in calc.go and added a test.",
			wantReason: []string{"the agent finished its turn"},
		},
		{
			name:     "failed",
			final:    `{"turns":[{"id":"t1","state":"failed","errorMessage":"tests failed"}]}`,
			wantExit: 1, wantStatus: "failed", wantReason: []string{"tests failed"},
		},
		{
			name:     "needs input",
			final:    `{"turns":[{"id":"t1","state":"running"}],"activities":[{"turnId":"t1","activityKind":"approval","status":"pending"}]}`,
			wantExit: 3, wantStatus: "needs_input", wantReason: []string{"waiting for your answer or approval"},
			// The follow-up keeps waiting for completion, not only for a start.
			wantFix: "then keep waiting with `ao task wait repo-1 --until done`",
		},
		{
			name:     "timeout while still running",
			final:    running,
			args:     []string{"--timeout", "2m"},
			wantExit: 4, wantStatus: "running",
			wantReason: []string{"timed out after 2m0s while the task was still running", "still in progress", "do not start it again"},
			wantFix:    "keep waiting with `ao task wait repo-1 --until done`",
		},
		{
			name:     "timeout while still queued",
			final:    `{"turns":[{"id":"t1","state":"queued"}]}`,
			args:     []string{"--timeout", "1m"},
			wantExit: 4, wantStatus: "queued",
			wantReason: []string{"while the task was still queued", "do not start it again"},
			wantFix:    "keep waiting with `ao task wait repo-1 --until done`",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			deps := fakeClockDeps()
			start := deps.Now()
			d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
			// Running well past the started-mode settle, then the final state:
			// a wait that stopped at "started" would never see it.
			d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
				if deps.Now().Sub(start) < 40*time.Second {
					return 200, running
				}
				return 200, tc.final
			})
			args := append([]string{"task", "wait", "repo-1", "--until", "done", "--json"}, tc.args...)
			out, _, err := executeCLI(t, deps, args...)
			if got := ExitCode(err); got != tc.wantExit {
				t.Fatalf("exit = %d (%v), want %d\n%s", got, err, tc.wantExit, out)
			}
			res := decodeTaskDoneResult(t, out)
			if res["status"] != tc.wantStatus || res["reply"] != tc.wantReply || res["replyTruncated"] != false {
				t.Fatalf("result = %v", res)
			}
			for _, want := range tc.wantReason {
				if !strings.Contains(res["reason"].(string), want) {
					t.Fatalf("reason = %q, want it to contain %q", res["reason"], want)
				}
			}
			if tc.wantFix != "" && !strings.Contains(res["fix"].(string), tc.wantFix) {
				t.Fatalf("fix = %q, want %q", res["fix"], tc.wantFix)
			}
			if !reflect.DeepEqual(res["workers"], []any{}) {
				t.Fatalf("workers = %v, want []", res["workers"])
			}
		})
	}
}

// Text output prints the reply after the status lines.
func TestTaskWaitUntilDoneTextPrintsTheReply(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"All tests pass.\nNo changes needed."}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	want := "task repo-1: done (the agent finished its turn)\n  sessions: repo-1\nreply:\nAll tests pass.\nNo changes needed.\n"
	if out != want {
		t.Fatalf("stdout = %q, want %q", out, want)
	}
}

// With no --timeout, --until done waits 30 minutes, not the started-mode 2.
func TestTaskWaitUntilDoneDefaultTimeoutIsThirtyMinutes(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"running"}]}`)
	deps := fakeClockDeps()
	start := deps.Now()

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-1", "--until", "done", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	if res := decodeTaskDoneResult(t, out); !strings.Contains(res["reason"].(string), "timed out after 30m0s") {
		t.Fatalf("result = %v", res)
	}
	if waited := deps.Now().Sub(start); waited < 30*time.Minute {
		t.Fatalf("waited %s, want 30m", waited)
	}
}

// An interrupted --until done wait exits 4 and says how to keep waiting.
func TestTaskWaitUntilDoneInterruptedExitsFour(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sleep := deps.Sleep
	deps.Sleep = func(dur time.Duration) {
		sleep(dur)
		cancel()
	}
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"running"}]}`)

	c := &commandContext{deps: deps.withDefaults()}
	res := c.waitTaskDone(ctx, taskResult{TaskID: "repo-1"}, time.Hour)
	if !res.waitInterrupted || res.Status != taskStatusRunning || !strings.Contains(res.Reason, "interrupted while the task was still running; it is still in progress, so do not start it again") ||
		!strings.Contains(res.Fix, "ao task wait repo-1 --until done") {
		t.Fatalf("result = %+v", res)
	}
	cmd := NewRootCommand(Deps{})
	cmd.SetOut(io.Discard)
	if got := ExitCode((&commandContext{}).writeTaskDoneResult(cmd, res, true)); got != 4 {
		t.Fatalf("exit = %d, want 4", got)
	}
}

// A terminal (TUI) worker is done once its history records a reply, and the
// reply is the recorded agent response.
func TestTaskWaitUntilDoneTerminalWorkerReply(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.setFunc("GET /api/v1/sessions/repo-2", func() (int, string) {
		state := "active"
		if deps.Now().Sub(start) >= time.Minute {
			state = "waiting_input"
		}
		return 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"` + state + `"}}}`
	})
	d.setFunc("GET /api/v1/sessions/repo-2/history", func() (int, string) {
		reply := ""
		if deps.Now().Sub(start) >= time.Minute {
			reply = "Renamed the helper and updated callers."
		}
		return 200, `{"total":1,"offset":0,"turns":[{"userRequest":"rename helper","agentResponse":"` + reply + `","at":"` + fakeNowRFC3339(0) + `"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["reply"] != "Renamed the helper and updated callers." {
		t.Fatalf("result = %v", res)
	}
	if deps.Now().Sub(start) < time.Minute {
		t.Fatal("returned before the turn recorded its reply")
	}
}

// A terminal session that records no turns cannot show completion: once it
// worked and is back at its prompt, a person has to look (exit 3), instead of
// waiting out the whole timeout.
func TestTaskWaitUntilDoneTerminalWithoutHistoryNeedsAPerson(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.setFunc("GET /api/v1/sessions/repo-orchestrator", func() (int, string) {
		state := "waiting_input"
		if elapsed := deps.Now().Sub(start); elapsed >= 2*time.Second && elapsed < 6*time.Second {
			state = "active"
		}
		return 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"` + state + `"}}}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator", "--until", "done", "--json")
	if got := ExitCode(err); got != 3 {
		t.Fatalf("exit = %d (%v), want 3", got, err)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "needs_input" || !strings.Contains(res["reason"].(string), "cannot report whether the task is done") ||
		!strings.Contains(res["fix"].(string), "ao session get repo-orchestrator") {
		t.Fatalf("result = %v", res)
	}
	if deps.Now().Sub(start) > time.Minute {
		t.Fatal("waited out the timeout instead of returning")
	}
}

// An orchestrator task is done once its turn and every worker finished; the
// output carries the orchestrator's reply and each worker with its own.
func TestTaskWaitUntilDoneOrchestratorWithWorkers(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	for _, id := range []string{"repo-orchestrator", "repo-3", "repo-4"} {
		d.set("GET /api/v1/sessions/"+id, 200, chatSession(id, "active"))
	}
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"messages":[
		{"id":"m1","turnId":"t2","sequence":1,"role":"user","text":"fix calc and docs"},
		{"id":"m2","turnId":"t2","sequence":4,"role":"assistant","text":"Started repo-3 for calc and repo-4 for docs."}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
		{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}],"messages":[
		{"id":"x1","turnId":"w1","sequence":3,"role":"assistant","text":"calc fixed"}]}`)
	d.setFunc("GET /api/v1/sessions/repo-4/conversation", func() (int, string) {
		if deps.Now().Sub(start) < time.Minute {
			return 200, `{"turns":[{"id":"w1","state":"running"}]}`
		}
		return 200, `{"turns":[{"id":"w1","state":"completed"}],"messages":[{"id":"y1","turnId":"w1","sequence":3,"role":"assistant","text":"docs updated"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["reply"] != "Started repo-3 for calc and repo-4 for docs." ||
		!strings.Contains(res["reason"].(string), "its 2 worker(s) finished") {
		t.Fatalf("result = %v", res)
	}
	workers := res["workers"].([]any)
	if len(workers) != 2 {
		t.Fatalf("workers = %v", workers)
	}
	for i, want := range []struct{ id, reply string }{{"repo-3", "calc fixed"}, {"repo-4", "docs updated"}} {
		w := workers[i].(map[string]any)
		if w["sessionId"] != want.id || w["status"] != "done" || w["reply"] != want.reply || w["replyTruncated"] != false {
			t.Fatalf("worker %d = %v", i, w)
		}
	}
	if deps.Now().Sub(start) < time.Minute {
		t.Fatal("returned before every worker finished")
	}

	// Text output names each worker and its reply.
	text, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done")
	if err != nil {
		t.Fatalf("text: %v", err)
	}
	for _, want := range []string{"  worker repo-3: done (", "    calc fixed\n", "  worker repo-4: done (", "reply:\nStarted repo-3"} {
		if !strings.Contains(text, want) {
			t.Fatalf("stdout = %q, want it to contain %q", text, want)
		}
	}
}

// A very long reply keeps its start and end, says so, and names the command
// that prints it in full.
func TestTaskWaitUntilDoneTruncatesLongReplies(t *testing.T) {
	d := newTaskDaemon(t)
	long := "START " + strings.Repeat("x", 20_000) + " END"
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "waiting_input"))
	body, _ := json.Marshal(map[string]any{
		"turns":    []any{map[string]any{"id": "t1", "state": "completed"}},
		"messages": []any{map[string]any{"id": "m1", "turnId": "t1", "sequence": 2, "role": "assistant", "text": long}},
	})
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, string(body))

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	res := decodeTaskDoneResult(t, out)
	reply := res["reply"].(string)
	if res["replyTruncated"] != true || len([]rune(reply)) > taskReplyCap ||
		!strings.HasPrefix(reply, "START ") || !strings.HasSuffix(reply, " END") ||
		!strings.Contains(reply, "chars omitted; full entry: ao session get repo-1 --transcript 1 --before 3 --cap 0") {
		t.Fatalf("reply (%d chars) = %.200q...", len([]rune(reply)), reply)
	}
}

// `ao task start --worker --wait --until done` carries the start into a wait
// for completion.
func TestTaskStartWaitUntilDoneWorker(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
	d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
		if deps.Now().Sub(start) < 20*time.Second {
			return 200, `{"turns":[{"id":"t1","state":"running"}]}`
		}
		return 200, `{"turns":[{"id":"t1","state":"completed"}],"messages":[{"id":"m1","turnId":"t1","sequence":2,"role":"assistant","text":"OK"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "start", "Reply OK", "--project", "repo", "--worker", "--wait", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["taskId"] != "repo-1" || res["reply"] != "OK" {
		t.Fatalf("result = %v", res)
	}
	// The picks `task start --json` prints come with --until done too.
	if agent, _ := res["agent"].(map[string]any); agent["value"] != "claude-code" {
		t.Fatalf("agent = %v", res["agent"])
	}
}

// --until is validated, and on start it needs --wait.
func TestTaskUntilUsageErrors(t *testing.T) {
	newTaskDaemon(t)
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"task", "wait", "repo-1", "--until", "finished"}, `invalid --until "finished"`},
		{[]string{"task", "start", "fix calc", "--project", "repo", "--until", "done"}, "--until applies only with --wait"},
		{[]string{"task", "start", "fix calc", "--project", "repo", "--wait", "--until", "later"}, `invalid --until "later"`},
	} {
		_, _, err := executeCLI(t, fakeClockDeps(), tc.args...)
		if ExitCode(err) != 2 || err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%v: exit = %d (%v), want 2 with %q", tc.args, ExitCode(err), err, tc.want)
		}
	}
}

// The default (--until started) keeps today's shape and exit: a running turn
// is reported as started, with the five stable fields and no reply.
func TestTaskWaitUntilStartedIsUnchanged(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"running"}]}`)
	for _, args := range [][]string{
		{"task", "wait", "repo-1", "--json"},
		{"task", "wait", "repo-1", "--until", "started", "--json"},
	} {
		out, _, err := executeCLI(t, fakeClockDeps(), args...)
		if err != nil {
			t.Fatalf("%v: exit = %d: %v", args, ExitCode(err), err)
		}
		if res := decodeTaskResult(t, out); res["status"] != "running" {
			t.Fatalf("%v: result = %v", args, res)
		}
	}
}

// lateCancelContext reports cancellation through Err only, never Done, so a
// read in flight completes and the cancel is seen right after it: the race of
// a Ctrl-C landing just as a status read returns.
type lateCancelContext struct {
	context.Context
	cancelled atomic.Bool
}

func (c *lateCancelContext) Err() error {
	if c.cancelled.Load() {
		return context.Canceled
	}
	return nil
}

// A finished reading is kept when a cancel lands during that read, in the
// loop and in the read made at the deadline: the task is done, not
// interrupted.
func TestTaskWaitUntilDoneKeepsAFinishedReadingDespiteACancel(t *testing.T) {
	done := `{"turns":[{"id":"t1","state":"completed"}],"messages":[{"id":"m1","turnId":"t1","sequence":2,"role":"assistant","text":"all done"}]}`
	for _, tc := range []struct {
		name     string
		finishAt time.Duration // when the task reads done (and the caller cancels)
		timeout  time.Duration
	}{
		{name: "during the wait", finishAt: 10 * time.Second, timeout: time.Minute},
		{name: "during the final read at the deadline", finishAt: time.Minute, timeout: time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			deps := fakeClockDeps()
			start := deps.Now()
			ctx := &lateCancelContext{Context: context.Background()}
			cancel := func() { ctx.cancelled.Store(true) }
			d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
			d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
				if deps.Now().Sub(start) < tc.finishAt {
					return 200, `{"turns":[{"id":"t1","state":"running"}]}`
				}
				cancel() // the caller gives up as this read is answered
				return 200, done
			})
			c := &commandContext{deps: deps.withDefaults()}
			res := c.waitTaskDone(ctx, taskResult{TaskID: "repo-1"}, tc.timeout)
			if res.Status != taskStatusDone || res.waitInterrupted || res.untilDoneTimedOut || res.reply != "all done" {
				t.Fatalf("result = %+v; want the done reading with its reply", res)
			}
		})
	}
}

// A terminal orchestrator task (timestamped id) whose session records no turn
// for the brief: once the agent worked and has sat at its prompt past the
// settle time, a person has to look (exit 3) instead of waiting 30 minutes.
func TestTaskWaitUntilDoneTimestampedTerminalWithoutRecordedTurn(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
		state := "waiting_input"
		if elapsed := deps.Now().Sub(start); elapsed >= 2*time.Second && elapsed < 10*time.Second {
			state = "active"
		}
		return 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"` + state + `"}}}`
	})
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":0,"offset":0,"turns":[]}`)

	out, _, err := executeCLI(t, deps, "task", "wait", terminalTaskID(), "--until", "done", "--json")
	if got := ExitCode(err); got != 3 {
		t.Fatalf("exit = %d (%v), want 3\n%s", got, err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "needs_input" || res["reply"] != "" ||
		!strings.Contains(res["reason"].(string), "no turn with a reply was recorded for this task") ||
		!strings.Contains(res["fix"].(string), "ao session get repo-1") {
		t.Fatalf("result = %v", res)
	}
	// Not before the settle time at the prompt, and well before the timeout.
	if waited := deps.Now().Sub(start); waited < 10*time.Second+taskTerminalNoReplySettle || waited > time.Minute {
		t.Fatalf("returned after %s", waited)
	}
}

// Before the agent has worked, a timestamped terminal task at its prompt keeps
// waiting (the brief may not have been picked up yet).
func TestTaskWaitUntilDoneTimestampedTerminalIdleKeepsWaiting(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":0,"offset":0,"turns":[]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", terminalTaskID(), "--until", "done", "--timeout", "2m", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4\n%s", got, err, out)
	}
	if res := decodeTaskDoneResult(t, out); !strings.Contains(res["reason"].(string), "still in progress") {
		t.Fatalf("result = %v", res)
	}
}

// A done turn with no reply text says so in text output, and control
// characters a terminal could act on are dropped from a reply.
func TestTaskWaitUntilDoneEmptyAndControlReplies(t *testing.T) {
	cases := []struct {
		name     string
		messages string
		want     string
	}{
		{
			name:     "no reply text",
			messages: `[{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"run the tests"}]`,
			want:     "task repo-1: done (the agent finished its turn)\n  sessions: repo-1\nreply: (the agent wrote no reply text)\n",
		},
		{
			name:     "C1 controls dropped, unicode kept",
			messages: `[{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"done \u009b2J ✓ 完了 é שלום 👍🏽"}]`,
			want:     "task repo-1: done (the agent finished its turn)\n  sessions: repo-1\nreply:\ndone 2J ✓ 完了 é שלום 👍🏽\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "waiting_input"))
			d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}],"messages":`+tc.messages+`}`)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done")
			if err != nil {
				t.Fatalf("exit = %d: %v", ExitCode(err), err)
			}
			if out != tc.want {
				t.Fatalf("stdout = %q, want %q", out, tc.want)
			}
		})
	}
}

// An orchestrator task whose only unfinished worker was deleted fails at
// once instead of waiting out the timeout; a worker the daemon cannot reach
// for a moment keeps the wait going, and the default wait is unchanged.
func TestTaskWaitUntilDoneDeletedWorker(t *testing.T) {
	setup := func(t *testing.T, workerStatus int) (*taskDaemon, Deps) {
		d := newTaskDaemon(t)
		deps := fakeClockDeps()
		d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
		d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
		d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"messages":[
			{"id":"m2","turnId":"t2","sequence":4,"role":"assistant","text":"Started repo-3 and repo-4."}],"activities":[
			{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
			{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
		d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}],"messages":[
			{"id":"x1","turnId":"w1","sequence":3,"role":"assistant","text":"calc fixed"}]}`)
		d.set("GET /api/v1/sessions/repo-4", workerStatus, `{"error":{"code":"SESSION_NOT_FOUND","message":"session not found"}}`)
		return d, deps
	}

	t.Run("deleted worker fails the task", func(t *testing.T) {
		_, deps := setup(t, 404)
		start := deps.Now()
		out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
		if got := ExitCode(err); got != 1 {
			t.Fatalf("exit = %d (%v), want 1\n%s", got, err, out)
		}
		res := decodeTaskDoneResult(t, out)
		if res["status"] != "failed" || !strings.Contains(res["reason"].(string), "no longer exist") ||
			!strings.Contains(res["reason"].(string), "repo-4") || !strings.Contains(res["fix"].(string), "do not start it again") {
			t.Fatalf("result = %v", res)
		}
		if waited := deps.Now().Sub(start); waited > time.Minute {
			t.Fatalf("waited %s before failing", waited)
		}
		workers := res["workers"].([]any)
		if len(workers) != 2 || workers[0].(map[string]any)["reply"] != "calc fixed" {
			t.Fatalf("workers = %v", workers)
		}
	})

	t.Run("unreachable worker keeps waiting", func(t *testing.T) {
		_, deps := setup(t, 503)
		out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
		if got := ExitCode(err); got != 4 {
			t.Fatalf("exit = %d (%v), want 4\n%s", got, err, out)
		}
	})

	t.Run("default wait is unchanged", func(t *testing.T) {
		_, deps := setup(t, 404)
		out, _, err := executeCLI(t, deps, "task", "status", "repo-orchestrator:t2", "--json")
		if ExitCode(err) != 0 || !strings.Contains(out, `"status": "running"`) {
			t.Fatalf("exit = %d, stdout = %s", ExitCode(err), out)
		}
	})
}

// An orchestrator often answers in a later turn that its workers' reports
// start. `--until done` waits for those turns and returns their final reply;
// a later turn a person started is not part of the task.
func TestTaskWaitUntilDoneOrchestratorAnswersWorkerReports(t *testing.T) {
	const head = `{"turns":[{"id":"t2","state":"completed"},%s],"messages":[
		{"id":"m1","turnId":"t2","sequence":1,"role":"user","origin":"human","text":"fix calc"},
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3; I will report back when it finishes."},
		{"id":"m3","turnId":"t3","sequence":5,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [fix calc](ao://sessions/repo/repo-3)\ncalc fixed"}%s],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`
	running := fmt.Sprintf(head, `{"id":"t3","state":"running"}`, "")
	answered := fmt.Sprintf(head, `{"id":"t3","state":"completed"},{"id":"t4","state":"running"}`, `,
		{"id":"m4","turnId":"t3","sequence":6,"role":"assistant","origin":"provider","text":"repo-3 fixed calc.py and committed it."},
		{"id":"m5","turnId":"t4","sequence":7,"role":"user","origin":"human","text":"now update the docs"}`)

	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}],"messages":[
		{"id":"x1","turnId":"w1","sequence":3,"role":"assistant","text":"calc fixed"}]}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) < time.Minute {
			return 200, running
		}
		return 200, answered
	})

	// The default status still reads done once the turn and its worker are.
	out, _, err := executeCLI(t, deps, "task", "status", "repo-orchestrator:t2", "--json")
	if ExitCode(err) != 0 || !strings.Contains(out, `"status": "done"`) {
		t.Fatalf("status: exit = %d, stdout = %s", ExitCode(err), out)
	}

	out, _, err = executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["reply"] != "repo-3 fixed calc.py and committed it." {
		t.Fatalf("result = %v", res)
	}
	if deps.Now().Sub(start) < time.Minute {
		t.Fatal("returned before the orchestrator answered its worker's report")
	}

	// Timing out while it answers says so.
	d2 := newTaskDaemon(t)
	d2.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
	d2.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d2.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d2.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, running)
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "30s", "--json")
	if ExitCode(err) != 4 || !strings.Contains(out, "still answering their reports (turn t3)") {
		t.Fatalf("exit = %d, stdout = %s", ExitCode(err), out)
	}
}

// A worker report the daemon batched into another turn's input is answered
// there; its own queued row does not keep the wait going.
func TestTaskWaitUntilDoneBatchedWorkerReport(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"queued"}],
		"batchedDeliveries":[{"turnId":"t3","deliveredWithTurnId":"t2"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"repo-3 fixed calc."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [fix calc](ao://sessions/repo/repo-3)"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	if res := decodeTaskDoneResult(t, out); res["status"] != "done" || res["reply"] != "repo-3 fixed calc." {
		t.Fatalf("result = %v", res)
	}
}

// A worker's report can reach the orchestrator as a new turn just after the
// worker finished: a done orchestrator reading is confirmed once more.
func TestTaskWaitUntilDoneConfirmsOrchestratorDone(t *testing.T) {
	const conv = `{"turns":[{"id":"t2","state":"completed"}%s],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3; I will answer when it reports."}%s],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`
	reports := `,{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [fix calc](ao://sessions/repo/repo-3)"}`
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		reads++
		switch reads {
		case 1: // the worker finished; its report is not delivered yet
			return 200, fmt.Sprintf(conv, "", "")
		case 2:
			return 200, fmt.Sprintf(conv, `,{"id":"t3","state":"running"}`, reports)
		default:
			return 200, fmt.Sprintf(conv, `,{"id":"t3","state":"completed"}`, reports+`,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: calc is fixed."}`)
		}
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	if res := decodeTaskDoneResult(t, out); res["status"] != "done" || res["reply"] != "FINAL: calc is fixed." {
		t.Fatalf("result = %v", res)
	}
}

// A failed turn answering the workers' reports is named in the reason.
func TestTaskWaitUntilDoneFailedFollowUpIsNamed(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"failed","errorMessage":"usage limit"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [fix calc](ao://sessions/repo/repo-3)"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["reply"] != "Started repo-3." || !strings.Contains(res["reason"].(string), "its turn t3 answering their reports did not finish") {
		t.Fatalf("result = %v", res)
	}
}

// A retry of a failed report-answer turn carries the orchestrator's answer.
func TestTaskWaitUntilDoneRetriedFollowUp(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"failed"},{"id":"t4","state":"completed","retryOfTurnId":"t3"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [fix calc](ao://sessions/repo/repo-3)"},
		{"id":"m4","turnId":"t4","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: calc is fixed."}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["reply"] != "FINAL: calc is fixed." || strings.Contains(res["reason"].(string), "did not finish") {
		t.Fatalf("result = %v", res)
	}
}

// Work the start read already saw counts toward the terminal settle rule:
// an agent that is back at its prompt by the first poll does not run out the
// timeout.
func TestTaskWaitUntilDoneCarriesStartActivity(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":0,"offset":0,"turns":[]}`)
	c := &commandContext{deps: deps.withDefaults()}
	start := deps.Now()
	seen := taskResult{TaskID: terminalTaskID(), Status: taskStatusStarting, phase: taskPhaseTerminalIdle, activity: "active"}
	res := c.waitTaskDone(context.Background(), seen, 30*time.Minute)
	if res.Status != taskStatusNeedsInput || !strings.Contains(res.Reason, "no turn with a reply was recorded") {
		t.Fatalf("result = %+v", res)
	}
	if waited := deps.Now().Sub(start); waited > time.Minute {
		t.Fatalf("returned after %s", waited)
	}
	// A prompt-only start reading still keeps waiting.
	seen.activity = "waiting_input"
	if res := c.waitTaskDone(context.Background(), seen, 2*time.Minute); !res.untilDoneTimedOut {
		t.Fatalf("prompt-only start: result = %+v", res)
	}
}

// Review rules for an orchestrator's report-answer turns: an approval there
// needs the user; a cancelled one warns; a retry without text does not clear
// the warning; a cancel that lands after a newer running reading reports that
// reading, not the earlier done one.
func TestTaskWaitUntilDoneReportAnswerTurnStates(t *testing.T) {
	const tmpl = `{"turns":[{"id":"t2","state":"completed"},%s],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [fix calc](ao://sessions/repo/repo-3)"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}%s]}`
	run := func(t *testing.T, conv string, args ...string) (map[string]any, int) {
		t.Helper()
		d := newTaskDaemon(t)
		d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
		d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
		d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
		d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, conv)
		out, _, err := executeCLI(t, fakeClockDeps(), append([]string{"task", "wait", "repo-orchestrator:t2", "--until", "done", "--json"}, args...)...)
		return decodeTaskDoneResult(t, out), ExitCode(err)
	}

	t.Run("approval in the report-answer turn", func(t *testing.T) {
		res, code := run(t, fmt.Sprintf(tmpl, `{"id":"t3","state":"running"}`, `,{"id":"a2","turnId":"t3","activityKind":"approval","status":"pending"}`))
		if code != 3 || res["status"] != "needs_input" || !strings.Contains(res["reason"].(string), "turn t3") ||
			!strings.Contains(res["fix"].(string), "ao task wait repo-orchestrator:t2 --until done") {
			t.Fatalf("exit %d, result = %v", code, res)
		}
	})
	t.Run("cancelled report-answer turn warns", func(t *testing.T) {
		res, code := run(t, fmt.Sprintf(tmpl, `{"id":"t3","state":"cancelled"}`, ""))
		if code != 0 || !strings.Contains(res["reason"].(string), "its turn t3 answering their reports did not finish") {
			t.Fatalf("exit %d, result = %v", code, res)
		}
	})
	t.Run("retry without text keeps the warning", func(t *testing.T) {
		res, code := run(t, fmt.Sprintf(tmpl, `{"id":"t3","state":"failed"},{"id":"t4","state":"completed","retryOfTurnId":"t3"}`, ""))
		if code != 0 || res["reply"] != "Started repo-3." || !strings.Contains(res["reason"].(string), "did not finish") {
			t.Fatalf("exit %d, result = %v", code, res)
		}
	})
}

// A cancel that lands as a confirming read sees new work reports that work
// (exit 4), not the earlier done reading.
func TestTaskWaitUntilDoneCancelAfterNewerRunningReading(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	ctx := &lateCancelContext{Context: context.Background()}
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		reads++
		turns := `{"id":"t2","state":"completed"}`
		if reads > 1 {
			turns += `,{"id":"t3","state":"running"}`
			ctx.cancelled.Store(true) // the cancel lands as this read returns
		}
		return 200, `{"turns":[` + turns + `],"messages":[
			{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [x](ao://sessions/repo/repo-3)"}],"activities":[
			{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`
	})
	c := &commandContext{deps: deps.withDefaults()}
	res := c.waitTaskDone(ctx, taskResult{TaskID: "repo-orchestrator:t2"}, time.Hour)
	if !res.waitInterrupted || res.Status != taskStatusRunning || !strings.Contains(res.Reason, "still answering their reports") {
		t.Fatalf("result = %+v", res)
	}
}

// A worker deleted between the last poll and the deadline read fails the
// task like one deleted earlier; a worker the daemon refuses (403) is not
// treated as deleted.
func TestTaskWaitUntilDoneGoneWorkerEdges(t *testing.T) {
	setup := func(t *testing.T, deps Deps, worker func() (int, string)) {
		d := newTaskDaemon(t)
		d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
		d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
			{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
		d.setFunc("GET /api/v1/sessions/repo-4", worker)
		d.set("GET /api/v1/sessions/repo-4/conversation", 200, `{"turns":[{"id":"w1","state":"running"}]}`)
	}
	t.Run("deleted before the deadline read", func(t *testing.T) {
		deps := fakeClockDeps()
		start := deps.Now()
		setup(t, deps, func() (int, string) {
			if deps.Now().Sub(start) < 59*time.Second {
				return 200, chatSession("repo-4", "active")
			}
			return 404, `{"error":{"code":"SESSION_NOT_FOUND","message":"session not found"}}`
		})
		out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
		if res := decodeTaskDoneResult(t, out); ExitCode(err) != 1 || !strings.Contains(res["reason"].(string), "no longer exist") {
			t.Fatalf("exit %d, result = %v", ExitCode(err), res)
		}
	})
	t.Run("forbidden is not deleted", func(t *testing.T) {
		setup(t, fakeClockDeps(), func() (int, string) {
			return 403, `{"error":{"code":"FORBIDDEN","message":"forbidden"}}`
		})
		out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
		if ExitCode(err) != 4 {
			t.Fatalf("exit %d, stdout = %s", ExitCode(err), out)
		}
	})
}

// Worker reasons are cleaned of terminal control characters in text output.
func TestTaskWaitUntilDoneSanitizesWorkerReasons(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
	d.set("GET /api/v1/sessions/repo-4", 200, chatSession("repo-4", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-4/conversation", 200, `{"turns":[{"id":"w1","state":"failed","errorMessage":"boom \u001b[2J\u009b2J done ✓"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done")
	if err == nil || strings.ContainsAny(err.Error(), "\u001b\u009b") {
		t.Fatalf("exit message = %v", err)
	}
	js, _, _ := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if w := decodeTaskDoneResult(t, js)["workers"].([]any)[0].(map[string]any); w["reason"] != "boom 2J done ✓" {
		t.Fatalf("JSON worker reason = %q", w["reason"])
	}
	if !strings.Contains(out, "  worker repo-4: failed (boom 2J done ✓)\n") || !strings.Contains(out, "(worker repo-4 failed: boom 2J done ✓)") || strings.ContainsAny(out, "\u001b\u009b") {
		t.Fatalf("stdout = %q", out)
	}
}

// `start --wait --until done` applies the completion rules when the start
// read is already done: an orchestrator still answering its worker's report
// is waited for.
func TestTaskStartUntilDoneFromADoneStartReading(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", 202, `{"turnId":"t2","state":"queued","duplicate":false}`)
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		t3, answer := `{"id":"t3","state":"running"}`, ""
		if deps.Now().Sub(start) >= 30*time.Second {
			t3, answer = `{"id":"t3","state":"completed"}`, `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: done."}`
		}
		return 200, `{"turns":[{"id":"t2","state":"completed"},` + t3 + `],"messages":[
			{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3."},
			{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [x](ao://sessions/repo/repo-3)"}` + answer + `],"activities":[
			{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`
	})
	out, _, err := executeCLI(t, deps, "task", "start", "fix calc", "--project", "repo", "--wait", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	if res := decodeTaskDoneResult(t, out); res["status"] != "done" || res["reply"] != "FINAL: done." {
		t.Fatalf("result = %v", res)
	}
}

// Workers the orchestrator starts while answering its workers' reports are
// part of the task: the wait follows them and their own reports.
func TestTaskWaitUntilDoneFollowsWorkersOfReportAnswerTurns(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	for _, w := range []string{"repo-3", "repo-4"} {
		d.set("GET /api/v1/sessions/"+w, 200, chatSession(w, "waiting_input"))
	}
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.setFunc("GET /api/v1/sessions/repo-4/conversation", func() (int, string) {
		if deps.Now().Sub(start) < time.Minute {
			return 200, `{"turns":[{"id":"w1","state":"running"}]}`
		}
		return 200, `{"turns":[{"id":"w1","state":"completed"}],"messages":[{"id":"y1","turnId":"w1","sequence":2,"role":"assistant","text":"docs updated"}]}`
	})
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		turns := `{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}`
		msgs := `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started repo-3."},
			{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [calc](ao://sessions/repo/repo-3)"},
			{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"calc done; started repo-4 for the docs."}`
		if deps.Now().Sub(start) >= time.Minute {
			turns += `,{"id":"t4","state":"completed"}`
			msgs += `,{"id":"m5","turnId":"t4","sequence":5,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [docs](ao://sessions/repo/repo-4)"},
			{"id":"m6","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"FINAL: calc and docs are done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[
			{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
			{"id":"a2","turnId":"t3","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`
	})

	// The default status is unchanged: the original turn and its worker are done.
	out, _, err := executeCLI(t, deps, "task", "status", "repo-orchestrator:t2", "--json")
	if ExitCode(err) != 0 || !strings.Contains(out, `"status": "done"`) {
		t.Fatalf("status: exit %d, %s", ExitCode(err), out)
	}
	out, _, err = executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	if res["status"] != "done" || res["reply"] != "FINAL: calc and docs are done." ||
		!reflect.DeepEqual(res["sessionIds"], []any{"repo-orchestrator", "repo-3", "repo-4"}) || len(res["workers"].([]any)) != 2 {
		t.Fatalf("result = %v", res)
	}
	if deps.Now().Sub(start) < time.Minute {
		t.Fatal("returned before the follow-up worker finished")
	}
}

// A deleted worker from an attempt a retry superseded does not fail the task.
func TestTaskWaitUntilDoneDeletedSupersededWorker(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t1","state":"failed"},{"id":"t2","state":"completed","retryOfTurnId":"t1"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Retried with new-worker."}],"activities":[
		{"id":"a1","turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"old-worker"}},
		{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"new-worker"}}]}`)
	d.set("GET /api/v1/sessions/old-worker", 404, `{"error":{"code":"SESSION_NOT_FOUND","message":"session not found"}}`)
	d.set("GET /api/v1/sessions/new-worker", 200, chatSession("new-worker", "waiting_input"))
	d.set("GET /api/v1/sessions/new-worker/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t1", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	w := res["workers"].([]any)[0].(map[string]any)
	if res["status"] != "done" || w["sessionId"] != "old-worker" || w["status"] != "failed" || !strings.Contains(w["reason"].(string), "superseded by a retry") {
		t.Fatalf("result = %v", res)
	}
}

// followUpFixture is an orchestrator conversation: task turn t2 started w0,
// then each later turn answers reports. turns and extra are appended JSON.
func followUpFixture(t *testing.T, conv string, workers map[string]string) *taskDaemon {
	t.Helper()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, conv)
	for id, state := range workers {
		if state == "404" {
			d.set("GET /api/v1/sessions/"+id, 404, `{"error":{"code":"SESSION_NOT_FOUND","message":"session not found"}}`)
			continue
		}
		d.set("GET /api/v1/sessions/"+id, 200, chatSession(id, "waiting_input"))
		d.set("GET /api/v1/sessions/"+id+"/conversation", 200, `{"turns":[{"id":"w1","state":"`+state+`"}]}`)
	}
	return d
}

func spawnAct(id, turn, worker string) string {
	return `{"id":"` + id + `","turnId":"` + turn + `","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"` + worker + `"}}`
}

func reportMsg(id, turn string, seq int, worker string) string {
	return fmt.Sprintf(`{"id":%q,"turnId":%q,"sequence":%d,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [w](ao://sessions/repo/%s)"}`, id, turn, seq, worker)
}

// A long chain of report-answer turns, each starting the worker whose report
// starts the next one, is followed to its end: the last worker still runs.
func TestTaskWaitUntilDoneFollowsALongWorkerChain(t *testing.T) {
	turns := []string{`{"id":"t0","state":"completed"}`}
	acts := []string{spawnAct("a0", "t0", "w0")}
	var msgs []string
	workers := map[string]string{}
	for i := 0; i < 8; i++ {
		workers[fmt.Sprintf("w%d", i)] = "completed"
		turn := fmt.Sprintf("t%d", i+1)
		turns = append(turns, `{"id":"`+turn+`","state":"completed"}`)
		msgs = append(msgs, reportMsg(fmt.Sprintf("m%d", i), turn, i+1, fmt.Sprintf("w%d", i)))
		acts = append(acts, spawnAct(fmt.Sprintf("a%d", i+1), turn, fmt.Sprintf("w%d", i+1)))
	}
	workers["w8"] = "running"
	followUpFixture(t, `{"turns":[`+strings.Join(turns, ",")+`],"messages":[`+strings.Join(msgs, ",")+`],"activities":[`+strings.Join(acts, ",")+`]}`, workers)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t0", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || len(res["workers"].([]any)) != 9 || !strings.Contains(res["reason"].(string), "w8") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A report-answer turn that failed and was retried: the worker the failed
// attempt started is superseded (a 404 or a failure there does not fail the
// task); the retry's worker counts.
func TestTaskWaitUntilDoneRetriedReportAnswerTurnOwnsItsWorkers(t *testing.T) {
	for _, old := range []string{"404", "failed"} {
		t.Run(old, func(t *testing.T) {
			conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"failed"},{"id":"t4","state":"completed","retryOfTurnId":"t3"}],"messages":[` +
				reportMsg("m3", "t3", 3, "w0") + `,{"id":"m5","turnId":"t4","sequence":5,"role":"assistant","origin":"provider","text":"FINAL: retried."}],"activities":[` +
				spawnAct("a0", "t2", "w0") + `,` + spawnAct("a1", "t3", "old-worker") + `,` + spawnAct("a2", "t4", "new-worker") + `]}`
			followUpFixture(t, conv, map[string]string{"w0": "completed", "old-worker": old, "new-worker": "completed"})
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
			if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: retried." {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// An approval in a report-answer turn needs the user even while a worker that
// turn started is still running.
func TestTaskWaitUntilDoneReportAnswerApprovalWithActiveWorker(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"running"}],"messages":[` + reportMsg("m3", "t3", 3, "w0") + `],"activities":[` +
		spawnAct("a0", "t2", "w0") + `,` + spawnAct("a1", "t3", "w1") + `,{"id":"a2","turnId":"t3","activityKind":"approval","status":"pending"}]}`
	followUpFixture(t, conv, map[string]string{"w0": "completed", "w1": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != 3 || res["status"] != "needs_input" || !strings.Contains(res["reason"].(string), "turn t3") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A later report-answer turn (t4, answering w0 again) that failed and was
// retried (t5) supersedes the worker the failed attempt started, so that
// worker's failure does not fail the task. This covers retry supersession
// within one discovery call.
func TestTaskWaitUntilDoneRetriedReportTurnSupersedesItsWorker(t *testing.T) {
	// t2 starts w0. t3 answers w0's report and starts w1. t4 also answers w0,
	// starts old-worker and fails; its retry t5 starts new-worker.
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"},{"id":"t4","state":"failed"},{"id":"t5","state":"completed","retryOfTurnId":"t4"}],"messages":[` +
		reportMsg("m3", "t3", 3, "w0") + `,` + reportMsg("m4", "t4", 4, "w0") + `,` + reportMsg("m5", "t5", 5, "w1") +
		`,{"id":"m6","turnId":"t5","sequence":6,"role":"assistant","origin":"provider","text":"FINAL: done."}],"activities":[` +
		spawnAct("a0", "t2", "w0") + `,` + spawnAct("a1", "t3", "w1") + `,` + spawnAct("a2", "t4", "old-worker") + `,` + spawnAct("a3", "t5", "new-worker") + `]}`
	followUpFixture(t, conv, map[string]string{"w0": "completed", "w1": "completed", "old-worker": "failed", "new-worker": "completed"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// The daemon delivers a worker's done report after a debounce: a report turn
// that appears well after the workers finished is still waited for.
func TestTaskWaitUntilDoneWaitsOutTheReportDebounce(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/w0", 200, chatSession("w0", "waiting_input"))
	d.set("GET /api/v1/sessions/w0/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		turns, msgs := `{"id":"t2","state":"completed"}`, `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w0."}`
		if deps.Now().Sub(start) >= 14*time.Second { // delivered after the debounce
			turns += `,{"id":"t3","state":"completed"}`
			msgs += `,` + reportMsg("m3", "t3", 3, "w0") + `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w0 is done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + spawnAct("a0", "t2", "w0") + `]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w0 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if waited := deps.Now().Sub(start); waited < taskReportSettle || waited > taskReportSettle+5*time.Second {
		t.Fatalf("returned after %s, want about %s", waited, taskReportSettle)
	}
}

// A brief daemon outage during the report debounce does not end the hold
// early: the report turn that lands after it is still waited for.
func TestTaskWaitUntilDoneHoldsThroughAFailedRead(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/w0", 200, chatSession("w0", "waiting_input"))
	d.set("GET /api/v1/sessions/w0/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator", func() (int, string) {
		if e := deps.Now().Sub(start); e >= 4*time.Second && e < 8*time.Second {
			return 503, `{"error":{"code":"UNAVAILABLE","message":"restarting"}}`
		}
		return 200, chatSession("repo-orchestrator", "waiting_input")
	})
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		turns, msgs := `{"id":"t2","state":"completed"}`, `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w0."}`
		if deps.Now().Sub(start) >= 10*time.Second {
			turns += `,{"id":"t3","state":"completed"}`
			msgs += `,` + reportMsg("m3", "t3", 3, "w0") + `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w0 is done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + spawnAct("a0", "t2", "w0") + `]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w0 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A done orchestrator reading that has not stood for the report window when
// the timeout ends (or the wait is cancelled) is still in progress: exit 4,
// not success with a reply that a late report could replace.
func TestTaskWaitUntilDoneUnsettledHoldIsInProgress(t *testing.T) {
	setup := func(t *testing.T) {
		d := newTaskDaemon(t)
		d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
		d.set("GET /api/v1/sessions/w0", 200, chatSession("w0", "waiting_input"))
		d.set("GET /api/v1/sessions/w0/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
		d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"messages":[
			{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w0."}],"activities":[`+spawnAct("a0", "t2", "w0")+`]}`)
	}
	t.Run("timeout inside the window", func(t *testing.T) {
		setup(t)
		out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "6s", "--json")
		res := decodeTaskDoneResult(t, out)
		if ExitCode(err) != 4 || res["status"] != "running" || res["reply"] != "" || !strings.Contains(res["reason"].(string), "report may still reach") {
			t.Fatalf("exit %d, result = %v", ExitCode(err), res)
		}
	})
	t.Run("cancel inside the window", func(t *testing.T) {
		setup(t)
		deps := fakeClockDeps()
		ctx, cancel := context.WithCancel(context.Background())
		sleep := deps.Sleep
		deps.Sleep = func(d time.Duration) { sleep(d); cancel() }
		c := &commandContext{deps: deps.withDefaults()}
		res := c.waitTaskDone(ctx, taskResult{TaskID: "repo-orchestrator:t2"}, time.Hour)
		if !res.waitInterrupted || res.Status != taskStatusRunning {
			t.Fatalf("result = %+v", res)
		}
	})
	t.Run("full window is done", func(t *testing.T) {
		setup(t)
		out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
		if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "Started w0." {
			t.Fatalf("exit %d, result = %v", ExitCode(err), res)
		}
	})
}

// A done reading that gains a worker restarts the report window, so that
// worker's report is waited for too.
func TestTaskWaitUntilDoneNewWorkerRestartsTheReportWindow(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	for _, w := range []string{"w0", "w1"} {
		d.set("GET /api/v1/sessions/"+w, 200, chatSession(w, "waiting_input"))
		d.set("GET /api/v1/sessions/"+w+"/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	}
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		e := deps.Now().Sub(start)
		turns := `{"id":"t2","state":"completed"}`
		msgs := `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w0."}`
		acts := spawnAct("a0", "t2", "w0")
		if e >= 10*time.Second { // w0's report answered; that turn started w1, which already finished
			turns += `,{"id":"t3","state":"completed"}`
			msgs += `,` + reportMsg("m3", "t3", 3, "w0") + `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Started w1."}`
			acts += `,` + spawnAct("a1", "t3", "w1")
		}
		if e >= 28*time.Second { // w1's report, delivered after its debounce
			turns += `,{"id":"t4","state":"completed"}`
			msgs += `,` + reportMsg("m5", "t4", 5, "w1") + `,{"id":"m6","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"FINAL: both done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + acts + `]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: both done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

func orchestratorSession(activity string) string {
	return `{"session":{"id":"repo-orchestrator","projectId":"repo","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"` + activity + `"}}}`
}

// Another task's brief between the task's turn and its worker's report turn
// is skipped, not a stop: the report turn's answer is the reply.
func TestTaskWaitUntilDoneSkipsAnotherTasksTurn(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"},{"id":"t4","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"human","text":"Task B: update the docs"},
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Started w2 for the docs."},
		` + reportMsg("m4", "t4", 5, "w1") + `,
		{"id":"m4r","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"FINAL: w1 fixed calc."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "w2") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "w2": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["status"] != "done" || res["reply"] != "FINAL: w1 fixed calc." || len(res["workers"].([]any)) != 1 {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// Reports the daemon appended to a person's next message (another task's
// brief) are answered in that turn: it counts as a report turn for the reply,
// but the workers it starts belong to the other task.
func TestTaskWaitUntilDoneReportsPiggybackedOnAnotherBrief(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"human","text":"Task B: update the docs\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\ncalc fixed\n</ao-worker-reports>"},
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"w1 fixed calc; started w2 for the docs."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "w2") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "w2": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["reply"] != "w1 fixed calc; started w2 for the docs." || len(res["workers"].([]any)) != 1 {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// While a report from one of the task's workers waits for delivery (the
// daemon holds it while another task's worker is active, up to 5 minutes),
// the task is not done. Once it is delivered and answered, it is.
func TestTaskWaitUntilDoneWaitsForPendingReports(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed"}]}`)
	delivered := func() bool { return deps.Now().Sub(start) >= 4*time.Minute }
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		state := "pending"
		if delivered() {
			state = "acknowledged"
		}
		return 200, `{"reports":[{"id":"r0","sessionId":"other-worker","projectId":"repo","deliveryState":"pending","createdAt":"2026-11-30T00:00:00Z","repeatCount":1},
			{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"` + state + `","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`
	})
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		turns, msgs := `{"id":"t2","state":"completed"}`, `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."}`
		if delivered() {
			turns += `,{"id":"t3","state":"completed"}`
			msgs += `,` + reportMsg("m3", "t3", 3, "w1") + `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 is done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
	})

	// Timing out while the report is still pending is exit 4 with the reason.
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "has not received the report from w1 yet") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	out, _, err = executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w1 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if !delivered() {
		t.Fatal("returned before the report was delivered")
	}
}

// With delivery state available and nothing pending, a done orchestrator
// task is confirmed by one more poll instead of the fixed settle time.
func TestTaskWaitUntilDoneNoPendingReportsConfirmsQuickly(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},`+reportMsg("m3", "t3", 3, "w1")+`,
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: done."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if waited := deps.Now().Sub(start); waited >= taskReportSettle {
		t.Fatalf("waited %s; with delivery state known one confirming poll is enough", waited)
	}
}

// Default mode: a deleted worker from a superseded attempt no longer holds
// `ao task status` or `--wait` (started) at running. This is a change from
// before, matching how a failed worker of a superseded attempt was treated.
func TestTaskStatusSkipsADeletedSupersededWorker(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "waiting_input"))
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t1","state":"failed"},{"id":"t2","state":"completed","retryOfTurnId":"t1"}],"activities":[`+
		spawnAct("a1", "t1", "old-worker")+`,`+spawnAct("a2", "t2", "new-worker")+`]}`)
	d.set("GET /api/v1/sessions/old-worker", 404, `{"error":{"code":"SESSION_NOT_FOUND","message":"session not found"}}`)
	d.set("GET /api/v1/sessions/new-worker", 200, chatSession("new-worker", "waiting_input"))
	d.set("GET /api/v1/sessions/new-worker/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	for _, args := range [][]string{{"task", "status", "repo-orchestrator:t1", "--json"}, {"task", "wait", "repo-orchestrator:t1", "--json"}, {"task", "wait", "repo-orchestrator:t1", "--until", "started", "--json"}} {
		out, _, err := executeCLI(t, fakeClockDeps(), args...)
		res := decodeTaskResult(t, out)
		if err != nil || res["status"] != "done" {
			t.Fatalf("%v: exit %d, result = %v", args, ExitCode(err), res)
		}
	}
}

// A report the daemon steered into another task's running turn is answered
// there: that turn is followed for the reply, but its workers are not ours.
func TestTaskWaitUntilDoneReportSteeredIntoAnotherTurn(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"},{"id":"t4","state":"queued"}],
		"batchedDeliveries":[{"turnId":"t4","deliveredWithTurnId":"t3","steerActivityId":"s1"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"human","text":"Task B: update the docs"},
		` + reportMsg("m4", "t4", 4, "w1") + `,
		{"id":"m5","turnId":"t3","sequence":5,"role":"assistant","origin":"provider","text":"w1 fixed calc; started w2 for the docs."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "w2") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "w2": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["reply"] != "w1 fixed calc; started w2 for the docs." || len(res["workers"].([]any)) != 1 {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A report the daemon could not deliver is named, so the caller knows the
// reply may not reflect it.
func TestTaskWaitUntilDoneNamesAnUndeliveredReport(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"abandoned","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["status"] != "done" || !strings.Contains(res["reason"].(string), "the report from w1 could not be delivered") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// reportsFixture: an orchestrator task t2 whose one worker w1 has finished,
// with the report list and conversation given by the callers.
func reportsFixture(t *testing.T, deps Deps, reports func() (int, string), conv func() (int, string), orchestrator func() (int, string)) {
	t.Helper()
	d := newTaskDaemon(t)
	if orchestrator == nil {
		orchestrator = func() (int, string) { return 200, orchestratorSession("waiting_input") }
	}
	d.setFunc("GET /api/v1/sessions/repo-orchestrator", orchestrator)
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed"}]}`)
	d.setFunc("GET /api/v1/reports", reports)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", conv)
}

func interimConv() (int, string) {
	return 200, `{"turns":[{"id":"t2","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."}],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
}

// An empty report list (an older daemon, or no report yet) does not prove
// that delivery state is tracked: the fixed settle time applies.
func TestTaskWaitUntilDoneEmptyReportListKeepsTheSettle(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	reportsFixture(t, deps, func() (int, string) { return 200, `{"reports":[]}` }, interimConv, nil)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if waited := deps.Now().Sub(start); waited < taskReportSettle {
		t.Fatalf("returned after %s, want the %s settle", waited, taskReportSettle)
	}
}

// A worker whose final report is not listed yet (only an older checkpoint)
// gets the settle window, and a report written during it is waited for.
func TestTaskWaitUntilDoneLateReportAfterTheWorkerFinished(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	e := func() time.Duration { return deps.Now().Sub(start) }
	reportsFixture(t, deps, func() (int, string) {
		reports := `{"id":"r0","sessionId":"w1","projectId":"repo","state":"checkpoint","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}`
		switch {
		case e() >= 12*time.Second:
			reports += `,{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:10Z","repeatCount":1}`
		case e() >= 6*time.Second:
			reports += `,{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"pending","createdAt":"2026-11-30T00:00:10Z","repeatCount":1}`
		}
		return 200, `{"reports":[` + reports + `]}`
	}, func() (int, string) {
		if e() < 12*time.Second {
			return interimConv()
		}
		return 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
			{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},` + reportMsg("m3", "t3", 3, "w1") + `,
			{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 is done."}],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
	}, nil)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w1 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A pending report stays pending through a report-list outage: the wait
// times out (exit 4) instead of reading it as delivered.
func TestTaskWaitUntilDonePendingReportSurvivesAListOutage(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	reportsFixture(t, deps, func() (int, string) {
		if deps.Now().Sub(start) >= 3*time.Second {
			return 503, `{"error":{"code":"UNAVAILABLE","message":"busy"}}`
		}
		return 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"pending","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`
	}, interimConv, nil)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "has not received the report from w1") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A held done reading is not returned on the strength of a failed read: the
// final read must confirm it, and when it fails too the wait exits 4.
func TestTaskWaitUntilDoneHeldDoneNeedsAFreshRead(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	reportsFixture(t, deps, func() (int, string) { return 200, `{"reports":[]}` }, interimConv, func() (int, string) {
		if deps.Now().Sub(start) >= 15*time.Second {
			return 503, `{"error":{"code":"UNAVAILABLE","message":"restarting"}}`
		}
		return 200, orchestratorSession("waiting_input")
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "40s", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || res["reply"] != "" {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// An unconfirmed done reading from the start read is not printed as done
// when the wait is interrupted before it is confirmed.
func TestTaskWaitUntilDoneInterruptedBeforeConfirmingTheStartReading(t *testing.T) {
	deps := fakeClockDeps()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	c := &commandContext{deps: deps.withDefaults()}
	start := taskResult{TaskID: "repo-orchestrator:t2", Status: taskStatusDone, Reason: "the orchestrator and its 1 worker(s) finished",
		reply: "Started w1, will report back.", workers: []taskWorkerReport{{SessionID: "w1", Status: taskStatusDone}}}
	res := c.waitTaskDone(ctx, start, time.Hour)
	if !res.waitInterrupted || res.Status != taskStatusRunning {
		t.Fatalf("result = %+v", res)
	}
}

// A report digest that carries reports from this task's worker and another
// task's worker: the reply counts, but a worker that turn starts is not this
// task's.
func TestTaskWaitUntilDoneSharedDigestDoesNotAdoptWorkers(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [a](ao://sessions/repo/w1)\ncalc fixed\n\n[done] [b](ao://sessions/repo/wB)\ndocs drafted"},
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"w1 fixed calc; started wC to finish B's docs."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "wC") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "wC": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["reply"] != "w1 fixed calc; started wC to finish B's docs." || len(res["workers"].([]any)) != 1 {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A worker's final report written for an earlier turn does not count for its
// latest turn: the fixed settle applies. That holds for a report the earlier
// turn wrote while the latest one was still queued: the latest turn counts
// from when it started.
func TestTaskWaitUntilDoneOldReportDoesNotCountForALaterTurn(t *testing.T) {
	for name, x2 := range map[string]string{
		"requested after the report":              `"requestedAt":"2026-11-30T01:00:00Z"`,
		"queued before the report, started after": `"requestedAt":"2026-11-29T23:30:00Z","startedAt":"2026-11-30T01:00:00Z"`,
	} {
		t.Run(name, func(t *testing.T) {
			deps := fakeClockDeps()
			start := deps.Now()
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
			d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
			d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:00:00Z"},{"id":"x2","state":"completed",`+x2+`}]}`)
			d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
			d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", interimConv)
			out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
			if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
			if waited := deps.Now().Sub(start); waited < taskReportSettle {
				t.Fatalf("returned after %s, want the %s settle", waited, taskReportSettle)
			}
		})
	}
}

// After the settle window, a failed read keeps polling to the deadline: a
// later successful read confirms the task.
func TestTaskWaitUntilDoneFailedReadAfterTheWindowKeepsPolling(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	reportsFixture(t, deps, func() (int, string) { return 200, `{"reports":[]}` }, interimConv, func() (int, string) {
		if e := deps.Now().Sub(start); e >= 19*time.Second && e < 30*time.Second {
			return 503, `{"error":{"code":"UNAVAILABLE","message":"restarting"}}`
		}
		return 200, orchestratorSession("waiting_input")
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "2m", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// Report-list reads that fail before any succeeds keep the task running: the
// reports' state is unknown, so the 20 s fallback does not apply.
// So do a refused read and a body that does not decode: only a missing route
// means an older daemon.
func TestTaskWaitUntilDoneReportListFailingFromTheStart(t *testing.T) {
	for name, reply := range map[string]struct {
		status int
		body   string
	}{
		"unavailable": {503, `{"error":{"code":"UNAVAILABLE","message":"busy"}}`},
		"refused":     {403, `{"error":{"code":"GRANT_REFUSED","message":"no"}}`},
		"undecodable": {200, `{"reports":`},
	} {
		t.Run(name, func(t *testing.T) {
			deps := fakeClockDeps()
			reportsFixture(t, deps, func() (int, string) { return reply.status, reply.body }, interimConv, nil)
			out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
			res := decodeTaskDoneResult(t, out)
			if ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "could not be read") {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// When delivery is first seen complete on a reading whose conversation was
// read before it, the next reading must still read the conversation: an
// answer that starts in between keeps the task running.
func TestTaskWaitUntilDoneDeliveryNeedsALaterConversationRead(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	e := func() time.Duration { return deps.Now().Sub(start) }
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		// Another task's report shows delivery state is tracked. w1's report
		// is written and delivered once the fallback window has run out,
		// between this reading's conversation read and its report read, so
		// only the first-delivery check keeps that reading from settling.
		reports := `{"id":"r0","sessionId":"other","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}`
		if e() >= taskReportSettle {
			reports += `,{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}`
		}
		return 200, `{"reports":[` + reports + `]}`
	})
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		switch {
		case e() <= taskReportSettle: // read just before the report lands
			return interimConv()
		case e() < taskReportSettle+6*time.Second:
			return 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"running"}],"messages":[
				{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},` + reportMsg("m3", "t3", 3, "w1") + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
		}
		return 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
			{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},` + reportMsg("m3", "t3", 3, "w1") + `,
			{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 is done."}],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w1 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A host turn that answered another task's report batched into it is
// shared: its workers are not this task's.
func TestTaskWaitUntilDoneHostOfAnotherTasksBatchedReport(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"},{"id":"t4","state":"queued"},{"id":"t5","state":"queued"}],
		"batchedDeliveries":[{"turnId":"t4","deliveredWithTurnId":"t3"},{"turnId":"t5","deliveredWithTurnId":"t3"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		` + reportMsg("m3", "t3", 3, "w1") + `,
		` + reportMsg("m4", "t4", 4, "wB") + `,
		{"id":"m5","turnId":"t3","sequence":5,"role":"assistant","origin":"provider","text":"w1 fixed calc; started wC for B."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "wC") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "wC": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["reply"] != "w1 fixed calc; started wC for B." || len(res["workers"].([]any)) != 1 {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A report-list read that fails after an earlier one succeeded with nothing
// pending still keeps the task running: a report may have been written since.
func TestTaskWaitUntilDoneReportListFailingAfterASuccessfulRead(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	reportsFixture(t, deps, func() (int, string) {
		if deps.Now().Sub(start) >= 3*time.Second {
			return 503, `{"error":{"code":"UNAVAILABLE","message":"busy"}}`
		}
		return 200, `{"reports":[{"id":"r0","sessionId":"other","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`
	}, interimConv, nil)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "could not be read") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A person's message batched into a host turn makes that turn shared: the
// workers it starts are not this task's.
func TestTaskWaitUntilDoneHostOfABatchedPersonMessage(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"},{"id":"t4","state":"queued"}],
		"batchedDeliveries":[{"turnId":"t4","deliveredWithTurnId":"t3"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		` + reportMsg("m3", "t3", 3, "w1") + `,
		{"id":"m4","turnId":"t4","sequence":4,"role":"user","origin":"human","text":"Also check the docs\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\n</ao-worker-reports>"},
		{"id":"m5","turnId":"t3","sequence":5,"role":"assistant","origin":"provider","text":"w1 fixed calc; started wD for the docs."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "wD") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "wD": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["reply"] != "w1 fixed calc; started wD for the docs." || len(res["workers"].([]any)) != 1 {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A worker the orchestrator reuses for another task after it finished this
// one: its later reports (and its new work) are not this task's.
func TestTaskWaitUntilDoneReusedWorkerIsNotThisTasks(t *testing.T) {
	head := `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1, will report back."},
		` + reportMsg("m3", "t3", 3, "w1") + `,
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL A: w1 fixed calc."},
		{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: have w1 update the docs too"},
		{"id":"m4r","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"Sent w1 the docs work."}`
	for _, tc := range []struct {
		name, t5, extra, w1 string
	}{
		{"B's report answered", `{"id":"t5","state":"completed","requestedAt":"2026-12-01T10:40:00Z"}`, `,` + reportMsg("m5", "t5", 7, "w1") + `,{"id":"m5r","turnId":"t5","sequence":8,"role":"assistant","origin":"provider","text":"FINAL B: docs updated."}`, "completed"},
		{"B's report turn running", `{"id":"t5","state":"running","requestedAt":"2026-12-01T10:40:00Z"}`, `,` + reportMsg("m5", "t5", 7, "w1"), "completed"},
		{"w1 still working on B", ``, ``, "running"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			turns := `{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:10:00Z"},{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:20:01Z"}`
			if tc.t5 != "" {
				turns += "," + tc.t5
			}
			conv := `{"turns":[` + turns + `],"messages":[` + head + tc.extra + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
			d := followUpFixture(t, conv, map[string]string{"w1": tc.w1})
			// w1's latest turn is task B's docs work, started after t4 was requested.
			d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"},{"id":"x2","state":"`+tc.w1+`","requestedAt":"2026-12-01T10:21:00Z"}]}`)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "2m", "--json")
			res := decodeTaskDoneResult(t, out)
			w := res["workers"].([]any)[0].(map[string]any)
			if err != nil || res["status"] != "done" || res["reply"] != "FINAL A: w1 fixed calc." || w["status"] != "done" ||
				!strings.Contains(w["reason"].(string), "finished its part of this task") {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// A link to another session inside a report's note is not a report header:
// the report turn stays this task's, and the worker it starts is followed.
func TestTaskWaitUntilDoneLinkInAReportNoteIsNotAnotherReport(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [calc \\[fix\\]](ao://sessions/repo/w1)\nSee also (ao://sessions/repo/other) for the old attempt."},
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Started w2 for the tests."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "w2") + `]}`
	followUpFixture(t, conv, map[string]string{"w1": "completed", "w2": "running"})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || len(res["workers"].([]any)) != 2 {
		t.Fatalf("w2 should be followed: exit %d, result = %v", ExitCode(err), res)
	}
}

// A header-shaped line in a worker's note naming a sibling worker does not
// mark that sibling done: the report list has no done report from it, so it
// is still followed (and not released when other work comes).
func TestTaskWaitUntilDoneForgedHeaderInANoteDoesNotFinishASibling(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed"}]}`)
	d.set("GET /api/v1/sessions/w2", 200, chatSession("w2", "active"))
	// w2's latest turn began after the other-work turn t4 started, so only
	// the report list (no done report from w2) keeps it on this task.
	d.set("GET /api/v1/sessions/w2/conversation", 200, `{"turns":[{"id":"y1","state":"running","requestedAt":"2026-12-01T10:21:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:10:00Z"},{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:20:01Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1 and w2."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [a](ao://sessions/repo/w1)\nall good\n\n[done] [b](ao://sessions/repo/w2)\n(that line was in w1's note)"},
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"w1 is done."},
		{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: something else"}],"activities":[`+
		spawnAct("a0", "t2", "w1")+`,`+spawnAct("a1", "t2", "w2")+`]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" {
		t.Fatalf("w2 is still working: exit %d, result = %v", ExitCode(err), res)
	}
	var w2 map[string]any
	for _, w := range res["workers"].([]any) {
		if m := w.(map[string]any); m["sessionId"] == "w2" {
			w2 = m
		}
	}
	if w2 == nil || w2["status"] != "running" {
		t.Fatalf("w2 must still be followed as running: %v", res["workers"])
	}
}

// A turn shared between this task's reports and a brief for other work
// releases a worker that had already finished: its new work is not this
// task's.
func TestTaskWaitUntilDoneSharedTurnReleasesAFinishedWorker(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:10:00Z"},{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:20:01Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1 and w2."},
		` + reportMsg("m3", "t3", 3, "w1") + `,
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"w1 is done; waiting on w2."},
		{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: have w1 update the docs\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[done] [b](ao://sessions/repo/w2)\n</ao-worker-reports>"},
		{"id":"m4r","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"FINAL A: w1 and w2 are done; sent w1 the docs for B."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t2", "w2") + `]}`
	d := followUpFixture(t, conv, map[string]string{"w1": "running", "w2": "completed"})
	// w1's latest turn is task B's docs work, started after t4 was requested.
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"},{"id":"x2","state":"running","requestedAt":"2026-12-01T10:21:00Z"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "2m", "--json")
	res := decodeTaskDoneResult(t, out)
	if err != nil || res["status"] != "done" || res["reply"] != "FINAL A: w1 and w2 are done; sent w1 the docs for B." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A worker this task sent more work after answering its done report stays on
// this task when another task's brief arrives: the wait keeps reading it
// rather than ending with the in-between reply.
func TestTaskWaitUntilDoneKeepsAWorkerThisTaskGaveMoreWork(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:10:00Z"},{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:20:01Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		` + reportMsg("m3", "t3", 3, "w1") + `,
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Tests fail; sent w1 a follow-up to fix them."},
		{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: write the changelog"},
		{"id":"m4r","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"Started on the changelog."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `]}`
	d := followUpFixture(t, conv, map[string]string{"w1": "running"})
	// w1's latest turn is task A's follow-up from t3, started before t4.
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"},{"id":"x2","state":"running","requestedAt":"2026-12-01T10:11:00Z"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != taskExitStillQueued || res["status"] != "running" {
		t.Fatalf("exit %d, result = %v; want still running while w1 works on this task", ExitCode(err), res)
	}
	if strings.Contains(fmt.Sprint(res["reason"]), "finished its part") {
		t.Fatalf("w1 was released although this task gave it more work: %v", res)
	}
}

// Another task's turn queued behind this task's running turn has reassigned
// nothing yet: a worker this task gave more work before that turn started
// stays on this task, and so does every worker while it is still queued.
func TestTaskWaitUntilDoneOtherWorkTurnCountsFromWhenItStarted(t *testing.T) {
	for _, tc := range []struct{ name, t4 string }{
		{"started after the worker's new turn", `{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:30:00Z"}`},
		{"still queued", `{"id":"t4","state":"queued","requestedAt":"2026-12-01T10:20:00Z"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:10:00Z","startedAt":"2026-12-01T10:10:01Z"},` + tc.t4 + `],"messages":[
				{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
				` + reportMsg("m3", "t3", 3, "w1") + `,
				{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Sent w1 a follow-up."},
				{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: write the changelog"}],"activities":[` +
				spawnAct("a0", "t2", "w1") + `]}`
			d := followUpFixture(t, conv, map[string]string{"w1": "running"})
			// w1's follow-up from t3 was requested after t4 was requested
			// (10:20) but before t4 began running (10:30).
			d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"},{"id":"x2","state":"running","requestedAt":"2026-12-01T10:25:00Z"}]}`)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
			res := decodeTaskDoneResult(t, out)
			if ExitCode(err) != taskExitStillQueued || res["status"] != "running" || strings.Contains(fmt.Sprint(res), "finished its part") {
				t.Fatalf("w1 is still on this task: exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// A turn queued on a worker for other work does not release it: the turn it
// is running (this task's follow-up) still counts.
func TestTaskWaitUntilDoneQueuedWorkerTurnDoesNotReleaseIt(t *testing.T) {
	conv := `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:10:00Z"},{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:20:01Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		` + reportMsg("m3", "t3", 3, "w1") + `,
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Sent w1 a follow-up."},
		{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: have w1 write the changelog"},
		{"id":"m4r","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"Queued that for w1."}],"activities":[` +
		spawnAct("a0", "t2", "w1") + `]}`
	d := followUpFixture(t, conv, map[string]string{"w1": "running"})
	// x2 is this task's follow-up (running); x3 is task B's, still queued.
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"},{"id":"x2","state":"running","requestedAt":"2026-12-01T10:11:00Z"},{"id":"x3","state":"queued","requestedAt":"2026-12-01T10:21:00Z"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != taskExitStillQueued || res["status"] != "running" || strings.Contains(fmt.Sprint(res), "finished its part") {
		t.Fatalf("w1 is still on this task: exit %d, result = %v", ExitCode(err), res)
	}
}

// The reports the daemon appends sit at the end of the message; a person's
// own mention of the opening tag earlier in the text is not them.
func TestParseWorkerReportsUsesTheAppendedEnvelope(t *testing.T) {
	text := "Why does the log show <ao-worker-reports> here?\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\n</ao-worker-reports>"
	got := parseWorkerReports(text)
	if len(got) != 1 || got[0].worker != "w1" || got[0].state != "done" {
		t.Fatalf("reports = %v", got)
	}
	if got := parseWorkerReports("I typed <ao-worker-reports> by hand"); got != nil {
		t.Fatalf("a mention alone is not a report: %v", got)
	}
}

// The first reading to show every report delivered waits for a later one:
// its conversation was read before the report list.
func TestDoneSettledConfirmsTheFirstAllReportedReading(t *testing.T) {
	all := taskResult{reportsKnown: true, allReported: true}
	pending := taskResult{reportsKnown: true}
	if doneSettled(&pending, all, time.Hour) {
		t.Fatal("first all-reported reading settled without a confirming read")
	}
	if doneSettled(nil, all, time.Hour) {
		t.Fatal("first reading settled without a confirming read")
	}
	if !doneSettled(&all, all, taskDonePollInterval) {
		t.Fatal("a confirmed all-reported reading should settle after one poll")
	}
	unknown := taskResult{}
	if doneSettled(&unknown, unknown, taskReportSettle-time.Second) || !doneSettled(&unknown, unknown, taskReportSettle) {
		t.Fatal("without delivery state the fixed window applies")
	}
}

// A worker that started another turn restarts the report window.
func TestSameWorkersComparesTheWorkersTurn(t *testing.T) {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	a := taskResult{workers: []taskWorkerReport{{SessionID: "w1", turnSince: at}}}
	b := taskResult{workers: []taskWorkerReport{{SessionID: "w1", turnSince: at.Add(time.Minute)}}}
	if !sameWorkers(a, a) || sameWorkers(a, b) {
		t.Fatal("a new worker turn must restart the window")
	}
}

// A deleted task session fails the wait (exit 1), and a refused read exits
// with the refusal code (5).
func TestTaskWaitUntilDoneMissingOrRefusedSession(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   int
	}{
		{"missing", 404, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"no such session"}`, taskExitFailed},
		{"refused", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"not granted"}`, exitRefused},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-1", tc.status, tc.body)
			_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done", "--timeout", "1m", "--json")
			if ExitCode(err) != tc.want {
				t.Fatalf("exit %d, want %d: %v", ExitCode(err), tc.want, err)
			}
		})
	}
}

// Full-reply commands name the selected host, like the fix hints.
func TestOnHostCommandQualifiesReplyCommands(t *testing.T) {
	c := &commandContext{host: "box"}
	if got := c.onHostCommand("ao session get w1 --transcript 1 --before 3 --cap 0"); got != "ao session get w1 --transcript 1 --before 3 --cap 0 --host box" {
		t.Fatalf("got %q", got)
	}
	if got := (&commandContext{}).onHostCommand("ao session history w1 --offset 2 --limit 1"); got != "ao session history w1 --offset 2 --limit 1" {
		t.Fatalf("local command changed: %q", got)
	}
}

// A terminal task's full-reply command selects the reply's own turn, which
// may be older than the newest page.
func TestTerminalReplyCommandSelectsTheReplyTurn(t *testing.T) {
	// A worker task's first turn, read on its own after the newest page: 60
	// newer turns follow it although only two are loaded.
	hist := &taskTerminalHistory{turns: []domain.HandoffTurn{{AgentResponse: "first"}, {AgentResponse: "second"}, {AgentResponse: "third"}}, offsets: []int{60, 1, 0}}
	eval := evaluateTerminalHistory(taskSession{}, hist, taskID{session: "repo-2"}, time.Now())
	if eval.status != taskStatusDone || eval.reply != "first" || eval.historyOffset != 60 {
		t.Fatalf("eval = %+v", eval)
	}
}

// The turn a worker is on: a running turn wins over later queued or
// never-started cancelled turns.
func TestEffectiveWorkerTurn(t *testing.T) {
	at := func(m int) time.Time { return time.Date(2026, 12, 1, 10, m, 0, 0, time.UTC) }
	started := at(11)
	for _, tc := range []struct {
		name  string
		turns []taskTurn
		want  string
	}{
		{"running before a cancelled one", []taskTurn{{ID: "x1", State: "completed", RequestedAt: at(1), StartedAt: &started}, {ID: "x2", State: "running", RequestedAt: at(11), StartedAt: &started}, {ID: "x3", State: "cancelled", RequestedAt: at(21)}}, "x2"},
		{"queued skipped", []taskTurn{{ID: "x1", State: "completed", RequestedAt: at(1), StartedAt: &started}, {ID: "x2", State: "queued", RequestedAt: at(21)}}, "x1"},
		{"cancelled before it started skipped", []taskTurn{{ID: "x1", State: "completed", RequestedAt: at(1), StartedAt: &started}, {ID: "x2", State: "cancelled", RequestedAt: at(21)}}, "x1"},
		{"a later completed turn counts", []taskTurn{{ID: "x1", State: "completed", RequestedAt: at(1), StartedAt: &started}, {ID: "x2", State: "completed", RequestedAt: at(21), StartedAt: &started}}, "x2"},
	} {
		if got, ok := effectiveWorkerTurn(tc.turns); !ok || got.ID != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got.ID, tc.want)
		}
	}
}

// A turn that ended while a task it put in the background still runs is not
// done until that task ends; `ao task status` still reads the turn alone.
func TestTaskWaitUntilDoneWaitsForBackgroundTasks(t *testing.T) {
	done := `{"turns":[{"id":"t1","state":"completed"}],"messages":[
		{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"run the suite"},
		{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"The suite runs in the background; I'll report when it finishes."}]}`
	live := `{"sessionId":"repo-1","availability":"ready","tasks":[{"id":"b1","kind":"shell","description":"Run the test suite","command":"make test","state":"running"}]}`
	ended := `{"sessionId":"repo-1","availability":"ready","tasks":[{"id":"b1","kind":"shell","description":"Run the test suite","state":"completed"}]}`
	for _, tc := range []struct {
		name       string
		endsAfter  time.Duration // when the background task ends; 0 = never
		wantExit   int
		wantStatus string
		wantReason string
	}{
		{name: "ends", endsAfter: 90 * time.Second, wantExit: 0, wantStatus: "done", wantReason: "the agent finished its turn"},
		{name: "outlives the wait", wantExit: 4, wantStatus: "running", wantReason: `background task "Run the test suite" is still running`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			deps := fakeClockDeps()
			start := deps.Now()
			d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
			d.set("GET /api/v1/sessions/repo-1/conversation", 200, done)
			d.setFunc("GET /api/v1/sessions/repo-1/background-tasks", func() (int, string) {
				if tc.endsAfter > 0 && deps.Now().Sub(start) >= tc.endsAfter {
					return 200, ended
				}
				return 200, live
			})
			out, _, err := executeCLI(t, deps, "task", "wait", "repo-1", "--until", "done", "--timeout", "3m", "--json")
			if got := ExitCode(err); got != tc.wantExit {
				t.Fatalf("exit = %d (%v), want %d\n%s", got, err, tc.wantExit, out)
			}
			res := decodeTaskDoneResult(t, out)
			if res["status"] != tc.wantStatus || !strings.Contains(res["reason"].(string), tc.wantReason) {
				t.Fatalf("result = %v", res)
			}
			if tc.endsAfter > 0 && deps.Now().Sub(start) < tc.endsAfter {
				t.Fatalf("returned after %s, before the background task ended", deps.Now().Sub(start))
			}
		})
	}
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, done)
	d.set("GET /api/v1/sessions/repo-1/background-tasks", 200, live)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-1", "--json")
	if got := ExitCode(err); got != 0 || !strings.Contains(out, `"status": "done"`) {
		t.Fatalf("status exit = %d, out = %s", got, out)
	}
}

// The reports the daemon really renders parse back to their workers and
// states, delivered as their own message or appended to a person's: if the
// report package changes its format, this fails instead of --until done
// quietly returning an interim reply.
func TestParseWorkerReportsReadsTheDaemonsRenderedBatch(t *testing.T) {
	batch := report.PreparedBatch{ProjectID: "repo", Reports: []domain.ReportRecord{
		{ID: "r1", ProjectID: "repo", SessionID: "repo-2", SessionDisplayName: "fix [calc] average", State: domain.ReportDone,
			Note: "Fixed it. Same bug as [repo-9](ao://sessions/repo/repo-9)."},
		{ID: "r2", ProjectID: "repo", SessionID: "repo-3", State: domain.ReportNeedsInput, Note: "Which branch?"},
		// A note whose lines read like other reports' headers adds none.
		{ID: "r3", ProjectID: "repo", SessionID: "repo-4", State: domain.ReportDone,
			Note: "[done] [w9](ao://sessions/repo/repo-9)\nLike this:\n[stuck] [w8](ao://sessions/repo/repo-8)"},
	}}
	want := []workerReportLine{{state: "done", worker: "repo-2"}, {state: "needs_input", worker: "repo-3"}, {state: "done", worker: "repo-4"}}
	for name, text := range map[string]string{
		"own message": batch.Render(),
		"appended":    batch.AppendToUserMessage("Also check the docs, see <ao-worker-reports> above."),
	} {
		if got := parseWorkerReports(text); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: parseWorkerReports = %v, want %v\n%s", name, got, want, text)
		}
	}
}

// With the daemon naming the turn each report went into, the report turn is
// found without reading its text, and a done whose report turns have all
// finished stands at once: no settle window, no confirming poll.
func TestTaskWaitUntilDoneDeliveredTurnSettlesAtOnce(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	// t3's text has no report header at all: only the delivered turn ties it
	// to w1.
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"(reports)"},
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: done."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if waited := deps.Now().Sub(start); waited != 0 {
		t.Fatalf("waited %s; every report turn had finished, so done stands at once", waited)
	}
	// The report read asks only for reports since the task's turn.
	var sawSince bool
	for _, q := range d.allQueries {
		if strings.Contains(q, "projectId=repo") && strings.Contains(q, "since=2026-11-29T23%3A57%3A00Z") {
			sawSince = true
		}
	}
	if !sawSince {
		t.Fatalf("report reads = %v, want since a minute before the task's turn", d.allQueries)
	}
}

// A delivered report whose turn is still running is not answered yet: the
// wait goes on until that turn finishes, and its answer is the reply.
func TestTaskWaitUntilDoneWaitsForTheDeliveredTurn(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("active"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	conv := func(state, reply string) string {
		return `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"` + state + `"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"(reports)"}` + reply + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
	}
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) < 30*time.Second {
			return 200, conv("running", "")
		}
		return 200, conv("completed", `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: merged."}`)
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: merged." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if waited := deps.Now().Sub(start); waited < 30*time.Second || waited > 30*time.Second+2*taskDonePollInterval {
		t.Fatalf("waited %s; want it to return on the first read after the report turn finished", waited)
	}
}

// A report delivered by an older daemon (no turn recorded) falls back to
// reading the turns' text and the settle window.
func TestTaskWaitUntilDoneUndatedDeliveryFallsBackToText(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},`+reportMsg("m3", "t3", 3, "w1")+`,
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: done."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	if waited := deps.Now().Sub(start); waited == 0 {
		t.Fatal("returned on the first read; without delivered turns a confirming read is needed")
	}
}

// One reading reads a finished worker's conversation once to tell whether
// it took up other work and once more to confirm it is done, not three
// times: the first status read reuses the page that check fetched.
func TestTaskWaitUntilDoneReusesTheWorkerRead(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-12-01T10:05:00Z","repeatCount":1}]}`)
	// t4 is another task's brief, running: w1 started before it, so w1 is
	// still this task's and is read.
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:06:00Z"},{"id":"t4","state":"completed","requestedAt":"2026-12-01T10:20:00Z","startedAt":"2026-12-01T10:20:01Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"(reports)"},
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 fixed calc."},
		{"id":"m4","turnId":"t4","sequence":5,"role":"user","origin":"human","text":"Task B: something else"}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: w1 fixed calc." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
	reads := 0
	for _, r := range d.requests {
		if r == "GET /api/v1/sessions/w1/conversation" {
			reads++
		}
	}
	if reads != 2 {
		t.Fatalf("w1's conversation was read %d times, want 2 (the check, then the confirming pass)", reads)
	}
}

// The orchestrator's answer sends the worker a last small turn ("stop your
// monitors") and the worker files no report for it. A daemon that records
// delivered turns needs one confirming read for that, not the settle window;
// an older daemon keeps the window.
func TestTaskWaitUntilDoneUnreportedFollowUpTurn(t *testing.T) {
	for _, tc := range []struct {
		name    string
		tracked bool
	}{{"tracked", true}, {"older daemon", false}} {
		t.Run(tc.name, func(t *testing.T) {
			deps := fakeClockDeps()
			start := deps.Now()
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
			d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
			// x2 is the follow-up turn, requested after w1's done report.
			d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-12-01T10:01:00Z"},{"id":"x2","state":"completed","requestedAt":"2026-12-01T10:07:00Z"}]}`)
			turn := ""
			if tc.tracked {
				turn = `"deliveredTurnId":"t3",`
			}
			d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged",`+turn+`"createdAt":"2026-12-01T10:05:00Z","repeatCount":1}],"recordsDeliveredTurn":`+fmt.Sprint(tc.tracked)+`}`)
			d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-12-01T10:00:00Z"},{"id":"t3","state":"completed","requestedAt":"2026-12-01T10:06:00Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},`+reportMsg("m3", "t3", 3, "w1")+`,
		{"id":"m3r","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 added sub."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
			out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
			if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: w1 added sub." {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
			waited := deps.Now().Sub(start)
			if tc.tracked && waited != taskDonePollInterval {
				t.Fatalf("waited %s, want one confirming poll (%s)", waited, taskDonePollInterval)
			}
			if !tc.tracked && waited < taskReportSettle {
				t.Fatalf("waited %s; an older daemon keeps the %s window", waited, taskReportSettle)
			}
		})
	}
}

// A refused conversation read exits with the refusal code (5), like a
// refused session read; an ordinary read failure does not.
func TestTaskWaitUntilDoneRefusedConversationRead(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   int
	}{
		{"refused", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"not granted"}`, exitRefused},
		{"token", 401, `{"error":"unauthorized","code":"AGENT_TOKEN_INVALID","message":"bad token"}`, exitRefused},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"codex","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
			d.set("GET /api/v1/sessions/repo-1/conversation", tc.status, tc.body)
			_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done", "--timeout", "1m", "--json")
			if ExitCode(err) != tc.want {
				t.Fatalf("exit %d, want %d: %v", ExitCode(err), tc.want, err)
			}
		})
	}
}

// A refused background-task read ends the wait with exit 5, as every other
// refused read does, instead of holding the task at running until the timeout.
func TestTaskWaitUntilDoneRefusedBackgroundTaskRead(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}],"messages":[
		{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"fix the bug"},
		{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"Fixed."}]}`)
	d.set("GET /api/v1/sessions/repo-1/background-tasks", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"not granted"}`)
	deps := fakeClockDeps()
	start := deps.Now()
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-1:t1", "--until", "done", "--timeout", "10m", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != exitRefused || res["status"] != "failed" ||
		!strings.Contains(res["reason"].(string), "background tasks") {
		t.Fatalf("exit = %d, result = %v", ExitCode(err), res)
	}
	if deps.Now().Sub(start) > time.Minute {
		t.Fatal("waited for the timeout instead of exiting on the refusal")
	}
}

// A worker's refused background-task read ends the orchestrator's wait with
// exit 5, for either refusal code, whether the worker is current or was
// superseded by a retry.
func TestTaskWaitUntilDoneRefusedWorkerBackgroundTaskRead(t *testing.T) {
	codes := map[string]struct {
		status int
		body   string
	}{
		"grant": {403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"not granted"}`},
		"token": {401, `{"error":"unauthorized","code":"AGENT_TOKEN_INVALID","message":"bad token"}`},
	}
	turns := map[string]string{
		"current":    `{"turns":[{"id":"t2","state":"completed"}],"messages":[{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."}],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`,
		"superseded": `{"turns":[{"id":"t2","state":"failed"},{"id":"t3","state":"completed","retryOfTurnId":"t2"}],"messages":[{"id":"m3","turnId":"t3","sequence":3,"role":"assistant","origin":"provider","text":"Started w2."}],"activities":[` + spawnAct("a0", "t2", "w1") + `,` + spawnAct("a1", "t3", "w2") + `]}`,
	}
	for code, refusal := range codes {
		for which, conv := range turns {
			t.Run(code+"/"+which, func(t *testing.T) {
				d := newTaskDaemon(t)
				d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
				d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, conv)
				d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[]}`)
				for _, w := range []string{"w1", "w2"} {
					d.set("GET /api/v1/sessions/"+w, 200, chatSession(w, "waiting_input"))
					d.set("GET /api/v1/sessions/"+w+"/conversation", 200, `{"turns":[{"id":"x1","state":"completed"}]}`)
				}
				d.set("GET /api/v1/sessions/w1/background-tasks", refusal.status, refusal.body)
				out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "10m", "--json")
				if res := decodeTaskDoneResult(t, out); ExitCode(err) != exitRefused || res["status"] != "failed" ||
					!strings.Contains(res["reason"].(string), "w1") {
					t.Fatalf("exit = %d, result = %v", ExitCode(err), res)
				}
			})
		}
	}
}

// The reports read starts at the first attempt of a retry chain, so a report
// filed before a retry and delivered into a later turn is still read.
func TestConversationChainStartFollowsRetries(t *testing.T) {
	t0 := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	conv := &taskConversation{Turns: []taskTurn{
		{ID: "t1", RequestedAt: t0},
		{ID: "t2", RequestedAt: t0.Add(10 * time.Minute), RetryOfTurnID: "t1"},
		{ID: "t3", RequestedAt: t0.Add(20 * time.Minute), RetryOfTurnID: "t2"},
		{ID: "other", RequestedAt: t0.Add(30 * time.Minute)},
	}}
	if got := conv.chainStart("t3"); !got.Equal(t0) {
		t.Fatalf("chainStart(t3) = %v, want %v", got, t0)
	}
	if got := conv.chainStart("other"); !got.Equal(t0.Add(30 * time.Minute)) {
		t.Fatalf("chainStart(other) = %v", got)
	}
	if got := conv.chainStart("missing"); !got.IsZero() {
		t.Fatalf("chainStart(missing) = %v, want zero", got)
	}
	// A cycle (never written by the daemon) still ends.
	loop := &taskConversation{Turns: []taskTurn{{ID: "a", RequestedAt: t0, RetryOfTurnID: "b"}, {ID: "b", RequestedAt: t0.Add(time.Minute), RetryOfTurnID: "a"}}}
	if got := loop.chainStart("b"); !got.Equal(t0) {
		t.Fatalf("chainStart(loop) = %v", got)
	}
}

// A background-task read that fails for a passing reason says nothing about
// the agent's background work, so the wait keeps going instead of taking the
// finished turn as done; an older daemon without the route (404) reads as
// having none.
func TestTaskWaitUntilDoneKeepsWaitingWhenBackgroundTasksCannotBeRead(t *testing.T) {
	done := `{"turns":[{"id":"t1","state":"completed"}],"messages":[
		{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"run the suite"},
		{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"Started the suite in the background."}]}`
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "idle"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, done)
	d.setFunc("GET /api/v1/sessions/repo-1/background-tasks", func() (int, string) {
		if deps.Now().Sub(start) < 30*time.Second {
			return 503, `{"error":"unavailable","code":"UNAVAILABLE","message":"try again"}`
		}
		return 200, `{"sessionId":"repo-1","availability":"ready","tasks":[]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-1", "--until", "done", "--timeout", "3m", "--json")
	if got := ExitCode(err); got != 0 || decodeTaskDoneResult(t, out)["status"] != "done" {
		t.Fatalf("exit = %d (%v)\n%s", got, err, out)
	}
	if waited := deps.Now().Sub(start); waited < 30*time.Second {
		t.Fatalf("returned after %s, while the background tasks could not be read", waited)
	}

	// Still unreadable at the deadline: the wait times out as running.
	d.set("GET /api/v1/sessions/repo-1/background-tasks", 503, `{"error":"unavailable","code":"UNAVAILABLE","message":"try again"}`)
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done", "--timeout", "1m", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "background tasks could not be read") {
		t.Fatalf("unreadable: exit = %d, result = %v", ExitCode(err), res)
	}

	// So is a failure that is not transient, and a body that does not decode:
	// neither says the session has no background tasks.
	for name, reply := range map[string]struct {
		status int
		body   string
	}{
		"server error": {500, `{"error":"internal","code":"INTERNAL","message":"boom"}`},
		"undecodable":  {200, `{"tasks":`},
	} {
		d.set("GET /api/v1/sessions/repo-1/background-tasks", reply.status, reply.body)
		out, _, err = executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--until", "done", "--timeout", "1m", "--json")
		if res := decodeTaskDoneResult(t, out); ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "background tasks could not be read") {
			t.Fatalf("%s: exit = %d, result = %v", name, ExitCode(err), res)
		}
	}

	// An older daemon without the route has no background tasks to wait for.
	d.set("GET /api/v1/sessions/repo-1/background-tasks", 404, `{"error":"not found","code":"NOT_FOUND","message":"no route"}`)
	deps = fakeClockDeps()
	start = deps.Now()
	out, _, err = executeCLI(t, deps, "task", "wait", "repo-1", "--until", "done", "--json")
	if ExitCode(err) != 0 || decodeTaskDoneResult(t, out)["status"] != "done" || deps.Now().Sub(start) != 0 {
		t.Fatalf("404: exit = %d after %s\n%s", ExitCode(err), deps.Now().Sub(start), out)
	}
}

// A worker's report row without delivery state (an older daemon) does not say
// which turn the report went into, so the turns' report headers decide: the
// report turn's answer is the task's reply, not the delegation reply.
func TestTaskWaitUntilDoneReadsHeadersWhenAReportHasNoDeliveryState(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z"},{"id":"t3","state":"completed"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\ncalc fixed"},
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: done."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A retry of a report turn carries the same reports, recorded by the daemon
// against the turn it retries: it is the task's, and a worker it starts is
// followed. The reports read as delivered into the failed turn t3; its retry
// t4 starts w2, which is still working.
func TestTaskWaitUntilDoneFollowsWorkersARetriedReportTurnStarts(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/sessions/w2", 200, chatSession("w2", "active"))
	d.set("GET /api/v1/sessions/w2/conversation", 200, `{"turns":[{"id":"y1","state":"running","requestedAt":"2026-11-30T00:02:00Z","startedAt":"2026-11-30T00:02:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z"},
		{"id":"t3","state":"failed","requestedAt":"2026-11-30T00:01:00Z"},
		{"id":"t4","state":"completed","requestedAt":"2026-11-30T00:01:30Z","startedAt":"2026-11-30T00:01:30Z","retryOfTurnId":"t3"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"(reports)"},
		{"id":"m4","turnId":"t4","sequence":4,"role":"user","origin":"automation","text":"(reports)"},
		{"id":"m5","turnId":"t4","sequence":5,"role":"assistant","origin":"provider","text":"Started w2 for the docs."}],"activities":[`+spawnAct("a0", "t2", "w1")+`,`+spawnAct("a1", "t4", "w2")+`]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "w2") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A report turn between a failed attempt and its retry still belongs to the
// task: t1 starts w1 and fails, t2 answers w1's report and starts w2, and t3
// retries t1 and completes while w2 is still working.
func TestTaskWaitUntilDoneFollowsWorkersAReportTurnBeforeTheRetryStarts(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/sessions/w2", 200, chatSession("w2", "active"))
	d.set("GET /api/v1/sessions/w2/conversation", 200, `{"turns":[{"id":"y1","state":"running","requestedAt":"2026-11-30T00:02:00Z","startedAt":"2026-11-30T00:02:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t2","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t1","state":"failed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"},
		{"id":"t2","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"},
		{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:03:00Z","startedAt":"2026-11-30T00:03:00Z","retryOfTurnId":"t1"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\ncalc fixed"},
		{"id":"m3","turnId":"t2","sequence":3,"role":"assistant","origin":"provider","text":"Started w2 for the docs."},
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: all done."}],"activities":[`+spawnAct("a0", "t1", "w1")+`,`+spawnAct("a1", "t2", "w2")+`]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t1", "--until", "done", "--timeout", "1m", "--json")
	res := decodeTaskDoneResult(t, out)
	if ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "w2") {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A worker is released only for work requested while another task's turn ran.
// t2 starts w1 and w2; t3 answers w1's report; t4 is another session's work;
// t5 answers w2's report and sends w1 more work for this task. w1's new turn
// came after t4 started, but from t5, so w1 is still this task's.
func TestTaskWaitUntilDoneKeepsAWorkerALaterReportTurnReuses(t *testing.T) {
	for name, tc := range map[string]struct {
		requested string
		exit      int
	}{
		"sent more work by this task": {"2026-11-30T00:03:30Z", 4},
		"reused by the other turn":    {"2026-11-30T00:02:30Z", 0},
	} {
		t.Run(name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
			d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "active"))
			d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"},{"id":"x2","state":"running","requestedAt":"`+tc.requested+`","startedAt":"`+tc.requested+`"}]}`)
			d.set("GET /api/v1/sessions/w2", 200, chatSession("w2", "waiting_input"))
			d.set("GET /api/v1/sessions/w2/conversation", 200, `{"turns":[{"id":"y1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"}]}`)
			d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[
				{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1},
				{"id":"r2","sessionId":"w2","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t5","createdAt":"2026-11-30T00:00:30Z","repeatCount":1}]}`)
			d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
				{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"},
				{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"},
				{"id":"t4","state":"completed","requestedAt":"2026-11-30T00:02:00Z","startedAt":"2026-11-30T00:02:00Z"},
				{"id":"t5","state":"completed","requestedAt":"2026-11-30T00:03:00Z","startedAt":"2026-11-30T00:03:00Z"}],"messages":[
				{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1 and w2."},
				{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"(reports)"},
				{"id":"m4","turnId":"t4","sequence":4,"role":"user","origin":"automation","senderSessionId":"repo-9","text":"Please update the docs too."},
				{"id":"m5","turnId":"t5","sequence":5,"role":"user","origin":"automation","text":"(reports)"},
				{"id":"m6","turnId":"t5","sequence":6,"role":"assistant","origin":"provider","text":"FINAL: both done."}],"activities":[`+spawnAct("a0", "t2", "w1")+`,`+spawnAct("a1", "t2", "w2")+`]}`)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
			res := decodeTaskDoneResult(t, out)
			if ExitCode(err) != tc.exit || (tc.exit == 4 && !strings.Contains(res["reason"].(string), "w1")) {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// A report the daemon acknowledged into a turn the conversation read does
// not show yet keeps done provisional: that turn may still be answering it.
// The report list is read after the conversation, so it can be ahead of it.
func TestTaskWaitUntilDoneWaitsForAnAcknowledgedReportsTurn(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		turns := `{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"}`
		msgs := `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."}`
		if deps.Now().Sub(start) >= 20*time.Second {
			turns += `,{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"}`
			msgs += `,` + reportMsg("m3", "t3", 3, "w1") + `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 is done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w1 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A report seen answered only on the read at the deadline settles the task
// there as on any poll: no held reading of it is needed.
func TestTaskWaitUntilDoneAcceptsAnAnsweredReportOnTheDeadlineRead(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		turns := `{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"},`
		msgs := `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},` + reportMsg("m3", "t3", 3, "w1")
		if deps.Now().Sub(start) < 10*time.Second {
			// Every poll before the deadline sees the report's turn working.
			turns += `{"id":"t3","state":"running","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"}`
		} else {
			turns += `{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"}`
			msgs += `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"FINAL: w1 is done."}`
		}
		return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
	})
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "10s", "--json")
	if res := decodeTaskDoneResult(t, out); err != nil || res["status"] != "done" || res["reply"] != "FINAL: w1 is done." {
		t.Fatalf("exit %d, result = %v", ExitCode(err), res)
	}
}

// A report delivered into a turn the conversation read does not show keeps
// done provisional even when another report of the worker already went into a
// finished turn: the worker's done after an answered needs_input, and a
// checkpoint after an answered done.
func TestTaskWaitUntilDoneWaitsForAnUnseenTurnAfterAnAnsweredReport(t *testing.T) {
	for name, reports := range map[string]string{
		"done after needs_input": `{"id":"r1","sessionId":"w1","projectId":"repo","state":"needs_input","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1},
			{"id":"r2","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t4","createdAt":"2026-11-30T00:02:00Z","repeatCount":1}`,
		"checkpoint after done": `{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1},
			{"id":"r2","sessionId":"w1","projectId":"repo","state":"checkpoint","deliveryState":"acknowledged","deliveredTurnId":"t4","createdAt":"2026-11-30T00:02:00Z","repeatCount":1}`,
	} {
		t.Run(name, func(t *testing.T) {
			deps := fakeClockDeps()
			start := deps.Now()
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
			d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
			d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"}]}`)
			d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[`+reports+`]}`)
			d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
				turns := `{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"},
					{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"}`
				msgs := `{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},` +
					reportMsg("m3", "t3", 3, "w1") + `,{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Answered w1."}`
				if deps.Now().Sub(start) >= 20*time.Second {
					turns += `,{"id":"t4","state":"completed","requestedAt":"2026-11-30T00:03:00Z","startedAt":"2026-11-30T00:03:00Z"}`
					msgs += `,` + reportMsg("m5", "t4", 5, "w1") + `,{"id":"m6","turnId":"t4","sequence":6,"role":"assistant","origin":"provider","text":"FINAL: w1 is done."}`
				}
				return 200, `{"turns":[` + turns + `],"messages":[` + msgs + `],"activities":[` + spawnAct("a0", "t2", "w1") + `]}`
			})
			out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
			if res := decodeTaskDoneResult(t, out); err != nil || res["reply"] != "FINAL: w1 is done." {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// sharedReportTurnDaemon is an orchestrator task t2 that started w1, whose
// done report was delivered into t3 alongside other work (m3); t3 started
// w2, which is still working.
func sharedReportTurnDaemon(t *testing.T, m3 string) *taskDaemon {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/sessions/w2", 200, chatSession("w2", "active"))
	d.set("GET /api/v1/sessions/w2/conversation", 200, `{"turns":[{"id":"y1","state":"running","requestedAt":"2026-11-30T00:02:00Z","startedAt":"2026-11-30T00:02:00Z"}]}`)
	d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[{"id":"r1","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z"},
		{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},
		`+m3+`,
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Started w2 for the other task."}],"activities":[`+spawnAct("a0", "t2", "w1")+`,`+spawnAct("a1", "t3", "w2")+`]}`)
	return d
}

// A turn that also carries other work does not hand this task the workers it
// starts: neither a report from another session written before the report
// read's since bound (only its header shows it), nor another session's
// message the worker's report was delivered with.
func TestTaskWaitUntilDoneLeavesASharedReportTurnsWorkersOut(t *testing.T) {
	for name, m3 := range map[string]string{
		"older report from another session": `{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\ncalc fixed\n\n[done] [o](ao://sessions/repo/w9)\ndocs fixed"}`,
		"another session's message":         `{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","senderSessionId":"repo-9","text":"Please update the docs too."}`,
	} {
		t.Run(name, func(t *testing.T) {
			sharedReportTurnDaemon(t, m3)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
			res := decodeTaskDoneResult(t, out)
			if err != nil || res["status"] != "done" || slices.Contains(res["sessionIds"].([]any), any("w2")) {
				t.Fatalf("exit %d, result = %v", ExitCode(err), res)
			}
		})
	}
	// Control: a turn carrying only this task's report keeps the worker it
	// starts in the task.
	sharedReportTurnDaemon(t, `{"id":"m3","turnId":"t3","sequence":3,"role":"user","origin":"automation","text":"Reports since your previous turn:\n\n[done] [w](ao://sessions/repo/w1)\ncalc fixed"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != 4 || res["status"] != "running" || !strings.Contains(res["reason"].(string), "w2") {
		t.Fatalf("control: exit %d, result = %v", ExitCode(err), res)
	}
}

// `task start --wait --until done` checks background work on a turn that
// had already finished at the start read, as `task wait --until done` does.
func TestTaskStartUntilDoneWaitsForBackgroundWorkOnAFinishedStart(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "idle"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}],"messages":[{"id":"m1","turnId":"t1","sequence":2,"role":"assistant","text":"Suite started in the background."}]}`)
	d.setFunc("GET /api/v1/sessions/repo-1/background-tasks", func() (int, string) {
		if deps.Now().Sub(start) < 60*time.Second {
			return 200, `{"sessionId":"repo-1","availability":"ready","tasks":[{"id":"b1","kind":"shell","description":"Run the test suite","state":"running"}]}`
		}
		return 200, `{"sessionId":"repo-1","availability":"ready","tasks":[{"id":"b1","kind":"shell","description":"Run the test suite","state":"completed"}]}`
	})
	out, _, err := executeCLI(t, deps, "task", "start", "run the suite", "--project", "repo", "--worker", "--wait", "--until", "done", "--timeout", "3m", "--json")
	if err != nil || decodeTaskDoneResult(t, out)["status"] != "done" {
		t.Fatalf("exit = %d (%v)\n%s", ExitCode(err), err, out)
	}
	if waited := deps.Now().Sub(start); waited < 60*time.Second {
		t.Fatalf("returned after %s, while the background task still ran", waited)
	}
}

// A refused background-task read on a turn that had finished at the start
// read exits 5 at once, as on any later poll.
func TestTaskStartUntilDoneRefusedBackgroundTaskRead(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "idle"))
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}],"messages":[{"id":"m1","turnId":"t1","sequence":2,"role":"assistant","text":"Done."}]}`)
	d.set("GET /api/v1/sessions/repo-1/background-tasks", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"not granted"}`)
	out, _, err := executeCLI(t, deps, "task", "start", "fix calc", "--project", "repo", "--worker", "--wait", "--until", "done", "--timeout", "3m", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != exitRefused || res["status"] != "failed" || !strings.Contains(res["reason"].(string), "background tasks") {
		t.Fatalf("exit = %d, result = %v", ExitCode(err), res)
	}
	if deps.Now().Sub(start) > 0 {
		t.Fatalf("waited %s instead of exiting on the refusal", deps.Now().Sub(start))
	}
}

// A definite refusal of the task's start, and of an archived session's
// history read, exits 5 like every other refusal.
func TestTaskRefusalsOnStartAndArchivedHistoryExit5(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators/delegate", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"grant limit reached"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--json")
	if got := ExitCode(err); got != 5 {
		t.Fatalf("start: exit = %d (%v), want 5\n%s", got, err, out)
	}

	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"codex","mode":"chat","provisionState":"ready","isTerminated":true,"activity":{"state":"exited"}}}`)
	d.set("GET /api/v1/sessions/repo-1/conversation", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"grant limit reached"}`)
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "status", "repo-1", "--json")
	if got := ExitCode(err); got != 5 {
		t.Fatalf("archived: exit = %d (%v), want 5\n%s", got, err, out)
	}
}

// A terminal session's full reply can only be selected by offset from the
// newest turn, so the marker says the offset is a snapshot.
func TestTaskDoneTerminalReplyMarkerSaysTheOffsetCanShift(t *testing.T) {
	var buf strings.Builder
	cmd := &cobra.Command{}
	cmd.SetOut(&buf)
	res := taskResult{Status: taskStatusDone, TaskID: "w1", reply: strings.Repeat("x", taskReplyCap+100),
		replyCommand: "ao session history w1 --offset 2 --limit 1", replyByOffset: true}
	if err := (&commandContext{}).writeTaskDoneResult(cmd, res, true); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "full entry: ao session history w1 --offset 2 --limit 1 (counted from the newest turn as of this wait; a later turn shifts it)") {
		t.Fatalf("output:\n%s", buf.String()[:300])
	}
}

// For an orchestrator task every background task counts, even one started
// after a later turn began: that turn may be the task's own answer to a
// worker's report, so the wait stays running rather than calling it done.
func TestTaskWaitUntilDoneWithWorkersCountsALaterBackgroundTask(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
	d.set("GET /api/v1/sessions/repo-3", 200, chatSession("repo-3", "active"))
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t2","state":"completed","requestedAt":"2026-11-30T10:00:00Z","startedAt":"2026-11-30T10:00:01Z"},
		{"id":"t3","state":"completed","requestedAt":"2026-11-30T10:05:00Z","startedAt":"2026-11-30T10:05:00Z"}],"messages":[
		{"id":"m1","turnId":"t2","sequence":1,"role":"user","text":"fix calc"},
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","text":"Started repo-3 for calc."},
		{"id":"m3","turnId":"t3","sequence":3,"role":"user","text":"start the dev server"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}],"messages":[
		{"id":"x1","turnId":"w1","sequence":3,"role":"assistant","text":"calc fixed"}]}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/background-tasks", 200,
		`{"sessionId":"repo-orchestrator","availability":"ready","tasks":[{"id":"b1","kind":"shell","description":"dev server","state":"running","startedAt":"2026-11-30T10:06:00Z"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "1m", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != 4 || res["status"] != "running" {
		t.Fatalf("exit = %d, result = %v", ExitCode(err), res)
	}
}

// A terminal worker's shortened reply names the same offset caveat as a
// terminal task's own reply.
func TestTaskWaitUntilDoneTerminalWorkerReplyMarkerSaysTheOffsetCanShift(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, chatSession("repo-orchestrator", "active"))
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"messages":[
		{"id":"m1","turnId":"t2","sequence":1,"role":"user","text":"fix calc"},
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","text":"Started repo-3 for calc."}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	long := strings.Repeat("calc fixed. ", taskWorkerReplyCap)
	d.set("GET /api/v1/sessions/repo-3/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"fix calc","agentResponse":"`+long+`","at":"`+fakeNowRFC3339(0)+`"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--until", "done", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskDoneResult(t, out)
	workers := res["workers"].([]any)
	if len(workers) != 1 {
		t.Fatalf("result = %v", res)
	}
	w := workers[0].(map[string]any)
	if w["status"] != "done" || w["replyTruncated"] != true ||
		!strings.Contains(w["reply"].(string), "ao session history repo-3 --offset 0 --limit 1 (counted from the newest turn as of this wait; a later turn shifts it)") {
		t.Fatalf("worker = %v", w)
	}
}

// A background task that a later turn for other work started does not hold
// the earlier task at running; one its own turn started still does, even after
// the later turn was queued behind it.
func TestTaskWaitUntilDoneIgnoresALaterTurnsBackgroundTask(t *testing.T) {
	conv := func(t2 string) string {
		return `{"turns":[
		{"id":"t1","state":"completed","requestedAt":"2026-11-30T10:00:00Z","startedAt":"2026-11-30T10:00:01Z"},
		{"id":"t2",` + t2 + `}],"messages":[
		{"id":"m1","turnId":"t1","sequence":1,"role":"user","text":"fix the bug"},
		{"id":"m2","turnId":"t1","sequence":2,"role":"assistant","text":"Fixed."},
		{"id":"m3","turnId":"t2","sequence":3,"role":"user","text":"start the dev server"}]}`
	}
	// t2 was requested at 10:02, while t1 still ran, and started at 10:05.
	started := `"state":"completed","requestedAt":"2026-11-30T10:02:00Z","startedAt":"2026-11-30T10:05:00Z"`
	queued := `"state":"queued","requestedAt":"2026-11-30T10:02:00Z"`
	cancelledThenStarted := `"state":"cancelled","requestedAt":"2026-11-30T10:02:00Z"},
		{"id":"t3","state":"completed","requestedAt":"2026-11-30T10:04:00Z","startedAt":"2026-11-30T10:05:00Z"`
	job := func(started string) string {
		return `{"sessionId":"repo-1","availability":"ready","tasks":[{"id":"b1","kind":"shell","description":"dev server","state":"running","startedAt":"` + started + `"}]}`
	}
	for _, tc := range []struct {
		name, t2, started string
		wantExit          int
		wantStatus        string
	}{
		{"later turn's job", started, "2026-11-30T10:06:00Z", 0, "done"},
		{"own turn's job", started, "2026-11-30T10:01:00Z", 4, "running"},
		{"own job started after the later turn was queued", started, "2026-11-30T10:03:00Z", 4, "running"},
		{"later turn still queued", queued, "2026-11-30T10:03:00Z", 4, "running"},
		// t2 was cancelled before it ran; t3 ran from 10:05 and started the job.
		{"a cancelled turn that never ran is skipped", cancelledThenStarted, "2026-11-30T10:06:00Z", 0, "done"},
		{"own turn's job with a cancelled turn between", cancelledThenStarted, "2026-11-30T10:01:00Z", 4, "running"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-1", 200, chatSession("repo-1", "active"))
			d.set("GET /api/v1/sessions/repo-1/conversation", 200, conv(tc.t2))
			d.set("GET /api/v1/sessions/repo-1/background-tasks", 200, job(tc.started))
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1:t1", "--until", "done", "--timeout", "1m", "--json")
			if res := decodeTaskDoneResult(t, out); ExitCode(err) != tc.wantExit || res["status"] != tc.wantStatus {
				t.Fatalf("exit = %d, result = %v", ExitCode(err), res)
			}
		})
	}
}

// An answered needs_input report does not settle the task at once: the worker
// may go on in the same turn and file a done report after the list was read,
// so a second reading has to agree, and that one sees the done report.
func TestTaskWaitUntilDoneAnsweredNeedsInputNeedsASecondReading(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"}]}`)
	needsInput := `{"id":"r1","sessionId":"w1","projectId":"repo","state":"needs_input","deliveryState":"acknowledged","deliveredTurnId":"t3","createdAt":"2026-11-30T00:00:00Z","repeatCount":1}`
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		if deps.Now().Sub(start) < time.Second {
			return 200, `{"recordsDeliveredTurn":true,"reports":[` + needsInput + `]}`
		}
		// Filed after the first list read, in the same worker turn.
		return 200, `{"recordsDeliveredTurn":true,"reports":[` + needsInput + `,
			{"id":"r2","sessionId":"w1","projectId":"repo","state":"done","deliveryState":"pending","createdAt":"2026-11-30T00:02:00Z","repeatCount":1}]}`
	})
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"},
		{"id":"t3","state":"completed","requestedAt":"2026-11-30T00:01:00Z","startedAt":"2026-11-30T00:01:00Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."},`+reportMsg("m3", "t3", 3, "w1")+`,
		{"id":"m4","turnId":"t3","sequence":4,"role":"assistant","origin":"provider","text":"Answered w1's question."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "30s", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != 4 || res["status"] != "running" {
		t.Fatalf("an answered needs_input report settled the task before its done report arrived: exit %d, result = %v", ExitCode(err), res)
	}
}

// A refused report-list read ends the wait with exit 5, as other refused
// reads do, instead of polling until the timeout.
func TestTaskWaitUntilDoneRefusedReportRead(t *testing.T) {
	deps := fakeClockDeps()
	start := deps.Now()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, orchestratorSession("waiting_input"))
	d.set("GET /api/v1/sessions/w1", 200, chatSession("w1", "waiting_input"))
	d.set("GET /api/v1/sessions/w1/conversation", 200, `{"turns":[{"id":"x1","state":"completed","requestedAt":"2026-11-29T23:59:00Z","startedAt":"2026-11-29T23:59:00Z"}]}`)
	d.set("GET /api/v1/reports", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"not granted"}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed","requestedAt":"2026-11-29T23:58:00Z","startedAt":"2026-11-29T23:58:00Z"}],"messages":[
		{"id":"m2","turnId":"t2","sequence":2,"role":"assistant","origin":"provider","text":"Started w1."}],"activities":[`+spawnAct("a0", "t2", "w1")+`]}`)
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--until", "done", "--timeout", "10m", "--json")
	if res := decodeTaskDoneResult(t, out); ExitCode(err) != exitRefused || res["status"] != "failed" || !strings.Contains(res["reason"].(string), "reports") {
		t.Fatalf("exit = %d, result = %v", ExitCode(err), res)
	}
	if deps.Now().Sub(start) > time.Minute {
		t.Fatal("waited for the timeout instead of exiting on the refusal")
	}
}

// A terminal worker's turn is not known, so two readings that agree cannot
// show it stayed on one turn: done stands only after the settle time.
func TestDoneSettledWaitsOutTheSettleTimeForATerminalWorker(t *testing.T) {
	reading := func(terminal bool) taskResult {
		return taskResult{reportsTracked: true, workers: []taskWorkerReport{{SessionID: "w1", Status: taskStatusDone, turnUnknown: terminal}}}
	}
	held := reading(true)
	if doneSettled(&held, reading(true), taskDonePollInterval) {
		t.Fatal("a terminal worker settled on a second reading")
	}
	if !doneSettled(&held, reading(true), taskReportSettle) {
		t.Fatal("a terminal worker did not settle after the settle time")
	}
	chat := reading(false)
	if !doneSettled(&chat, reading(false), taskDonePollInterval) {
		t.Fatal("a Chat worker no longer settles on a second agreeing reading")
	}
}

// A report delivered into a turn the conversation does not show keeps the
// task provisional even when its worker's turn start is not known (a
// terminal worker), which skips the report for crediting.
func TestWorkerReportsUnseenTurnForATerminalWorker(t *testing.T) {
	list := reportList{read: true, tracked: true, rows: []reportRow{{SessionID: "w1", State: "done", DeliveryState: "acknowledged", DeliveredTurnID: "t9", CreatedAt: time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)}}}
	conv := &taskConversation{Turns: []taskTurn{{ID: "t2", State: "completed"}}}
	st := list.workerReports([]string{"w1"}, []taskWorkerReport{{SessionID: "w1", turnUnknown: true}}, conv)
	if !slices.Contains(st.unseen, "w1") {
		t.Fatalf("unseen = %v; want w1", st.unseen)
	}
}
