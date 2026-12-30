package acp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

const maxACPFrameSize = 10 * 1024 * 1024

var errACPFrameLimit = errors.New("ACP frame exceeds configured byte limit")

var errACPFrameTooLarge = errors.New("ACP frame exceeds 10 MiB limit")

// extensionMethodReader aliases explicitly configured legacy method names into
// ACP's underscore extension namespace. The SDK owns JSON-RPC requests and
// responses; the wire transport delivers updates with replay backpressure.
type extensionMethodReader struct {
	reader     *bufio.Reader
	aliases    map[string]string
	buffered   []byte
	pendingErr error
	maxFrame   int
}

func newExtensionMethodReader(reader io.Reader, aliases map[string]string) io.Reader {
	if len(aliases) == 0 {
		return reader
	}
	cloned := make(map[string]string, len(aliases))
	for method, alias := range aliases {
		cloned[method] = alias
	}
	return &extensionMethodReader{
		reader: bufio.NewReader(reader), aliases: cloned, maxFrame: maxACPFrameSize,
	}
}

func (r *extensionMethodReader) Read(dst []byte) (int, error) {
	if len(r.buffered) == 0 {
		line, err := r.readFrame()
		if len(line) == 0 {
			return 0, err
		}
		r.buffered = r.rewrite(line)
		r.pendingErr = err
	}
	n := copy(dst, r.buffered)
	r.buffered = r.buffered[n:]
	if len(r.buffered) == 0 && r.pendingErr != nil {
		err := r.pendingErr
		r.pendingErr = nil
		return n, err
	}
	return n, nil
}

func (r *extensionMethodReader) readFrame() ([]byte, error) {
	limit := r.maxFrame
	if limit <= 0 {
		limit = maxACPFrameSize
	}
	frame, err := readACPFrame(r.reader, limit)
	if errors.Is(err, errACPFrameLimit) {
		return nil, errACPFrameTooLarge
	}
	return frame, err
}

func readACPFrame(reader *bufio.Reader, limit int) ([]byte, error) {
	frame := make([]byte, 0, reader.Size())
	for {
		fragment, err := reader.ReadSlice('\n')
		if limit > 0 && len(frame)+len(fragment) > limit {
			return nil, errors.Errorf("%w: %d", errACPFrameLimit, limit)
		}
		frame = append(frame, fragment...)
		if err == nil || !errors.Is(err, bufio.ErrBufferFull) {
			return frame, err
		}
	}
}

func (r *extensionMethodReader) rewrite(line []byte) []byte {
	trimmed := bytes.TrimSpace(line)
	var envelope map[string]json.RawMessage
	if json.Unmarshal(trimmed, &envelope) != nil {
		return line
	}
	var method string
	if json.Unmarshal(envelope["method"], &method) != nil {
		return line
	}
	alias, ok := r.aliases[method]
	if !ok {
		return line
	}
	encodedMethod, _ := json.Marshal(alias)
	envelope["method"] = encodedMethod
	encoded, err := json.Marshal(envelope)
	if err != nil {
		return line
	}
	return append(encoded, '\n')
}
