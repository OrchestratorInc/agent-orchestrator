package bridgestate

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

const (
	handoffTestNativeID = "92a74ac6-347b-44eb-bba5-3f41ebc1a8c6"
	handoffTestOtherID  = "19cdaf87-9bb6-4518-a44c-a939e694ec64"
)

func TestPrepareSessionStateRefreshesMatchingCheckpoint(t *testing.T) {
	stateDir, workspace := t.TempDir(), t.TempDir()
	first := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		NativeModel: "model-one", NativeEffort: "high",
		Transcript: []TranscriptRow{{Role: "user", Text: "first prompt"}, {Role: "agent", Text: "first answer"}},
	}
	if err := PrepareSessionState(stateDir, first); err != nil {
		t.Fatal(err)
	}
	second := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		NativeModel: "model-two", NativeEffort: "low",
		Transcript: []TranscriptRow{{Role: "user", Text: "second prompt"}, {Role: "agent", Text: "second answer"}},
	}
	if err := PrepareSessionState(stateDir, second); err != nil {
		t.Fatal(err)
	}
	if err := PrepareSessionState(stateDir, second); err != nil {
		t.Fatal(err)
	}
	got, err := readHandoffState(stateDir, handoffTestNativeID)
	if err != nil {
		t.Fatal(err)
	}
	want := append(slices.Clone(first.Transcript), second.Transcript...)
	if !slices.Equal(got.Transcript, want) || got.NativeModel != "model-two" || got.NativeEffort != "low" {
		t.Fatalf("refreshed state = %+v, want transcript %+v with model-two/low", got, want)
	}
}

func TestPrepareSessionStateRejectsConflictingCheckpoint(t *testing.T) {
	stateDir, workspace := t.TempDir(), t.TempDir()
	original := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		Transcript: []TranscriptRow{{Role: "user", Text: "kept"}},
	}
	if err := PrepareSessionState(stateDir, original); err != nil {
		t.Fatal(err)
	}
	conflict := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestOtherID,
		Transcript: []TranscriptRow{{Role: "user", Text: "rejected"}},
	}
	if err := PrepareSessionState(stateDir, conflict); !errors.Is(err, os.ErrExist) {
		t.Fatalf("conflicting checkpoint error = %v, want os.ErrExist", err)
	}
	got, err := readHandoffState(stateDir, handoffTestNativeID)
	if err != nil || !slices.Equal(got.Transcript, original.Transcript) {
		t.Fatalf("checkpoint after conflict = %+v, err=%v", got, err)
	}
}

func TestPrepareSessionStateRefreshesLegacyDirectoryInPlace(t *testing.T) {
	stateDir, workspace := t.TempDir(), t.TempDir()
	legacyDir := filepath.Join(stateDir, "sessions", handoffTestNativeID)
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	original := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		NativeModel: "model-one",
		Transcript:  []TranscriptRow{{Role: "user", Text: "legacy prompt"}, {Role: "agent", Text: "legacy answer"}},
	}
	data, err := json.Marshal(original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "session.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	refresh := original
	refresh.NativeModel = "model-two"
	refresh.Transcript = []TranscriptRow{{Role: "user", Text: "terminal prompt"}}
	if err := PrepareSessionState(stateDir, refresh); err != nil {
		t.Fatal(err)
	}
	got, err := readHandoffState(stateDir, handoffTestNativeID)
	if err != nil {
		t.Fatal(err)
	}
	want := append(slices.Clone(original.Transcript), refresh.Transcript...)
	if got.NativeModel != "model-two" || !slices.Equal(got.Transcript, want) {
		t.Fatalf("legacy refreshed state = %+v, want transcript %+v with model-two", got, want)
	}
	hashedDir, ok := SessionDir(stateDir, handoffTestNativeID)
	if !ok {
		t.Fatal("native session ID was rejected")
	}
	if _, err := os.Stat(filepath.Join(hashedDir, "session.json")); !os.IsNotExist(err) {
		t.Fatalf("legacy refresh created a hashed checkpoint: %v", err)
	}
}

func TestReplaceNativeSessionTranscriptDropsRowsTheTranscriptDoesNotHave(t *testing.T) {
	stateDir, workspace := t.TempDir(), t.TempDir()
	stale := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		Transcript: []TranscriptRow{{Role: "user", Text: "dropped prompt"}, {Role: "agent", Text: "dropped answer"}},
	}
	if err := PrepareNativeSessionState(stateDir, stale); err != nil {
		t.Fatal(err)
	}
	whole := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		Transcript: []TranscriptRow{{Role: "user", Text: "kept prompt", ID: "turn-1"}, {Role: "agent", Text: "kept answer", ID: "answer-1"}},
	}
	if err := ReplaceNativeSessionTranscript(stateDir, whole); err != nil {
		t.Fatal(err)
	}
	got, err := readHandoffState(stateDir, handoffTestNativeID)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Transcript, whole.Transcript) {
		t.Fatalf("replaced transcript = %+v, want %+v", got.Transcript, whole.Transcript)
	}
}

func TestPrepareSessionStateKeepsRepeatedTextWithDistinctTurnIDs(t *testing.T) {
	stateDir, workspace := t.TempDir(), t.TempDir()
	first := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		Transcript: []TranscriptRow{{Role: "user", Text: "run the tests", ID: "turn-1"}, {Role: "agent", Text: "they pass", ID: "answer-1"}},
	}
	if err := PrepareNativeSessionState(stateDir, first); err != nil {
		t.Fatal(err)
	}
	repeat := NativeSessionState{
		ID: handoffTestNativeID, Cwd: workspace, NativeID: handoffTestNativeID,
		Transcript: []TranscriptRow{{Role: "user", Text: "run the tests", ID: "turn-1"}, {Role: "agent", Text: "they pass", ID: "answer-1"},
			{Role: "user", Text: "run the tests", ID: "turn-2"}, {Role: "agent", Text: "they pass", ID: "answer-2"}},
	}
	if err := PrepareNativeSessionState(stateDir, repeat); err != nil {
		t.Fatal(err)
	}
	got, err := readHandoffState(stateDir, handoffTestNativeID)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.Transcript, repeat.Transcript) {
		t.Fatalf("merged transcript = %+v, want %+v", got.Transcript, repeat.Transcript)
	}
}
