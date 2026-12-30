package bridgeacp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Sink receives the provider-neutral output of one headless turn.
type Sink interface {
	// Text appends assistant prose.
	Text(text string)
	// Thought appends assistant reasoning.
	Thought(text string)
	// ToolStarted opens a tool call.
	ToolStarted(id, title string, input any)
	// ToolRetitled renames a tool call opened by ToolStarted.
	ToolRetitled(id, title string)
	// ToolFinished settles a tool call opened by ToolStarted.
	ToolFinished(id string, output string, failed bool, images ...toolImage)
	// NativeSession reports the provider's own session or thread id, which the next turn continues.
	NativeSession(id string)
	// DeviceReached reports that the provider ran a command on, or switched to, a working device.
	DeviceReached()
	// Failed reports a provider-declared turn failure.
	Failed(message string)
}

type toolImage struct{ data, mimeType string }

// Format names how a headless CLI writes a turn to stdout.
type Format int

const (
	// FormatText is plain prose.
	FormatText Format = iota
	// FormatJSONLines is newline-delimited JSON events.
	FormatJSONLines
	// FormatJSONDocument is a single JSON document printed when the turn ends.
	FormatJSONDocument
	// FormatPiEvents is Pi's JSON event stream (message_update, tool_execution_*, message_end), which Tau prints.
	FormatPiEvents
	// FormatPerplexityEvents is the event stream of `perplexity computer exec --json`.
	FormatPerplexityEvents
)

// maxLine bounds a single stdout line, and maxDocument a whole JSON-document result.
const (
	maxLine     = 16 << 20
	maxDocument = 32 << 20
)

// Parse reads one turn's stdout to EOF and reports it to sink.
func Parse(r io.Reader, format Format, sink Sink) error {
	switch format {
	case FormatJSONDocument:
		data, err := io.ReadAll(io.LimitReader(r, maxDocument+1))
		if err != nil {
			return err
		}
		if len(data) > maxDocument {
			return errors.Errorf("the provider's result is larger than %d bytes", maxDocument)
		}
		p := newEventParser(sink)
		trimmed := strings.TrimSpace(string(data))
		if trimmed == "" {
			return nil
		}
		value, ok := jsonDocument(trimmed)
		if !ok {
			sink.Text(trimmed)
			return nil
		}
		p.document(value)
		if !p.streamed && !p.failed {
			// A shape none of the known fields matched is shown as printed rather than ending the turn blank.
			sink.Text(trimmed)
		}
		return nil
	case FormatPiEvents:
		p := &piParser{sink: sink}
		return scanLines(r, func(line string) {
			var event map[string]any
			if json.Unmarshal([]byte(strings.TrimSpace(line)), &event) == nil {
				p.event(event)
			}
		})
	case FormatPerplexityEvents:
		_, err := parsePerplexity(r, sink, "")
		return err
	case FormatJSONLines:
		p := newEventParser(sink)
		return scanLines(r, func(line string) {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" {
				return
			}
			if trimmed[0] == '{' {
				var event map[string]any
				if err := json.Unmarshal([]byte(trimmed), &event); err == nil {
					p.event(event)
					return
				}
			}
			p.prose(line + "\n")
		})
	default:
		return scanLines(r, func(line string) { sink.Text(line + "\n") })
	}
}

// jsonDocument decodes a provider's single JSON result.
func jsonDocument(output string) (any, bool) {
	var value any
	if err := json.Unmarshal([]byte(output), &value); err == nil {
		return value, true
	}
	lines := strings.Split(output, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if start := strings.IndexByte(line, '{'); start >= 0 {
			line = line[start:]
		} else {
			continue
		}
		if err := json.Unmarshal([]byte(line), &value); err == nil {
			return value, true
		}
	}
	return nil, false
}

func scanLines(r io.Reader, handle func(string)) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64<<10), maxLine)
	for scanner.Scan() {
		handle(scanner.Text())
	}
	return scanner.Err()
}

// eventParser maps JSON events onto a Sink.
type eventParser struct {
	sink       Sink
	streamed   bool
	failed     bool
	sawDeltas  bool
	openTools  map[string]bool
	toolSerial int
}

func newEventParser(sink Sink) *eventParser {
	return &eventParser{sink: sink, openTools: map[string]bool{}}
}

func (p *eventParser) text(text string) {
	if text == "" {
		return
	}
	p.streamed = true
	p.sink.Text(text)
}

func (p *eventParser) fail(message string) {
	p.failed = true
	p.sink.Failed(message)
}

func (p *eventParser) prose(text string) {
	if strings.TrimSpace(text) == "" {
		return
	}
	p.text(text)
}

func (p *eventParser) session(event map[string]any) {
	for _, key := range []string{"session_id", "sessionId", "saved_session_id", "thread_id", "threadId", "conversation_id", "conversationId"} {
		if id := stringField(event, key); id != "" {
			p.sink.NativeSession(id)
			return
		}
	}
	if session, ok := event["session"].(map[string]any); ok {
		if id := stringField(session, "id"); id != "" {
			p.sink.NativeSession(id)
		}
	}
}

// event handles one JSON line.
func (p *eventParser) event(event map[string]any) {
	p.session(event)
	kind := strings.ToLower(stringField(event, "type"))
	if kind == "" {
		kind = strings.ToLower(stringField(event, "event"))
	}
	switch {
	case kind == "system" || kind == "init" || kind == "session" || kind == "session_started" || kind == "start" ||
		kind == "session_capture" || kind == "status_msg" || kind == "usage":
		// Codewhale's session_capture carries a redacted transcript, never reply text.
		return
	case kind == "assistant" || kind == "user":
		// Claude Code stream-json: a whole message with typed content blocks.
		message, _ := event["message"].(map[string]any)
		if message == nil {
			message = event
		}
		p.contentBlocks(kind, message["content"])
	case kind == "result":
		if isTrue(event["is_error"]) {
			p.fail(firstNonEmpty(stringField(event, "result"), stringField(event, "error"), "the provider reported a failed turn"))
			return
		}
		if !p.streamed {
			p.text(firstNonEmpty(stringField(event, "result"), stringField(event, "text"), stringField(event, "output")))
		}
	case kind == "error" || strings.HasSuffix(kind, ".error") || strings.HasSuffix(kind, "_error"):
		p.fail(firstNonEmpty(stringField(event, "message"), stringField(event, "error"), nestedString(event, "error", "message"), "the provider reported an error"))
	case strings.Contains(kind, "reason") || strings.Contains(kind, "thought") || strings.Contains(kind, "thinking"):
		p.sink.Thought(firstNonEmpty(stringField(event, "delta"), stringField(event, "text"), stringField(event, "content"), stringField(event, "thinking")))
	case strings.Contains(kind, "tool"):
		p.tool(kind, event)
	case strings.Contains(kind, "delta") || kind == "chunk" || kind == "token" || kind == "content":
		p.sawDeltas = true
		p.text(firstNonEmpty(stringField(event, "delta"), stringField(event, "text"), stringField(event, "content"), nestedString(event, "delta", "text")))
	case kind == "message" || kind == "assistant_message" || kind == "agent_message" || kind == "text" || kind == "response" || kind == "final" || kind == "answer" || kind == "done" || kind == "complete" || kind == "completed" || kind == "turn_end" || kind == "end":
		if role := stringField(event, "role"); role != "" && role != "assistant" && role != "agent" && role != "model" {
			return
		}
		if p.sawDeltas {
			return
		}
		if text := firstNonEmpty(stringField(event, "text"), stringField(event, "content"), stringField(event, "message"), stringField(event, "response"), stringField(event, "result"), stringField(event, "output")); text != "" {
			if (kind == "done" || kind == "complete" || kind == "completed" || kind == "turn_end" || kind == "end" || kind == "final") && p.streamed {
				return
			}
			p.text(text)
			return
		}
		p.contentBlocks("assistant", event["content"])
	}
}

// document handles a single JSON result such as `cn -p --format json`.
func (p *eventParser) document(value any) {
	switch typed := value.(type) {
	case map[string]any:
		p.session(typed)
		switch strings.ToLower(stringField(typed, "status")) {
		case "error", "failed", "aborted", "timeout":
			p.fail(firstNonEmpty(stringField(typed, "error"), nestedString(typed, "error", "message"), stringField(typed, "message"), "the provider reported a "+stringField(typed, "status")+" turn"))
			return
		}
		if isTrue(typed["is_error"]) {
			p.fail(firstNonEmpty(stringField(typed, "error"), stringField(typed, "result"), "the provider reported a failed turn"))
			return
		}
		if text := firstNonEmpty(stringField(typed, "response"), stringField(typed, "result"), stringField(typed, "text"), stringField(typed, "output"), stringField(typed, "content"), stringField(typed, "message"), stringField(typed, "answer")); text != "" {
			p.text(text)
			return
		}
		p.contentBlocks("assistant", typed["content"])
		if !p.streamed {
			if messages, ok := typed["messages"].([]any); ok {
				for i := len(messages) - 1; i >= 0; i-- {
					message, _ := messages[i].(map[string]any)
					if message == nil || stringField(message, "role") != "assistant" {
						continue
					}
					if text := stringField(message, "content"); text != "" {
						p.text(text)
						return
					}
					p.contentBlocks("assistant", message["content"])
					return
				}
			}
		}
	case []any:
		for _, item := range typed {
			if event, ok := item.(map[string]any); ok {
				p.event(event)
			}
		}
	case string:
		p.text(typed)
	}
}

func (p *eventParser) contentBlocks(role string, content any) {
	switch typed := content.(type) {
	case string:
		if role == "assistant" {
			p.text(typed)
		}
	case []any:
		for _, raw := range typed {
			block, _ := raw.(map[string]any)
			if block == nil {
				continue
			}
			switch stringField(block, "type") {
			case "text":
				if role == "assistant" {
					p.text(stringField(block, "text"))
				}
			case "thinking", "reasoning":
				p.sink.Thought(firstNonEmpty(stringField(block, "thinking"), stringField(block, "text")))
			case "tool_use", "server_tool_use":
				id := firstNonEmpty(stringField(block, "id"), p.nextToolID())
				p.openTools[id] = true
				p.sink.ToolStarted(id, toolTitle(block), block["input"])
			case "tool_result":
				id := stringField(block, "tool_use_id")
				if id == "" || !p.openTools[id] {
					continue
				}
				delete(p.openTools, id)
				p.sink.ToolFinished(id, flattenText(block["content"]), isTrue(block["is_error"]))
			}
		}
	}
}

func (p *eventParser) tool(kind string, event map[string]any) {
	id := firstNonEmpty(stringField(event, "tool_call_id"), stringField(event, "toolCallId"), stringField(event, "call_id"), stringField(event, "callId"), stringField(event, "id"), nestedString(event, "tool", "id"))
	finished := strings.Contains(kind, "result") || strings.Contains(kind, "end") || strings.Contains(kind, "complete") ||
		strings.Contains(kind, "finish") || strings.Contains(kind, "done") || strings.Contains(kind, "output")
	if finished {
		if id == "" || !p.openTools[id] {
			return
		}
		delete(p.openTools, id)
		failed := isTrue(event["is_error"]) || isTrue(event["error"]) || strings.EqualFold(stringField(event, "status"), "failed")
		p.sink.ToolFinished(id, firstNonEmpty(stringField(event, "output"), stringField(event, "result"), flattenText(event["content"])), failed)
		return
	}
	if id == "" {
		id = p.nextToolID()
	}
	if p.openTools[id] {
		return
	}
	p.openTools[id] = true
	input := event["input"]
	if input == nil {
		input = firstNonNil(event["arguments"], event["args"], event["params"])
	}
	p.sink.ToolStarted(id, toolTitle(event), input)
}

func (p *eventParser) nextToolID() string {
	p.toolSerial++
	return fmt.Sprintf("tool-%d", p.toolSerial)
}

func toolTitle(event map[string]any) string {
	name := firstNonEmpty(stringField(event, "name"), stringField(event, "tool_name"), stringField(event, "toolName"), stringField(event, "tool"), nestedString(event, "tool", "name"), "tool")
	if title := stringField(event, "title"); title != "" {
		return title
	}
	return name
}

func stringField(event map[string]any, key string) string {
	if event == nil {
		return ""
	}
	value, _ := event[key].(string)
	return value
}

func nestedString(event map[string]any, outer, inner string) string {
	nested, _ := event[outer].(map[string]any)
	return stringField(nested, inner)
}

func flattenText(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case []any:
		var b strings.Builder
		for _, item := range typed {
			switch part := item.(type) {
			case map[string]any:
				b.WriteString(stringField(part, "text"))
			case string:
				b.WriteString(part)
			}
		}
		return b.String()
	default:
		return ""
	}
}

func isTrue(value any) bool {
	b, ok := value.(bool)
	return ok && b
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func firstNonNil(values ...any) any {
	for _, value := range values {
		if value != nil {
			return value
		}
	}
	return nil
}

// piParser reads Pi's JSON events: text and thinking stream as message_update deltas, and message_end carries the whole assistant message.
type piParser struct {
	sink            Sink
	streamed        bool
	streamedThought bool
	open            map[string]bool
}

func (p *piParser) event(event map[string]any) {
	message, _ := event["message"].(map[string]any)
	switch stringField(event, "type") {
	case "message_start":
		p.streamed, p.streamedThought = false, false
	case "message_update":
		update, _ := event["assistantMessageEvent"].(map[string]any)
		switch stringField(update, "type") {
		case "text_delta":
			if delta := stringField(update, "delta"); delta != "" {
				p.streamed = true
				p.sink.Text(delta)
			}
		case "thinking_delta":
			if delta := stringField(update, "delta"); delta != "" {
				p.streamedThought = true
				p.sink.Thought(delta)
			}
		}
	case "message_end":
		if stringField(message, "role") != "assistant" {
			return
		}
		switch stringField(message, "stopReason") {
		case "error", "aborted":
			p.sink.Failed(firstNonEmpty(stringField(message, "errorMessage"), "the provider reported a failed turn"))
			return
		}
		blocks, _ := message["content"].([]any)
		for _, raw := range blocks {
			block, _ := raw.(map[string]any)
			switch stringField(block, "type") {
			case "text":
				if !p.streamed {
					p.sink.Text(stringField(block, "text"))
				}
			case "thinking":
				if !p.streamedThought {
					p.sink.Thought(stringField(block, "thinking"))
				}
			}
		}
	case "tool_execution_start":
		id := stringField(event, "toolCallId")
		if id == "" {
			return
		}
		if p.open == nil {
			p.open = map[string]bool{}
		}
		p.open[id] = true
		p.sink.ToolStarted(id, firstNonEmpty(stringField(event, "toolName"), "tool"), event["args"])
	case "tool_execution_end":
		id := stringField(event, "toolCallId")
		if !p.open[id] {
			return
		}
		delete(p.open, id)
		result, _ := event["result"].(map[string]any)
		var images []toolImage
		if stringField(event, "toolName") == "browser_run" {
			parts, _ := result["content"].([]any)
			for _, item := range parts {
				part, _ := item.(map[string]any)
				mime, data := stringField(part, "mimeType"), stringField(part, "data")
				if stringField(part, "type") == "image" && data != "" && strings.HasPrefix(mime, "image/") {
					images = append(images, toolImage{data, mime})
				}
			}
		}
		p.sink.ToolFinished(id, flattenText(result["content"]), isTrue(event["isError"]), images...)
	}
}

type perplexityEvent struct {
	Type     string          `json:"type"`
	Status   string          `json:"status"`
	ThreadID string          `json:"thread_id"`
	Code     string          `json:"code"`
	Error    json.RawMessage `json:"error"`
	Item     struct {
		ID       string          `json:"id"`
		Kind     string          `json:"kind"`
		Title    string          `json:"title"`
		Status   string          `json:"status"`
		ToolName string          `json:"tool_name"`
		Detail   json.RawMessage `json:"detail"`
		Markdown string          `json:"markdown"`
		Text     string          `json:"text"`
	} `json:"item"`
	Kind      string `json:"kind"`
	Title     string `json:"title"`
	Questions []struct {
		Prompt  string `json:"prompt"`
		Options []struct {
			Label       string `json:"label"`
			Description string `json:"description"`
		} `json:"options"`
	} `json:"questions"`
}

// Only one complete answer in a successful turn may request the local tool.
// Never treat a step, thought, pending question or partial stream as a call.
func parsePerplexity(r io.Reader, sink Sink, browserID string) (map[string]any, error) {
	p := &perplexityParser{sink: sink}
	var held string
	var candidate map[string]any
	var completed, invalid bool
	err := scanLines(r, func(line string) {
		var event perplexityEvent
		if json.Unmarshal([]byte(line), &event) != nil {
			return
		}
		if browserID != "" {
			switch event.Type {
			case "item.completed":
				if event.Item.Kind != "answer_markdown" {
					break
				}
				if held != "" {
					p.text(held)
					held = ""
				}
				if !p.wrote && (event.Item.Status == "" || event.Item.Status == "completed") {
					if candidate = replyBrowserArgs(browserID, event.Item.Markdown); candidate != nil {
						held = event.Item.Markdown
						return
					}
				}
			case "turn.completed":
				completed = held != "" && event.Status == "completed"
			case "turn.failed", "turn.awaiting_reply", "turn.cancelled", "interaction.requested", "error":
				invalid = true
			}
		}
		p.event(event)
	})
	if held != "" {
		if err == nil && completed && !invalid && !p.wrote {
			return candidate, nil
		}
		p.text(held)
	}
	return nil, err
}

type perplexityParser struct {
	sink   Sink
	wrote  bool
	asked  bool
	titles map[string]string
}

func (p *perplexityParser) event(event perplexityEvent) {
	switch event.Type {
	case "session.started":
		p.sink.NativeSession(event.ThreadID)
	case "item.started", "item.updated", "item.completed":
		p.item(event)
	case "interaction.requested":
		p.question(event)
	case "turn.failed", "error":
		// A question ends the run with interaction_required; the user's next message answers it.
		code, message := perplexityError(event.Error)
		if firstNonEmpty(event.Code, code) == "interaction_required" && p.asked {
			return
		}
		p.sink.Failed(message)
	}
}

func (p *perplexityParser) item(event perplexityEvent) {
	item := event.Item
	switch item.Kind {
	case "step":
		switch event.Type {
		case "item.started":
			title := firstNonEmpty(item.Title, "Step")
			if p.titles == nil {
				p.titles = map[string]string{}
			}
			p.titles[item.ID] = title
			p.sink.ToolStarted(item.ID, title, perplexityStepInput(item.ToolName, item.Detail))
		case "item.updated":
			p.retitle(item.ID, item.Title)
		case "item.completed":
			p.retitle(item.ID, item.Title)
			p.sink.ToolFinished(item.ID, perplexityStepText(item.Detail, "output"), item.Status == "failed")
			// A command sent to a retired device id ends as failed.
			if item.Status == "completed" && (item.ToolName == "device_switch" || item.ToolName == "bash") {
				p.sink.DeviceReached()
			}
		}
	case "answer_markdown":
		// Text sent to Chat cannot be taken back, and only item.completed holds the final form.
		if event.Type == "item.completed" && item.Markdown != "" {
			p.text(item.Markdown)
		}
	case "note":
		if event.Type == "item.completed" {
			p.sink.Thought(firstNonEmpty(item.Markdown, item.Text))
		}
	}
}

func (p *perplexityParser) retitle(id, title string) {
	if known, ok := p.titles[id]; !ok || title == "" || title == known {
		return
	}
	p.titles[id] = title
	p.sink.ToolRetitled(id, title)
}

func (p *perplexityParser) text(text string) {
	if p.wrote {
		text = "\n\n" + text
	}
	p.wrote = true
	p.sink.Text(text)
}

func (p *perplexityParser) question(event perplexityEvent) {
	if len(event.Questions) == 0 {
		return
	}
	p.asked = true
	var b strings.Builder
	for i, question := range event.Questions {
		if i > 0 {
			b.WriteString("\n\n")
		}
		b.WriteString(question.Prompt)
		for _, option := range question.Options {
			b.WriteString("\n- " + option.Label)
			if option.Description != "" {
				b.WriteString(": " + option.Description)
			}
		}
	}
	p.text(b.String())
}

func perplexityError(raw json.RawMessage) (code, message string) {
	if json.Unmarshal(raw, &message) == nil && message != "" {
		return "", message
	}
	var detail struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(raw, &detail)
	return detail.Code, firstNonEmpty(detail.Message, "Perplexity reported a failed turn")
}

func perplexityStepInput(toolName string, detail json.RawMessage) any {
	command := perplexityStepText(detail, "command")
	if toolName != "bash" || command == "" {
		return nil
	}
	return map[string]any{"command": command}
}

// perplexityStepText reads one kind of a step's detail, which can be a single part or a list.
func perplexityStepText(detail json.RawMessage, kind string) string {
	type part struct {
		Kind string `json:"kind"`
		Text string `json:"text"`
	}
	var parts []part
	if json.Unmarshal(detail, &parts) != nil {
		var one part
		if json.Unmarshal(detail, &one) != nil {
			return ""
		}
		parts = []part{one}
	}
	var texts []string
	for _, p := range parts {
		if p.Kind == kind && p.Text != "" {
			texts = append(texts, p.Text)
		}
	}
	return strings.Join(texts, "\n")
}
