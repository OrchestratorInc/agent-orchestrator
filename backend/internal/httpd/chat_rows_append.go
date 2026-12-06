package httpd

import (
	"bytes"
	"encoding/json"
	"os"
	"sort"
	"strconv"
	"strings"
)

// Row patches: a stream that asks for them (chatAppend=1) gets a changed row as
// edits to the copy the stream last sent it, instead of the whole row again.
//
// While a reply streams, the same message, thought or command output changes
// many times, and each change used to send the whole row: the bytes a long
// reply costs grew with the square of its length. A patch names the row and
// holds only what changed: each string field that grew by appending, as the
// length it held and the text added, and every other changed value whole.
//
//	{"kind":"message","id":"m1","append":{"text":[1200,"more"]},"set":{"revision":7}}
//
// A path is the field's keys and array indexes joined by dots, from the row:
// "detail.output", "content.0.text". The length is in UTF-16 code units, as the
// renderer's strings count, so it checks that the client held exactly what the
// daemon last sent.
//
// The daemon keeps the JSON of every row it sent on the stream, which is what
// the client holds, and patches only those. A row the stream never sent (one a
// sync left out because the client said it held it), a row a removed key or a
// key a path cannot spell changes, and a row whose patch would not be smaller
// than the row itself are sent whole, as without patches. So is every row once
// the copies a chat keeps reach chatRowsAppendChatBytes.

const (
	// chatRowsAppendRowBytes is the largest row the stream keeps a copy of.
	chatRowsAppendRowBytes = 1 << 20
	// chatRowsAppendChatBytes bounds the copies one chat keeps, newest rows
	// first; with chatRowsMaxSessions it bounds a stream at 16 MiB.
	chatRowsAppendChatBytes = 2 << 20
)

// chatRowsAppendDisabled is the kill switch: AO_CHAT_ROW_APPEND=0 sends every
// changed row whole and leaves append out of the ready frame.
var chatRowsAppendDisabled = os.Getenv("AO_CHAT_ROW_APPEND") == "0"

type chatRowsPatch struct {
	Kind   string                     `json:"kind"`
	ID     string                     `json:"id"`
	Append map[string]chatRowsAppend  `json:"append,omitempty"`
	Set    map[string]json.RawMessage `json:"set,omitempty"`
}

// chatRowsAppend is [at, suffix]: the field held at UTF-16 code units and gains
// suffix.
type chatRowsAppend struct {
	At     int
	Suffix string
}

func (a chatRowsAppend) MarshalJSON() ([]byte, error) {
	return json.Marshal([]any{a.At, a.Suffix})
}

// chatRowsPatchFor returns the patch that turns sent into next, or false when
// next should be sent whole.
func chatRowsPatchFor(sent, next json.RawMessage) (json.RawMessage, bool) {
	if sent == nil {
		return nil, false
	}
	before, err := decodeChatRowsValue(sent)
	if err != nil {
		return nil, false
	}
	after, err := decodeChatRowsValue(next)
	if err != nil {
		return nil, false
	}
	row, ok := after.(map[string]any)
	if !ok {
		return nil, false
	}
	kind, _ := row["kind"].(string)
	id, _ := row["id"].(string)
	d := chatRowsDiff{patch: chatRowsPatch{Kind: kind, ID: id, Append: map[string]chatRowsAppend{}, Set: map[string]json.RawMessage{}}}
	if !d.walk("", before, after) || len(d.patch.Append)+len(d.patch.Set) == 0 {
		return nil, false
	}
	encoded, err := json.Marshal(d.patch)
	if err != nil || len(encoded) >= len(next) {
		return nil, false
	}
	return encoded, true
}

func decodeChatRowsValue(raw json.RawMessage) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value any
	err := dec.Decode(&value)
	return value, err
}

type chatRowsDiff struct {
	patch chatRowsPatch
}

// walk records how before became after at path, and reports false when a patch
// cannot say it.
func (d *chatRowsDiff) walk(path string, before, after any) bool {
	switch next := after.(type) {
	case map[string]any:
		held, ok := before.(map[string]any)
		if !ok {
			return d.set(path, after)
		}
		for key := range held {
			if _, ok := next[key]; !ok {
				return false
			}
		}
		for key, value := range next {
			if key == "" || key == "__proto__" || strings.Contains(key, ".") {
				return false
			}
			child := chatRowsPath(path, key)
			old, ok := held[key]
			if !ok {
				if !d.set(child, value) {
					return false
				}
				continue
			}
			if !d.walk(child, old, value) {
				return false
			}
		}
		return true
	case []any:
		held, ok := before.([]any)
		if !ok || len(held) != len(next) {
			return d.set(path, after)
		}
		for i := range next {
			if !d.walk(chatRowsPath(path, strconv.Itoa(i)), held[i], next[i]) {
				return false
			}
		}
		return true
	case string:
		held, ok := before.(string)
		if ok && held == next {
			return true
		}
		if ok && path != "" && len(next) > len(held) && strings.HasPrefix(next, held) {
			d.patch.Append[path] = chatRowsAppend{At: utf16Len(held), Suffix: next[len(held):]}
			return true
		}
		return d.set(path, after)
	default:
		// A number, a boolean or null. Numbers keep their spelling.
		if chatRowsScalarEqual(before, after) {
			return true
		}
		return d.set(path, after)
	}
}

func (d *chatRowsDiff) set(path string, value any) bool {
	if path == "" {
		return false
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return false
	}
	d.patch.Set[path] = raw
	return true
}

func chatRowsScalarEqual(a, b any) bool {
	switch a := a.(type) {
	case json.Number:
		b, ok := b.(json.Number)
		return ok && a == b
	case bool:
		b, ok := b.(bool)
		return ok && a == b
	case nil:
		return b == nil
	}
	return false
}

func chatRowsPath(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

// utf16Len is the length of s in UTF-16 code units.
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// keepSent records which row copies the client now holds: a row that changed
// holds what raw has; one that did not keeps what prior held. Copies over the
// chat's budget, oldest rows first, are dropped, and those rows go whole next.
func (c *chatRowsChat) keepSent(prior map[string]chatRowsRow, raw map[string]json.RawMessage) {
	keys := make([]string, 0, len(c.rows))
	for key := range c.rows {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool { return c.rows[keys[i]].sequence > c.rows[keys[j]].sequence })
	budget := chatRowsAppendChatBytes
	for _, key := range keys {
		row := c.rows[key]
		sent := raw[key]
		if before, ok := prior[key]; ok && before.hash == row.hash {
			sent = before.sent
		}
		if len(sent) > chatRowsAppendRowBytes || len(sent) > budget {
			sent = nil
		}
		budget -= len(sent)
		row.sent = sent
		c.rows[key] = row
	}
}
