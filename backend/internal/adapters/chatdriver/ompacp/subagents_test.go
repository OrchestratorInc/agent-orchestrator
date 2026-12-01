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
	out := rewrite(batchUpdate(map[string]any{"results": []any{}, "progress": []any{
		childProgress("a", "Read A.", ls), childProgress("b", "Read B."), childProgress("c", "Read C.\nThen stop."),
	}}, acpsdk.ToolCallStatusInProgress))
	if len(out) != 5 {
		t.Fatalf("got %d updates; want the batch update, three launches and one step", len(out))
	}
	if output := out[0].ToolCallUpdate.RawOutput; output != "Running 3 agents." {
		t.Fatalf("batch output = %v; want only its content, the children are in their own rows", output)
	}
	launchA, step, launchC := out[1].ToolCall, out[2].ToolCall, out[4].ToolCall
	inputA, _ := launchA.RawInput.(map[string]any)
	if launchA.ToolCallId != "subagent:call_9:a" || claudeOf(launchA.Meta)["toolName"] != "Task" ||
		claudeOf(launchA.Meta)["parentToolUseId"] != nil || launchA.Status != acpsdk.ToolCallStatusInProgress ||
		inputA["description"] != "Read A." || inputA["subagent_type"] != "explore" || inputA["prompt"] != "Read A." {
		t.Fatalf("child launch = %+v", launchA)
	}
	if claudeOf(step.Meta)["parentToolUseId"] != "subagent:call_9:a" || step.Title != "bash: ls" {
		t.Fatalf("step = %+v; want it under its own child", step)
	}
	if launchC.Title != "Read C." {
		t.Fatalf("child title = %q; want the task's first line", launchC.Title)
	}

	out = rewrite(batchUpdate(map[string]any{"results": []any{childResult("a", "A is fine.")}, "progress": []any{
		childProgress("a", "Read A.", ls), childProgress("b", "Read B."), childProgress("c", "Read C.\nThen stop."),
	}}, acpsdk.ToolCallStatusInProgress))
	if len(out) != 3 {
		t.Fatalf("got %d updates; want the batch update, child a's end and its report", len(out))
	}
	if ended := out[1].ToolCallUpdate; ended.ToolCallId != "subagent:call_9:a" || *ended.Status != acpsdk.ToolCallStatusCompleted {
		t.Fatalf("child a's launch update = %+v; want it completed", out[1])
	}
	report := out[2].ToolCall
	input, _ := report.RawInput.(map[string]any)
	if claudeOf(report.Meta)["parentToolUseId"] != "subagent:call_9:a" || input["message"] != "A is fine." {
		t.Fatalf("report = %+v; want child a's, under its own launch", report)
	}

	out = rewrite(batchUpdate(map[string]any{"results": []any{
		childResult("a", "A is fine."), childResult("b", "B is fine."), childResult("c", "C is fine."),
	}}, acpsdk.ToolCallStatusCompleted))
	if len(out) != 5 {
		t.Fatalf("got %d updates; want the batch update and b's and c's end and report", len(out))
	}
	for i, want := range []string{"b", "c"} {
		ended, report := out[1+2*i].ToolCallUpdate, out[2+2*i].ToolCall
		input, _ := report.RawInput.(map[string]any)
		if ended.ToolCallId != acpsdk.ToolCallId("subagent:call_9:"+want) ||
			claudeOf(report.Meta)["parentToolUseId"] != "subagent:call_9:"+want ||
			input["message"] != strings.ToUpper(want)+" is fine." {
			t.Fatalf("child %s: end %+v, report %+v", want, ended, report)
		}
	}
}

// A background batch returns before its children end: each child still at
// work completes as a background launch, which waits for its report.
func TestABackgroundBatchChildWaitsForItsReport(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(batchLaunch())
	rewrite(batchUpdate(map[string]any{"results": []any{childResult("a", "A is fine.")}, "progress": []any{
		childProgress("a", "Read A."), childProgress("b", "Read B."),
	}}, acpsdk.ToolCallStatusInProgress))
	out := rewrite(batchUpdate(map[string]any{"results": []any{}, "async": map[string]any{"state": "running", "jobId": "j1", "type": "task"}},
		acpsdk.ToolCallStatusCompleted))
	if len(out) != 2 {
		t.Fatalf("got %d updates; want the batch update and child b settled", len(out))
	}
	if meta := out[0].ToolCallUpdate.Meta; meta != nil {
		t.Fatalf("batch call meta = %v; the batch call is not a launch", meta)
	}
	settled := out[1].ToolCallUpdate
	if settled.ToolCallId != "subagent:call_9:b" || *settled.Status != acpsdk.ToolCallStatusCompleted || claudeOf(settled.Meta)["background"] != true {
		t.Fatalf("child b = %+v; want a completed background launch", settled)
	}
	// A child first seen after its batch returned starts settled the same way.
	out = rewrite(batchUpdate(map[string]any{"results": []any{childResult("b", "B is fine.")}, "progress": []any{
		childProgress("c", "Read C."),
	}}, acpsdk.ToolCallStatusCompleted))
	if len(out) != 3 {
		t.Fatalf("got %d updates; want the batch update, child c's launch and b's report", len(out))
	}
	launch := out[1].ToolCall
	if launch.ToolCallId != "subagent:call_9:c" || launch.Status != acpsdk.ToolCallStatusCompleted || claudeOf(launch.Meta)["background"] != true {
		t.Fatalf("child c = %+v; want a completed background launch", launch)
	}
	if report := out[2].ToolCall; claudeOf(report.Meta)["parentToolUseId"] != "subagent:call_9:b" {
		t.Fatalf("report = %+v; want child b's", report)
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
	if failed := out[1].ToolCallUpdate; failed.ToolCallId != "subagent:call_9:b" || *failed.Status != acpsdk.ToolCallStatusFailed {
		t.Fatalf("child b = %+v; want it failed with its batch", failed)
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
