package conpty

import (
	"regexp"
	"runtime"
)

// Answer mode 2026 before a following DA1, which ends startup probing in Perplexity.
//
// Shells ask DA1 at startup and wait for the reply: fish 4.1+ sends ESC [ c and
// stalls for 2 s, then warns, when none arrives. The desktop pane deliberately
// forwards only a few of xterm.js's replies (colour reports and cursor
// position), and the surface's emulator discards its replies, so before this no
// one answered. Answering in the host works with no client attached, while the
// desktop is still replaying, and with --surface=lazy.
//
// The host is the only answerer: a client's own DA1 reply (the phone's WebView
// xterm forwards everything it generates, including replies to replayed
// scrollback) is dropped, so a program never reads two answers.
//
// Windows ConPTY answers DA1 inside conhost before the query reaches us, so the
// host stays out of it there.
var answersDeviceAttributes = runtime.GOOS != "windows"

// da1Reply is what xterm.js answers: a VT100 with Advanced Video Option.
var da1Reply = []byte("\x1b[?1;2c")

const (
	modeReplyLimit = 64
	da1Reserve     = 4
)

var (
	syncSetReply   = []byte("\x1b[?2026;1$y")
	syncResetReply = []byte("\x1b[?2026;2$y")
)

var deviceReplies = regexp.MustCompile(`^(?:\x1b\[\?(?:[0-9;]*c|2026;[0-4]\$y))+$`)

func (m *modeTracker) queueReply(reply []byte) {
	select {
	case m.replies <- reply:
	default:
	}
}

func (h *host) writeDeviceReplies() {
	for {
		select {
		case <-h.shutdownC:
			return
		case reply := <-h.deviceReplyC:
			if _, exited := h.cfg.PTY.ExitCode(); !exited {
				_, _ = h.cfg.PTY.Write(reply)
			}
		}
	}
}
