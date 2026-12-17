package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestSessionKeepAwakeOnCloud(t *testing.T) {
	f := newCloudFake(t)
	noDeadline := false
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		if path != "/orgs/org_team/sessions/s1/keep-awake" {
			return false
		}
		if r.Method == http.MethodDelete || noDeadline {
			_, _ = io.WriteString(w, `{"sessionId":"s1"}`)
			return true
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"sessionId": "s1", "keepAwakeUntil": "2026-12-05T14:00:00Z"})
		return true
	}
	out, err := f.run(t, "session", "keep-awake", "s1", "--for", "90m")
	if err != nil || !strings.Contains(out, "session s1 kept awake until") {
		t.Fatalf("keep-awake = %q, %v", out, err)
	}
	last := f.requests[len(f.requests)-1]
	if last.method != http.MethodPost || last.body["minutes"] != float64(90) {
		t.Fatalf("request %+v", last)
	}
	out, err = f.run(t, "session", "keep-awake", "s1", "--off")
	if err != nil || !strings.Contains(out, "pauses when idle again") || f.requests[len(f.requests)-1].method != http.MethodDelete {
		t.Fatalf("--off = %q, %v", out, err)
	}
	noDeadline = true
	if out, err := f.run(t, "session", "keep-awake", "s1"); err == nil || strings.Contains(out, "pauses when idle") {
		t.Fatalf("a start answered without a deadline: %q %v", out, err)
	}
	noDeadline = false
	for _, args := range [][]string{{"--for", "2m"}, {"--for", "25h"}, {"--for", "90s"}, {"--off", "--for", "1h"}} {
		if _, err := f.run(t, append([]string{"session", "keep-awake", "s1"}, args...)...); err == nil {
			t.Fatalf("%v: no usage error", args)
		}
	}
}

func TestSessionKeepAwakeNeedsCloud(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, (&fakeClock{}).deps(), "session", "keep-awake", "s1")
	if err == nil || !strings.Contains(err.Error(), "--host cloud") {
		t.Fatalf("local keep-awake: %v", err)
	}
}
