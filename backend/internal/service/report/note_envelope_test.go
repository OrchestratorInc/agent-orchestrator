package report

import "testing"

func TestAppendNoteToUserMessageJoinsTheHiddenEnvelope(t *testing.T) {
	if got := AppendNoteToUserMessage("hi", ""); got != "hi" {
		t.Fatalf("empty note = %q", got)
	}
	if got, want := AppendNoteToUserMessage("hi", "Your repos now: web."), "hi\n\n<ao-worker-reports>\nYour repos now: web.\n</ao-worker-reports>"; got != want {
		t.Fatalf("note alone = %q, want %q", got, want)
	}
	withReports := "hi\n\n<ao-worker-reports>\nWhat's new:\n</ao-worker-reports>"
	if got, want := AppendNoteToUserMessage(withReports, "Your repos now: web."), "hi\n\n<ao-worker-reports>\nWhat's new:\nYour repos now: web.\n</ao-worker-reports>"; got != want {
		t.Fatalf("note with reports = %q, want %q", got, want)
	}
}
