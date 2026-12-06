package cdc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"slices"
	"time"
)

const streamHandshake = 500 * time.Millisecond

// OpenSessionWakes reads the stream open returns with SessionWakes. It returns
// nil when open fails or has not returned within 0.5 s, or within half the time
// left before ctx's deadline; an open stream lasts until ctx ends.
func OpenSessionWakes(ctx context.Context, ids []string, open func(context.Context) (io.ReadCloser, error)) <-chan struct{} {
	handshake := streamHandshake
	if deadline, ok := ctx.Deadline(); ok {
		handshake = min(handshake, time.Until(deadline)/2)
	}
	ctx, cancel := context.WithCancel(ctx)
	timer := time.AfterFunc(handshake, cancel)
	stream, err := open(ctx)
	if !timer.Stop() || err != nil {
		cancel()
		if err == nil {
			_ = stream.Close()
		}
		return nil
	}
	return SessionWakes(closeWith{stream, cancel}, ids)
}

type closeWith struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c closeWith) Close() error {
	c.cancel()
	return c.ReadCloser.Close()
}

// SessionWakes reads a GET /api/v1/events stream until it ends. The channel
// gets a signal when the activity, termination or provisioning state of one of
// ids changes, and is closed with the stream.
func SessionWakes(stream io.ReadCloser, ids []string) <-chan struct{} {
	wake := make(chan struct{}, 1)
	go func() {
		defer close(wake)
		defer func() { _ = stream.Close() }()
		type state struct {
			activity, provision string
			terminated          bool
		}
		last := map[string]state{}
		scanner := bufio.NewScanner(stream)
		scanner.Buffer(nil, 1<<20)
		for scanner.Scan() {
			data, ok := bytes.CutPrefix(scanner.Bytes(), []byte("data:"))
			var event struct {
				SessionID string `json:"sessionId"`
				Payload   struct {
					Activity       *string `json:"activity"`
					IsTerminated   bool    `json:"isTerminated"`
					ProvisionState *string `json:"provisionState"`
				} `json:"payload"`
			}
			if !ok || json.Unmarshal(data, &event) != nil || !slices.Contains(ids, event.SessionID) || event.Payload.Activity == nil {
				continue
			}
			before, seen := last[event.SessionID]
			now := state{*event.Payload.Activity, before.provision, event.Payload.IsTerminated}
			if event.Payload.ProvisionState != nil {
				now.provision = *event.Payload.ProvisionState
			}
			if seen && now == before {
				continue
			}
			last[event.SessionID] = now
			select {
			case wake <- struct{}{}:
			default:
			}
		}
	}()
	return wake
}
