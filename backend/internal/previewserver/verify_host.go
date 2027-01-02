package previewserver

import (
	"context"
	"io"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// VerifyHostCommand is the hidden ao command that tests the change of another
// computer. Like the host process of a preview it stops the app when its
// standard input closes, so also for a connection or a daemon that ends.
const VerifyHostCommand = "verify-host"

// TestForAnotherComputer runs `ao verify` for the computer at the other end of
// conn, which sends its change and gets the output and the report.
func (m *Manager) TestForAnotherComputer(_ context.Context, conn io.ReadWriter) error {
	ao, err := m.executable()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(m.dataDir, 0o700); err != nil {
		return err
	}
	cmd := previewCommand(ao, VerifyHostCommand)
	cmd.Dir = m.dataDir
	cmd.Env = append(previewEnvironment(os.Environ(), nil, nil, "", 0), "AO_DATA_DIR="+m.dataDir)
	logs := newLineBuffer(maxBufferedLogLines)
	cmd.Stdout, cmd.Stderr = conn, logs
	// What a test leaves running in the background must not hold the connection
	// for good. The end of the report can take a while on a slow one.
	cmd.WaitDelay = hostStopGrace
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	startTime := previewProcessStartTime(cmd.Process.Pid)
	ended := make(chan struct{})
	go func() {
		_, _ = io.Copy(stdin, conn)
		_ = stdin.Close()
		select {
		case <-ended:
		case <-time.After(hostStopGrace):
			_ = forceKillPreviewProcess(cmd, startTime)
		}
	}()
	err = cmd.Wait()
	close(ended)
	if last := logs.Last(5); err != nil && len(last) > 0 {
		return errors.Errorf("%w: %s", err, strings.Join(last, "\n"))
	}
	return err
}
