package persistenthost

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

const (
	recoveryLockName = "host.recovery.lock"
	hostExitTimeout  = 5 * time.Second
)

var (
	hostProbeAttempts = 3
	hostProbeGap      = 100 * time.Millisecond
)

// recoverSharedHost probes a shared host that failed one attach and stops it
// only when its descriptor is still current, its process identity is verified,
// and ownerActive reports no durable session ownership on it. It reports
// whether the caller should retry the attach/start loop.
func recoverSharedHost(ctx context.Context, cfg Config, token string, ownerActive func(string) bool) (bool, error) {
	d, err := readDescriptor(cfg.DataDir, cfg.SessionID)
	if err != nil {
		return false, nil
	}
	if d.Token != token {
		return true, nil
	}
	if err := probeHostResponsive(ctx, d); err == nil {
		return false, nil
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	current, err := readDescriptor(cfg.DataDir, cfg.SessionID)
	if err != nil || current.Token != d.Token || current.PID != d.PID {
		return true, nil
	}
	if !processalive.Alive(d.PID) {
		return true, nil
	}
	if !processIdentityMatches(d) {
		return false, errors.Errorf("%w: chat host %s pid %d does not match its descriptor", ErrOwnershipInconclusive, cfg.SessionID, d.PID)
	}
	owners, err := activeSharedHostOwners(filepath.Dir(cfg.DataDir), d, ownerActive)
	if err != nil {
		return false, errors.Errorf("%w: chat host %s owners: %w", ErrOwnershipInconclusive, cfg.SessionID, err)
	}
	if len(owners) > 0 {
		return false, hostInUseError(cfg.SessionID, owners)
	}
	release, err := acquireRecoveryLock(cfg.DataDir, cfg.SessionID)
	if err != nil {
		return false, nil
	}
	defer release()
	current, err = readDescriptor(cfg.DataDir, cfg.SessionID)
	if err != nil || current.Token != d.Token || current.PID != d.PID {
		return true, nil
	}
	if !processalive.Alive(d.PID) {
		return true, nil
	}
	if !processIdentityMatches(d) {
		return false, errors.Errorf("%w: chat host %s pid %d does not match its descriptor", ErrOwnershipInconclusive, cfg.SessionID, d.PID)
	}
	owners, err = activeSharedHostOwners(filepath.Dir(cfg.DataDir), d, ownerActive)
	if err != nil {
		return false, errors.Errorf("%w: chat host %s owners: %w", ErrOwnershipInconclusive, cfg.SessionID, err)
	}
	if len(owners) > 0 {
		return false, hostInUseError(cfg.SessionID, owners)
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if err := terminateChatHost(d.PID); err != nil && processalive.Alive(d.PID) {
		return false, errors.Errorf("%w: stop unresponsive chat host %s: %w", ErrOwnershipInconclusive, cfg.SessionID, err)
	}
	if !waitHostExit(ctx, d.PID) {
		return false, errors.Errorf("%w: unresponsive chat host %s did not exit", ErrOwnershipInconclusive, cfg.SessionID)
	}
	if releaseHost, lockErr := acquireHostLock(cfg.DataDir, cfg.SessionID); lockErr == nil {
		if current, readErr := readDescriptor(cfg.DataDir, cfg.SessionID); readErr == nil && current.Token == d.Token {
			path, _ := descriptorPath(cfg.DataDir, cfg.SessionID)
			_ = os.Remove(path)
		}
		releaseHost()
	}
	return true, nil
}

// probeHostResponsive requires a full attach handshake to answer within the
// timeout. Any well-formed answer, including a refusal, proves the host is
// serving its protocol; repeated silence is what marks it unresponsive.
func probeHostResponsive(ctx context.Context, d Descriptor) error {
	var lastErr error
	for attempt := 0; attempt < hostProbeAttempts; attempt++ {
		if attempt > 0 {
			timer := time.NewTimer(hostProbeGap)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
		lastErr = probeHostOnce(ctx, d)
		if lastErr == nil {
			return nil
		}
		if !processalive.Alive(d.PID) {
			return lastErr
		}
	}
	return lastErr
}

func probeHostOnce(ctx context.Context, d Descriptor) error {
	handshakeCtx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(handshakeCtx, "tcp", d.Address)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	finishHandshake := bindConnToContext(handshakeCtx, conn)
	if err := json.NewEncoder(conn).Encode(hello{Version: ProtocolVersion, Token: d.Token, Action: "attach"}); err != nil {
		return finishHandshake(err)
	}
	var response helloResponse
	if err := json.NewDecoder(conn).Decode(&response); err != nil {
		return finishHandshake(err)
	}
	return finishHandshake(nil)
}

// ownSessionID is the durable session that asked for this connection. Its
// stale descriptor names a controller that no longer exists, since a start is
// refused while one is live.
func (cfg Config) ownSessionID() string {
	if cfg.newSession == nil {
		return ""
	}
	return cfg.newSession.ID
}

// reconcileSharedHosts recovers unresponsive shared hosts whose durable
// session owners are all absent from keep. A host an active session names is
// preserved, and a responsive host is left to its own lifecycle.
func reconcileSharedHosts(ctx context.Context, poolDataDir string, keep map[string]struct{}) []error {
	entries, err := os.ReadDir(filepath.Join(poolDataDir, "chat-hosts"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return []error{err}
	}
	var errs []error
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		key := entry.Name()
		d, readErr := readDescriptor(poolDataDir, key)
		if readErr != nil {
			continue
		}
		cfg := Config{SessionID: key, DataDir: poolDataDir, Protocol: d.Protocol, OwnershipFingerprint: d.OwnershipFingerprint}
		_, recoverErr := recoverSharedHost(ctx, cfg, d.Token, func(id string) bool {
			_, ok := keep[id]
			return ok
		})
		if recoverErr != nil && !errors.Is(recoverErr, ErrHostInUse) {
			errs = append(errs, errors.Errorf("recover shared chat host %s: %w", key, recoverErr))
		}
	}
	return errs
}

// activeSharedHostOwners keeps only the sessions ownerActive calls live.
func activeSharedHostOwners(dataDir string, d Descriptor, ownerActive func(string) bool) ([]string, error) {
	owners, err := sharedHostOwners(dataDir, d)
	if err != nil {
		return nil, err
	}
	var active []string
	for _, id := range owners {
		if ownerActive(id) {
			active = append(active, id)
		}
	}
	return active, nil
}

// sharedHostOwners lists durable session records that still name d. A session
// descriptor or its launch lock is written before a controller can use the
// host, so either one names the host.
func sharedHostOwners(dataDir string, d Descriptor) ([]string, error) {
	root := filepath.Join(dataDir, "chat-hosts")
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var owners []string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		id := entry.Name()
		dir := filepath.Join(root, id)
		lockOwner, lockErr := hostLockOwner(filepath.Join(dir, "host.lock"))
		if lockErr != nil {
			return nil, lockErr
		}
		desc, descErr := readDescriptorOnce(dataDir, id)
		switch {
		case descErr == nil && (desc.Address == d.Address || desc.PID == d.PID):
			owners = append(owners, id)
		case lockOwner == d.PID:
			owners = append(owners, id)
		case descErr != nil && !errors.Is(descErr, os.ErrNotExist):
			// Descriptors are published by atomic rename, so an unreadable one
			// is not a partial write: fail closed instead of assuming no owner.
			return nil, descErr
		}
	}
	slices.Sort(owners)
	return owners, nil
}

func hostInUseError(sessionID string, owners []string) error {
	return errors.Errorf("%w: chat host %s is unresponsive and still serves sessions %s; wait for them or stop them before retrying",
		ErrHostInUse, sessionID, strings.Join(owners, ", "))
}

// hostLockOwner reads a lock's recorded pid. A missing file or a malformed
// value is no owner (a crash can leave an empty lock); any other read error is
// returned so callers fail closed.
func hostLockOwner(path string) (int, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 0 {
		return 0, nil //nolint:nilerr // a malformed lock records no owner; only read failures are errors
	}
	return pid, nil
}

func acquireRecoveryLock(dataDir, sessionID string) (func(), error) {
	dir, err := hostDir(dataDir, sessionID)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, recoveryLockName)
	if err := publishRecoveryLock(path); err != nil {
		if !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		owner, ownerErr := hostLockOwner(path)
		if ownerErr != nil || owner <= 0 || processalive.Alive(owner) {
			// An empty or malformed lock is inconclusive, never reclaimed; one
			// left by a crash needs manual removal.
			return nil, ErrHostExists
		}
		if removeErr := os.Remove(path); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return nil, ErrHostExists
		}
		if err := publishRecoveryLock(path); err != nil {
			return nil, ErrHostExists
		}
	}
	return func() {
		if owner, ownerErr := hostLockOwner(path); ownerErr == nil && owner == os.Getpid() {
			_ = os.Remove(path)
		}
	}, nil
}

// publishRecoveryLock writes the pid to a private temp file and hard-links it
// into place, so the lock is never visible without its owner.
func publishRecoveryLock(path string) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), recoveryLockName+".tmp-")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if _, err := tmp.WriteString(strconv.Itoa(os.Getpid())); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Link(tmpPath, path); err != nil {
		if errors.Is(err, os.ErrExist) {
			return err
		}
		// A filesystem without hard links still gets exclusive creation, at
		// the cost of the short window this function exists to avoid.
		f, createErr := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if createErr != nil {
			return createErr
		}
		if _, writeErr := f.WriteString(strconv.Itoa(os.Getpid())); writeErr != nil {
			_ = f.Close()
			_ = os.Remove(path)
			return writeErr
		}
		return f.Close()
	}
	return nil
}

func processIdentityMatches(d Descriptor) bool {
	if d.PID <= 0 || d.StartedAt.IsZero() {
		return false
	}
	startedAt, ok := processStartedAt(d.PID)
	if !ok {
		return false
	}
	return !startedAt.After(d.StartedAt.Add(processIdentitySkew))
}

func waitHostExit(ctx context.Context, pid int) bool {
	waitCtx, cancel := context.WithTimeout(ctx, hostExitTimeout)
	defer cancel()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for processalive.Alive(pid) {
		select {
		case <-waitCtx.Done():
			return !processalive.Alive(pid)
		case <-ticker.C:
		}
	}
	return true
}
