package persistenthost

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

// ErrUnreachable means the verified host process still runs but accepts no
// connection. A host closes its listener only while it stops, so it can never
// serve a controller again. StopUnreachable replaces it on explicit request.
var ErrUnreachable = ports.ErrChatHostUnreachable

// systemBootTime is replaced in tests.
var systemBootTime = processalive.BootTime

// unreachableGrace lets a host that is stopping finish its cleanup. Tests shorten it.
var unreachableGrace = 5 * time.Second

const (
	// bootSkew covers jitter in a boot time derived from the uptime counter.
	bootSkew = 10 * time.Second
	// stopUnreachableGrace is how long a stopped host has to exit.
	stopUnreachableGrace = 5 * time.Second
)

// recordedBeforeBoot reports that a host record or lock was written before
// the current OS boot. Its writer cannot still run, whatever process now has
// its pid. An unknown boot time or record time proves nothing.
func recordedBeforeBoot(recordedAt time.Time) bool {
	if recordedAt.IsZero() {
		return false
	}
	boot, err := systemBootTime()
	return err == nil && recordedAt.Before(boot.Add(-bootSkew))
}

func isConnRefused(err error) bool {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	// WSAECONNREFUSED on Windows runtimes that do not map it to ECONNREFUSED.
	return errors.Is(err, syscall.Errno(10061))
}

// waitForHostExit polls until the recorded host is gone or the grace ends.
// It reports whether the host is still alive.
func waitForHostExit(ctx context.Context, d Descriptor, grace time.Duration) (bool, error) {
	deadline := time.Now().Add(grace)
	for {
		alive := hostProcessAlive(d.PID, d.StartedAt)
		if !alive || !time.Now().Before(deadline) {
			return alive, nil
		}
		timer := time.NewTimer(50 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return alive, ctx.Err()
		case <-timer.C:
		}
	}
}

// HostState is the recovery-relevant state of a session's chat host record.
type HostState string

const (
	// HostStateNone means no host record exists.
	HostStateNone HostState = "none"
	// HostStateRunning means a verified host accepts connections.
	HostStateRunning HostState = "running"
	// HostStateUnreachable means a verified host runs but refuses connections.
	HostStateUnreachable HostState = "unreachable"
	// HostStateStopped means the host process stopped without cleanup.
	HostStateStopped HostState = "stopped"
	// HostStateStoppedByReboot means the host stopped because the OS restarted.
	HostStateStoppedByReboot HostState = "stopped_by_reboot"
	// HostStateUnknown means the record exists but gives no proof either way.
	HostStateUnknown HostState = "unknown"
)

// HostStatus describes a session's chat host record.
type HostStatus struct {
	State     HostState
	PID       int
	StartedAt time.Time
}

// Inspect reports the state of the chat host record for sessionID. It never
// changes the host or its files.
func Inspect(ctx context.Context, dataDir, sessionID string) (HostStatus, error) {
	d, err := readDescriptor(dataDir, sessionID)
	if errors.Is(err, os.ErrNotExist) {
		return HostStatus{State: HostStateNone}, nil
	}
	if err != nil {
		return HostStatus{State: HostStateUnknown}, err
	}
	status := HostStatus{PID: d.PID, StartedAt: d.StartedAt}
	if !hostProcessAlive(d.PID, d.StartedAt) {
		status.State = HostStateStopped
		if recordedBeforeBoot(d.StartedAt) {
			status.State = HostStateStoppedByReboot
		}
		return status, nil
	}
	if reachable(ctx, d) {
		status.State = HostStateRunning
	} else {
		status.State = HostStateUnknown
		if refused(ctx, d) {
			status.State = HostStateUnreachable
		}
	}
	return status, nil
}

func reachable(ctx context.Context, d Descriptor) bool {
	conn, err := dialHost(ctx, d)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func refused(ctx context.Context, d Descriptor) bool {
	conn, err := dialHost(ctx, d)
	if err == nil {
		_ = conn.Close()
		return false
	}
	return isConnRefused(err)
}

// StopUnreachable stops a session's chat host only when the OS proves it is
// the process that wrote the record and that process refuses connections. It
// is the explicit, user-requested way out of HostStateUnreachable. A running
// host that accepts connections, or any host without proof, is never stopped.
func StopUnreachable(ctx context.Context, dataDir, sessionID string) error {
	d, err := readDescriptor(dataDir, sessionID)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("%w: %w", ErrOwnershipInconclusive, err)
	}
	if !hostProcessAlive(d.PID, d.StartedAt) {
		return nil
	}
	if !refused(ctx, d) {
		return fmt.Errorf("%w: the chat host still accepts connections", ErrOwnershipInconclusive)
	}
	if err := terminateHostProcess(d.PID, stopUnreachableGrace); err != nil {
		return fmt.Errorf("stop unreachable chat host %d: %w", d.PID, err)
	}
	alive, err := waitForHostExit(ctx, d, stopUnreachableGrace)
	if err != nil {
		return err
	}
	if alive {
		return fmt.Errorf("%w: chat host %d did not exit", ErrOwnershipInconclusive, d.PID)
	}
	return nil
}

// probeTimeout bounds one loopback dial to a host's recorded address.
const probeTimeout = 3 * time.Second

func dialHost(ctx context.Context, d Descriptor) (net.Conn, error) {
	dialCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	var dialer net.Dialer
	return dialer.DialContext(dialCtx, "tcp", d.Address)
}
