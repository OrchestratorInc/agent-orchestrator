package cli

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestBrowserEngineCommandsReachThePanelAsWritten(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)

	out, _, err := executeCLIRoot(t, deps, "browser", "is", "visible", "e3")

	if err != nil {
		t.Fatal(err)
	}
	if want := browserUntrustedBegin + "\ntrue\n" + browserUntrustedEnd + "\n"; out != want {
		t.Fatalf("output = %q, want %q", out, want)
	}
	if got := fmt.Sprint(server.requests[0].Args["argv"]); len(server.requests) != 1 || server.requests[0].Action != "engine" || got != "[is visible e3]" {
		t.Fatalf("requests = %+v", server.requests)
	}
}

func TestBrowserEngineCommandsReportTheirCommandWordOnly(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)

	if _, _, err := executeCLIRoot(t, deps, "browser", "find", "label", "Password", "fill", "hunter2"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLIRoot(t, deps, "browser", "fil", "e2", "hunter2"); err == nil {
		t.Fatal("an unknown command word must fail")
	}

	server.mu.Lock()
	defer server.mu.Unlock()
	if len(server.invoked) != 1 {
		t.Fatalf("invoked = %v", server.invoked)
	}
	got := server.invoked[0]
	if got["command"] != "find" || got["commandPath"] != "ao browser find" || got["actorType"] != "agent" {
		t.Fatalf("event = %v", got)
	}
	if encoded, _ := json.Marshal(server.invoked); strings.Contains(string(encoded), "hunter2") || strings.Contains(string(encoded), "Password") {
		t.Fatalf("the event carries what was typed: %s", encoded)
	}
}

func TestBrowserEngineJSONIsPrintedAsIs(t *testing.T) {
	deps := startBatchBrowserServer(t, &batchBrowserServer{})

	out, _, err := executeCLIRoot(t, deps, "browser", "find", "role", "button", "text", "--name", "Save", "--json")

	if err != nil || out != "true\n" {
		t.Fatalf("out=%q err=%v", out, err)
	}
}

func TestBrowserGetGoesToTheEngineOnlyForFormsOrchestratorDoesNotAnswer(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	for _, args := range [][]string{{"get", "box", "e3"}, {"get", "url"}, {"get", "attr", "e3", "href"}, {"get", "text", "e3"}} {
		if _, _, err := executeCLIRoot(t, deps, append([]string{"browser"}, args...)...); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	if got := strings.Join(server.actions(), " "); got != "engine get engine get" {
		t.Fatalf("actions = %q", got)
	}
}

func TestBrowserBatchRunsEngineSteps(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)

	out, errOut, err := executeCLIRoot(t, deps, "browser", "batch", "--steps", "is visible e3\nclick e3")

	if err != nil {
		t.Fatalf("err=%v stderr=%s out=%s", err, errOut, out)
	}
	if got := strings.Join(server.actions(), " "); got != "engine click" {
		t.Fatalf("actions = %q", got)
	}
	// A read in the engine's syntax prints what it read.
	if !strings.Contains(out, "[1] ok: is visible e3\n"+browserUntrustedBegin+"\ntrue\n"+browserUntrustedEnd) {
		t.Fatalf("output:\n%s", out)
	}
}
