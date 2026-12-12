package kimiacp

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// The journal lines below are what Kimi Code 2.8.1 wrote for one foreground
// subagent in a capture against a local fake model, trimmed to the fields AO
// reads.

const (
	wirePrompt  = `{"type":"turn.prompt","agentId":"main","input":[{"type":"text","text":"Delegate."}],"turnId":%s}`
	wireLaunch  = `{"type":"context.append_loop_event","agentId":"main","event":{"type":"tool.call","turnId":"%s","step":1,"toolCallId":"call_2","name":"Agent","args":{"prompt":"List the files.","description":"List the files"}}}`
	wireSpawned = `{"type":"subagent.spawned","subagentId":"agent-0","subagentName":"coder","parentToolCallId":"call_2","parentAgentId":"main","description":"List the files","runInBackground":false}`
	wireDone    = `{"type":"subagent.completed","subagentId":"agent-0","resultSummary":"Only README.md."}`

	childPrompt = `{"type":"turn.prompt","agentId":"agent-0","input":[{"type":"text","text":"List the files."}],"turnId":0}`
	childCall   = `{"type":"context.append_loop_event","agentId":"agent-0","event":{"type":"tool.call","turnId":"0","step":1,"toolCallId":"call_4","name":"Bash","args":{"command":"ls","description":"List files"}}}`
	childResult = `{"type":"context.append_loop_event","agentId":"agent-0","event":{"type":"tool.result","toolCallId":"call_4","result":{"output":"README.md\n","isError":false}}}`
	childText   = `{"type":"context.append_loop_event","agentId":"agent-0","event":{"type":"content.part","turnId":"0","step":2,"stepUuid":"s2","part":{"type":"text","text":"The folder holds README.md."}}}`
	childEnd    = `{"type":"turn.ended","agentId":"agent-0","turnId":0,"reason":"completed"}`
)

type journal struct {
	t       *testing.T
	home    string
	session string
}

func newJournal(t *testing.T) *journal {
	j := &journal{t: t, home: t.TempDir(), session: "session_1"}
	for _, agent := range []string{"main", "agent-0"} {
		if err := os.MkdirAll(j.dir(agent), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return j
}

func (j *journal) dir(agent string) string {
	return filepath.Join(j.home, "sessions", "wd_work_abc", j.session, "agents", agent)
}

func (j *journal) write(agent string, lines ...string) {
	j.t.Helper()
	file, err := os.OpenFile(filepath.Join(j.dir(agent), "wire.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		j.t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	for _, line := range lines {
		if _, err := file.WriteString(line + "\n"); err != nil {
			j.t.Fatal(err)
		}
	}
}

func (j *journal) reader() acpdriver.SubagentJournalReader {
	return &wireReader{home: j.home, session: j.session}
}

func parentOf(t *testing.T, meta map[string]any) string {
	t.Helper()
	claude, _ := meta["claudeCode"].(map[string]any)
	parent, _ := claude["parentToolUseId"].(string)
	return parent
}

func TestChildWorkFilesUnderItsLaunch(t *testing.T) {
	j := newJournal(t)
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned)
	j.write("agent-0", childPrompt, childCall)
	reader := j.reader()

	first := reader.Read(context.Background())
	if len(first) != 1 || first[0].ToolCall == nil {
		t.Fatalf("first read = %+v; want the child's running tool call", first)
	}
	call := first[0].ToolCall
	if call.ToolCallId != "subagent-tool:agent-0:call_4" || call.Title != "List files" ||
		call.Kind != acpsdk.ToolKindExecute || parentOf(t, call.Meta) != "0:call_2" {
		t.Fatalf("child call = %+v", call)
	}

	// The rest of the child's run, then its end; the end comes after its steps.
	j.write("agent-0", childResult, childText, childEnd)
	j.write("main", wireDone)
	second := reader.Read(context.Background())
	if len(second) != 3 {
		t.Fatalf("second read = %d updates, want result, message, hand-back", len(second))
	}
	if result := second[0].ToolCallUpdate; result == nil || result.ToolCallId != call.ToolCallId || parentOf(t, result.Meta) != "0:call_2" ||
		*result.Status != acpsdk.ToolCallStatusCompleted || result.RawOutput != "README.md\n" {
		t.Fatalf("result = %+v", second[0])
	}
	// The result, read later than its call, restates it: one filed on a later
	// turn has no call to update.
	result := second[0].ToolCallUpdate
	resultMeta, _ := result.Meta["claudeCode"].(map[string]any)
	if result.Title == nil || *result.Title != "List files" || result.Kind == nil || *result.Kind != acpsdk.ToolKindExecute ||
		resultMeta["toolName"] != "Bash" || !reflect.DeepEqual(result.RawInput, call.RawInput) {
		t.Fatalf("result = %+v; want its call's title, kind, tool and input", result)
	}
	message := second[1].AgentMessageChunk
	if message == nil || *message.MessageId != "subagent-message:agent-0:s2" || parentOf(t, message.Meta) != "0:call_2" ||
		message.Content.Text.Text != "The folder holds README.md." {
		t.Fatalf("message = %+v", second[1])
	}
	report := second[2].ToolCall
	claude, _ := report.Meta["claudeCode"].(map[string]any)
	input, _ := report.RawInput.(map[string]any)
	if report.Status != acpsdk.ToolCallStatusCompleted || claude["toolName"] != "SubagentHandback" ||
		parentOf(t, report.Meta) != "0:call_2" || input["message"] != "Only README.md." {
		t.Fatalf("hand-back = %+v", report)
	}
	if again := reader.Read(context.Background()); len(again) != 0 {
		t.Fatalf("nothing new must read as nothing, got %+v", again)
	}
}

func TestOnlyTheRunningTurnIsRead(t *testing.T) {
	j := newJournal(t)
	// An earlier turn's child, already done, then the running turn's prompt.
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned, wireDone,
		strings.ReplaceAll(wirePrompt, "%s", "1"))
	j.write("agent-0", childPrompt, childCall, childResult, childText, childEnd)
	if got := j.reader().Read(context.Background()); len(got) != 0 {
		t.Fatalf("an earlier turn's child must not file on this one, got %d updates", len(got))
	}
}

func TestBackgroundAndUnknownChildrenAreNotFollowed(t *testing.T) {
	j := newJournal(t)
	background := strings.Replace(wireSpawned, `"runInBackground":false`, `"runInBackground":true`, 1)
	unlaunched := strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_9"`, 1)
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), background, unlaunched)
	j.write("agent-0", childPrompt, childCall)
	if got := j.reader().Read(context.Background()); len(got) != 0 {
		t.Fatalf("got %d updates; a background child, or one with no Agent launch, is not followed", len(got))
	}
}

func TestChildFailureReportsWhy(t *testing.T) {
	j := newJournal(t)
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "3"), strings.ReplaceAll(wireLaunch, "%s", "3"), wireSpawned,
		`{"type":"subagent.failed","subagentId":"agent-0","error":"Provider rate limit."}`)
	got := j.reader().Read(context.Background())
	if len(got) != 1 || got[0].ToolCall == nil {
		t.Fatalf("got %+v; want one hand-back", got)
	}
	input, _ := got[0].ToolCall.RawInput.(map[string]any)
	if got[0].ToolCall.Status != acpsdk.ToolCallStatusFailed || input["message"] != "Provider rate limit." || parentOf(t, got[0].ToolCall.Meta) != "3:call_2" {
		t.Fatalf("hand-back = %+v", got[0].ToolCall)
	}
}

func TestAgentIsALaunch(t *testing.T) {
	for _, call := range []struct {
		title string
		input any
		want  bool
	}{
		{"Agent", nil, true},
		{"Launching coder agent: List the files", map[string]any{"prompt": "p", "description": "List the files"}, true},
		{"Launching rockets", nil, false},
		{"Bash", map[string]any{"command": "ls"}, false},
		{"AgentSwarm", nil, false},
	} {
		name, ok := subagentLaunch(call.title, call.input)
		if ok != call.want || (ok && name != "Agent") {
			t.Errorf("%q = %q %v, want %v", call.title, name, ok, call.want)
		}
	}
}

func TestReaderUsesTheHomeKimiRunsWith(t *testing.T) {
	dataDir := t.TempDir()
	home := kimiHome(stubAugmenter{}, acpdriver.LaunchConfig{DataDir: dataDir, Env: map[string]string{}})
	if home != filepath.Join(dataDir, "kimi") {
		t.Fatalf("home = %q, want AO's own Kimi home", home)
	}
}

type stubAugmenter struct{}

func (stubAugmenter) AugmentRuntimeEnv(env map[string]string, dataDir string) {
	env["KIMI_CODE_HOME"] = filepath.Join(dataDir, "kimi")
}

func TestResumedChildFirstSeenLateReadsItsFirstRun(t *testing.T) {
	j := newJournal(t)
	resumeLaunch := strings.ReplaceAll(strings.Replace(wireLaunch, `"call_2"`, `"call_3"`, 1), "%s", "0")
	resumed := strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_3"`, 1)
	// The same child runs twice in this turn before the reader first looks.
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned, wireDone, resumeLaunch, resumed)
	secondRun := strings.Replace(childCall, `"call_4"`, `"call_6"`, 1)
	j.write("agent-0", childPrompt, childCall, childResult, childEnd, childPrompt, secondRun)
	got := summarize(t, j.reader().Read(context.Background()))
	// Each run files under its own launch: the first stops at the second's prompt.
	want := []string{
		"call subagent-tool:agent-0:call_4 under 0:call_2",
		"update subagent-tool:agent-0:call_4 under 0:call_2",
		"call subagent-handback:agent-0:1 under 0:call_2",
		"call subagent-tool:agent-0:call_6 under 0:call_3",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("updates = %q; want %q", got, want)
	}
}

// summarize names each update by its kind, id and launch.
func summarize(t *testing.T, updates []acpsdk.SessionUpdate) []string {
	t.Helper()
	var out []string
	for _, update := range updates {
		switch {
		case update.ToolCall != nil:
			out = append(out, "call "+string(update.ToolCall.ToolCallId)+" under "+parentOf(t, update.ToolCall.Meta))
		case update.ToolCallUpdate != nil:
			out = append(out, "update "+string(update.ToolCallUpdate.ToolCallId)+" under "+parentOf(t, update.ToolCallUpdate.Meta))
		case update.AgentMessageChunk != nil:
			out = append(out, "message "+*update.AgentMessageChunk.MessageId+" under "+parentOf(t, update.AgentMessageChunk.Meta))
		}
	}
	return out
}

func TestALineTooLongToReadDoesNotHideTheLastPrompt(t *testing.T) {
	j := newJournal(t)
	huge := `{"type":"context.append_loop_event","agentId":"main","event":{"type":"content.part","part":{"type":"text","text":"` +
		strings.Repeat("x", maxWireLine+1) + `"}}}`
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned, wireDone,
		huge, strings.ReplaceAll(wirePrompt, "%s", "1"))
	j.write("agent-0", childPrompt, childCall, childResult, childText, childEnd)
	if got := j.reader().Read(context.Background()); len(got) != 0 {
		t.Fatalf("got %d updates; an earlier turn's child must not replay past an oversized line", len(got))
	}
}

func TestReadStopsWhenItsContextEnds(t *testing.T) {
	j := newJournal(t)
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned)
	j.write("agent-0", childPrompt, childCall)
	reader := j.reader()
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	if got := reader.Read(ended); len(got) != 0 {
		t.Fatalf("an ended read = %+v; want nothing read", got)
	}
	// Nothing was taken: the next read finds it all.
	if got := reader.Read(context.Background()); len(got) != 1 || got[0].ToolCall == nil {
		t.Fatalf("next read = %+v; want the child's tool call", got)
	}
}

func TestABackgroundResumeIsNotFiledUnderTheEarlierLaunch(t *testing.T) {
	j := newJournal(t)
	launch := func(call string) string {
		return strings.Replace(strings.ReplaceAll(wireLaunch, "%s", "0"), `"call_2"`, `"`+call+`"`, 1)
	}
	spawned := func(call string, background bool) string {
		line := strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"`+call+`"`, 1)
		if background {
			line = strings.Replace(line, `"runInBackground":false`, `"runInBackground":true`, 1)
		}
		return line
	}
	call := func(id string) string { return strings.Replace(childCall, `"call_4"`, `"`+id+`"`, 1) }
	// A foreground run under call_2 ends.
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), launch("call_2"), spawned("call_2", false))
	j.write("agent-0", childPrompt, call("c1"))
	j.write("main", wireDone)
	reader := j.reader()
	reader.Read(context.Background())
	// The same child resumes in the background under call_3.
	j.write("main", launch("call_3"), spawned("call_3", true))
	j.write("agent-0", childPrompt, call("c2"))
	j.write("main", wireDone)
	if got := reader.Read(context.Background()); len(got) != 0 {
		t.Fatalf("background run = %+v; want none of it filed", got)
	}
	// A foreground resume under call_4 starts after the background run's lines.
	j.write("main", launch("call_4"), spawned("call_4", false))
	j.write("agent-0", childPrompt, call("c3"))
	got := reader.Read(context.Background())
	if len(got) != 1 || got[0].ToolCall == nil || got[0].ToolCall.ToolCallId != "subagent-tool:agent-0:c3" || parentOf(t, got[0].ToolCall.Meta) != "0:call_4" {
		t.Fatalf("foreground resume = %+v; want only its own step, under call_4", got)
	}
}

func TestABackgroundResumeReadInTheSamePollIsNotFiledUnderTheEarlierLaunch(t *testing.T) {
	j := newJournal(t)
	launch := func(call string) string {
		return strings.Replace(strings.ReplaceAll(wireLaunch, "%s", "0"), `"call_2"`, `"`+call+`"`, 1)
	}
	background := strings.Replace(strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_3"`, 1),
		`"runInBackground":false`, `"runInBackground":true`, 1)
	call := func(id string) string { return strings.Replace(childCall, `"call_4"`, `"`+id+`"`, 1) }
	// The foreground run under call_2 ends and the same child resumes in the
	// background under call_3, all before the reader first looks.
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), launch("call_2"), wireSpawned, wireDone, launch("call_3"), background)
	j.write("agent-0", childPrompt, call("c1"), childPrompt, call("c2"))
	reader := j.reader()
	got := summarize(t, reader.Read(context.Background()))
	want := []string{"call subagent-tool:agent-0:c1 under 0:call_2", "call subagent-handback:agent-0:1 under 0:call_2"}
	if !slices.Equal(got, want) {
		t.Fatalf("updates = %q; want only the foreground run, %q", got, want)
	}
	// The background run ends; a foreground resume under call_4 files only its own step.
	j.write("main", wireDone, launch("call_4"), strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_4"`, 1))
	j.write("agent-0", childPrompt, call("c3"))
	got = summarize(t, reader.Read(context.Background()))
	if want := []string{"call subagent-tool:agent-0:c3 under 0:call_4"}; !slices.Equal(got, want) {
		t.Fatalf("updates = %q; want %q", got, want)
	}
}

// endsAfter is a context that ends after its Err has been checked n times.
type endsAfter struct {
	context.Context
	n int
}

func (c *endsAfter) Err() error {
	if c.n <= 0 {
		return context.Canceled
	}
	c.n--
	return nil
}

func TestAJournalScanStopsInsideALongLine(t *testing.T) {
	j := newJournal(t)
	long := `{"type":"context.append_loop_event","agentId":"agent-0","event":{"type":"content.part","part":{"type":"text","text":"` +
		strings.Repeat("x", 16*scanJournalHead) + `"}}}`
	j.write("agent-0", long)
	// One check before the line and one inside it: the scan stops there.
	if _, ok := scanJournal(&endsAfter{Context: context.Background(), n: 2}, filepath.Join(j.dir("agent-0"), "wire.jsonl")); ok {
		t.Fatal("the scan finished; want it stopped inside the long line once its context ended")
	}
}

func TestAReadCutShortFilesTheRestNextTime(t *testing.T) {
	write := func(j *journal) {
		j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned, wireDone)
		j.write("agent-0", childPrompt, childCall, childResult, childText, childEnd)
	}
	whole := newJournal(t)
	write(whole)
	want := summarize(t, whole.reader().Read(context.Background()))
	if len(want) != 4 {
		t.Fatalf("an uncut read = %q; want call, result, message, hand-back", want)
	}
	// Wherever the first read's context ends, the next read files the rest, once.
	for checks := range 40 {
		j := newJournal(t)
		write(j)
		reader := j.reader()
		got := summarize(t, reader.Read(&endsAfter{Context: context.Background(), n: checks}))
		got = append(got, summarize(t, reader.Read(context.Background()))...)
		if !slices.Equal(got, want) {
			t.Fatalf("cut after %d checks: updates = %q; want %q", checks, got, want)
		}
	}
}

func TestAForegroundResumeStartsAfterABackgroundRunSeenLive(t *testing.T) {
	j := newJournal(t)
	background := strings.Replace(wireSpawned, `"runInBackground":false`, `"runInBackground":true`, 1)
	call := func(id string) string { return strings.Replace(childCall, `"call_4"`, `"`+id+`"`, 1) }
	// The child's first run in this turn is a background one, read as it runs.
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), background)
	j.write("agent-0", childPrompt, call("c1"))
	reader := j.reader()
	if got := reader.Read(context.Background()); len(got) != 0 {
		t.Fatalf("background run = %q; want none of it filed", summarize(t, got))
	}
	// It ends, then resumes in the foreground under call_3.
	resume := strings.Replace(strings.ReplaceAll(wireLaunch, "%s", "0"), `"call_2"`, `"call_3"`, 1)
	j.write("main", wireDone, resume, strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_3"`, 1))
	j.write("agent-0", childPrompt, call("c2"))
	got := summarize(t, reader.Read(context.Background()))
	if want := []string{"call subagent-tool:agent-0:c2 under 0:call_3"}; !slices.Equal(got, want) {
		t.Fatalf("foreground resume = %q; want only its own step, %q", got, want)
	}
}

func TestARunLongerThanOneReadEndsWhollyUnderItsLaunch(t *testing.T) {
	defer func(batch int64) { wireBatch = batch }(wireBatch)
	// Every line here is shorter than a batch; each run is several batches long.
	wireBatch = 300
	j := newJournal(t)
	resumeLaunch := strings.ReplaceAll(strings.Replace(wireLaunch, `"call_2"`, `"call_3"`, 1), "%s", "0")
	resumed := strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_3"`, 1)
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned, wireDone, resumeLaunch, resumed)
	secondRun := strings.Replace(childCall, `"call_4"`, `"call_6"`, 1)
	j.write("agent-0", childPrompt, childCall, childResult, childText, childEnd, childPrompt, secondRun)
	reader := j.reader()
	var got []string
	for range 20 {
		got = append(got, summarize(t, reader.Read(context.Background()))...)
	}
	want := []string{
		"call subagent-tool:agent-0:call_4 under 0:call_2",
		"update subagent-tool:agent-0:call_4 under 0:call_2",
		"message subagent-message:agent-0:s2 under 0:call_2",
		"call subagent-handback:agent-0:1 under 0:call_2",
		"call subagent-tool:agent-0:call_6 under 0:call_3",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("updates = %q; want %q", got, want)
	}
}

func TestAChildJournalUnreadableAtItsEndFilesTheRestOnce(t *testing.T) {
	defer func(batch int64, open func(string) (*os.File, error)) { wireBatch, openWire = batch, open }(wireBatch, openWire)
	// Each line is shorter than a batch, so the run's end reads several.
	wireBatch = 300
	want := []string{
		"call subagent-tool:agent-0:call_4 under 0:call_2",
		"update subagent-tool:agent-0:call_4 under 0:call_2",
		"message subagent-message:agent-0:s2 under 0:call_2",
		"call subagent-handback:agent-0:1 under 0:call_2",
	}
	// Wherever the child's journal stops opening as its end is read, the run
	// ends only once it opens again, and every step and the hand-back arrive
	// once. The last case reads the whole run before the journal would fail.
	for opens := 0; ; opens++ {
		j := newJournal(t)
		child := filepath.Join(j.dir("agent-0"), "wire.jsonl")
		broken, opened := false, 0
		openWire = func(name string) (*os.File, error) {
			if name == child && broken {
				if opened++; opened > opens {
					return nil, os.ErrPermission
				}
			}
			return os.Open(name)
		}
		j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned)
		j.write("agent-0", childPrompt)
		reader := j.reader()
		var got []string
		for range 5 {
			got = append(got, summarize(t, reader.Read(context.Background()))...)
		}
		j.write("agent-0", childCall, childResult, childText, childEnd)
		j.write("main", wireDone)
		broken = true
		got = append(got, summarize(t, reader.Read(context.Background()))...)
		whole := opened <= opens
		if whole && opens == 0 {
			t.Fatal("the run's end never opened the child's journal")
		}
		if !whole && slices.Contains(got, want[len(want)-1]) {
			t.Fatalf("after %d opens: updates = %q; want the end held while the journal does not open", opens, got)
		}
		broken = false
		for range 5 {
			got = append(got, summarize(t, reader.Read(context.Background()))...)
		}
		if !slices.Equal(got, want) {
			t.Fatalf("after %d opens: updates = %q; want %q", opens, got, want)
		}
		if whole {
			return
		}
	}
}

func TestAChildJournalScanThatCannotReadIsRetried(t *testing.T) {
	defer func(open func(string) (*os.File, error)) { openWire = open }(openWire)
	for _, fail := range []struct {
		name string
		open func(dir string) (*os.File, error)
	}{
		{"open", func(string) (*os.File, error) { return nil, os.ErrPermission }},
		// A directory opens, then fails to read.
		{"read", os.Open},
	} {
		j := newJournal(t)
		// The child ran in an earlier turn, then resumes in this one under call_3.
		resumeLaunch := strings.ReplaceAll(strings.Replace(wireLaunch, `"call_2"`, `"call_3"`, 1), "%s", "1")
		resumed := strings.Replace(wireSpawned, `"parentToolCallId":"call_2"`, `"parentToolCallId":"call_3"`, 1)
		j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned, wireDone,
			strings.ReplaceAll(wirePrompt, "%s", "1"), resumeLaunch, resumed)
		j.write("agent-0", childPrompt, childCall, childResult, childEnd, childPrompt, strings.Replace(childCall, `"call_4"`, `"call_6"`, 1))
		child := filepath.Join(j.dir("agent-0"), "wire.jsonl")
		broken := true
		openWire = func(name string) (*os.File, error) {
			if name == child && broken {
				return fail.open(j.dir("agent-0"))
			}
			return os.Open(name)
		}
		reader := j.reader()
		got := summarize(t, reader.Read(context.Background()))
		broken = false
		got = append(got, summarize(t, reader.Read(context.Background()))...)
		if want := []string{"call subagent-tool:agent-0:call_6 under 1:call_3"}; !slices.Equal(got, want) {
			t.Fatalf("%s fails: updates = %q; want only this turn's run, %q", fail.name, got, want)
		}
	}
}

func TestARunEndReadStopsWhenItsContextEnds(t *testing.T) {
	defer func(batch int64, open func(string) (*os.File, error)) { wireBatch, openWire = batch, open }(wireBatch, openWire)
	j := newJournal(t)
	j.write("main", strings.ReplaceAll(wirePrompt, "%s", "0"), strings.ReplaceAll(wireLaunch, "%s", "0"), wireSpawned)
	j.write("agent-0", childPrompt)
	reader := j.reader()
	reader.Read(context.Background())
	// Each step is shorter than a batch; the run's end reads many.
	wireBatch = 300
	call := func(id string) string { return strings.Replace(childCall, `"call_4"`, `"`+id+`"`, 1) }
	var want []string
	for i := range 20 {
		j.write("agent-0", call("c"+strconv.Itoa(i)))
		want = append(want, "call subagent-tool:agent-0:c"+strconv.Itoa(i)+" under 0:call_2")
	}
	j.write("agent-0", childEnd)
	j.write("main", wireDone)
	want = append(want, "call subagent-handback:agent-0:1 under 0:call_2")
	// The deadline passes as the run's end opens the child's second batch.
	ctx, cancel := context.WithCancel(context.Background())
	child, opened := filepath.Join(j.dir("agent-0"), "wire.jsonl"), 0
	openWire = func(name string) (*os.File, error) {
		if name == child {
			if opened++; opened == 2 {
				cancel()
			}
		}
		return os.Open(name)
	}
	got := summarize(t, reader.Read(ctx))
	if len(got) == 0 || len(got) >= len(want) {
		t.Fatalf("read past its deadline = %q; want the first batch only, held short of the hand-back", got)
	}
	openWire = os.Open
	got = append(got, summarize(t, reader.Read(context.Background()))...)
	if !slices.Equal(got, want) {
		t.Fatalf("updates = %q; want %q", got, want)
	}
}
