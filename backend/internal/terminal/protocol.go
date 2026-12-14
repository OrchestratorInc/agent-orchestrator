package terminal

import "encoding/json"

// The wire protocol is a single multiplexed JSON stream tagged by channel
// ("ch"), mirroring the legacy Node mux server so the existing xterm client can
// connect unchanged. One socket carries every logical stream:
//
//	ch "terminal" — per-pane byte stream, keyed by an opaque runtime handle id;
//	                "opened" may promise a "replay-end" marking where history ends
//	ch "subscribe" — the client opts into the session-state channel
//	ch "sessions"  — server-pushed session-state messages (CDC-fed)
//	ch "shell-agents" — agents running in shell terminals; the client sends
//	                    "subscribe", the server pushes "snapshot" frames
//	ch "panes"     — split panes for agents: the desktop sends "subscribe",
//	                 then "layout" frames as a session's tabs change and a
//	                 "result" for each "command" frame the server pushes
//	ch "system"    — liveness; ws-level ping/pong also runs underneath
//
// Terminal payloads are base64 in the Data field: PTY output is arbitrary bytes
// and need not be valid UTF-8, which a raw JSON string could not carry.
const (
	chTerminal    = "terminal"
	chSubscribe   = "subscribe"
	chSessions    = "sessions"
	chShellAgents = "shell-agents"
	chPanes       = "panes"
	chSystem      = "system"
)

// client message types (ch "terminal" unless noted).
const (
	msgOpen      = "open"
	msgData      = "data"
	msgResize    = "resize"
	msgClose     = "close"
	msgSubscribe = "subscribe" // ch "subscribe"
	msgPing      = "ping"      // ch "system"
	msgLayout    = "layout"    // ch "panes"
	msgResult    = "result"    // ch "panes"
)

// server message types.
const (
	msgOpened = "opened"
	// msgReplayEnd marks where the runtime's attach replay ends in a terminal's
	// data stream: data before it is history, data after it is live. Sent only
	// after an "opened" that carried ReplayBoundary, once per attach.
	msgReplayEnd = "replay-end"
	msgExited    = "exited"
	msgError     = "error"
	msgSnapshot  = "snapshot" // ch "sessions"
	msgPong      = "pong"     // ch "system"
	msgCommand   = "command"  // ch "panes"
	// msgResize is reused as a SERVER frame too: the daemon pushes the shared
	// PTY's authoritative grid (Cols/Rows) to every attached client so followers
	// render the exact grid the PTY is using instead of their own fitted size.
)

// Client roles for a terminal open. A single PTY has one grid; when several
// clients view it at once the "primary" (the desktop, the real workspace) drives
// that grid and secondaries follow, rendering the authoritative size (scaled to
// fit their screen) rather than shrinking the PTY. An unset role is treated as
// primary, so existing clients keep driving the size.
const (
	roleSecondary = "secondary"
)

// clientMsg is one inbound frame. Fields are shared across channels; which are
// populated depends on Ch/Type.
type clientMsg struct {
	Ch   string `json:"ch"`
	ID   string `json:"id,omitempty"`
	Type string `json:"type"`
	// Data is base64-encoded keystrokes for ch "terminal" / type "data".
	Data string `json:"data,omitempty"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
	// Force explicitly re-signals an unchanged grid for attach recovery. Normal
	// duplicate frames are ignored so they cannot trigger another TUI repaint.
	Force bool `json:"force,omitempty"`
	// Role is the client's role for a terminal "open" (see roleSecondary). Empty
	// means primary.
	Role string `json:"role,omitempty"`
	// Attach numbers a terminal "open" on this connection. The server echoes
	// it on that attach's "opened" and "replay-end", so a client that closed
	// and reopened the same id can tell them from frames the earlier attach
	// sent before the close reached the server. Zero means unnumbered.
	Attach uint64 `json:"attach,omitempty"`
	// SessionID and Layout are a ch "panes" / type "layout" report; a null
	// Layout means the window no longer shows the session.
	SessionID string          `json:"sessionId,omitempty"`
	Layout    json.RawMessage `json:"layout,omitempty"`
	// Result is a ch "panes" / type "result" answer to a command.
	Result json.RawMessage `json:"result,omitempty"`
}

// serverMsg is one outbound frame.
type serverMsg struct {
	Ch   string `json:"ch"`
	ID   string `json:"id,omitempty"`
	Type string `json:"type"`
	// Data is base64-encoded PTY output for ch "terminal" / type "data".
	Data string `json:"data,omitempty"`
	// Cols/Rows carry the authoritative PTY grid for ch "terminal" / type
	// "resize" (server-pushed; see msgResize).
	Cols  uint16 `json:"cols,omitempty"`
	Rows  uint16 `json:"rows,omitempty"`
	Error string `json:"error,omitempty"`
	// ReplayBoundary on an "opened" frame promises a "replay-end" frame after
	// the attach replay, so the client need not wait for the output to go
	// quiet to know the replay is over.
	ReplayBoundary bool `json:"replayBoundary,omitempty"`
	// Attach echoes the "open" frame's Attach on "opened" and "replay-end".
	Attach  uint64         `json:"attach,omitempty"`
	Session *sessionUpdate `json:"session,omitempty"`
	// Agents is the ch "shell-agents" snapshot, already JSON-encoded.
	Agents json.RawMessage `json:"agents,omitempty"`
	// Command is a ch "panes" request for the window, already JSON-encoded.
	Command json.RawMessage `json:"command,omitempty"`

	// raw holds a data frame's PTY output until the writer encodes it into
	// Data, so consecutive queued output for one terminal can be merged.
	raw []byte
}

// sessionUpdate is the ch "sessions" payload: a single CDC change projected to
// the fields a client needs to refresh its view. It deliberately omits the raw
// change_log payload blob; the client refetches detail over the REST surface.
type sessionUpdate struct {
	Seq       int64  `json:"seq"`
	ProjectID string `json:"projectId"`
	SessionID string `json:"sessionId,omitempty"`
	EventType string `json:"eventType"`
}
