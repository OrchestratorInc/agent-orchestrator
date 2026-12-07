package cdc

import (
	"io"
	"testing"
)

func TestSessionWakesSignalsOnlyWhenAWatchedSessionChangesState(t *testing.T) {
	reader, writer := io.Pipe()
	wakes := SessionWakes(reader, []string{"ao-2"})
	send := func(lines ...string) {
		for _, line := range append(lines, ":\n") {
			if _, err := io.WriteString(writer, line); err != nil {
				t.Fatal(err)
			}
		}
	}
	woke := func() bool {
		select {
		case <-wakes:
			return true
		default:
			return false
		}
	}
	const idle = "data: {\"sessionId\":\"ao-2\",\"type\":\"session_updated\",\"payload\":{\"activity\":\"idle\",\"isTerminated\":false,\"provisionState\":\"ready\"}}\n\n"

	if send(idle); !woke() {
		t.Fatal("the first state of a watched session must wake the wait")
	}
	send(idle,
		"data: {\"sessionId\":\"ao-2\",\"type\":\"session_updated\",\"payload\":{\"activity\":\"idle\",\"isTerminated\":false,\"conversationId\":\"c-1\"}}\n\n",
		idle,
		"data: {\"sessionId\":\"ao-2\",\"type\":\"session_updated\",\"payload\":{\"id\":\"ao-2\"}}\n\n",
		"data: {\"sessionId\":\"ao-2\",\"type\":\"session_updated\",\"payload\":{\"id\":\"ao-2\",\"terminalTitle\":\"vim\"}}\n\n",
		"data: {\"sessionId\":\"ao-3\",\"type\":\"session_updated\",\"payload\":{\"activity\":\"active\"}}\n\n",
		"event: heartbeat\ndata: {}\n\n")
	if woke() {
		t.Fatal("an unchanged state, also from an event that leaves out the provisioning state, a payload with no state, another session or a heartbeat must not wake the wait")
	}
	if send("data: {\"sessionId\":\"ao-2\",\"type\":\"session_updated\",\"payload\":{\"activity\":\"active\",\"isTerminated\":false,\"provisionState\":\"ready\"}}\n\n"); !woke() {
		t.Fatal("a change of activity must wake the wait")
	}
	_ = writer.Close()
	if _, open := <-wakes; open {
		t.Fatal("the channel must close when the stream ends")
	}
}
