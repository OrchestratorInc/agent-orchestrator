package persistenthost

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestACPPromptJournalReplaysResetsAndEnforcesQuota(t *testing.T) {
	path := filepath.Join(t.TempDir(), "prompt.journal")
	journal, err := openACPPromptJournal(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = journal.close(context.Background()) })
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("journal permissions = %v", info.Mode().Perm())
	}
	var spans []acpJournalSpan
	for _, frame := range [][]byte{[]byte("one\n"), []byte("two\n")} {
		span, err := journal.append(context.Background(), frame)
		if err != nil {
			t.Fatal(err)
		}
		spans = append(spans, span)
	}
	var replay bytes.Buffer
	for _, span := range spans {
		if err := journal.replayTo(context.Background(), &replay, span); err != nil {
			t.Fatal(err)
		}
	}
	if replay.String() != "one\ntwo\n" {
		t.Fatalf("replay = %q", replay.String())
	}
	if err := journal.reset(context.Background()); err != nil {
		t.Fatal(err)
	}
	replay.Reset()
	if err := journal.replayTo(context.Background(), &replay, acpJournalSpan{}); err != nil || replay.Len() != 0 {
		t.Fatalf("reset replay = %q, err=%v", replay.String(), err)
	}
	journal.size = maxACPJournalBytes
	if _, err := journal.append(context.Background(), []byte("overflow\n")); !errors.Is(err, errACPJournalFull) {
		t.Fatalf("quota error = %v", err)
	}
}

func TestClaudeReplayUntilMatchingResultCommit(t *testing.T) {
	ctx := t.Context()
	j, err := openACPPromptJournal(ctx, filepath.Join(t.TempDir(), "prompt"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = j.close(context.Background()) }()
	r := claudeRelay{journal: j}
	send := func(line string) []byte {
		data, _, err := r.clientFrame(ctx, []byte(line))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	receive := func(line string) {
		if _, err := r.providerFrame(ctx, []byte(line+"\n")); err != nil {
			t.Fatal(err)
		}
	}
	send(`{"type":"ao_prompt","turn":"a","data":{"type":"user","uuid":"a"}}`)
	receive(`{"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion"}}`)
	answer := `{"type":"ao_answer","id":"q","data":{"type":"control_response"},"detail":{"action":"decline"}}`
	if len(send(answer)) == 0 || len(send(answer)) != 0 {
		t.Fatal("answer must reach Claude once")
	}
	send(`{"type":"ao_steer","id":"b","turn":"a","data":{"type":"user","uuid":"b"}}`)
	receive(`{"type":"result","uuid":"old","user_message_uuids":["a"],"queued_turn_count":1}`)
	receive(`{"type":"result","uuid":"final","user_message_uuids":["b"],"queued_turn_count":0}`)
	send(`{"type":"ao_ack","id":"old"}`)
	var replay bytes.Buffer
	if err := r.replay(ctx, &replay); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"AskUserQuestion", "decline", "final"} {
		if !bytes.Contains(replay.Bytes(), []byte(want)) {
			t.Fatalf("missing %s in %s", want, replay.String())
		}
	}
	if bytes.Contains(replay.Bytes(), []byte("old")) {
		t.Fatal("replayed a superseded result")
	}
	send(`{"type":"ao_ack","id":"final"}`)
	if j.size != 0 || r.turn != "" {
		t.Fatal("result did not release the prompt")
	}
}

func TestClaudeRelayTracksIdlePermissionsAndFiltersForeignResults(t *testing.T) {
	ctx := t.Context()
	j, err := openACPPromptJournal(ctx, filepath.Join(t.TempDir(), "prompt"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = j.close(context.Background()) }()
	r := claudeRelay{journal: j}
	send := func(line string) ([]byte, []byte) {
		t.Helper()
		provider, client, err := r.clientFrame(ctx, []byte(line))
		if err != nil {
			t.Fatal(err)
		}
		return provider, client
	}
	receive := func(line string) bool {
		t.Helper()
		retained, err := r.providerFrame(ctx, []byte(line+"\n"))
		if err != nil {
			t.Fatal(err)
		}
		return retained
	}

	if receive(`{"type":"control_request","request_id":"idle-1","request":{"subtype":"can_use_tool","tool_name":"Bash"}}`) {
		t.Fatal("idle control_request should not be journaled")
	}
	if prov, receipt := send(`{"type":"ao_answer","id":"idle-1","data":{"type":"control_response"}}`); len(prov) == 0 || len(receipt) == 0 {
		t.Fatal("idle permission answer was dropped")
	}
	if j.size != 0 {
		t.Fatalf("idle permission answer polluted journal: size=%d", j.size)
	}

	receive(`{"type":"control_request","request_id":"bg-open","request":{"subtype":"can_use_tool","tool_name":"Read"}}`)
	send(`{"type":"ao_prompt","turn":"u1","data":{"type":"user","uuid":"u1"}}`)
	if prov, _ := send(`{"type":"ao_answer","id":"bg-open","data":{"type":"control_response"}}`); len(prov) == 0 {
		t.Fatal("ao_prompt cleared an open background permission request")
	}
	receive(`{"type":"result","uuid":"u1-res","user_message_uuids":["u1"],"queued_turn_count":0}`)
	if r.skipped || r.result != "u1-res" {
		t.Fatalf("matching user turn result not committed: skipped=%v result=%q", r.skipped, r.result)
	}
	send(`{"type":"ao_ack","id":"u1-res"}`)

	for _, tc := range []struct {
		name        string
		turnID      string
		cycleResult string
		turnResult  string
	}{
		{"queued=1", "u-q1", `{"type":"result","uuid":"cycle-q1","queued_turn_count":1}`, `{"type":"result","uuid":"turn-q1","user_message_uuids":["u-q1"],"queued_turn_count":0}`},
		{"queued=0", "u-q0", `{"type":"result","uuid":"cycle-q0","queued_turn_count":0}`, `{"type":"result","uuid":"turn-q0","user_message_uuids":["u-q0"],"queued_turn_count":0}`},
		{"queued absent + legacy turn result", "u-na", `{"type":"result","uuid":"cycle-na"}`, `{"type":"result","uuid":"turn-na"}`},
	} {
		receive(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"cyc"}}}`)
		send(`{"type":"ao_prompt","turn":"` + tc.turnID + `","data":{"type":"user","uuid":"` + tc.turnID + `"}}`)
		receive(tc.cycleResult)
		if !r.skipped || r.result != "" {
			t.Fatalf("%s: self-started cycle result committed user turn: skipped=%v result=%q", tc.name, r.skipped, r.result)
		}
		receive(tc.turnResult)
		if r.skipped || r.result == "" {
			t.Fatalf("%s: user turn result not committed: skipped=%v result=%q", tc.name, r.skipped, r.result)
		}
		send(`{"type":"ao_ack","id":"` + r.result + `"}`)
	}
}
