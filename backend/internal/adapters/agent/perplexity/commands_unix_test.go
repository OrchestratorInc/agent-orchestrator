//go:build !windows

package perplexity

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func startCommand(t *testing.T, folder string) (stopped func(time.Duration) bool) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// Not `sleep`: macOS hides the environment of its own programs from the lookup.
	cmd := exec.Command(executable)
	cmd.Dir = folder
	// Perplexity gives a command an id that is not its session's.
	cmd.Env = append(os.Environ(), fakeCommandEnv+"=1", "PWD="+folder, "PERPLEXITY_TASK_ID=77e36692-1ad0-4976-b81f-a157649ffc18")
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
	workspace = filepath.Join(workspace, "sub")
	if err := os.Mkdir(workspace, 0o700); err != nil {
		t.Fatal(err)
	}
	entry := `{"task":{"id":"` + secondID + `"},"cwd":"` + filepath.Dir(workspace) + `"}`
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

func TestFolderCommandsComparesWholeFolders(t *testing.T) {
	const marker = "PERPLEXITY_TASK_ID=77e36692-1ad0-4976-b81f-a157649ffc18"
	block := func(environ ...string) []byte {
		fields := append([]string{"/bin/sh\x00\x00", "sh", "-c", "PWD=/ws x"}, environ...)
		return append([]byte{3, 0, 0, 0}, strings.Join(fields, "\x00")+"\x00"...)
	}
	var processes []localProcess
	for pid, environ := range [][]string{
		{"PWD=/ws/sub", marker}, {"PWD=/tmp", "OLDPWD=/ws", marker},
		{"PWD=/ws backup", marker}, {"PWD=/ws2", marker}, {"NOTE= PWD=/ws", marker}, {"PWD=/ws"},
	} {
		args, env, ok := parseProcArgs(block(environ...))
		if !ok || len(args) != 3 {
			t.Fatalf("args = %q, %v", args, ok)
		}
		processes = append(processes, localProcess{pid: pid, args: args, environ: env})
	}
	if pids, shared := folderCommands(processes, "/ws"); !slices.Equal(pids, []int{0, 1}) || shared {
		t.Fatalf("pids = %v, shared = %v", pids, shared)
	}
	running := localProcess{pid: 9, args: []string{"perplexity", "computer", "exec", "--json"}, environ: []string{"PWD=/ws"}}
	for folder, want := range map[string]bool{"/ws": true, "/ws/sub": true, "/ws2": false} {
		if _, shared := folderCommands(append(processes, running), folder); shared != want {
			t.Fatalf("exec in /ws shares %s = %v, want %v", folder, shared, want)
		}
	}
}
