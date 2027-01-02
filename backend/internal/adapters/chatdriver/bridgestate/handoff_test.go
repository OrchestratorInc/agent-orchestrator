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

func TestMergeTranscriptKeepsChatRowsAndAddsLaterTurns(t *testing.T) {
	user := func(text, id string) TranscriptRow { return TranscriptRow{Role: "user", Text: text, ID: id} }
	agent := func(text, id string) TranscriptRow { return TranscriptRow{Role: "agent", Text: text, ID: id} }
	for _, tt := range []struct {
		name                    string
		saved, logged, appended []TranscriptRow
	}{
		{
			name:     "a question Chat saved but the transcript never logged",
			saved:    []TranscriptRow{user("deploy it", ""), agent("Checked the config.\n\nWhich region?\n- EU\n- US", "")},
			logged:   []TranscriptRow{user("deploy it", "u1"), agent("Checked the config.", "a1"), user("EU", "u2"), agent("Deployed.", "a2")},
			appended: []TranscriptRow{user("EU", "u2"), agent("Deployed.", "a2")},
		},
		{
			name:     "a question answered in Terminal without a new prompt",
			saved:    []TranscriptRow{user("deploy it", ""), agent("Which region?", "")},
			logged:   []TranscriptRow{user("deploy it", "u1"), agent("Deployed.", "a2")},
			appended: []TranscriptRow{agent("Deployed.", "a2")},
		},
		{
			name:   "imported rows that lost their IDs",
			saved:  []TranscriptRow{user("one", ""), agent("first", ""), user("two", ""), agent("second", "")},
			logged: []TranscriptRow{user("one", "u1"), agent("first", "a1"), user("two", "u2"), agent("second", "a2")},
		},
		{
			name:     "a Terminal turn that repeats the last Chat turn",
			saved:    []TranscriptRow{user("run the tests", ""), agent("they pass", "")},
			logged:   []TranscriptRow{user("run the tests", "u1"), agent("they pass", "a1"), user("run the tests", "u2"), agent("they pass", "a2")},
			appended: []TranscriptRow{user("run the tests", "u2"), agent("they pass", "a2")},
		},
		{
			name:     "a failed Chat prompt the provider never logged",
			saved:    []TranscriptRow{user("retry", ""), user("retry", ""), agent("done", "")},
			logged:   []TranscriptRow{user("retry", "u1"), agent("done", "a1"), user("next", "u2"), agent("ok", "a2")},
			appended: []TranscriptRow{user("next", "u2"), agent("ok", "a2")},
		},
		{
			name:     "a failed Chat prompt sent again in Terminal",
			saved:    []TranscriptRow{user("ship it", ""), user("status", ""), agent("ready", "")},
			logged:   []TranscriptRow{user("status", "u1"), agent("ready", "a1"), user("ship it", "u2"), agent("shipped", "a2")},
			appended: []TranscriptRow{user("ship it", "u2"), agent("shipped", "a2")},
		},
		{
			name:   "one Chat reply made of several answers",
			saved:  []TranscriptRow{user("explain", ""), agent("Part one.\n\nPart two.", "")},
			logged: []TranscriptRow{user("explain", "u1"), agent("Part one.", "a1"), agent("Part two.", "a2")},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			want := append(slices.Clone(tt.saved), tt.appended...)
			got := mergeTranscript(tt.saved, tt.logged)
			if !slices.Equal(got, want) {
				t.Fatalf("merged = %+v, want %+v", got, want)
			}
			if again := mergeTranscript(got, tt.logged); !slices.Equal(again, want) {
				t.Fatalf("merged twice = %+v, want %+v", again, want)
			}
		})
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
