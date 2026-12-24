//go:build windows

package pilotupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

const (
	detachedProcess      = 0x00000008
	createNewProcGroup   = 0x00000200
	createBreakawayJob   = 0x01000000
	createNoWindow       = 0x08000000
	errorAccessDenied    = syscall.Errno(5)
	scheduledTaskNameFmt = "ao-pilot-update-"
)

// startDetached starts a program that does not end when its parent ends. It
// asks to leave the job object of the parent first. If the job does not allow
// that (access denied), it falls back to a one-shot scheduled task of the
// current user. A scheduled task starts outside the job.
func startDetached(exe string, args []string, dir string, env []string) (int, error) {
	pid, err := startWithFlags(exe, args, dir, env, detachedProcess|createNewProcGroup|createBreakawayJob|createNoWindow)
	if err == nil {
		return pid, nil
	}
	if errors.Is(err, errorAccessDenied) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return 0, startViaScheduledTask(exe, args)
	}
	return 0, err
}

func startWithFlags(exe string, args []string, dir string, env []string, flags uint32) (int, error) {
	cmd := exec.Command(exe, args...) //nolint:gosec // The caller names the program.
	cmd.Dir = dir
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags, HideWindow: true}
	if null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0); err == nil {
		defer func() { _ = null.Close() }()
		cmd.Stdin, cmd.Stdout, cmd.Stderr = null, null, null
	}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	return pid, cmd.Process.Release()
}

// closeProgram asks a program to close, as the close button does. It sends no
// force flag and no tree flag: a forced tree stop would also end the chat
// hosts that the daemon started.
func closeProgram(ctx context.Context, pid int) error {
	return exec.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(pid)).Run() //nolint:gosec // Fixed program, numeric PID.
}

// TaskName is the name of the one-shot task for one start.
func taskName() string { return scheduledTaskNameFmt + strconv.FormatInt(time.Now().UnixNano(), 36) }

// startViaScheduledTask creates a one-shot task for the current user, runs it
// at once and leaves the cleanup to the program itself (--cleanup-task NAME
// deletes the task). The program gets no environment from the parent, so it
// must read relaunch.json.
func startViaScheduledTask(exe string, args []string) error {
	name := taskName()
	command := quoteArg(exe)
	for _, a := range append(args, "--cleanup-task", name) {
		command += " " + quoteArg(a)
	}
	start := time.Now().Add(2 * time.Minute).Format("15:04")
	if out, err := exec.Command("schtasks", "/Create", "/TN", name, "/TR", command, "/SC", "ONCE", "/ST", start, "/F").CombinedOutput(); err != nil { //nolint:gosec // Fixed program, quoted values.
		return errorf("cannot create the scheduled task: %v: %s", err, strings.TrimSpace(string(out)))
	}
	if out, err := exec.Command("schtasks", "/Run", "/TN", name).CombinedOutput(); err != nil { //nolint:gosec // Fixed program.
		_ = exec.Command("schtasks", "/Delete", "/TN", name, "/F").Run() //nolint:gosec // Fixed program.
		return errorf("cannot run the scheduled task: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func quoteArg(s string) string {
	if s == "" || strings.ContainsAny(s, " \t\"") {
		return `"` + strings.ReplaceAll(s, `"`, `\"`) + `"`
	}
	return s
}

// DeleteScheduledTask removes the one-shot task of an update.
func DeleteScheduledTask(name string) error {
	if !strings.HasPrefix(name, scheduledTaskNameFmt) {
		return errorf("refusing to delete a task that this updater did not create: %q", name)
	}
	return exec.Command("schtasks", "/Delete", "/TN", name, "/F").Run() //nolint:gosec // Fixed program, checked prefix.
}
