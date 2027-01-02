package session

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/nativetransfer"
)

type transcriptWriter struct {
	ctx       context.Context
	dst       io.Writer
	remaining int64
}

func (w *transcriptWriter) Write(p []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(len(p)) > w.remaining {
		return 0, nativetransfer.ErrTooLarge
	}
	n, err := w.dst.Write(p)
	w.remaining -= int64(n)
	return n, err
}

func (s *Service) packMoveTranscript(ctx context.Context, t cloudTranscripts, rec domain.SessionRecord, project domain.ProjectRecord, preview bool) (MoveTranscript, error) {
	var buf bytes.Buffer
	var dst io.Writer = &buf
	if preview {
		dst = io.Discard
	}
	var rawBytes int64
	compress := func(write func(io.Writer) error) error {
		buf.Reset()
		zw := gzip.NewWriter(&transcriptWriter{ctx, dst, int64(cloudUploadMaxBytes)})
		raw := &transcriptWriter{ctx, zw, CloudTranscriptMaxBytes}
		if err := write(raw); err != nil {
			return err
		}
		rawBytes = CloudTranscriptMaxBytes - raw.remaining
		return zw.Close()
	}
	var id string
	err := compress(func(w io.Writer) error {
		var err error
		id, err = t.WriteCloudTranscript(ctx, rec, project, w, CloudTranscriptMaxBytes)
		return err
	})
	if !errors.Is(err, nativetransfer.ErrTooLarge) || (rec.Harness != domain.HarnessClaudeCode && rec.Harness != domain.HarnessCodex) {
		return MoveTranscript{AgentSessionID: id, Gzip: buf.Bytes(), rawBytes: rawBytes}, err
	}
	f, err := os.CreateTemp(s.dataDir, ".move-transcript-*")
	if err != nil {
		return MoveTranscript{}, err
	}
	if os.Remove(f.Name()) != nil {
		defer func() { _ = os.Remove(f.Name()) }()
	}
	defer func() { _ = f.Close() }()
	const maxSourceBytes = 1 << 30
	id, err = t.WriteCloudTranscript(ctx, rec, project, &transcriptWriter{ctx, f, maxSourceBytes}, maxSourceBytes)
	if err != nil {
		return MoveTranscript{}, err
	}
	omitted, err := nativetransfer.FitCloudImages(ctx, f, CloudTranscriptMaxBytes, compress)
	if err != nil {
		return MoveTranscript{}, err
	}
	return MoveTranscript{AgentSessionID: id, Gzip: buf.Bytes(), rawBytes: rawBytes, ImagesOmitted: omitted}, nil
}
