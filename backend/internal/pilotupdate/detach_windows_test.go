//go:build windows

package pilotupdate

import (
	"os"
	"os/exec"
	"strings"
	"time"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func isInJob(h windows.Handle) (bool, error) {
	var in int32
	r, _, err := windows.NewLazySystemDLL("kernel32.dll").NewProc("IsProcessInJob").Call(uintptr(h), 0, uintptr(unsafe.Pointer(&in)))
	if r == 0 {
		return false, err
	}
	return in != 0, nil
}

// TestBreakawayProbe shows whether the job of this process lets a child leave
// it. It is a probe, not a guard: the answer depends on who started the test
// (a terminal, a desktop app or an agent session). It runs only on request.
func TestBreakawayProbe(t *testing.T) {
	if os.Getenv("AO_PILOT_BREAKAWAY_PROBE") != "1" {
		t.Skip("set AO_PILOT_BREAKAWAY_PROBE=1 to run")
	}
	var self windows.Handle = windows.CurrentProcess()
	inJob, err := isInJob(self)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("this process is in a job: %v", inJob)
	comspec := os.Getenv("ComSpec")
	pid, err := startWithFlags(comspec, []string{"/c", "ping -n 3 127.0.0.1 >nul"}, "", os.Environ(),
		detachedProcess|createNewProcGroup|createBreakawayJob|createNoWindow)
	if err != nil {
		t.Logf("BREAKAWAY REFUSED: %v (the updater would use the scheduled task)", err)
		return
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		t.Logf("breakaway start worked (pid %d); the child ended before the check", pid)
		return
	}
	defer windows.CloseHandle(h)
	childInJob, err := isInJob(h)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("BREAKAWAY OK: child pid %d started; child is in a job: %v", pid, childInJob)
}

// TestScheduledTaskProbe creates, runs and deletes one harmless one-shot task.
// It runs only on request. The task writes a marker file, then the test
// deletes every task whose name starts with the updater prefix.
func TestScheduledTaskProbe(t *testing.T) {
	if os.Getenv("AO_PILOT_BREAKAWAY_PROBE") != "1" {
		t.Skip("set AO_PILOT_BREAKAWAY_PROBE=1 to run")
	}
	marker := t.TempDir() + `\marker.txt`
	if err := startViaScheduledTask(os.Getenv("ComSpec"), []string{"/c", "echo ok > " + marker + " & rem"}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		out, _ := exec.Command("schtasks", "/Query", "/FO", "CSV", "/NH").Output()
		for _, line := range strings.Split(string(out), "\n") {
			name := strings.Trim(strings.SplitN(line, ",", 2)[0], `"\ `+"\r")
			if strings.HasPrefix(name, scheduledTaskNameFmt) {
				_ = DeleteScheduledTask(name)
			}
		}
	}()
	for i := 0; i < 40; i++ {
		if _, err := os.Stat(marker); err == nil {
			t.Log("SCHEDULED TASK OK: the task ran and wrote the marker")
			return
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatal("the scheduled task did not run in 20 s")
}
