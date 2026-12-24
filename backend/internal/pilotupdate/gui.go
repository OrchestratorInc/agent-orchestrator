package pilotupdate

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

// The frontend build supports Node 22 to 24. CI builds with 24 and 22. Node 26
// fails: better-sqlite3 has no prebuilt file for it and the Electron packager
// stops without an error after it extracts Electron. Use --node-dir to name a
// folder with a supported Node when the machine has a newer one.
const (
	minNodeMajor = 22
	maxNodeMajor = 24
)

var nodeOutput = regexp.MustCompile(`v(\d+)\.(\d+)\.(\d+)`)

// CheckGUIToolchain checks node and npm for the app build. It stops with a
// clear message when a tool is missing or too old.
func CheckGUIToolchain(ctx context.Context, run Exec, nodeDir string) error {
	env := guiEnv(nodeDir)
	out, err := run(ctx, Cmd{Name: nodeTool(nodeDir, "node"), Args: []string{"--version"}, Env: env})
	if err != nil {
		return errorf("Node %d to %d is required for the app build, but node does not run. Install it from https://nodejs.org or use --node-dir", minNodeMajor, maxNodeMajor)
	}
	m := nodeOutput.FindStringSubmatch(out)
	if m == nil {
		return errorf("Node %d to %d is required, but `node --version` printed %q", minNodeMajor, maxNodeMajor, out)
	}
	if major, _ := strconv.Atoi(m[1]); major < minNodeMajor || major > maxNodeMajor {
		return errorf("Node %d to %d is required for the app build, but node %s is installed. Use --node-dir with a folder that holds a supported Node", minNodeMajor, maxNodeMajor, strings.TrimSpace(out))
	}
	if _, err := run(ctx, Cmd{Name: nodeTool(nodeDir, "npm"), Args: []string{"--version"}, Env: env}); err != nil {
		return errorf("npm does not run. Install Node with npm from https://nodejs.org")
	}
	return nil
}

// nodeTool names node or npm. With a node folder it uses the full path, because
// the program lookup does not use the PATH of the child.
func nodeTool(nodeDir, name string) string {
	if runtime.GOOS == "windows" && name == "npm" {
		name = "npm.cmd"
	} else if runtime.GOOS == "windows" {
		name += ".exe"
	}
	if nodeDir == "" {
		return name
	}
	return filepath.Join(nodeDir, name)
}

// guiEnv puts the node folder first in PATH.
func guiEnv(nodeDir string) []string {
	if nodeDir == "" {
		return cleanEnv()
	}
	return cleanEnv("PATH=" + nodeDir + string(os.PathListSeparator) + os.Getenv("PATH"))
}

// buildGUI builds the Electron app from the source clone and moves the packaged
// folder to dest. It installs dependencies with npm ci, which uses the lock
// files of the commit.
func (o Options) buildGUI(ctx context.Context, log io.Writer, dest string) error {
	if err := CheckGUIToolchain(ctx, o.Exec, o.NodeDir); err != nil {
		return err
	}
	env := guiEnv(o.NodeDir)
	npm := nodeTool(o.NodeDir, "npm")
	for _, dir := range []string{filepath.Join(o.srcDir(), "packages", "product-ui"), filepath.Join(o.srcDir(), "frontend")} {
		if _, err := o.Exec(ctx, Cmd{Dir: dir, Name: npm, Args: []string{"ci", "--ignore-scripts", "--no-audit", "--no-fund"}, Env: env, Log: log, LowPriority: true}); err != nil {
			return errorf("npm ci in %s failed: %w", filepath.Base(dir), err)
		}
	}
	frontend := filepath.Join(o.srcDir(), "frontend")
	// A clean output folder, so that an old package cannot be taken by mistake.
	if err := os.RemoveAll(filepath.Join(frontend, "out")); err != nil {
		return err
	}
	if _, err := o.Exec(ctx, Cmd{Dir: frontend, Name: npm, Args: []string{"run", "package"}, Env: env, Log: log, LowPriority: true}); err != nil {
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
