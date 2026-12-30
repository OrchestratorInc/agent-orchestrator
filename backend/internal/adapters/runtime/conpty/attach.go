// attach.go - conpty Attach: a loopback Stream over the B3 pty-host.
// It dials the session's loopback host and speaks the B1 framing protocol directly. The host replays
// the scrollback Snapshot as the first MsgTerminalData on connect, so a fresh
// Read naturally yields the repaint first.
package conpty

import (
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"context"
	"encoding/json"
	"io"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.Attacher = (*Runtime)(nil)

// Attach opens a fresh attach Stream for the session by dialing its loopback
// pty-host. rows/cols size the host's PTY from birth when known (a MsgResize is
// sent right after connect). ctx cancellation closes the Stream.
func (r *Runtime) Attach(ctx context.Context, handle ports.RuntimeHandle, rows, cols uint16) (ports.Stream, error) {
	sess, err := r.resolveWithEvidence(ctx, handle.ID)
	if err != nil {
		return nil, errors.Errorf("conpty: resolve session %q for attach: %w", handle.ID, err)
	}
	if sess == nil {
		return nil, errors.Errorf("conpty: session %q not found", handle.ID)
	}
	conn, err := dialHost(sess.addr, dialTimeout)
	if err != nil {
		return nil, errors.Errorf("conpty: dial host for %q: %w", handle.ID, err)
	}

	pipe := newBytePipe()
	s := &loopbackStream{conn: conn, pr: pipe, pw: pipe}

	// Pump host frames: MsgTerminalData payloads go into the pipe that Read
	// drains. The first such frame is the scrollback snapshot, so the replay
	// arrives before any live output.
	go s.pump()

	// ctx cancellation must terminate the stream (mirrors the unix/windows
	// spawn paths closing the PTY on ctx.Done).
	go func() {
		<-ctx.Done()
		_ = s.Close()
	}()

	if rows > 0 && cols > 0 {
		if err := s.Resize(rows, cols); err != nil {
			_ = s.Close()
			return nil, err
		}
	}
	// A detached host deliberately survives its child for scrollback. Ask for
	// the child status on every attach so a pane opened after process exit gets
	// the same definitive exit signal as a pane that observed the live event.
	statusFrame, _ := EncodeMessage(MsgStatusReq, nil)
	if _, err := conn.Write(statusFrame); err != nil {
		_ = s.Close()
		return nil, err
	}
	return s, nil
}

// TerminalReplay reads what a viewer attaching now would see, without giving the terminal a size.
func (r *Runtime) TerminalReplay(ctx context.Context, handle ports.RuntimeHandle) (ports.TerminalReplay, error) {
	sess, err := r.resolveWithEvidence(ctx, handle.ID)
	if err != nil {
		return ports.TerminalReplay{}, errors.Errorf("conpty: resolve session %q for replay: %w", handle.ID, err)
	}
	if sess == nil {
		return ports.TerminalReplay{}, errors.Errorf("conpty: session %q not found", handle.ID)
	}
	status, _, err := clientStatusContext(ctx, sess.addr)
	if err != nil {
		return ports.TerminalReplay{}, errors.Errorf("conpty: read the size of %q: %w", handle.ID, err)
	}
	stream, err := r.Attach(ctx, handle, 0, 0)
	if err != nil {
		return ports.TerminalReplay{}, err
	}
	defer func() { _ = stream.Close() }()
	reader, ok := stream.(interface {
		ReadReplayBoundary(p []byte) (int, bool, error)
	})
	if !ok {
		return ports.TerminalReplay{}, errors.New("conpty: this stream does not mark the end of its replay")
	}
	replay := ports.TerminalReplay{Cols: status.Cols, Rows: status.Rows}
	buf := make([]byte, 32*1024)
	for {
		n, end, err := reader.ReadReplayBoundary(buf)
		replay.Data = append(replay.Data, buf[:n]...)
		if end || errors.Is(err, ports.ErrRuntimeProcessExited) {
			return replay, nil
		}
		if err != nil {
			return ports.TerminalReplay{}, errors.Errorf("conpty: read the replay of %q: %w", handle.ID, err)
		}
	}
}

// loopbackStream is a ports.Stream backed by a single loopback connection to the
// pty-host. The pump goroutine reframes host output into a bytePipe so Read
// presents a plain byte stream (all buffered output per Read); Write/Resize
// encode client frames onto the conn.
type loopbackStream struct {
	conn io.ReadWriteCloser
	pr   *bytePipe
	pw   *bytePipe

	closeOnce sync.Once
}

// pump reads framed host messages and writes MsgTerminalData payloads into the
// pipe. It closes the pipe when the connection ends so Read returns EOF.
func (s *loopbackStream) pump() {
	processExited := false
	parser := NewMessageParser(func(msgType byte, payload []byte) {
		switch msgType {
		case MsgTerminalData:
			// Write blocks once the pipe is full, preserving back-pressure and order.
			_, _ = s.pw.Write(payload)
		case MsgReplayEnd:
			s.pw.MarkReplayEnd()
		case MsgStatusRes:
			// Hosts before protocol 6 send no MsgReplayEnd; every host answers this after the snapshot.
			s.pw.MarkReplayEnd()
			var status StatusPayload
			if json.Unmarshal(payload, &status) == nil && !status.Alive {
				processExited = true
			}
		}
	})
	buf := make([]byte, 32*1024)
	for {
		n, err := s.conn.Read(buf)
		if n > 0 {
			parser.Feed(buf[:n])
			if processExited {
				_ = s.conn.Close()
				_ = s.pw.CloseWithError(ports.ErrRuntimeProcessExited)
				return
			}
		}
		if err != nil {
			_ = s.pw.CloseWithError(err)
			return
		}
	}
}

func (s *loopbackStream) Read(p []byte) (int, error) { return s.pr.Read(p) }

// ReadReplayBoundary reads like Read and reports, once, where the attach replay ends.
func (s *loopbackStream) ReadReplayBoundary(p []byte) (int, bool, error) {
	return s.pr.ReadReplayBoundary(p)
}

func (s *loopbackStream) Write(p []byte) (int, error) {
	frame, err := EncodeMessage(MsgTerminalInput, p)
	if err != nil {
		return 0, err
	}
	if _, err := s.conn.Write(frame); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (s *loopbackStream) Resize(rows, cols uint16) error {
	payload, _ := json.Marshal(ResizePayload{Cols: int(cols), Rows: int(rows)})
	frame, err := EncodeMessage(MsgResize, payload) // small JSON payload, never overflows uint32
	if err != nil {
		return err
	}
	_, err = s.conn.Write(frame)
	return err
}

// Close closes the conn and the pipe. Idempotent. Closing the conn unblocks
// pump's Read, which then closes the pipe-writer too; closing both here makes
// Close safe to call directly (e.g. on ctx cancel) without waiting for pump.
func (s *loopbackStream) Close() error {
	var err error
	s.closeOnce.Do(func() {
		err = s.conn.Close()
		_ = s.pw.Close()
		_ = s.pr.Close()
	})
	return err
}
