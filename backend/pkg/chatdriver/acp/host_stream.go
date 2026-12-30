package acp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

type hostStream struct {
	input       io.WriteCloser
	output      *bufio.Reader
	filter      func(json.RawMessage) json.RawMessage
	limit       int
	read        []byte
	readError   error
	writeMu     sync.Mutex
	write       []byte
	nativeMu    sync.Mutex
	native      map[string]map[string]string
	tools       map[string]*toolState
	permissions map[string]acpsdk.ToolCallUpdate
}

func (s *hostStream) Read(dst []byte) (int, error) {
	if len(s.read) == 0 {
		line, err := readACPFrame(s.output, s.limit)
		if len(line) == 0 {
			return 0, err
		}
		display := line
		if s.filter != nil {
			display = s.filter(append(json.RawMessage(nil), line...))
			s.rememberTools(line, display)
			var filterErr error
			display, filterErr = s.remember(line, display)
			if filterErr != nil {
				return 0, filterErr
			}
		}
		s.read = append([]byte(nil), display...)
		if len(s.read) > 0 && s.read[len(s.read)-1] != '\n' {
			s.read = append(s.read, '\n')
		}
		s.readError = err
	}
	n := copy(dst, s.read)
	s.read = s.read[n:]
	if len(s.read) == 0 && s.readError != nil {
		err := s.readError
		s.readError = nil
		return n, err
	}
	return n, nil
}

func (s *hostStream) remember(raw, display []byte) ([]byte, error) {
	if bytes.Equal(raw, display) {
		return display, nil
	}
	var original, filtered struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params any             `json:"params"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	shown := json.NewDecoder(bytes.NewReader(display))
	shown.UseNumber()
	if decoder.Decode(&original) != nil || shown.Decode(&filtered) != nil || len(original.ID) == 0 || original.Method == "" {
		return display, nil
	}
	pairs := make(map[string]string)
	if err := nativeReplyChoices(original.Method, original.Params, filtered.Params, pairs); err != nil {
		return nil, err
	}
	if len(pairs) == 0 {
		return display, nil
	}
	var frame map[string]json.RawMessage
	if json.Unmarshal(display, &frame) != nil {
		return display, nil
	}
	params, err := json.Marshal(filtered.Params)
	if err != nil {
		return nil, errors.New("encode filtered ACP choices")
	}
	frame["params"] = params
	encoded, err := json.Marshal(frame)
	if err != nil {
		return nil, errors.New("encode filtered ACP request")
	}
	s.nativeMu.Lock()
	defer s.nativeMu.Unlock()
	if len(s.native) >= 4096 {
		return nil, errors.New("too many pending native ACP requests")
	}
	if s.native == nil {
		s.native = make(map[string]map[string]string)
	}
	s.native[string(original.ID)] = pairs
	return append(encoded, '\n'), nil
}

func nativeReplyChoices(method string, original, display any, pairs map[string]string) error {
	native, _ := original.(map[string]any)
	shown, _ := display.(map[string]any)
	switch strings.TrimPrefix(method, "_") {
	case "session/request_permission":
		nativeChoiceIDs(native["options"], shown["options"], "optionId", pairs)
	case "elicitation/create":
		return nativeSchemaChoices(native["requestedSchema"], shown["requestedSchema"], pairs)
	case "cursor/ask_question":
		nativeChoiceIDs(native["questions"], shown["questions"], "id", pairs)
		questions, _ := native["questions"].([]any)
		visible, _ := shown["questions"].([]any)
		for i := range min(len(questions), len(visible)) {
			question, _ := questions[i].(map[string]any)
			view, _ := visible[i].(map[string]any)
			nativeChoiceIDs(question["options"], view["options"], "id", pairs)
		}
	}
	return nil
}

func nativeChoiceIDs(original, display any, key string, pairs map[string]string) {
	native, _ := original.([]any)
	shown, _ := display.([]any)
	for i := range min(len(native), len(shown)) {
		option, _ := native[i].(map[string]any)
		view, _ := shown[i].(map[string]any)
		view[key] = rememberNativeString(option[key], view[key], pairs)
	}
}

func rememberNativeString(original, display any, pairs map[string]string) any {
	native, ok := original.(string)
	shown, visible := display.(string)
	if ok && visible && native != shown {
		id := "ao-choice:" + uuid.NewString()
		pairs[id] = native
		return id
	}
	return display
}

func nativeSchemaChoices(original, display any, pairs map[string]string) error {
	switch native := original.(type) {
	case []any:
		shown, _ := display.([]any)
		for i := range min(len(native), len(shown)) {
			if err := nativeSchemaChoices(native[i], shown[i], pairs); err != nil {
				return err
			}
		}
	case map[string]any:
		shown, _ := display.(map[string]any)
		if shown == nil {
			return errors.New("filtered ACP schema changed structure")
		}
		for key, value := range native {
			switch key {
			case "const":
				shown[key] = rememberNativeString(value, shown[key], pairs)
			case "enum":
				choices, _ := value.([]any)
				visible, _ := shown[key].([]any)
				changed := false
				options := make([]any, 0, len(visible))
				for i := range min(len(choices), len(visible)) {
					before := len(pairs)
					replacement := rememberNativeString(choices[i], visible[i], pairs)
					changed = changed || len(pairs) > before
					options = append(options, map[string]any{"const": replacement, "title": fmt.Sprint(visible[i])})
					if value, ok := native["default"].(string); ok {
						if choice, ok := choices[i].(string); ok && choice == value {
							shown["default"] = replacement
						}
					}
				}
				if changed {
					delete(shown, "enum")
					shown["oneOf"] = options
				}
			default:
				if err := nativeSchemaChoices(value, shown[key], pairs); err != nil {
					return err
				}
			}
		}
		if value, ok := native["default"].(string); ok {
			choices, _ := native["oneOf"].([]any)
			visible, _ := shown["oneOf"].([]any)
			for i := range min(len(choices), len(visible)) {
				choice, _ := choices[i].(map[string]any)
				option, _ := visible[i].(map[string]any)
				if choice["const"] == value {
					shown["default"] = option["const"]
				}
			}
		}
	}
	return nil
}

func (s *hostStream) Write(data []byte) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.write = append(s.write, data...)
	for len(s.write) > 0 {
		end := bytes.IndexByte(s.write, '\n') + 1
		if end == 0 {
			if !json.Valid(s.write) {
				break
			}
			end = len(s.write)
		}
		frame := s.restore(s.write[:end])
		n, err := s.input.Write(frame)
		if err != nil {
			return 0, err
		}
		if n != len(frame) {
			return 0, io.ErrShortWrite
		}
		s.write = s.write[end:]
	}
	return len(data), nil
}

func (s *hostStream) restore(raw []byte) []byte {
	var frame map[string]json.RawMessage
	if json.Unmarshal(raw, &frame) != nil || len(frame["method"]) != 0 || len(frame["id"]) == 0 {
		return raw
	}
	s.nativeMu.Lock()
	pairs := s.native[string(frame["id"])]
	delete(s.native, string(frame["id"]))
	s.nativeMu.Unlock()
	if len(pairs) == 0 || len(frame["result"]) == 0 {
		return raw
	}
	var result any
	decoder := json.NewDecoder(bytes.NewReader(frame["result"]))
	decoder.UseNumber()
	if decoder.Decode(&result) != nil {
		return raw
	}
	encoded, err := json.Marshal(restoreNativeStrings(result, pairs))
	if err != nil {
		return raw
	}
	frame["result"] = encoded
	encoded, err = json.Marshal(frame)
	if err != nil {
		return raw
	}
	return append(encoded, '\n')
}

func restoreNativeStrings(value any, pairs map[string]string) any {
	switch value := value.(type) {
	case string:
		if native, ok := pairs[value]; ok {
			return native
		}
	case []any:
		for i := range value {
			value[i] = restoreNativeStrings(value[i], pairs)
		}
	case map[string]any:
		for key, item := range value {
			value[key] = restoreNativeStrings(item, pairs)
		}
	}
	return value
}

func (s *hostStream) Close() error {
	s.clearTools()
	return s.input.Close()
}

func (s *hostStream) clearTools() {
	s.nativeMu.Lock()
	s.tools = nil
	s.nativeMu.Unlock()
}

func (s *hostStream) rememberTools(raw, display []byte) {
	var original, filtered struct {
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	changed := !bytes.Equal(raw, display)
	if json.Unmarshal(raw, &original) != nil || json.Unmarshal(display, &filtered) != nil {
		return
	}
	s.nativeMu.Lock()
	defer s.nativeMu.Unlock()
	switch original.Method {
	case "session/update":
		var native, shown acpsdk.SessionNotification
		if json.Unmarshal(original.Params, &native) != nil || json.Unmarshal(filtered.Params, &shown) != nil {
			return
		}
		if s.tools == nil {
			s.tools = map[string]*toolState{}
		}
		if call, shown := native.Update.ToolCall, shown.Update.ToolCall; call != nil && shown != nil {
			key := string(shown.ToolCallId)
			if toolTerminal(call.Status) {
				delete(s.tools, key)
			} else {
				s.tools[key] = newToolState(call)
			}
		}
		if call, shown := native.Update.ToolCallUpdate, shown.Update.ToolCallUpdate; call != nil && shown != nil {
			key := string(shown.ToolCallId)
			if call.Status != nil && toolTerminal(*call.Status) {
				delete(s.tools, key)
				return
			}
			tool := s.tools[key]
			if tool == nil {
				return
			}
			applyToolUpdate(tool, call)
		}
	case "session/request_permission":
		var native, shown acpsdk.RequestPermissionRequest
		if json.Unmarshal(original.Params, &native) != nil || json.Unmarshal(filtered.Params, &shown) != nil {
			return
		}
		if s.permissions == nil {
			s.permissions = map[string]acpsdk.ToolCallUpdate{}
		}
		key := string(shown.ToolCall.ToolCallId)
		if !changed && s.tools[key] == nil {
			return
		}
		s.permissions[key] = mergePermissionToolCall(s.tools[key], native.ToolCall)
	}
}

func (s *hostStream) permissionTool(display acpsdk.ToolCallUpdate) acpsdk.ToolCallUpdate {
	s.nativeMu.Lock()
	defer s.nativeMu.Unlock()
	key := string(display.ToolCallId)
	if native, ok := s.permissions[key]; ok {
		delete(s.permissions, key)
		return native
	}
	return display
}
