package cli

import (
	"bytes"
	"net/http"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func TestBrowserActionPrintsChangeReport(t *testing.T) {
	block := func(lines ...string) string {
		return browserUntrustedBegin + "\n" + strings.Join(lines, "\n") + "\n" + browserUntrustedEnd + "\n"
	}
	tests := []struct {
		name   string
		change map[string]any
		want   string
	}{
		{
			name: "changed",
			change: map[string]any{
				"status": "changed", "changed": float64(1), "added": float64(1), "removed": float64(0),
				"lines":   []any{`~ button "Seat 1 selected" [ref=e3] (was: button "Select seat 1")`, `+ button "Pay ₹300" [ref=e8]`},
				"omitted": float64(2), "waitedMs": float64(40),
			},
			want: "Browser click completed.\nPage changes (1 changed, 1 added):\n" +
				block(`~ button "Seat 1 selected" [ref=e3] (was: button "Select seat 1")`, `+ button "Pay ₹300" [ref=e8]`) +
				"2 more change lines not shown; run `ao browser snapshot` to read the whole page.\n",
		},
		{
			name: "replaced",
			change: map[string]any{
				"status": "replaced", "changed": float64(2), "added": float64(826), "removed": float64(684),
				"url": "http://localhost:5173/movie", "waitedMs": float64(90),
			},
			want: "Browser click completed.\nMost of the page changed (2 changed, 826 added, 684 removed); run `ao browser snapshot` to read it.\n" +
				"The page URL is now:\n" + block("http://localhost:5173/movie"),
		},
		{
			name:   "unchanged with an in-page URL change",
			change: map[string]any{"status": "unchanged", "waitedMs": float64(512), "url": "http://localhost:5173/#seats"},
			want: "Browser click completed.\nNo page change seen within 0.5 s.\nThe page URL is now:\n" +
				block("http://localhost:5173/#seats"),
		},
		{
			name:   "navigated",
			change: map[string]any{"status": "navigated", "url": "http://localhost:5173/next", "waitedMs": float64(3)},
			want:   "Browser click completed.\nThe page navigated; run `ao browser snapshot` to read it:\n" + block("http://localhost:5173/next"),
		},
		{
			name:   "unavailable",
			change: map[string]any{"status": "unavailable", "reason": "Orchestrator could not read the page after the action."},
			want:   "Browser click completed.\nNo change report: Orchestrator could not read the page after the action.\n",
		},
		{
			name:   "navigating",
			change: map[string]any{"status": "navigating", "waitedMs": float64(1040)},
			want: "Browser click completed.\nA navigation started and was still waiting for the server after 1.0 s; " +
				"run `ao browser snapshot`, which waits for the new page.\n",
		},
		{
			name: "changed while the page was still loading",
			change: map[string]any{
				"status": "changed", "added": float64(1), "stillLoading": true, "waitedMs": float64(1020),
				"lines": []any{`+ StaticText "Please wait, while we load the seats"`},
			},
			want: "Browser click completed.\nPage changes (1 added):\n" +
				block(`+ StaticText "Please wait, while we load the seats"`) +
				"The page was still loading or changing after 1.0 s; run `ao browser snapshot` to read it once it settles.\n",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var output bytes.Buffer
			cmd := &cobra.Command{}
			cmd.SetOut(&output)
			if err := writeBrowserResult(cmd, "click", map[string]any{"clicked": true, "change": test.change}); err != nil {
				t.Fatal(err)
			}
			if output.String() != test.want {
				t.Fatalf("output =\n%s\nwant\n%s", output.String(), test.want)
			}
		})
	}
}

func TestBrowserActPrintsChangeInsteadOfMatchingCaveat(t *testing.T) {
	var output bytes.Buffer
	cmd := &cobra.Command{}
	cmd.SetOut(&output)
	err := writeBrowserResult(cmd, "act", map[string]any{
		"outcome": "matched", "resolvedRef": "e3",
		"candidate": map[string]any{"role": "button", "name": "Select seat 1"},
		"change": map[string]any{
			"status": "changed", "added": float64(1),
			"lines": []any{`+ button "Pay ₹300" [ref=e8]`},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	text := output.String()
	if !strings.Contains(text, "Page changes (1 added):\n"+browserUntrustedBegin+"\n+ button \"Pay ₹300\" [ref=e8]\n") {
		t.Fatalf("act output has no change report:\n%s", text)
	}
	if strings.Contains(text, "element matching is not proof") {
		t.Fatalf("the change report already shows the effect:\n%s", text)
	}
}

func TestBrowserSnapshotSaysWhenThePageHadNotSettled(t *testing.T) {
	tests := []struct {
		name   string
		result map[string]any
		want   string
	}{
		{
			name:   "settled",
			result: map[string]any{"text": `- heading "Seats"`, "settle": map[string]any{"waitedMs": float64(160)}},
			want:   browserUntrustedBegin + "\n- heading \"Seats\"\n" + browserUntrustedEnd + "\n",
		},
		{
			name:   "still loading",
			result: map[string]any{"text": `- heading "Seats"`, "settle": map[string]any{"waitedMs": float64(5010), "busy": "loading"}},
			want: "The page was still loading after 5.0 s; this snapshot may be incomplete.\n" +
				browserUntrustedBegin + "\n- heading \"Seats\"\n" + browserUntrustedEnd + "\n",
		},
		{
			name: "navigation pending, delta",
			result: map[string]any{
				"kind": "unchanged", "revision": float64(3), "baseRevision": float64(3),
				"settle": map[string]any{"waitedMs": float64(5000), "busy": "navigation"},
			},
			want: "A navigation was still waiting for the server after 5.0 s; this snapshot shows the page before it.\n" +
				"Snapshot unchanged since revision 3 (now revision 3).\n",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var output bytes.Buffer
			cmd := &cobra.Command{}
			cmd.SetOut(&output)
			if err := writeBrowserResult(cmd, "snapshot", test.result); err != nil {
				t.Fatal(err)
			}
			if output.String() != test.want {
				t.Fatalf("output =\n%s\nwant\n%s", output.String(), test.want)
			}
		})
	}
}

func TestBrowserSnapshotsAskThePageToSettle(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	for _, args := range [][]string{
		{"browser", "snapshot"},
		{"browser", "snapshot", "--interactive", "--delta"},
		{"browser", "click", "e2"},
	} {
		if _, _, err := executeCLI(t, deps, args...); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	for _, request := range server.requests {
		if got, want := request.Args["settle"] == true, request.Action == "snapshot"; got != want {
			t.Errorf("%s asked to settle = %v, want %v (args %#v)", request.Action, got, want, request.Args)
		}
	}
}

func TestBrowserPageActionsAskForChangeReports(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	for _, args := range [][]string{
		{"browser", "click", "e2"},
		{"browser", "fill", "e2", "ada@example.test"},
		{"browser", "press", "Enter"},
		{"browser", "get", "url"},
		{"browser", "snapshot"},
		{"browser", "hover", "e2"},
	} {
		if _, _, err := executeCLI(t, deps, args...); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	want := map[string]bool{"click": true, "fill": true, "press": true, "get": false, "snapshot": false, "hover": false}
	for _, request := range server.requests {
		if got := request.Args["reportChanges"] == true; got != want[request.Action] {
			t.Errorf("%s asked for a change report = %v, want %v (args %#v)", request.Action, got, want[request.Action], request.Args)
		}
	}
}

func TestBrowserBatchShowsStepChangeReports(t *testing.T) {
	server := &batchBrowserServer{respond: func(body browserCommandRequestDTO) (int, string) {
		if body.Action == "click" {
			return http.StatusOK, `{"clicked":true,"change":{"status":"changed","added":1,"lines":["+ button \"Pay ₹300\" [ref=e8]"]}}`
		}
		return 0, ""
	}}
	deps := startBatchBrowserServer(t, server)
	out, errOut, err := executeCLI(t, deps, "browser", "batch", "--steps", "click e3\nhover e4")
	if err != nil {
		t.Fatalf("err=%v stderr=%s out=%s", err, errOut, out)
	}
	want := "[1] ok: click e3\nBrowser click completed.\nPage changes (1 added):\n" +
		browserUntrustedBegin + "\n+ button \"Pay ₹300\" [ref=e8]\n" + browserUntrustedEnd + "\n[2] ok: hover e4\n"
	if !strings.Contains(out, want) {
		t.Fatalf("output =\n%s\nwant it to contain\n%s", out, want)
	}
	// A step without a change report stays one line.
	if strings.Contains(out, "Browser hover completed") {
		t.Fatalf("hover echoed its output:\n%s", out)
	}
}
