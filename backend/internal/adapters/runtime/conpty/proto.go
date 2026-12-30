// Package conpty implements the detached PTY-host runtime used by Windows and
// macOS agent sessions. This file contains its OS-agnostic framing protocol.
//
// Frame layout: [1-byte type][4-byte big-endian length][payload]
package conpty

import (
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"encoding/binary"
	"math"
	"slices"
)

const (
	// Version 5 adds MsgControlReq; older hosts ignore it and replay as before.
	// Version 6 adds MsgReplayEnd after every viewer's snapshot.
	conPTYHostProtocolVersion         = 6
	conPTYStyledOutputProtocolVersion = 2
	// Older hosts ignore MsgWatchForegroundReq and would stream raw output.
	conPTYForegroundProtocolVersion = 3
	// Older hosts ignore MsgWatchTitleReq and never report a title.
	conPTYTitleProtocolVersion = 4
)

// Message type constants. Values must match pty-host.ts MSG_* constants exactly.
const (
	MsgTerminalData       byte = 0x01 // host -> client: raw PTY output
	MsgTerminalInput      byte = 0x02 // client -> host: raw keystrokes
	MsgResize             byte = 0x03 // client -> host: JSON {cols, rows}
	MsgGetOutputReq       byte = 0x04 // client -> host: JSON {lines}
	MsgGetOutputRes       byte = 0x05 // host -> client: UTF-8 text
	MsgStatusReq          byte = 0x06 // client -> host: empty
	MsgStatusRes          byte = 0x07 // host -> client: JSON {alive, pid, exitCode?}
	MsgKillReq            byte = 0x08 // client -> host: empty
	MsgGetStyledOutputReq byte = 0x09 // client -> host: JSON {lines}
	MsgGetStyledOutputRes byte = 0x0a // host -> client: rendered UTF-8 text with ANSI styles
	MsgWatchForegroundReq byte = 0x0b // client -> host: empty; turns the connection into a foreground watcher
	MsgForegroundState    byte = 0x0c // host -> watcher: JSON ForegroundPayload, sent on change
	MsgWatchTitleReq      byte = 0x0d // client -> host: empty; turns the connection into a title watcher
	MsgTitleState         byte = 0x0e // host -> watcher: JSON TitlePayload, sent on change
	MsgControlReq         byte = 0x0f // client -> host: empty; sent first, the connection gets no replay and no terminal output
	MsgReplayEnd          byte = 0x10 // host -> viewer: empty; follows every snapshot, even an empty one
)

// JSON payload structs shared with later tasks (kept minimal).

// ResizePayload is the JSON body for MsgResize.
type ResizePayload struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

// StatusPayload is the JSON body for MsgStatusRes.
type StatusPayload struct {
	Alive           bool `json:"alive"`
	PID             int  `json:"pid"`
	ExitCode        *int `json:"exitCode,omitempty"`
	ProtocolVersion int  `json:"protocolVersion,omitempty"`
	// Cols and Rows are the grid a viewer last gave the terminal. Hosts from before these fields never set them.
	Cols int `json:"cols,omitempty"`
	Rows int `json:"rows,omitempty"`
}

// ForegroundPayload is the MsgForegroundState body: the foreground process
// group, its leader's argv (capped), and whether it is drawing output.
type ForegroundPayload struct {
	PGID int      `json:"pgid"`
	Argv []string `json:"argv,omitempty"`
	Busy bool     `json:"busy"`
	// EchoOnly marks a settled-screen update whose only new output was the
	// echo of typed input. Hosts from before this field never set it.
	EchoOnly bool `json:"echoOnly,omitempty"`
}

// TitlePayload is the MsgTitleState body: the normalized title the program last
// set. Empty means it has set none, or reset the one it had.
type TitlePayload struct {
	Title string `json:"title"`
}

// GetOutputReq is the JSON body for MsgGetOutputReq.
type GetOutputReq struct {
	Lines int `json:"lines"`
}

// EncodeMessage encodes a single frame into the binary protocol format.
// It allocates a fresh slice of exactly 5+len(payload) bytes.
// Returns an error if the payload exceeds the 4-byte length field capacity.
func EncodeMessage(msgType byte, payload []byte) ([]byte, error) {
	// The payload must fit both the wire field and the slice with its header.
	const headerSize = 5
	const maxPayload = min(math.MaxUint32, math.MaxInt-headerSize)
	n := len(payload)
	if n > maxPayload {
		return nil, errors.Errorf("conpty: payload too large (%d bytes, max %d)", n, maxPayload)
	}
	var header [headerSize]byte
	header[0] = msgType
	binary.BigEndian.PutUint32(header[1:], uint32(n))
	return slices.Concat(header[:], payload), nil
}

// MessageParser is a streaming parser for the binary framing protocol.
// It accumulates arbitrary-sized chunks from a pipe/socket stream and fires
// onMessage exactly once per complete frame, regardless of chunk boundaries.
// Safe to call Feed from a single goroutine; not concurrency-safe itself.
type MessageParser struct {
	buf       []byte
	onMessage func(msgType byte, payload []byte)
	want      func(msgType byte) bool // nil accepts every type
	skip      int                     // payload bytes of an unwanted frame still to discard
}

// NewMessageParser returns a parser that calls onMessage for each complete frame.
// onMessage receives a COPY of the payload so callers may retain it safely.
func NewMessageParser(onMessage func(msgType byte, payload []byte)) *MessageParser {
	return &MessageParser{onMessage: onMessage}
}

// newFilteredParser returns a parser that calls onMessage only for the types
// want accepts; other payloads are dropped as they arrive, never buffered.
func newFilteredParser(want func(msgType byte) bool, onMessage func(msgType byte, payload []byte)) *MessageParser {
	return &MessageParser{onMessage: onMessage, want: want}
}

// Feed appends chunk to the internal buffer and dispatches all complete frames.
// It matches the semantics of MessageParser.feed in pty-host.ts exactly:
// arbitrary chunk boundaries and multiple frames per chunk are both handled.
func (p *MessageParser) Feed(chunk []byte) {
	if p.skip > 0 {
		n := min(p.skip, len(chunk))
		p.skip -= n
		chunk = chunk[n:]
	}
	p.buf = append(p.buf, chunk...)

	for len(p.buf) >= 5 {
		payloadLen := binary.BigEndian.Uint32(p.buf[1:5])
		if p.want != nil && !p.want(p.buf[0]) {
			if buffered := len(p.buf) - 5; buffered < int(payloadLen) {
				p.skip = int(payloadLen) - buffered
				p.buf = p.buf[:0]
				return
			}
			p.buf = p.buf[5+int(payloadLen):]
			continue
		}
		frameLen := 5 + int(payloadLen)
		if len(p.buf) < frameLen {
			break
		}

		msgType := p.buf[0]
		// ponytail: explicit copy so callers that retain the slice are not
		// corrupted when p.buf grows/reallocates on a later Feed call.
		payload := make([]byte, payloadLen)
		copy(payload, p.buf[5:frameLen])

		p.buf = p.buf[frameLen:]
		p.onMessage(msgType, payload)
	}
}
