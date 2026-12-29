//go:build !windows

package cloudsignin

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func TestSignInGivesAFreshLinkOnlyToASignedOutMachine(t *testing.T) {
	dir := t.TempDir()
	login := filepath.Join(dir, "cli-login.json")
	fake := filepath.Join(dir, "ao")
	script := `#!/bin/sh
[ "$*" = "login --events --for-account user_1" ] || exit 9
n=$(cat "` + dir + `/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "` + dir + `/n"
echo '{"event":"link","link":"https://auth.example/device","code":"CODE-'$n'","expiresInSeconds":300}'
while [ ! -e "` + dir + `/answer" ]; do sleep 0.02; done
cat "` + dir + `/answer"
`
	if err := os.WriteFile(fake, []byte(script), 0o700); err != nil { //nolint:gosec // the fake must be executable.
		t.Fatal(err)
	}
	owner, desktop := "user_1", ""
	service := &Service{DataDir: dir, Owner: func() string { return owner }, DesktopUser: func() string { return desktop },
		Executable: func() (string, error) { return fake, nil }}
	t.Cleanup(service.Close)
	refused := func(want domain.CloudSignInState, wantErr error) {
		t.Helper()
		if state, _ := service.State(); state != want {
			t.Fatalf("state = %s, want %s", state, want)
		}
		if _, err := service.Start(context.Background()); !errors.Is(err, wantErr) {
			t.Fatalf("start while %s = %v", want, err)
		}
	}
	owner = ""
	refused(domain.CloudSignInUnknown, ErrUnknownOwner)
	owner, desktop = "user_1", "user_1"
	refused(domain.CloudSignInSignedIn, ErrSignedIn)
	desktop = "user_2"
	refused(domain.CloudSignInOtherAccount, ErrOtherAccount)
	desktop = ""
	if err := os.WriteFile(login, []byte(`{"userId":"user_2"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	refused(domain.CloudSignInOtherAccount, ErrOtherAccount)
	if err := os.WriteFile(login, []byte(`{"userId":"user_1","refreshToken":"r"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	refused(domain.CloudSignInSignedIn, ErrSignedIn)
	// Expired: the owner can sign it in again.
	if err := os.WriteFile(login, []byte(`{"userId":"user_1","refreshToken":""}`), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, code := range []string{"CODE-1", "CODE-2"} {
		link, err := service.Start(context.Background())
		if err != nil || link.Code != code || time.Until(link.ExpiresAt) < 4*time.Minute {
			t.Fatalf("link = %+v, %v; want %s", link, err, code)
		}
	}
	if state, outcome := service.State(); state != domain.CloudSignInSignedOut || outcome != domain.CloudSignInPending {
		t.Fatalf("after a second link = %s %s; the first attempt's end must not settle the second", state, outcome)
	}
	if err := os.WriteFile(filepath.Join(dir, "answer"), []byte("{\"event\":\"failed\",\"reason\":\"wrong_account\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, outcome := service.State(); outcome == domain.CloudSignInWrongAccount {
			return
		}
		if time.Now().After(deadline) {
			_, outcome := service.State()
			t.Fatalf("outcome = %s", outcome)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
