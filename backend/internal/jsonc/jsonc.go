// Package jsonc reads JSON with // and /* */ comments and trailing commas,
// the config format OpenCode, Copilot CLI and others accept.
package jsonc

import (
	"bytes"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ErrNotObject reports JSONC text that is valid but is not a JSON object.
var ErrNotObject = errors.New("not a JSON object")

// Strip returns raw as plain JSON: comments become whitespace and a comma
// that ends an object or array is dropped. String contents are kept verbatim,
// including sequences that look like comments inside URLs. An unterminated
// block comment is an error, so a truncated file is not read as complete.
func Strip(raw []byte) ([]byte, error) {
	out := make([]byte, 0, len(raw))
	inString, escaped := false, false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if inString {
			out = append(out, c)
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				inString = false
			}
			continue
		}
		switch {
		case c == '"':
			inString = true
			out = append(out, c)
		case c == '/' && i+1 < len(raw) && raw[i+1] == '/':
			for i < len(raw) && raw[i] != '\n' && raw[i] != '\r' {
				i++
			}
			if i < len(raw) {
				out = append(out, raw[i])
			}
		case c == '/' && i+1 < len(raw) && raw[i+1] == '*':
			end := bytes.Index(raw[i+2:], []byte("*/"))
			if end < 0 {
				return nil, errors.New("unterminated block comment")
			}
			i += 2 + end + 1
			out = append(out, ' ')
		case c == ']' || c == '}':
			if comma := trailingComma(out); comma >= 0 {
				out[comma] = ' '
			}
			out = append(out, c)
		default:
			out = append(out, c)
		}
	}
	return out, nil
}

// trailingComma is the index of a comma that follows a value and has only
// whitespace after it, or -1. A comma with no value before it is left for the
// JSON decoder to reject.
func trailingComma(out []byte) int {
	comma := lastNonSpace(out, len(out))
	if comma < 0 || out[comma] != ',' {
		return -1
	}
	before := lastNonSpace(out, comma)
	if before < 0 || out[before] == '[' || out[before] == '{' || out[before] == ',' {
		return -1
	}
	return comma
}

func lastNonSpace(out []byte, end int) int {
	for i := end - 1; i >= 0; i-- {
		switch out[i] {
		case ' ', '\t', '\n', '\r':
		default:
			return i
		}
	}
	return -1
}

// UnmarshalObject decodes JSONC text that must hold a single JSON object.
func UnmarshalObject(raw []byte, v any) error {
	plain, err := Strip(raw)
	if err != nil {
		return err
	}
	if trimmed := bytes.TrimSpace(plain); len(trimmed) == 0 || trimmed[0] != '{' {
		return ErrNotObject
	}
	return json.Unmarshal(plain, v)
}
