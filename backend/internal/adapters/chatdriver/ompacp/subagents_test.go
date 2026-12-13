package ompacp

import (
	"strconv"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

// The updates below follow what `omp acp` (@oh-my-pi/pi-coding-agent 19.3.0)
// sends for its task tool, read from its bundled ACP translator and task types
// (task/task-details.d.ts): the launch, then tool_call_updates whose rawOutput
// is the tool's partial result {content, details}.

func claudeOf(meta map[string]any) map[string]any {
	claude, _ := meta["claudeCode"].(map[string]any)
	return claude
}

func taskLaunch() acpsdk.SessionUpdate {
	return acpsdk.StartToolCall("call_1", "List the files", acpsdk.WithStartStatus(acpsdk.ToolCallStatusPending),
		acpsdk.WithStartRawInput(map[string]any{"agent": "explore", "name": "lister", "task": "List the files."}))
}

func taskProgress(details map[string]any, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
	return acpsdk.UpdateToolCall("call_1", acpsdk.WithUpdateStatus(status),
		acpsdk.WithUpdateRawOutput(map[string]any{"content": []any{}, "details": details}))
}

func progressWith(tools ...map[string]any) map[string]any {
	recent := make([]any, 0, len(tools))
	for _, tool := range tools {
		recent = append(recent, tool)
	}
	return map[string]any{"results": []any{}, "progress": []any{map[string]any{
		"index": 0.0, "id": "lister", "agent": "explore", "status": "running", "task": "List the files.", "recentTools": recent,
	}}}
}

func TestChildToolsAreStepsUnderTheLaunch(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := rewrite(taskLaunch())[0].ToolCall
	if claudeOf(launch.Meta)["toolName"] != "Task" {
		t.Fatalf("launch meta = %v; want a Task launch", launch.Meta)
	}
	ls := map[string]any{"tool": "bash", "args": "ls", "endMs": 100.0}
	out := rewrite(taskProgress(progressWith(ls), acpsdk.ToolCallStatusInProgress))
	if len(out) != 2 || out[1].ToolCall == nil {
		t.Fatalf("got %+v; want the update and one step", out)
	}
	step := out[1].ToolCall
	if claudeOf(step.Meta)["parentToolUseId"] != "call_1" || step.Title != "bash: ls" || step.Kind != acpsdk.ToolKindExecute {
		t.Fatalf("step = %+v", step)
	}
	// The window repeats what was filed; only the new call is a new step.
	read := map[string]any{"tool": "read", "args": "README.md", "intent": "Reading the readme", "endMs": 200.0, "isError": true}
	out = rewrite(taskProgress(progressWith(ls, read), acpsdk.ToolCallStatusInProgress))
	if len(out) != 2 || out[1].ToolCall.Title != "Reading the readme" || out[1].ToolCall.Status != acpsdk.ToolCallStatusFailed {
		t.Fatalf("got %+v; want only the new, failed read", out)
	}
	// The same command run again is a new step.
	again := map[string]any{"tool": "bash", "args": "ls", "endMs": 300.0}
	if out = rewrite(taskProgress(progressWith(ls, read, again), acpsdk.ToolCallStatusInProgress)); len(out) != 2 {
		t.Fatalf("a repeated call is its own step, got %d updates", len(out))
	}
}

func TestEachChildReportsOnce(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(taskLaunch())
	results := map[string]any{"results": []any{
		map[string]any{"index": 0.0, "id": "lister", "agent": "explore", "task": "List the files.", "exitCode": 0.0, "output": "Only README.md."},
		map[string]any{"index": 1.0, "id": "checker", "agent": "explore", "task": "Check.", "exitCode": 1.0, "output": "", "error": "Model refused."},
	}}
	out := rewrite(taskProgress(results, acpsdk.ToolCallStatusCompleted))
	if len(out) != 3 {
		t.Fatalf("got %d updates; want the result and two reports", len(out))
	}
	done, failed := out[1].ToolCall, out[2].ToolCall
	doneInput, _ := done.RawInput.(map[string]any)
	failedInput, _ := failed.RawInput.(map[string]any)
	if claudeOf(done.Meta)["toolName"] != "SubagentHandback" || claudeOf(done.Meta)["parentToolUseId"] != "call_1" ||
		done.Status != acpsdk.ToolCallStatusCompleted || doneInput["message"] != "Only README.md." {
		t.Fatalf("report = %+v", done)
	}
	if failed.Status != acpsdk.ToolCallStatusFailed || failedInput["message"] != "Model refused." {
		t.Fatalf("failed report = %+v", failed)
	}
	if again := rewrite(taskProgress(results, acpsdk.ToolCallStatusCompleted)); len(again) != 1 {
		t.Fatalf("a child reports once, got %d updates", len(again))
	}
}

func TestABackgroundRunIsMarked(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(taskLaunch())
	out := rewrite(taskProgress(map[string]any{"results": []any{}, "async": map[string]any{"state": "running", "jobId": "j1", "type": "task"}},
		acpsdk.ToolCallStatusInProgress))
	if claudeOf(out[0].ToolCallUpdate.Meta)["background"] != true {
		t.Fatalf("meta = %v; want background", out[0].ToolCallUpdate.Meta)
	}
}

func TestOtherToolsPassThrough(t *testing.T) {
	rewrite := newSubagentRewriter()
	bash := acpsdk.StartToolCall("call_2", "ls", acpsdk.WithStartRawInput(map[string]any{"command": "ls"}))
	if got := rewrite(bash)[0].ToolCall; got.Meta != nil {
		t.Fatalf("an ordinary tool must pass through, got %v", got.Meta)
	}
	update := acpsdk.UpdateToolCall("call_2", acpsdk.WithUpdateRawOutput(map[string]any{"details": progressWith(map[string]any{"tool": "bash"})}))
	if got := rewrite(update); len(got) != 1 {
		t.Fatalf("progress-shaped output on a tool that is not a launch must pass through, got %d", len(got))
	}
}

func TestOnlyARunningAsyncStateMarksBackground(t *testing.T) {
	for _, state := range []string{"completed", "failed"} {
		rewrite := newSubagentRewriter()
		rewrite(taskLaunch())
		out := rewrite(taskProgress(map[string]any{"results": []any{}, "async": map[string]any{"state": state, "jobId": "j1", "type": "task"}},
			acpsdk.ToolCallStatusCompleted))
		if background := claudeOf(out[0].ToolCallUpdate.Meta)["background"]; background != nil {
			t.Errorf("async %s: background = %v; only a running state marks it", state, background)
		}
	}
}

func batchLaunch() acpsdk.SessionUpdate {
	return acpsdk.StartToolCall("call_9", "3 tasks", acpsdk.WithStartRawInput(map[string]any{
		"context": "The repo.", "tasks": []any{
			map[string]any{"agent": "explore", "name": "a", "task": "Read A."},
			map[string]any{"agent": "explore", "name": "b", "task": "Read B."},
			map[string]any{"agent": "explore", "name": "c", "task": "Read C."},
		},
	}))
}

func batchUpdate(details map[string]any, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
	return acpsdk.UpdateToolCall("call_9", acpsdk.WithUpdateStatus(status), acpsdk.WithUpdateRawOutput(map[string]any{
		"content": []any{map[string]any{"type": "text", "text": "Running 3 agents."}}, "details": details,
	}))
}

func childProgress(id, task string, tools ...map[string]any) map[string]any {
	recent := make([]any, 0, len(tools))
	for _, tool := range tools {
		recent = append(recent, tool)
	}
	return map[string]any{"id": id, "agent": "explore", "status": "running", "task": task, "recentTools": recent}
}

func childResult(id, output string) map[string]any {
	return map[string]any{"id": id, "agent": "explore", "exitCode": 0.0, "output": output}
}

func TestABatchIsNotItselfALaunch(t *testing.T) {
	rewrite := newSubagentRewriter()
	if call := rewrite(batchLaunch())[0].ToolCall; call.Meta != nil {
		t.Fatalf("batch meta = %v; its children are the launches, not the batch call", call.Meta)
	}
	empty := acpsdk.StartToolCall("call_10", "task", acpsdk.WithStartRawInput(map[string]any{"context": "x", "tasks": []any{}}))
	rewrite(empty)
	update := acpsdk.UpdateToolCall("call_10", acpsdk.WithUpdateRawOutput(map[string]any{"details": map[string]any{
		"progress": []any{childProgress("a", "Read A.")},
	}}))
	if got := rewrite(update); len(got) != 1 {
		t.Fatalf("an empty batch is not followed, got %d updates", len(got))
	}
}

// One child of a batch finishing first reads as done with its own report while
// the other two keep working; each later report is its own child's.
func TestABatchChildReportsWhileTheOthersWork(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(batchLaunch())
	ls := map[string]any{"tool": "bash", "args": "ls", "endMs": 100.0}
	progress := []any{childProgress("a", "Read A.", ls), childProgress("b", "Read B."), childProgress("c", "Read C.\nThen stop.")}
	out := rewrite(batchUpdate(map[string]any{"results": []any{}, "progress": progress}, acpsdk.ToolCallStatusInProgress))
	if len(out) != 5 {
		t.Fatalf("got %d updates; want the batch update, three launches and one step", len(out))
	}
	if output := out[0].ToolCallUpdate.RawOutput; output != "Running 3 agents." {
		t.Fatalf("batch output = %v; want only its content, the children are in their own rows", output)
	}
	launchA, step, launchC := out[1].ToolCall, out[2].ToolCall, out[4].ToolCall
	inputA, _ := launchA.RawInput.(map[string]any)
	// A child's launch is a background launch: its report says when it ended.
	if launchA.ToolCallId != "subagent-launch:call_9:a" || claudeOf(launchA.Meta)["toolName"] != "Task" ||
		claudeOf(launchA.Meta)["background"] != true || claudeOf(launchA.Meta)["parentToolUseId"] != nil ||
		launchA.Status != acpsdk.ToolCallStatusCompleted ||
		inputA["description"] != "Read A." || inputA["subagent_type"] != "explore" || inputA["prompt"] != "Read A." {
		t.Fatalf("child launch = %+v", launchA)
	}
	if claudeOf(step.Meta)["parentToolUseId"] != "subagent-launch:call_9:a" || step.Title != "bash: ls" {
		t.Fatalf("step = %+v; want it under its own child", step)
	}
	if launchC.Title != "Read C." {
		t.Fatalf("child title = %q; want the task's first line", launchC.Title)
	}

	out = rewrite(batchUpdate(map[string]any{"results": []any{childResult("a", "A is fine.")}, "progress": progress},
		acpsdk.ToolCallStatusInProgress))
	if len(out) != 2 {
		t.Fatalf("got %d updates; want the batch update and child a's report only", len(out))
	}
	report := out[1].ToolCall
	input, _ := report.RawInput.(map[string]any)
	if claudeOf(report.Meta)["parentToolUseId"] != "subagent-launch:call_9:a" || input["message"] != "A is fine." {
		t.Fatalf("report = %+v; want child a's, under its own launch", report)
	}

	out = rewrite(batchUpdate(map[string]any{"results": []any{
		childResult("a", "A is fine."), childResult("b", "B is fine."), childResult("c", "C is fine."),
	}}, acpsdk.ToolCallStatusCompleted))
	if len(out) != 3 {
		t.Fatalf("got %d updates; want the batch update and b's and c's reports", len(out))
	}
	for i, want := range []string{"b", "c"} {
		report := out[1+i].ToolCall
		input, _ := report.RawInput.(map[string]any)
		if claudeOf(report.Meta)["parentToolUseId"] != "subagent-launch:call_9:"+want || input["message"] != strings.ToUpper(want)+" is fine." {
			t.Fatalf("child %s's report = %+v", want, report)
		}
	}
}

func TestAFailedBatchFailsItsUnreportedChildren(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(batchLaunch())
	rewrite(batchUpdate(map[string]any{"results": []any{childResult("a", "A is fine.")}, "progress": []any{
		childProgress("a", "Read A."), childProgress("b", "Read B."),
	}}, acpsdk.ToolCallStatusInProgress))
	out := rewrite(acpsdk.UpdateToolCall("call_9", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusFailed)))
	if len(out) != 2 {
		t.Fatalf("got %d updates; want the batch update and child b failed", len(out))
	}
	if failed := out[1].ToolCallUpdate; failed.ToolCallId != "subagent-launch:call_9:b" || *failed.Status != acpsdk.ToolCallStatusFailed {
		t.Fatalf("child b = %+v; want it failed with its batch", failed)
	}
	// A child first seen after its batch failed fails with it.
	out = rewrite(batchUpdate(map[string]any{"progress": []any{childProgress("c", "Read C.")}}, acpsdk.ToolCallStatusFailed))
	if len(out) != 2 || out[1].ToolCall == nil || out[1].ToolCall.Status != acpsdk.ToolCallStatusFailed {
		t.Fatalf("got %+v; want child c's launch, failed", out)
	}
}

func TestTheOldestLaunchIsForgottenPastTheCap(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := func(id string) {
		rewrite(acpsdk.StartToolCall(acpsdk.ToolCallId(id), "task", acpsdk.WithStartRawInput(map[string]any{"task": "Work."})))
	}
	for i := 0; i <= maxLaunches; i++ {
		launch("call_" + strconv.Itoa(i))
	}
	results := func(id string) acpsdk.SessionUpdate {
		return acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateRawOutput(map[string]any{"details": map[string]any{"results": []any{
				map[string]any{"id": "c", "exitCode": 0.0, "output": "Done."},
			}}}))
	}
	if got := rewrite(results("call_0")); len(got) != 1 {
		t.Fatalf("the oldest launch past the cap is forgotten, but its result still reported: %d updates", len(got))
	}
	if got := rewrite(results("call_" + strconv.Itoa(maxLaunches))); len(got) != 2 {
		t.Fatalf("the newest launch is still followed, got %d updates", len(got))
	}
}

// OMP's todo tool takes a task string too; OMP gives it the think kind, and
// the task tool the other kind.
func TestATodoCallIsNotALaunch(t *testing.T) {
	rewrite := newSubagentRewriter()
	todo := acpsdk.StartToolCall("call_t", "todo", acpsdk.WithStartKind(acpsdk.ToolKindThink),
		acpsdk.WithStartRawInput(map[string]any{"op": "start", "task": "Write the tests."}))
	if got := rewrite(todo)[0].ToolCall; got.Meta != nil {
		t.Fatalf("todo meta = %v; a todo call is not a launch", got.Meta)
	}
	update := acpsdk.UpdateToolCall("call_t", acpsdk.WithUpdateRawOutput(map[string]any{"details": progressWith(map[string]any{"tool": "bash"})}))
	if got := rewrite(update); len(got) != 1 {
		t.Fatalf("a todo call's updates must pass through, got %d", len(got))
	}
	task := acpsdk.StartToolCall("call_k", "task", acpsdk.WithStartKind(acpsdk.ToolKindOther),
		acpsdk.WithStartRawInput(map[string]any{"agent": "explore", "task": "List the files."}))
	if got := rewrite(task)[0].ToolCall; claudeOf(got.Meta)["toolName"] != "Task" {
		t.Fatalf("task meta = %v; want a Task launch", got.Meta)
	}
}

// session/load replays each call, its start then its result, and a refresh
// replays it again on the same conversation: each replay files the same rows.
func TestEachReplayFilesTheSameRows(t *testing.T) {
	rewrite := newSubagentRewriter()
	replay := func() []acpsdk.SessionUpdate {
		var out []acpsdk.SessionUpdate
		out = append(out, rewrite(taskLaunch())...)
		details := progressWith(map[string]any{"tool": "bash", "args": "ls", "endMs": 100.0})
		details["results"] = []any{map[string]any{"id": "lister", "exitCode": 0.0, "output": "Only README.md."}}
		return append(out, rewrite(taskProgress(details, acpsdk.ToolCallStatusCompleted))...)
	}
	first := replay()
	if len(first) != 4 {
		t.Fatalf("first replay: %d updates; want the launch, its result, one step and one report", len(first))
	}
	second := replay()
	if len(second) != len(first) {
		t.Fatalf("second replay: %d updates; want the same %d as the first", len(second), len(first))
	}
	for i := range first {
		if first[i].ToolCall != nil && (second[i].ToolCall == nil || second[i].ToolCall.ToolCallId != first[i].ToolCall.ToolCallId) {
			t.Fatalf("update %d: %+v; want %+v again", i, second[i], first[i])
		}
	}
}
