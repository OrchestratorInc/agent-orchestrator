package conpty

import (
	"io"
	"sync"
)

// maxPipeBuffered bounds output buffered between the host connection and the
// attach stream's reader; past it the writer waits, so back-pressure still
// reaches the pty-host.
const maxPipeBuffered = 1 << 20

// bytePipe is an in-memory pipe whose Read returns all output buffered so far
// (up to len(p)). io.Pipe hands the reader one Write at a time, so every small
// pty-host frame became its own read and, downstream, its own WebSocket
// message; under a burst that is thousands of tiny messages.
//
// It also carries one position in the stream: where the attach replay ends
// (MarkReplayEnd), which ReadReplayBoundary reports in order with the bytes.
type bytePipe struct {
	mu      sync.Mutex
	changed *sync.Cond
	buf     []byte
	err     error // set once closed; Read returns it after the buffer drains
	// mark is the replay boundary's offset into buf, or -1 when none is
	// pending. marked makes the boundary one-shot.
	mark   int
	marked bool
}

func newBytePipe() *bytePipe {
	p := &bytePipe{mark: -1}
	p.changed = sync.NewCond(&p.mu)
	return p
}

// MarkReplayEnd records that every byte written so far is replay and every
// later byte is live. Only the first call counts.
func (p *bytePipe) MarkReplayEnd() {
	p.mu.Lock()
	if !p.marked && p.err == nil {
		p.marked = true
		p.mark = len(p.buf)
		p.changed.Broadcast()
	}
	p.mu.Unlock()
}

func (p *bytePipe) Write(b []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for p.err == nil && len(p.buf) >= maxPipeBuffered {
		p.changed.Wait()
	}
	if p.err != nil {
		return 0, io.ErrClosedPipe
	}
	p.buf = append(p.buf, b...)
	p.changed.Broadcast()
	return len(b), nil
}

func (p *bytePipe) Read(b []byte) (int, error) {
	for {
		n, _, err := p.ReadReplayBoundary(b)
		if n > 0 || err != nil || len(b) == 0 {
			return n, err
		}
	}
}

// ReadReplayBoundary is Read that never returns bytes from both sides of the
// replay boundary. replayEnd reports, once, that every byte returned so far
// was replay; it can come with n == 0 when the boundary is reached with
// nothing more buffered (an empty replay, or one already read), so the reader
// learns it without waiting for live output.
func (p *bytePipe) ReadReplayBoundary(b []byte) (n int, replayEnd bool, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for len(p.buf) == 0 && p.mark != 0 && p.err == nil {
		p.changed.Wait()
	}
	if p.mark == 0 {
		p.mark = -1
		return 0, true, nil
	}
	if len(p.buf) == 0 {
		return 0, false, p.err
	}
	avail := p.buf
	if p.mark > 0 {
		avail = avail[:p.mark]
	}
	n = copy(b, avail)
	p.buf = p.buf[n:]
	if p.mark > 0 {
		p.mark -= n
		if p.mark == 0 {
			p.mark = -1
			replayEnd = true
		}
	}
	if len(p.buf) == 0 {
		p.buf = nil
	}
	p.changed.Broadcast()
	return n, replayEnd, nil
}

// CloseWithError ends the pipe; buffered output is still delivered before err.
func (p *bytePipe) CloseWithError(err error) error {
	if err == nil {
		err = io.EOF
	}
	p.mu.Lock()
	if p.err == nil {
		p.err = err
	}
	p.changed.Broadcast()
	p.mu.Unlock()
	return nil
}

func (p *bytePipe) Close() error { return p.CloseWithError(io.EOF) }
