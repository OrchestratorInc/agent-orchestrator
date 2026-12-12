package kimiacp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kimi"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Kimi subagents, filed the way the chat reads Claude's.
//
// `kimi acp` (as of 2.8.1) forwards only the main agent's events: a subagent
// shows over ACP as its Agent tool call, retitled "Launching <type> agent:
// <description>" with rawInput {prompt, description, subagent_type?,
// run_in_background?}, and a text result. Kimi writes the rest to its session
// store, $KIMI_CODE_HOME/sessions/<workdir>/<session>/agents/:
//
//   - main/wire.jsonl has the launch (a context.append_loop_event whose event
//     is a tool.call {turnId, toolCallId, name: "Agent"}), then
//     subagent.spawned {subagentId, parentToolCallId, parentAgentId,
//     runInBackground}, and subagent.completed {resultSummary},
//     subagent.failed {error} or subagent.cancelled;
//   - <subagentId>/wire.jsonl has the child's own loop events: tool.call
//     {toolCallId, name, args}, tool.result {toolCallId, result: {output,
//     isError}} and content.part {stepUuid, part: {type: "text", text}}.
//
// ACP names the launch "<turnId>:<toolCallId>". The reader turns each child's
// work into updates tagged with that launch, and its end into a
// SubagentHandback carrying its report.

const (
	agentTool = "Agent"
	// launchTool is the name the renderer lists as a launch.
	launchTool   = "Agent"
	handbackTool = "SubagentHandback"
	// maxWireLine bounds one journal line; a longer one is skipped.
	maxWireLine = 8 << 20
)

// wireBatch bounds one read of a journal; a variable so tests can shorten it.
var wireBatch int64 = 4 * maxWireLine

// openWire opens a journal to read; a variable so tests can make it fail.
var openWire = os.Open

// envAugmenter is the Kimi plugin's hook that points Kimi at AO's own home.
type envAugmenter interface {
	AugmentRuntimeEnv(map[string]string, string)
}

func subagentJournal(plugin any) *acpdriver.SubagentJournal {
	augmenter, _ := plugin.(envAugmenter)
	return &acpdriver.SubagentJournal{
		Launch: subagentLaunch,
		Open: func(cfg acpdriver.LaunchConfig, session string) acpdriver.SubagentJournalReader {
			return &wireReader{home: kimiHome(augmenter, cfg), session: session}
		},
	}
}

// subagentLaunch tells Kimi's Agent call, by the title it starts with or the
// one its first update gives it.
func subagentLaunch(title string, rawInput any) (string, bool) {
	if title == agentTool {
		return launchTool, true
	}
	input, _ := rawInput.(map[string]any)
	_, hasPrompt := input["prompt"].(string)
	if hasPrompt && strings.HasPrefix(title, "Launching ") && strings.Contains(title, " agent") {
		return launchTool, true
	}
	return "", false
}

// kimiHome is the KIMI_CODE_HOME the conversation's `kimi acp` runs with, as
// its launch sets it.
func kimiHome(plugin envAugmenter, cfg acpdriver.LaunchConfig) string {
	if home := cfg.Env["KIMI_CODE_HOME"]; kimi.IsImportedHome(home, cfg.DataDir) {
		return home
	}
	env := map[string]string{}
	for key, value := range cfg.Env {
		env[key] = value
	}
	if plugin != nil {
		plugin.AugmentRuntimeEnv(env, cfg.DataDir)
	}
	if home := env["KIMI_CODE_HOME"]; home != "" {
		return home
	}
	if home, err := os.UserHomeDir(); err == nil {
		return filepath.Join(home, ".kimi-code")
	}
	return ""
}

// wireReader reads a session's agent journals. Read is called from one
// goroutine at a time.
type wireReader struct {
	home, session string
	dir           string
	main          *wireFile
	// launches are the main agent's Agent calls, by tool call id, as ACP names
	// them.
	launches map[string]string
	children map[string]*wireChild
	// priorRuns counts each subagent's spawns before the running turn, so a
	// child first seen now starts at the prompt of its run in this turn.
	priorRuns map[string]int
	// held is the main journal's lines read but not yet filed, from the first
	// a read's ctx ended before; the next read starts with them.
	held [][]byte
}

type wireChild struct {
	// launch is the launch the child's current run files under; empty while a
	// background run, which is not followed, holds it. Its lines are still read
	// past, so a later foreground resume starts after them.
	launch string
	file   *wireFile
	// runs is the prior runs the child's file skips, while its offset is still
	// to be found (file nil): a scan the read's deadline cut short.
	runs int
	// reports counts the child's ends, naming each report.
	reports int
	// open is set once the current run's prompt is read, until its end is.
	open bool
	// ended is set once a run's end is read, until the child is spawned again:
	// its lines wait meanwhile, for the launch that spawn names.
	ended bool
	// held is the child's lines read but not yet filed: the next run's, from
	// its prompt on, which wait for the current run's end, or those a read's
	// ctx ended before.
	held [][]byte
	// calls are its tool calls filed and not yet ended, by tool call id. A
	// result restates its call: one filed on a later turn finds none to update.
	calls map[string]loopEvent
}

// wireFile is one journal read line by line from where the last read ended.
type wireFile struct {
	path    string
	offset  int64
	partial []byte
}

// Read stops when ctx ends: between lines, and inside a scan of a journal's
// history. Lines it read but did not file are held, and a file it did not
// reach is read, next time, so nothing is lost.
func (r *wireReader) Read(ctx context.Context) []acpsdk.SessionUpdate {
	if ctx.Err() != nil || (r.dir == "" && !r.locate()) {
		return nil
	}
	if r.main == nil {
		path := filepath.Join(r.dir, "agents", "main", "wire.jsonl")
		// Only the turn running now: start at its prompt.
		scan, ok := scanJournal(ctx, path)
		if !ok {
			return nil
		}
		r.main = &wireFile{path: path, offset: scan.lastPrompt()}
		r.launches, r.children, r.priorRuns = map[string]string{}, map[string]*wireChild{}, map[string]int{}
		for _, spawn := range scan.spawns {
			if spawn.offset < r.main.offset {
				r.priorRuns[spawn.subagent]++
			}
		}
	}
	var out []acpsdk.SessionUpdate
	lines := r.held
	r.held = nil
	mainLines, _ := r.main.lines()
	lines = append(lines, mainLines...)
	for i, line := range lines {
		updates, ok := r.mainLine(ctx, line)
		out = append(out, updates...)
		if !ok {
			r.held = lines[i:]
			return out
		}
	}
	for id, child := range r.children {
		if ctx.Err() != nil {
			break
		}
		r.childFile(ctx, id, child)
		child.readRun(ctx, func(line []byte) {
			if child.launch != "" {
				out = append(out, child.updates(id, line)...)
			}
		})
	}
	return out
}

// readRun hands file the child's new lines up to its current run's end, and
// holds the rest: a prompt read while the run is open starts the next run,
// whose lines wait for this run's end and the next launch. It reads batch
// after batch until the journal has nothing new, and stops early when ctx
// ends. False when it stopped short of that: its journal could not be read,
// or ctx ended. The lines past those filed are read next time.
func (c *wireChild) readRun(ctx context.Context, file func(line []byte)) bool {
	if c.ended {
		return true
	}
	lines := c.held
	c.held = nil
	for {
		for i, line := range lines {
			prompt := isPrompt(line)
			stopped := ctx.Err() != nil
			if stopped || (prompt && c.open) {
				c.held = lines[i:]
				return !stopped
			}
			c.open = c.open || prompt
			file(line)
		}
		if ctx.Err() != nil {
			return false
		}
		if c.file == nil {
			return true
		}
		read := c.file.offset
		var ok bool
		if lines, ok = c.file.lines(); !ok || c.file.offset == read {
			return ok
		}
	}
}

// isPrompt tells a journal's turn.prompt line, which starts a run.
func isPrompt(line []byte) bool {
	var record struct {
		Type string `json:"type"`
	}
	return bytes.Contains(line, []byte(`"turn.prompt"`)) && json.Unmarshal(line, &record) == nil && record.Type == "turn.prompt"
}

// childFile is the child's journal, found at the prompt of its run once a
// scan finishes within ctx; nil until then.
func (r *wireReader) childFile(ctx context.Context, id string, child *wireChild) *wireFile {
	if child.file == nil {
		path := filepath.Join(r.dir, "agents", id, "wire.jsonl")
		if offset, ok := runPromptOffset(ctx, path, child.runs); ok {
			child.file = &wireFile{path: path, offset: offset}
		}
	}
	return child.file
}

// locate finds the session's folder under any workdir bucket.
func (r *wireReader) locate() bool {
	if r.home == "" || r.session == "" || strings.ContainsAny(r.session, `/\`) {
		return false
	}
	matches, _ := filepath.Glob(filepath.Join(r.home, "sessions", "*", r.session))
	for _, match := range matches {
		if info, err := os.Stat(filepath.Join(match, "agents")); err == nil && info.IsDir() {
			r.dir = match
			return true
		}
	}
	return false
}

type wireRecord struct {
	Type            string          `json:"type"`
	AgentID         string          `json:"agentId"`
	SubagentID      string          `json:"subagentId"`
	ParentToolCall  string          `json:"parentToolCallId"`
	ParentAgentID   string          `json:"parentAgentId"`
	RunInBackground bool            `json:"runInBackground"`
	ResultSummary   string          `json:"resultSummary"`
	Error           string          `json:"error"`
	Event           json.RawMessage `json:"event"`
}

type loopEvent struct {
	Type       string         `json:"type"`
	TurnID     string         `json:"turnId"`
	StepUUID   string         `json:"stepUuid"`
	ToolCallID string         `json:"toolCallId"`
	Name       string         `json:"name"`
	Args       map[string]any `json:"args"`
	Result     struct {
		Output  any  `json:"output"`
		IsError bool `json:"isError"`
	} `json:"result"`
	Part struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"part"`
}

// mainLine follows launches and children in the main agent's journal. False
// when ctx ended before it could: the line is read again next time.
func (r *wireReader) mainLine(ctx context.Context, line []byte) ([]acpsdk.SessionUpdate, bool) {
	if ctx.Err() != nil {
		return nil, false
	}
	var record wireRecord
	if json.Unmarshal(line, &record) != nil {
		return nil, true
	}
	switch record.Type {
	case "context.append_loop_event":
		var event loopEvent
		if json.Unmarshal(record.Event, &event) == nil && event.Type == "tool.call" && event.Name == agentTool && event.ToolCallID != "" {
			r.launches[event.ToolCallID] = event.TurnID + ":" + event.ToolCallID
		}
	case "subagent.spawned":
		if record.SubagentID == "" || strings.ContainsAny(record.SubagentID, `/\.`) {
			return nil, true
		}
		if record.RunInBackground {
			// A background child outlives the turn that launched it; its work is
			// not followed. One already followed gives up its launch, so this
			// run's work and end are not filed under its earlier one; one not yet
			// followed counts the run, so a foreground resume starts after it.
			if child := r.children[record.SubagentID]; child != nil {
				child.launch, child.ended = "", false
			} else {
				r.priorRuns[record.SubagentID]++
			}
			return nil, true
		}
		launch := ""
		if parent := r.children[record.ParentAgentID]; parent != nil {
			// A grandchild files under the launch of the child that started it.
			launch = parent.launch
		} else if record.ParentAgentID == "" || record.ParentAgentID == "main" {
			launch = r.launches[record.ParentToolCall]
		}
		if launch == "" {
			return nil, true
		}
		if child := r.children[record.SubagentID]; child != nil {
			// Resumed: its next run reports under its new launch.
			child.launch, child.ended = launch, false
			return nil, true
		}
		child := &wireChild{launch: launch, runs: r.priorRuns[record.SubagentID], calls: map[string]loopEvent{}}
		r.children[record.SubagentID] = child
		r.childFile(ctx, record.SubagentID, child)
	case "subagent.completed", "subagent.failed", "subagent.cancelled":
		child := r.children[record.SubagentID]
		if child == nil {
			return nil, true
		}
		if r.childFile(ctx, record.SubagentID, child) == nil {
			// Its journal's scan was cut short: end the run once it is found.
			return nil, false
		}
		var updates []acpsdk.SessionUpdate
		// Its last steps come first: the end is written after them. A background
		// run's are read past and filed nowhere.
		if !child.readRun(ctx, func(line []byte) {
			if child.launch != "" {
				updates = append(updates, child.updates(record.SubagentID, line)...)
			}
		}) {
			// Its journal could not be read, or ctx ended first: file the steps
			// read so far, and end the run once the rest are.
			return updates, false
		}
		child.open, child.ended = false, true
		if child.launch == "" {
			return nil, true
		}
		child.reports++
		status, report := acpsdk.ToolCallStatusCompleted, strings.TrimSpace(record.ResultSummary)
		switch record.Type {
		case "subagent.failed":
			status, report = acpsdk.ToolCallStatusFailed, strings.TrimSpace(record.Error)
		case "subagent.cancelled":
			status, report = acpsdk.ToolCallStatusFailed, "The subagent was stopped."
		}
		return append(updates, handback(record.SubagentID, child.launch, child.reports, status, report)), true
	}
	return nil, true
}

// updates turns one line of a child's journal into updates under its launch.
func (c *wireChild) updates(child string, line []byte) []acpsdk.SessionUpdate {
	var record wireRecord
	if json.Unmarshal(line, &record) != nil || record.Type != "context.append_loop_event" {
		return nil
	}
	var event loopEvent
	if json.Unmarshal(record.Event, &event) != nil {
		return nil
	}
	meta := func(toolName string) map[string]any {
		claude := map[string]any{"parentToolUseId": c.launch}
		if toolName != "" {
			claude["toolName"] = toolName
		}
		return map[string]any{"claudeCode": claude}
	}
	id := acpsdk.ToolCallId("subagent-tool:" + child + ":" + event.ToolCallID)
	switch event.Type {
	case "tool.call":
		if event.ToolCallID == "" {
			return nil
		}
		c.calls[event.ToolCallID] = event
		update := acpsdk.StartToolCall(id, toolTitle(event), acpsdk.WithStartKind(toolKind(event.Name)),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress), acpsdk.WithStartRawInput(event.Args))
		update.ToolCall.Meta = meta(event.Name)
		return []acpsdk.SessionUpdate{update}
	case "tool.result":
		if event.ToolCallID == "" {
			return nil
		}
		status := acpsdk.ToolCallStatusCompleted
		if event.Result.IsError {
			status = acpsdk.ToolCallStatusFailed
		}
		options := []acpsdk.ToolCallUpdateOpt{acpsdk.WithUpdateStatus(status), acpsdk.WithUpdateRawOutput(event.Result.Output)}
		if text, ok := event.Result.Output.(string); ok && text != "" {
			options = append(options, acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(text))}))
		}
		call, called := c.calls[event.ToolCallID]
		if called {
			delete(c.calls, event.ToolCallID)
			options = append(options, acpsdk.WithUpdateTitle(toolTitle(call)), acpsdk.WithUpdateKind(toolKind(call.Name)),
				acpsdk.WithUpdateRawInput(call.Args))
		}
		update := acpsdk.UpdateToolCall(id, options...)
		update.ToolCallUpdate.Meta = meta(call.Name)
		return []acpsdk.SessionUpdate{update}
	case "content.part":
		if event.Part.Type != "text" || event.Part.Text == "" {
			return nil
		}
		update := acpsdk.UpdateAgentMessageText(event.Part.Text)
		messageID := "subagent-message:" + child + ":" + event.StepUUID
		update.AgentMessageChunk.MessageId = &messageID
		update.AgentMessageChunk.Meta = meta("")
		return []acpsdk.SessionUpdate{update}
	}
	return nil
}

// toolTitle is a child's tool call as the chat lists it: its description, or
// its tool's name.
func toolTitle(call loopEvent) string {
	if description, _ := call.Args["description"].(string); strings.TrimSpace(description) != "" {
		return description
	}
	return call.Name
}

// handback is a child's report on one run, to the launch that started it.
func handback(child, launch string, run int, status acpsdk.ToolCallStatus, report string) acpsdk.SessionUpdate {
	input := map[string]any{}
	if report != "" {
		input["message"] = report
	}
	id := acpsdk.ToolCallId("subagent-handback:" + child + ":" + strconv.Itoa(run))
	update := acpsdk.StartToolCall(id, handbackTool, acpsdk.WithStartKind(acpsdk.ToolKindOther),
		acpsdk.WithStartStatus(status), acpsdk.WithStartRawInput(input))
	update.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launch, "toolName": handbackTool}}
	return update
}

// toolKind matches the kind kimi acp gives the same tool.
func toolKind(name string) acpsdk.ToolKind {
	switch name {
	case "Read", "Glob", "Grep":
		return acpsdk.ToolKindRead
	case "Write", "Edit":
		return acpsdk.ToolKindEdit
	case "Bash", "Terminal":
		return acpsdk.ToolKindExecute
	case "WebFetch", "WebSearch", "FetchURL":
		return acpsdk.ToolKindFetch
	case "Think":
		return acpsdk.ToolKindThink
	}
	return acpsdk.ToolKindOther
}

// lines returns the complete lines added since the last call. False when the
// journal could not be read; a missing one has nothing new.
func (f *wireFile) lines() ([][]byte, bool) {
	file, err := openWire(f.path)
	if err != nil {
		return nil, errors.Is(err, fs.ErrNotExist)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return nil, false
	}
	if info.Size() < f.offset {
		// Rewritten from scratch: start over.
		f.offset, f.partial = 0, nil
	}
	if _, err := file.Seek(f.offset, io.SeekStart); err != nil {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(file, wireBatch))
	if err != nil {
		return nil, false
	}
	if len(data) == 0 {
		return nil, true
	}
	f.offset += int64(len(data))
	data = append(f.partial, data...)
	end := bytes.LastIndexByte(data, '\n')
	if end < 0 {
		if len(data) > maxWireLine {
			data = nil
		}
		f.partial = data
		return nil, true
	}
	f.partial = append([]byte(nil), data[end+1:]...)
	var out [][]byte
	for _, line := range bytes.Split(data[:end], []byte{'\n'}) {
		if len(line) > 0 && len(line) <= maxWireLine {
			out = append(out, line)
		}
	}
	return out, true
}

// journalScan is where a journal's turn.prompt lines start, and its
// subagent.spawned records, in order.
type journalScan struct {
	prompts []int64
	spawns  []journalSpawn
	// end is where the journal's last complete line ended when scanned.
	end int64
}

type journalSpawn struct {
	offset   int64
	subagent string
}

// lastPrompt is where the journal's last turn.prompt line starts: the running
// turn's work begins there. 0 when it has none.
func (s journalScan) lastPrompt() int64 {
	if len(s.prompts) == 0 {
		return 0
	}
	return s.prompts[len(s.prompts)-1]
}

// runPromptOffset is where a child's journal starts the run after priorRuns
// earlier ones, or its end when that run is not written yet; false when the
// scan did not finish.
func runPromptOffset(ctx context.Context, path string, priorRuns int) (int64, bool) {
	scan, ok := scanJournal(ctx, path)
	if !ok {
		return 0, false
	}
	if priorRuns < len(scan.prompts) {
		return scan.prompts[priorRuns], true
	}
	return scan.end, true
}

// scanJournalHead bounds how much of a line is read to tell its type; the type
// comes first in every record. A longer line is stepped over, not read whole.
const scanJournalHead = 64 << 10

// scanJournal finds a journal's prompts and spawns, and reports whether it
// finished: not when ctx ended first or the journal could not be read. A line
// of any length is stepped over, so one past maxWireLine never hides the
// prompts after it. A missing file has none.
func scanJournal(ctx context.Context, path string) (journalScan, bool) {
	var scan journalScan
	file, err := openWire(path)
	if err != nil {
		return scan, errors.Is(err, fs.ErrNotExist)
	}
	defer func() { _ = file.Close() }()
	reader := bufio.NewReaderSize(file, scanJournalHead)
	var offset int64
	for {
		if ctx.Err() != nil {
			return scan, false
		}
		start := offset
		chunk, err := reader.ReadSlice('\n')
		offset += int64(len(chunk))
		head, whole := chunk, true
		if errors.Is(err, bufio.ErrBufferFull) {
			head, whole = append([]byte(nil), chunk...), false
			for errors.Is(err, bufio.ErrBufferFull) {
				if ctx.Err() != nil {
					return scan, false
				}
				chunk, err = reader.ReadSlice('\n')
				offset += int64(len(chunk))
			}
		}
		if bytes.Contains(head, []byte(`"type":"turn.prompt"`)) {
			scan.prompts = append(scan.prompts, start)
		} else if whole && bytes.Contains(head, []byte(`"type":"subagent.spawned"`)) {
			var record wireRecord
			if json.Unmarshal(head, &record) == nil && record.SubagentID != "" {
				scan.spawns = append(scan.spawns, journalSpawn{offset: start, subagent: record.SubagentID})
			}
		}
		if err != nil {
			// The last chunk is a line still being written, if any.
			scan.end = start
			return scan, errors.Is(err, io.EOF)
		}
	}
}
