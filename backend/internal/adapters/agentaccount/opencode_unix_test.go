//go:build !windows

package agentaccount

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestOpencodeReadAccountKillsHelperInProcessGroup: a CLI that leaves a helper
// behind in its process group must not leak it after the read returns.
func TestOpencodeReadAccountKillsHelperInProcessGroup(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("OPENCODE_DB", "")
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "helper.pid")
	bin := filepath.Join(dir, "opencode")
	script := "#!/bin/sh\nsleep 30 >/dev/null 2>&1 &\necho $! > '" + pidFile + "'\nprintf '%s\\n' '{\"data\":null}'\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
	probe := o.ReadAccount(context.Background(), "")
	if probe.IdentityErr != nil || probe.Identity.SignedIn {
		t.Fatalf("probe = %+v, want a signed-out answer", probe)
	}
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("read helper pid: %v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		t.Fatalf("helper pid = %q, want a positive pid", data)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("helper pid %d outlived the OpenCode read (kill err = %v)", pid, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
