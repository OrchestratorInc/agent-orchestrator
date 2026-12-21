//go:build !windows

package persistenthost

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A provider can start a helper in its own session that inherits its output,
// as Codex does for npx MCP servers. Signalling the provider's process group
// misses that helper, which keeps the pipe open. Shutdown must still end the
// host: a host left alive keeps Codex's thread writer, so waking a hibernated
// chat fails with "already has an active writer" (#8632).
func TestShutdownEndsTheHostWhenAProviderHelperEscapesItsGroup(t *testing.T) {
	pidFile := t.TempDir() + "/escaped.pid"
	cfg := Config{
		SessionID: "escaping-helper", DataDir: t.TempDir(), Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_ESCAPING_HELPER=1", "AO_CHAT_HOST_ESCAPED_PID_FILE="+pidFile),
		Argv: []string{os.Args[0], "-test.run=TestEscapingProviderHelper"},
	}
	t.Cleanup(func() {
		if data, err := os.ReadFile(pidFile); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		_ = Shutdown(context.Background(), cfg.DataDir, cfg.SessionID)
	})
	transport, err := ConnectOrStart(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	d, err := readDescriptor(cfg.DataDir, cfg.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(pidFile); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the provider never started its helper")
		}
	}
	_ = transport.Stdin.Close()
	shutdownErr := Shutdown(context.Background(), cfg.DataDir, cfg.SessionID)
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		if err := syscall.Kill(d.PID, 0); errors.Is(err, syscall.ESRCH) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("chat host %d still running after Shutdown (Shutdown returned %v)", d.PID, shutdownErr)
		}
	}
	if shutdownErr != nil {
		t.Fatalf("Shutdown = %v, want the host stopped", shutdownErr)
	}
}

func TestRunTreatsACleanExitAsSuccessWhenAnEscapedHelperHoldsStderr(t *testing.T) {
	pidFile := t.TempDir() + "/escaped.pid"
	t.Cleanup(func() {
		if data, err := os.ReadFile(pidFile); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	})
	dataDir := t.TempDir()
	err := Run(context.Background(), Config{
		SessionID: "escaped-stderr", DataDir: dataDir, Workdir: dataDir, Protocol: ProtocolRaw,
		Env:  append(os.Environ(), "AO_CHAT_HOST_ESCAPING_HELPER=stderr", "AO_CHAT_HOST_ESCAPED_PID_FILE="+pidFile),
		Argv: []string{os.Args[0], "-test.run=^TestEscapingProviderHelper$"},
	})
	if err != nil {
		t.Fatalf("Run error = %v, want nil for a provider that exited 0", err)
	}
}

// TestEscapingProviderHelper is the provider for the tests above: it starts a
// helper in a new session holding its output, then waits to be killed, or
// exits 0 at once in "stderr" mode, where the helper holds only stderr.
func TestEscapingProviderHelper(t *testing.T) {
	mode := os.Getenv("AO_CHAT_HOST_ESCAPING_HELPER")
	if mode == "" {
		return
	}
	helper := exec.Command("sleep", "300")
	helper.Stderr = os.Stderr
	if mode != "stderr" {
		helper.Stdout = os.Stdout
	}
	helper.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := helper.Start(); err != nil {
		os.Exit(3)
	}
	_ = os.WriteFile(os.Getenv("AO_CHAT_HOST_ESCAPED_PID_FILE"), []byte(strconv.Itoa(helper.Process.Pid)), 0o600)
	if mode == "stderr" {
		os.Exit(0)
	}
	// A pending timer keeps the runtime from reporting a deadlock and exiting.
	time.Sleep(300 * time.Second)
}
