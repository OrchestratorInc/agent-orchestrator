package cli

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"github.com/spf13/cobra"
)

// externalCommand finds `ao-<name>` in an absolute PATH directory for a command ao does not have,
// and returns it with the arguments it gets: every argument except the name.
func externalCommand(root *cobra.Command, args []string) (string, []string, bool) {
	root.InitDefaultHelpCmd()
	if cmd, _, err := root.Find(args); err == nil || cmd.HasParent() {
		return "", nil, false
	}
	root = NewRootCommand(Deps{})
	root.FParseErrWhitelist.UnknownFlags = true
	for i := range args {
		if root.ParseFlags(args[:i+1]) != nil || root.Flags().NArg() != 1 {
			continue
		}
		name := args[i]
		if name == "" || name == cobra.ShellCompRequestCmd || name == cobra.ShellCompNoDescRequestCmd || strings.ContainsAny(name, `/\:`) {
			return "", nil, false
		}
		for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
			if !filepath.IsAbs(dir) {
				continue
			}
			if path, err := exec.LookPath(filepath.Join(dir, "ao-"+name)); err == nil {
				return path, append(append([]string{}, args[:i]...), args[i+1:]...), true
			}
		}
		return "", nil, false
	}
	return "", nil, false
}

func runExternalCommand(path string, args []string) error {
	if runtime.GOOS != "windows" {
		if err := syscall.Exec(path, append([]string{filepath.Base(path)}, args...), os.Environ()); err != nil { // #nosec G702 -- runs the ao-<name> the caller typed, found on PATH only
			return fmt.Errorf("run %s: %w", path, err)
		}
		return nil
	}
	cmd := exec.Command(path, args...) //nolint:forbidigo,gosec // runs the ao-<name> the caller typed, found on PATH only, on this console
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	signal.Ignore(os.Interrupt)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("run %s: %w", path, err)
	}
	_ = cmd.Wait()
	code := cmd.ProcessState.ExitCode()
	if code < 0 {
		code = 1
	}
	os.Exit(code)
	return nil
}
