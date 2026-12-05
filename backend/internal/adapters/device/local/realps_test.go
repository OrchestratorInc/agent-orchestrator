//go:build !windows

package local

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// TestRealPSHelperProcess is not a test: the tests below run this binary
// under another name (an emulator's qemu, adb) and it waits there, so the
// machine's real ps sees a process with that program and those arguments.
func TestRealPSHelperProcess(t *testing.T) {
	if os.Getenv("AO_REAL_PS_HELPER") != "1" {
		t.Skip("helper process only")
	}
	_, _ = io.Copy(io.Discard, os.Stdin) // until the test closes stdin
	os.Exit(0)
}

// startAs runs this test binary as a program called name with args after
// "--" (which the test flags stop at), through shell when one is given. It
// returns the pid of the program itself.
func startAs(t *testing.T, name, shell string, args ...string) int {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// A directory with a space, as an SDK under "Android SDK" has.
	dir := filepath.Join(t.TempDir(), "Android SDK")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(dir, name)
	if err := os.Symlink(self, program); err != nil {
		t.Fatal(err)
	}
	argv := append([]string{program, "-test.run=^TestRealPSHelperProcess$", "--"}, args...)
	var cmd *exec.Cmd
	if shell != "" {
		// The trailing ":" keeps the shell from exec'ing the program, so the
		// shell stays its parent, as an agent's shell is.
		cmd = exec.Command(shell, "-c", `"$@"; :`, "sh")
		cmd.Args = append(cmd.Args, argv...)
	} else {
		cmd = exec.Command(argv[0], argv[1:]...)
	}
	cmd.Env = append(os.Environ(), "AO_REAL_PS_HELPER=1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	if shell == "" {
		return cmd.Process.Pid
	}
	// The program is the shell's child: find it by its link's path.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, _ := exec.Command("ps", "-axww", "-o", "pid=,ppid=,args=").Output()
		for _, line := range strings.Split(string(out), "\n") {
			// pid and ppid, then the command line, whose program path may
			// hold spaces.
			fields := strings.Fields(line)
			if len(fields) < 3 || fields[1] != strconv.Itoa(cmd.Process.Pid) {
				continue
			}
			rest := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), fields[0]))
			rest = strings.TrimSpace(strings.TrimPrefix(rest, fields[1]))
			if strings.HasPrefix(rest, program+" ") {
				pid, _ := strconv.Atoi(fields[0])
				return pid
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("%s did not start under %s", name, shell)
	return 0
}

// The emulator's boot is read from this machine's real ps (BSD on macOS,
// procps-ng on Linux CI): its pid, then lstart's five words.
func TestEmulatorBootsReadTheRealProcessTable(t *testing.T) {
	pid := startAs(t, "qemu-system-test", "", "-avd", "lab_avd", "-no-window")
	p := New(Config{DataDir: t.TempDir()})
	var boot string
	deadline := time.Now().Add(5 * time.Second)
	for boot == "" && time.Now().Before(deadline) {
		boot = p.emulatorBoots(context.Background())["lab_avd"]
		time.Sleep(50 * time.Millisecond)
	}
	prefix := "pid:" + strconv.Itoa(pid) + " "
	if !strings.HasPrefix(boot, prefix) || len(strings.Fields(boot)) != 6 {
		t.Fatalf("boot = %q, want %q and a five-word start time", boot, prefix)
	}
	if again := p.emulatorBoots(context.Background())["lab_avd"]; again != boot {
		t.Fatalf("the same process read as boot %q, then %q", boot, again)
	}
}

// The in-use check works with this machine's real ps: an agent's adb, under
// its shell, keeps the emulator it names in use.
func TestDeviceInUseReadsTheRealProcessTable(t *testing.T) {
	p := New(Config{DataDir: t.TempDir()})
	emulator := ports.DeviceInfo{ID: "emulator-5998", Name: "lab_avd", Platform: ports.DevicePlatformAndroid}
	if p.DeviceInUse(context.Background(), emulator) {
		t.Fatal("in use before anything named it: the process table was not read")
	}
	startAs(t, "adb", "/bin/sh", "-s", "emulator-5998", "logcat")
	if !p.DeviceInUse(context.Background(), emulator) {
		t.Fatal("an agent's adb naming the emulator did not count as use")
	}
}
