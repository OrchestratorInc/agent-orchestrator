package acp

import (
	"bytes"
	"context"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type process struct {
	host      *HostOptions
	stdin     io.WriteCloser
	stdout    io.Reader
	stop      func() error
	terminate func() error
	// quickStop: the provider answered session/close or never exits on stdin
	// closing, so a persistent host signals it without the stdin grace.
	quickStop         atomic.Bool
	initialLaunch     *Launch
	env               map[string]string
	shared            bool
	reconnected       bool
	browserCapability string
	gate              *gatedReader
	acpState          *persistenthost.ACPState
}

type gatedReader struct {
	inner io.Reader
	ready chan struct{}
	once  sync.Once
}

func newGatedReader(inner io.Reader, open bool) *gatedReader {
	r := &gatedReader{inner: inner, ready: make(chan struct{})}
	if open {
		r.Open()
	}
	return r
}

func (r *gatedReader) Read(dst []byte) (int, error) {
	<-r.ready
	return r.inner.Read(dst)
}

func (r *gatedReader) Open() { r.once.Do(func() { close(r.ready) }) }

type spawnFunc func(Launch, string) (*process, error)

// probeCommandTimeout bounds a provider CLI that removes a discovery probe.
const probeCommandTimeout = 15 * time.Second

// CommandProbeCleanup removes a discovery probe session with the provider's
// own CLI, run like the discovery launch: same binary and environment, in
// workdir. args returns the CLI arguments that delete sessionID.
func CommandProbeCleanup(launch Launch, workdir string, args func(sessionID string) []string) ProbeSessionCleanup {
	return func(ctx context.Context, sessionID string) error {
		ctx, cancel := context.WithTimeout(ctx, probeCommandTimeout)
		defer cancel()
		argv := args(sessionID)
		cmd := aoprocess.CommandContext(ctx, launch.Command, argv...)
		cmd.Dir = workdir
		cmd.Env = processenv.Merge(launch.Env)
		// A child the CLI leaves behind can hold its output pipes open; without
		// a bound, the wait outlives probeCommandTimeout.
		cmd.WaitDelay = time.Second
		if out, err := cmd.CombinedOutput(); err != nil {
			if errors.Is(err, exec.ErrWaitDelay) && ctx.Err() == nil {
				// The CLI itself exited 0; only a leftover child kept the pipes open.
				return nil
			}
			return errors.Errorf("%s %s: %w: %s", launch.Command, strings.Join(argv, " "), err, bytes.TrimSpace(out))
		}
		return nil
	}
}

func spawnAgent(launch Launch, workdir string) (*process, error) {
	cmd := aoprocess.Command(launch.Command, launch.Args...)
	cmd.Dir = workdir
	cmd.Env = processenv.Merge(launch.Env)
	configureProcessGroup(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, errors.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, errors.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, errors.Errorf("stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.Errorf("start %s: %w", launch.Command, err)
	}

	// ACP owns stdout. Always drain stderr separately so a verbose adapter cannot
	// fill its OS pipe and deadlock the protocol.
	go func() { _, _ = io.Copy(io.Discard, stderr) }()

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var once sync.Once
	return &process{
		stdin:  stdin,
		stdout: stdout,
		stop: func() error {
			var stopErr error
			once.Do(func() {
				_ = stdin.Close()
				select {
				case err := <-done:
					stopErr = processExitError(err)
				case <-time.After(3 * time.Second):
					stopErr = killProcessTree(cmd)
					select {
					case <-done:
					case <-time.After(2 * time.Second):
						if stopErr == nil {
							stopErr = errors.New("ACP process did not exit after kill")
						}
					}
				}
			})
			return stopErr
		},
	}, nil
}

func persistentStop(gate *gatedReader, stdin io.WriteCloser) func() error {
	return func() error {
		gate.Open()
		return stdin.Close()
	}
}

func persistentTerminate(
	gate *gatedReader,
	stdin io.WriteCloser,
	quickStop *atomic.Bool,
	shutdown func(ctx context.Context, quick bool) error,
) func() error {
	var once sync.Once
	var result error
	return func() error {
		once.Do(func() {
			gate.Open()
			_ = stdin.Close()
			// The host's own shutdown can take about 6 s; on a loaded machine 5 s ran
			// out first and failed a provider switch.
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			result = shutdown(ctx, quickStop.Load())
		})
		return result
	}
}

func processExitError(err error) error {
	if err == nil {
		return nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		// A provider that exits during shutdown has already released its resources.
		return nil
	}
	return err
}
