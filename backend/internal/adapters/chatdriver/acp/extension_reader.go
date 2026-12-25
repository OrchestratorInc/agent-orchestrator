package acp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Claude reads PDFs up to 20 MB, and its adapter sends each one twice in base64.
const maxACPFrameSize = 64 << 20

var errACPFrameTooLarge = errors.New("ACP frame exceeds 64 MiB limit")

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
	maxFrame := r.maxFrame
	if maxFrame <= 0 {
		maxFrame = maxACPFrameSize
	}
	frame := make([]byte, 0, min(maxFrame, r.reader.Size()))
	for {
		fragment, err := r.reader.ReadSlice('\n')
		if len(frame)+len(fragment) > maxFrame {
			return nil, errACPFrameTooLarge
		}
		frame = append(frame, fragment...)
		switch {
		case err == nil:
			return frame, nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		default:
			return frame, err
		}
	}
}

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/="

// withoutFileData empties strings that hold a file in base64. AO never shows them,
// and decoding them is costly.
func withoutFileData(frame []byte) []byte {
	var kept []byte
	for {
		part, rest, more := bytes.Cut(frame, []byte(`"`))
		if len(part) <= 1<<20 || len(bytes.Trim(part, base64Alphabet)) > 0 {
			kept = append(kept, part...)
		}
		if !more {
			return kept
		}
		kept = append(kept, '"')
		frame = rest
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
