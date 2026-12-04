//go:build !windows

package e2e

import (
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// remindCLI runs the real `ao remind` against d from inside sessionID, the way
// an agent calls it from its shell.
func remindCLI(t *testing.T, d *daemon, sessionID string, args ...string) string {
	t.Helper()
	cmd := exec.Command(buildDaemon(t), append([]string{"remind"}, args...)...)
	cmd.Env = append(os.Environ(),
		"AO_SESSION_ID="+sessionID,
		"AO_DATA_DIR="+d.dataDir,
		"AO_RUN_FILE="+filepath.Join(d.dataDir, "running.json"),
		fmt.Sprintf("AO_PORT=%d", d.port),
		"AO_TELEMETRY_REMOTE=off",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("ao remind %v: %v\n%s", args, err, out)
	}
	return string(out)
}

func userMessagesContaining(s snapshot, needle string) []message {
	var out []message
	for _, m := range s.Messages {
		if m.Role == "user" && strings.Contains(m.Text, needle) {
			out = append(out, m)
		}
	}
	return out
}

// A follow-up scheduled with `ao remind` arrives in the scheduling session as
// one new completed turn, and only there. One scheduled by a session that is
// then killed never arrives anywhere.
func TestRemindDeliversIntoTheSchedulingSessionOnly(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	d := f.daemon
	owner, other := f.sessions["claude-code"], f.sessions["codex"]
	nonce := time.Now().UnixNano()
	ownerNote := fmt.Sprintf("remind-e2e owner %d", nonce)
	otherNote := fmt.Sprintf("remind-e2e killed %d", nonce)

	if out := remindCLI(t, d, owner, "--at", "+1m", "--name", "e2e", "--message", ownerNote); !strings.Contains(out, "scheduled rem_") {
		t.Fatalf("schedule owner: %s", out)
	}
	if out := remindCLI(t, d, other, "--at", "+1m", "--message", otherNote); !strings.Contains(out, "scheduled rem_") {
		t.Fatalf("schedule other: %s", out)
	}
	if out := remindCLI(t, d, owner, "ls"); !strings.Contains(out, "e2e") || strings.Contains(out, "killed") {
		t.Fatalf("owner ls shows another session's follow-up: %s", out)
	}
	if status, err := d.call("POST", "/sessions/"+other+"/kill", map[string]any{}, nil); err != nil || status >= 300 {
		t.Fatalf("kill other: status=%d err=%v\n%s", status, err, d.tailLog())
	}

	// Due after one minute; the scheduler ticks every 15 seconds.
	got := d.awaitConversation(owner, 2*time.Minute, "the follow-up turn", func(s snapshot) bool {
		delivered := userMessagesContaining(s, ownerNote)
		if len(delivered) != 1 {
			return false
		}
		turn, ok := s.turnByID(delivered[0].TurnID)
		return ok && turn.State == "completed"
	})
	if text := userMessagesContaining(got, ownerNote)[0].Text; !strings.Contains(text, "Scheduled follow-up") || !strings.Contains(text, "no human sent this message") {
		t.Fatalf("follow-up text = %q", text)
	}
	if leaked := userMessagesContaining(got, otherNote); len(leaked) != 0 {
		t.Fatalf("the killed session's follow-up reached the owner: %+v", leaked)
	}
	if out := remindCLI(t, d, owner, "ls"); !strings.Contains(out, "no pending follow-ups") {
		t.Fatalf("owner still has a pending follow-up: %s", out)
	}

	// The killed session's reminder may come due on a later tick than the
	// owner's, so wait for it on its own: it resolves without being delivered.
	deadline := time.Now().Add(time.Minute)
	for out := remindCLI(t, d, other, "ls"); !strings.Contains(out, "no pending follow-ups"); out = remindCLI(t, d, other, "ls") {
		if time.Now().After(deadline) {
			t.Fatalf("killed session still has a pending follow-up: %s\n%s", out, d.tailLog())
		}
		time.Sleep(time.Second)
	}
	// "No pending" is also what a delivered reminder looks like, so read the
	// killed session's conversation and fail if it cannot be read.
	var otherConversation snapshot
	d.mustCall("GET", "/sessions/"+other+"/conversation", http.StatusOK, nil, &otherConversation)
	if leaked := userMessagesContaining(otherConversation, otherNote); len(leaked) != 0 {
		t.Fatalf("follow-up delivered into a killed session: %+v", leaked)
	}
}
