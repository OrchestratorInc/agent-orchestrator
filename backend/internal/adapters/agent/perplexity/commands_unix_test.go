//go:build !windows

package perplexity

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func startCommand(t *testing.T, folder string) (stopped func(time.Duration) bool) {
	t.Helper()
	cmd := exec.Command("sleep", "30")
	cmd.Dir = folder
	// Perplexity gives a command an id that is not its session's.
	cmd.Env = append(os.Environ(), "PWD="+folder, "PERPLEXITY_TASK_ID=77e36692-1ad0-4976-b81f-a157649ffc18")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() { _ = cmd.Process.Kill(); <-exited })
	return func(wait time.Duration) bool {
		select {
		case <-exited:
			return true
		case <-time.After(wait):
			return false
		}
	}
}

func TestStopSessionCommandsEndsOnlyItsFoldersCommands(t *testing.T) {
	t.Setenv(homeEnv, t.TempDir())
	workspace := t.TempDir()
	ours, other := startCommand(t, workspace), startCommand(t, t.TempDir())
	if err := stopSessionCommands(context.Background(), firstID, workspace); err != nil {
		t.Fatal(err)
	}
	if !ours(5 * time.Second) {
		t.Fatal("the session's command is still running")
	}
	if other(200 * time.Millisecond) {
		t.Fatal("another folder's command was stopped")
	}
}

func TestStopSessionCommandsLeavesASharedFolderAlone(t *testing.T) {
	home, workspace := t.TempDir(), t.TempDir()
	t.Setenv(homeEnv, home)
	live := filepath.Join(home, ".perplexity", "computer", "runtime", "prod", "live")
	if err := os.MkdirAll(live, 0o700); err != nil {
		t.Fatal(err)
	}
	entry := `{"task":{"id":"` + secondID + `"},"cwd":"` + workspace + `"}`
	if err := os.WriteFile(filepath.Join(live, secondID+".json"), []byte(entry), 0o600); err != nil {
		t.Fatal(err)
	}
	lock, err := os.Create(filepath.Join(live, secondID+".lock"))
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	command := startCommand(t, workspace)
	if err := stopSessionCommands(context.Background(), firstID, workspace); err != nil {
		t.Fatal(err)
	}
	if command(200 * time.Millisecond) {
		t.Fatal("a command was stopped while another session used the folder")
	}
	_ = lock.Close()
	if err := stopSessionCommands(context.Background(), firstID, workspace); err != nil {
		t.Fatal(err)
	}
	if !command(5 * time.Second) {
		t.Fatal("a killed terminal's leftover file kept the command running")
	}
}

func TestFolderCommandsReadsPSOutput(t *testing.T) {
	const marker = " PERPLEXITY_TASK_ID=77e36692-1ad0-4976-b81f-a157649ffc18"
	out := "  41 sh -c sleep 9 PWD=/ws/sub OLDPWD=/ws" + marker + "\n  42 sh PWD=/ws2" + marker + "\n  43 vim PWD=/ws\n"
	if pids, shared := folderCommands(psProcesses(out), "/ws"); len(pids) != 1 || pids[0] != 41 || shared {
		t.Fatalf("pids = %v, shared = %v", pids, shared)
	}
	if _, shared := folderCommands(psProcesses(out+"44 perplexity computer exec --json - PWD=/ws\n"), "/ws"); !shared {
		t.Fatal("a running exec in the folder was missed")
	}
}
