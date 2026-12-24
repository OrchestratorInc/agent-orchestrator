package pilotupdate

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
)

// minNodeMajor is the oldest Node that the frontend build supports. CI builds
// with 24 and 22. A newer Node is accepted.
const minNodeMajor = 22

var nodeOutput = regexp.MustCompile(`v(\d+)\.(\d+)\.(\d+)`)

// CheckGUIToolchain checks node and npm for the app build. It stops with a
// clear message when a tool is missing or too old.
func CheckGUIToolchain(ctx context.Context, run Exec) error {
	out, err := run(ctx, Cmd{Name: "node", Args: []string{"--version"}})
	if err != nil {
		return errorf("Node %d or newer is required for the app build, but node does not run. Install Node from https://nodejs.org", minNodeMajor)
	}
	m := nodeOutput.FindStringSubmatch(out)
	if m == nil {
		return errorf("Node %d or newer is required, but `node --version` printed %q", minNodeMajor, out)
	}
	if major, _ := strconv.Atoi(m[1]); major < minNodeMajor {
		return errorf("Node %d or newer is required for the app build, but node %s is installed. Upgrade Node from https://nodejs.org", minNodeMajor, out)
	}
	if _, err := run(ctx, Cmd{Name: npmName(), Args: []string{"--version"}}); err != nil {
		return errorf("npm does not run. Install Node with npm from https://nodejs.org")
	}
	return nil
}

func npmName() string {
	if runtime.GOOS == "windows" {
		return "npm.cmd"
	}
	return "npm"
}

// buildGUI builds the Electron app from the source clone and moves the packaged
// folder to dest. It installs dependencies with npm ci, which uses the lock
// files of the commit.
func (o Options) buildGUI(ctx context.Context, log io.Writer, dest string) error {
	if err := CheckGUIToolchain(ctx, o.Exec); err != nil {
		return err
	}
	for _, dir := range []string{filepath.Join(o.srcDir(), "packages", "product-ui"), filepath.Join(o.srcDir(), "frontend")} {
		if _, err := o.Exec(ctx, Cmd{Dir: dir, Name: npmName(), Args: []string{"ci", "--no-audit", "--no-fund"}, Env: cleanEnv(), Log: log, LowPriority: true}); err != nil {
			return errorf("npm ci in %s failed: %w", filepath.Base(dir), err)
		}
	}
	frontend := filepath.Join(o.srcDir(), "frontend")
	// A clean output folder, so that an old package cannot be taken by mistake.
	if err := os.RemoveAll(filepath.Join(frontend, "out")); err != nil {
		return err
	}
	if _, err := o.Exec(ctx, Cmd{Dir: frontend, Name: npmName(), Args: []string{"run", "package"}, Env: cleanEnv(), Log: log, LowPriority: true}); err != nil {
		return errorf("npm run package failed: %w", err)
	}
	matches, _ := filepath.Glob(filepath.Join(frontend, "out", "*-"+runtime.GOOS+"-"+runtime.GOARCH))
	if runtime.GOOS == "windows" {
		matches, _ = filepath.Glob(filepath.Join(frontend, "out", "*-win32-"+electronArch()))
	}
	if len(matches) != 1 {
		return errorf("expected one packaged app in %s, found %d", filepath.Join(frontend, "out"), len(matches))
	}
	return os.Rename(matches[0], dest)
}

func electronArch() string {
	if runtime.GOARCH == "amd64" {
		return "x64"
	}
	return runtime.GOARCH
}

// verifyApp checks that the bundled daemon of a staged app names the target.
func (o Options) verifyApp(ctx context.Context, appDir, sha string) error {
	d := findBundledDaemon(appDir)
	if d == "" {
		return errorf("the staged app holds no bundled daemon")
	}
	out, err := o.Exec(ctx, Cmd{Name: d, Args: []string{"version"}, Env: cleanEnv()})
	if err != nil {
		return errorf("the bundled daemon of the staged app does not run: %w", err)
	}
	if got := CommitOf(out); !SameCommit(got, sha) {
		return errorf("the bundled daemon of the staged app names commit %q, not %s", got, short(sha))
	}
	return nil
}
