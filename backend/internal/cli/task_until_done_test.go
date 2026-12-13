package cli

import (
	"encoding/json"
	"strings"
	"testing"
)

const (
	doneOrchestrator = `{"session":{"id":"repo-orch","projectId":"repo","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`
	doneWorker       = `{"session":{"id":"repo-w%s","projectId":"repo","harness":"codex","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`
	spawnedW1        = `{"turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-w1"}}`
)

func doneTaskDaemon(t *testing.T, turns, activities, messages, reports string) *taskDaemon {
	t.Helper()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orch", 200, doneOrchestrator)
	d.set("GET /api/v1/sessions/repo-orch/conversation", 200, `{"turns":[`+turns+`],"activities":[`+activities+`],"messages":[`+messages+`]}`)
	for _, w := range []string{"1", "2"} {
		d.set("GET /api/v1/sessions/repo-w"+w, 200, strings.ReplaceAll(doneWorker, "%s", w))
		d.set("GET /api/v1/sessions/repo-w"+w+"/conversation", 200, `{"turns":[{"id":"w`+w+`t","state":"completed"}]}`)
	}
	d.set("GET /api/v1/reports", 200, `{"recordsDeliveredTurn":true,"reports":[`+reports+`]}`)
	return d
}

func taskJSON(t *testing.T, out string) taskResult {
	t.Helper()
	var res taskResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("output %q: %v", out, err)
	}
	return res
}

func TestTaskDoneRule(t *testing.T) {
	task := `{"id":"t1","state":"completed"}`
	reply := `{"id":"m1","turnId":"t1","sequence":3,"role":"assistant","text":"started a worker"}`
	answerReply := `{"id":"m2","turnId":"tD","sequence":9,"role":"assistant","text":"all done: tests pass"}`
	for _, tc := range []struct {
		name, turns, activities, messages, reports string
		want, wantReason, wantReply                string
	}{
		{
			name: "pending report", turns: task, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"pending"}`,
			want:    taskStatusRunning, wantReason: "has not reached the orchestrator",
		},
		{
			name: "report delivered into a running turn", turns: task + `,{"id":"tD","state":"running"}`, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`,
			want:    taskStatusRunning, wantReason: "answering its workers' reports",
		},
		{
			name: "delivered turn done", turns: task + `,{"id":"tD","state":"completed"}`, activities: spawnedW1, messages: reply + "," + answerReply,
			reports: `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`,
			want:    taskStatusDone, wantReply: "all done: tests pass",
		},
		{
			name: "worker started by the delivered turn", turns: task + `,{"id":"tD","state":"completed"}`,
			activities: spawnedW1 + `,{"turnId":"tD","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-w2"}}`,
			messages:   reply + "," + answerReply,
			reports:    `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"},{"sessionId":"repo-w2","deliveryState":"claimed"}`,
			want:       taskStatusRunning, wantReason: "repo-w2",
		},
		{
			name: "abandoned report", turns: task, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"abandoned"}`,
			want:    taskStatusDone, wantReply: "started a worker",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doneTaskDaemon(t, tc.turns, tc.activities, tc.messages, tc.reports)
			out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
			if got := taskJSON(t, out); got.Status != tc.want || !strings.Contains(got.Reason, tc.wantReason) {
				t.Fatalf("status = %+v, want %s (%q)", got, tc.want, tc.wantReason)
			}
			if tc.want != taskStatusDone {
				return
			}
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
			if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone || got.Reply != tc.wantReply {
				t.Fatalf("wait = %+v, %v; want done with reply %q", got, err, tc.wantReply)
			}
		})
	}
}

func TestTaskWaitUntilDoneFollowsReportDelivery(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	polls := 0
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		polls++
		if polls < 3 {
			return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"claimed"}]}`
		}
		d.set("GET /api/v1/sessions/repo-orch/conversation", 200, `{"turns":[{"id":"t1","state":"completed"},{"id":"tD","state":"completed"}],"activities":[`+spawnedW1+`],"messages":[{"id":"m2","turnId":"tD","sequence":9,"role":"assistant","text":"\u001b[1mmerged\u001b[0m"}]}`)
		return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done")
	if err != nil || !strings.Contains(out, "task repo-orch:t1: done") || !strings.HasSuffix(out, "\nmerged\n") {
		t.Fatalf("wait = %q, %v", out, err)
	}
	if !strings.Contains(strings.Join(d.queries(), " "), "sessionId=repo-w1") {
		t.Fatalf("reports were not read for the worker: %v", d.queries())
	}
}

func TestTaskDoneWaitsForBackgroundTasks(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", "")
	d.set("GET /api/v1/sessions/repo-w1/background-tasks", 200, `{"tasks":[{"description":"npm test","state":"running"}]}`)
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); got.Status != taskStatusRunning || !strings.Contains(got.Reason, "npm test") {
		t.Fatalf("status = %+v", got)
	}
}

func TestTaskWaitUntilDoneRefusals(t *testing.T) {
	t.Run("old host", func(t *testing.T) {
		d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", "")
		d.set("GET /api/v1/reports", 200, `{"reports":[{"sessionId":"repo-w1"}]}`)
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "update it") {
			t.Fatalf("err = %v", err)
		}
		out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
		if got := taskJSON(t, out); got.Status != taskStatusDone {
			t.Fatalf("status on an old host = %+v, want main's rule", got)
		}
	})
	t.Run("terminal task", func(t *testing.T) {
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:tui-1800000000000", "--until", "done")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "chat session") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("terminal session", func(t *testing.T) {
		d := newTaskDaemon(t)
		d.set("GET /api/v1/sessions/repo-t", 200, `{"session":{"id":"repo-t","projectId":"repo","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-t", "--until", "done")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "chat session") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("cloud", func(t *testing.T) {
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--host", "cloud")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "Cloud") {
			t.Fatalf("err = %v", err)
		}
	})
}
