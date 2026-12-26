package pilotupdate

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"
)

const smokeWait = 90 * time.Second

// RunSmoke starts the staged daemon with its own data folder and a free port.
// The folder is under the update folder, in ~/.ao, not in the OS temp folder.
// The check passes when `ao status` reports a ready daemon. The function stops
// only the process that it started, by its handle.
func RunSmoke(ctx context.Context, o Options, stagedBin, sha string) error {
	dir := o.smokeDir(sha)
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	port, err := freePort()
	if err != nil {
		return err
	}
	env := cleanEnv(
		"AO_DATA_DIR="+filepath.Join(dir, "data"),
		"AO_RUN_FILE="+filepath.Join(dir, "running.json"),
		"AO_PORT="+strconv.Itoa(port),
		"HOME="+dir, // a user folder for the test, so nothing reads the real one
	)
	if runtime.GOOS == "windows" {
		env = append(env, "USERPROFILE="+dir)
	}
	ao := filepath.Join(stagedBin, exeName("ao"))
	daemon := exec.Command(ao, "daemon") //nolint:gosec // Path is the staged build.
	daemon.Dir = dir
	daemon.Env = env
	if err := daemon.Start(); err != nil {
		return err
	}
	exited := make(chan struct{})
	go func() { _ = daemon.Wait(); close(exited) }()
	defer func() {
		if runtime.GOOS != "windows" {
			_ = daemon.Process.Signal(os.Interrupt)
			select {
			case <-exited:
				return
			case <-time.After(10 * time.Second):
			}
		}
		_ = daemon.Process.Kill()
		<-exited
	}()

	deadline := time.Now().Add(smokeWait)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-exited:
			return errorf("the staged daemon exited early")
		case <-time.After(time.Second):
		}
		out, err := o.Exec(ctx, Cmd{Name: ao, Args: []string{"status", "--json"}, Env: env, Dir: dir})
		if err != nil {
			continue
		}
		var st struct {
			State string `json:"state"`
		}
		if json.Unmarshal([]byte(out), &st) == nil && st.State == "ready" {
			return nil
		}
	}
	return errNotReady
}

func freePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = l.Close() }()
	return l.Addr().(*net.TCPAddr).Port, nil
}
