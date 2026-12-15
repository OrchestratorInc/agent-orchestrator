package cli

import (
	"errors"
	"strings"
	"testing"
)

func TestAppHighlight(t *testing.T) {
	setBrowserIdentity(t)
	cfg := setConfigEnv(t)
	capture := &browserRequestCapture{}
	srv := browserCLIServer(t, capture)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "app", "highlight", "add-project", "--note", "Click here to add a project")
	if err != nil || strings.TrimSpace(out) != "not_visible" {
		t.Fatalf("highlight err=%v stderr=%s stdout=%q", err, errOut, out)
	}
	if capture.body.Action != "app-highlight" || capture.body.Args["target"] != "add-project" || capture.body.Args["note"] != "Click here to add a project" || capture.capability != "capability-1" {
		t.Fatalf("command = %#v capability=%q", capture.body, capture.capability)
	}

	capture.actions = nil
	for _, args := range [][]string{
		{"app", "highlight", "#sidebar"},
		{"app", "highlight", "board", "--note", strings.Repeat("x", appHighlightNoteMax+1)},
	} {
		var usage usageError
		if _, _, err := executeCLI(t, deps, args...); !errors.As(err, &usage) {
			t.Fatalf("%v: err=%v, want usage error", args, err)
		}
	}
	if len(capture.actions) != 0 {
		t.Fatalf("usage errors reached the daemon: %v", capture.actions)
	}
}
