package anthropicnative

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

func TestCheckpointResume(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("private checkpoint storage requires POSIX permissions")
	}
	ctx, dir := t.Context(), t.TempDir()
	const id, origin, model = "chat-1", "https://api.anthropic.com", "model"
	save := func(history []Message) error { return SaveCheckpoint(ctx, dir, id, origin, model, history) }
	resume := func() ([]Message, error) { return ResumeCheckpoint(ctx, dir, id, origin, model) }
	history := []Message{{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"start"}`)}}, {Role: "assistant", Content: []json.RawMessage{json.RawMessage(`{"type":"thinking", "signature":"x<&>", "future":9007199254740993}`), json.RawMessage(`{"type":"tool_use","id":"tool_1","name":"write","input":{}}`)}}}
	for _, result := range []string{"", `{"type":"tool_result","tool_use_id":"tool_1","content":"pending","status":"running"}`} {
		if result != "" {
			history = append(history, Message{Role: "user", Content: []json.RawMessage{json.RawMessage(result)}})
		}
		if err := save(history); err != nil {
			t.Fatal(err)
		}
		if got, err := resume(); got != nil || !errors.Is(err, ErrPendingTools) {
			t.Fatalf("ambiguous resume = %v, %v", got, err)
		}
	}
	if err := save(history[:1]); err == nil {
		t.Fatal("rewound pending call")
	}
	history = append(history, Message{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"tool_result","tool_use_id":"tool_1","content":"written"}`)}})
	if err := save(history); err != nil {
		t.Fatal(err)
	}
	got, err := resume()
	if err != nil || !reflect.DeepEqual(got, history) {
		t.Fatalf("resume changed raw history: %s, %v", got, err)
	}
	for _, binding := range [][2]string{{origin, "other"}, {"http://127.0.0.1:9090", model}} {
		if got, err := ResumeCheckpoint(ctx, dir, id, binding[0], binding[1]); got != nil || err == nil {
			t.Fatal("resumed different binding")
		}
		if err := SaveCheckpoint(ctx, dir, id, binding[0], binding[1], history); err == nil {
			t.Fatal("rebound existing checkpoint")
		}
	}
}

type interruptAtStaging struct {
	context.Context
	folder string
}

func (c interruptAtStaging) Err() error {
	staging, err := filepath.Glob(filepath.Join(c.folder, ".part-*"))
	if err != nil {
		return err
	}
	for _, p := range staging {
		if filepath.Base(p) != ".part-crashed" {
			return context.Canceled
		}
	}
	return c.Context.Err()
}

func TestCheckpointInterruptedWriteAndConfinement(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	hist := []Message{{Role: "user", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"old"}`)}}}
	save := func(ctx context.Context, dir, id string) error {
		return SaveCheckpoint(ctx, dir, id, "origin", "model", hist)
	}
	if runtime.GOOS == "windows" {
		if err := save(ctx, dir, "chat"); !errors.Is(err, errors.ErrUnsupported) {
			t.Fatalf("insecure storage allowed: %v", err)
		}
		return
	}
	if err := save(ctx, dir, "chat"); err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(dir, checkpointDirectory)
	if st, err := os.Stat(filepath.Join(folder, "chat.json")); err != nil || st.Mode().Perm() != 0600 {
		t.Fatalf("checkpoint permissions: %v %v", st, err)
	}
	if st, err := os.Stat(folder); err != nil || st.Mode().Perm() != 0700 {
		t.Fatalf("directory permissions: %v %v", st, err)
	}
	if err := os.WriteFile(filepath.Join(folder, ".part-crashed"), []byte(`{"v":`), 0600); err != nil {
		t.Fatal(err)
	}
	next := append([]Message(nil), hist...)
	next = append(next, Message{Role: "assistant", Content: []json.RawMessage{json.RawMessage(`{"type":"text","text":"new"}`)}})
	interrupted := interruptAtStaging{Context: ctx, folder: folder}
	if err := SaveCheckpoint(interrupted, dir, "chat", "origin", "model", next); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
	if got, err := ResumeCheckpoint(ctx, dir, "chat", "origin", "model"); err != nil || !reflect.DeepEqual(got, hist) {
		t.Fatalf("resumed partial file: %v %v", got, err)
	}
	for _, id := range []string{"../outside", ".", `..\outside`, ""} {
		if err := save(ctx, dir, id); err == nil {
			t.Fatalf("accepted id %q", id)
		}
	}
	if err := save(ctx, "", "chat"); err == nil {
		t.Fatal("accepted missing AO directory")
	}
	other := t.TempDir()
	if err := os.Symlink(folder, filepath.Join(other, checkpointDirectory)); err != nil {
		t.Fatal(err)
	}
	if err := save(ctx, other, "escape"); err == nil {
		t.Fatal("followed checkpoint directory symlink")
	}
}
