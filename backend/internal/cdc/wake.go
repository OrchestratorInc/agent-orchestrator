package cdc

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"slices"
)

// SessionWakes reads a GET /api/v1/events stream until it ends. The channel
// gets a signal when the activity, termination or provisioning state of one of
// ids changes, and is closed with the stream.
func SessionWakes(stream io.ReadCloser, ids []string) <-chan struct{} {
	wake := make(chan struct{}, 1)
	go func() {
		defer close(wake)
		defer func() { _ = stream.Close() }()
		type state struct {
			Activity       *string `json:"activity"`
			IsTerminated   bool    `json:"isTerminated"`
			ProvisionState string  `json:"provisionState"`
		}
		last := map[string]state{}
		scanner := bufio.NewScanner(stream)
		scanner.Buffer(nil, 1<<20)
		for scanner.Scan() {
			data, ok := bytes.CutPrefix(scanner.Bytes(), []byte("data:"))
			var event struct {
				SessionID string `json:"sessionId"`
				Payload   state  `json:"payload"`
			}
			if !ok || json.Unmarshal(data, &event) != nil || !slices.Contains(ids, event.SessionID) || event.Payload.Activity == nil {
				continue
			}
			now := event.Payload
			if before, seen := last[event.SessionID]; seen && *before.Activity == *now.Activity && before.IsTerminated == now.IsTerminated && before.ProvisionState == now.ProvisionState {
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
