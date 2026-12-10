package anthropicnative

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
)

const maxStreamEventBytes = 1 << 20

var errInvalidStream = errors.New("invalid Anthropic Messages stream")

func (c MessagesClient) StreamMessage(ctx context.Context, key string, request MessagesRequest, onText func(string)) (MessagesResponse, error) {
	r, err := c.send(ctx, key, request, true)
	if err != nil {
		return MessagesResponse{}, err
	}
	defer r.Close()
	scanner := bufio.NewScanner(io.LimitReader(r, maxMessagesResponseBytes))
	scanner.Buffer(make([]byte, 4096), maxStreamEventBytes)
	var state messageStream
	var name string
	var data bytes.Buffer
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return MessagesResponse{}, err
		}
		line := scanner.Bytes()
		if len(line) != 0 {
			field, value, _ := bytes.Cut(line, []byte(":"))
			value = bytes.TrimPrefix(value, []byte(" "))
			switch string(field) {
			case "event":
				name = string(value)
			case "data":
				if data.Len()+len(value)+1 > maxStreamEventBytes {
					return MessagesResponse{}, errors.New("Anthropic Messages stream event exceeds 1 MiB")
				}
				data.Write(value)
				data.WriteByte('\n')
			}
			continue
		}
		if data.Len() != 0 {
			var e streamEventData
			if json.Unmarshal(data.Bytes(), &e) != nil || e.Type == "" || (name != "" && name != e.Type) {
				return MessagesResponse{}, errInvalidStream
			}
			if err := state.apply(e, onText); err != nil {
				return MessagesResponse{}, err
			}
			if e.Type == "message_stop" {
				return state.reply, nil
			}
		}
		data.Reset()
		name = ""
	}
	if err := ctx.Err(); err != nil {
		return MessagesResponse{}, err
	}
	return MessagesResponse{}, errors.New("incomplete or oversized Anthropic Messages stream")
}

type streamEventData struct {
	Type    string           `json:"type"`
	Index   *int             `json:"index"`
	Message MessagesResponse `json:"message"`
	Block   json.RawMessage  `json:"content_block"`
	Delta   struct {
		Type        string          `json:"type"`
		Text        *string         `json:"text"`
		Thinking    *string         `json:"thinking"`
		Signature   *string         `json:"signature"`
		PartialJSON *string         `json:"partial_json"`
		Citation    json.RawMessage `json:"citation"`
		StopReason  string          `json:"stop_reason"`
	} `json:"delta"`
}

type messageStream struct {
	reply  MessagesResponse
	block  *streamBlock
	ending bool
}

func (s *messageStream) apply(e streamEventData, onText func(string)) error {
	switch e.Type {
	case "error":
		return errors.New("Anthropic Messages stream reported an error")
	case "message_start":
		if s.reply.Type != "" || e.Message.Type != "message" || e.Message.Role != "assistant" || e.Message.Content == nil || len(e.Message.Content) != 0 || e.Message.StopReason != "" {
			return errInvalidStream
		}
		s.reply = e.Message
	case "message_delta":
		if s.reply.Type == "" || s.block != nil {
			return errInvalidStream
		}
		s.ending = true
		if reason := e.Delta.StopReason; reason != "" {
			if s.reply.StopReason != "" && s.reply.StopReason != reason {
				return errInvalidStream
			}
			s.reply.StopReason = reason
		}
	case "message_stop":
		if s.reply.StopReason == "" || s.block != nil {
			return errInvalidStream
		}
	case "content_block_start", "content_block_delta", "content_block_stop":
		if s.reply.Type == "" || s.ending || e.Index == nil || *e.Index != len(s.reply.Content) {
			return errInvalidStream
		}
		if e.Type == "content_block_start" {
			if s.block != nil {
				return errInvalidStream
			}
			b := &streamBlock{raw: e.Block}
			if json.Unmarshal(b.raw, &b.fields) != nil || json.Unmarshal(b.fields["type"], &b.kind) != nil || b.kind == "" {
				return errInvalidStream
			}
			s.block = b
			if b.kind == "text" {
				var initial *string
				if json.Unmarshal(b.fields["text"], &initial) != nil || initial == nil {
					return errInvalidStream
				}
				if onText != nil && *initial != "" {
					onText(*initial)
				}
			}
			return nil
		}
		if s.block == nil {
			return errInvalidStream
		}
		if e.Type == "content_block_delta" {
			return s.block.appendDelta(e, onText)
		}
		raw, err := s.block.finish()
		if err != nil {
			return err
		}
		s.reply.Content = append(s.reply.Content, raw)
		s.block = nil
	}
	return nil
}

type streamBlock struct {
	raw       json.RawMessage
	fields    map[string]json.RawMessage
	kind      string
	fragments map[string]*strings.Builder
	citations []json.RawMessage
}

func (b *streamBlock) appendDelta(e streamEventData, onText func(string)) error {
	d := e.Delta
	var field string
	var value *string
	switch {
	case d.Type == "text_delta" && b.kind == "text":
		field, value = "text", d.Text
	case d.Type == "thinking_delta" && b.kind == "thinking":
		field, value = "thinking", d.Thinking
	case d.Type == "signature_delta" && b.kind == "thinking":
		field, value = "signature", d.Signature
	case d.Type == "input_json_delta" && (b.kind == "tool_use" || b.kind == "server_tool_use"):
		field, value = "input", d.PartialJSON
	case d.Type == "citations_delta" && b.kind == "text":
		if len(d.Citation) == 0 || d.Citation[0] != '{' {
			return errInvalidStream
		}
		if b.citations == nil && b.fields["citations"] != nil && json.Unmarshal(b.fields["citations"], &b.citations) != nil {
			return errInvalidStream
		}
		b.citations = append(b.citations, d.Citation)
		return nil
	default:
		return errInvalidStream
	}
	if value == nil {
		return errInvalidStream
	}
	if b.fragments == nil {
		b.fragments = make(map[string]*strings.Builder)
	}
	f := b.fragments[field]
	if f == nil {
		f = new(strings.Builder)
		if field == "input" {
			var initial map[string]json.RawMessage
			if json.Unmarshal(b.fields[field], &initial) != nil || initial == nil || len(initial) != 0 {
				return errInvalidStream
			}
			if *value == "" && b.kind == "tool_use" && string(b.fields["name"]) == `"wait"` {
				return nil
			}
		} else if raw := b.fields[field]; raw != nil {
			var initial string
			if json.Unmarshal(raw, &initial) != nil {
				return errInvalidStream
			}
			f.WriteString(initial)
		}
		b.fragments[field] = f
	}
	f.WriteString(*value)
	if field == "text" && onText != nil && *value != "" {
		onText(*value)
	}
	return nil
}

func (b *streamBlock) finish() (json.RawMessage, error) {
	for field, f := range b.fragments {
		if field == "input" {
			b.fields[field] = json.RawMessage(strings.TrimSpace(f.String()))
		} else {
			b.fields[field], _ = json.Marshal(f.String())
		}
	}
	if b.kind == "tool_use" || b.kind == "server_tool_use" {
		input := b.fields["input"]
		if len(input) == 0 || input[0] != '{' || !json.Valid(input) {
			return nil, errInvalidStream
		}
	}
	if b.citations != nil {
		b.fields["citations"], _ = json.Marshal(b.citations)
	}
	if len(b.fragments) == 0 && b.citations == nil {
		return b.raw, nil
	}
	return json.Marshal(b.fields)
}
