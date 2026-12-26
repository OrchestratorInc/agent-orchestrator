package pilotupdate

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// Cmd is one command that the updater runs.
type Cmd struct {
	Dir  string
	Env  []string // nil means the current environment
	Name string
	Args []string
	// Log receives the output of the command. If it is nil, the error text holds
	// the end of the output.
	Log io.Writer
	// LowPriority runs the command below normal priority. Builds use it.
	LowPriority bool
}

// Exec runs a command and returns its standard output without the final newline.
type Exec func(ctx context.Context, c Cmd) (string, error)

// RunCommand is the Exec that starts real processes.
func RunCommand(ctx context.Context, c Cmd) (string, error) {
	name, args := c.Name, c.Args
	if c.LowPriority {
		name, args = lowPriorityCommand(name, args)
	}
	cmd := exec.CommandContext(ctx, name, args...) //nolint:gosec // The caller names a fixed tool.
	cmd.Dir = c.Dir
	if c.Env != nil {
		cmd.Env = c.Env
	}
	var out, errOut bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errOut
	if c.Log != nil {
		cmd.Stdout = io.MultiWriter(&out, c.Log)
		cmd.Stderr = io.MultiWriter(&errOut, c.Log)
	}
	if c.LowPriority {
		setLowPriority(cmd)
	}
	err := cmd.Run()
	if err != nil {
		return strings.TrimSpace(out.String()), &CommandError{Name: c.Name, Args: c.Args, Err: err, Tail: tail(errOut.String() + out.String())}
	}
	return strings.TrimRight(out.String(), "\r\n"), nil
}

// CommandError names a failed command and the end of its output.
type CommandError struct {
	Name string
	Args []string
	Err  error
	Tail string
}

func (e *CommandError) Error() string {
	msg := e.Name + " " + strings.Join(e.Args, " ") + ": " + e.Err.Error()
	if e.Tail != "" {
		msg += "\n" + e.Tail
	}
	return msg
}

func (e *CommandError) Unwrap() error { return e.Err }

// ExitCode returns the exit code of a failed command, or -1.
func ExitCode(err error) int {
	var ce *CommandError
	if errors.As(err, &ce) {
		var ee *exec.ExitError
		if errors.As(ce.Err, &ee) {
			return ee.ExitCode()
		}
	}
	return -1
}

func tail(s string) string {
	s = strings.TrimSpace(s)
	const max = 2000
	if len(s) > max {
		s = "..." + s[len(s)-max:]
	}
	return s
}

// exeName adds the Windows suffix.
func exeName(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

// cleanEnv returns the environment without AO_* values. A worker session sets
// them, and a build or a test start must not read them.
func cleanEnv(extra ...string) []string {
	var env []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(strings.ToUpper(kv), "AO_") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, extra...)
}
