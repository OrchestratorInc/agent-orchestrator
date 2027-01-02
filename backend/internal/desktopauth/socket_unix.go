//go:build linux || darwin

package desktopauth

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

func socketPath(dir string) (string, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	name := filepath.Join(dir, "cli-auth", "v1.sock")
	if len(name) < 104 {
		return name, nil
	}
	// macOS has 104 bytes for the whole Unix socket address.
	// HOME and TMPDIR may themselves be too long. Use only a socket in
	// this private runtime directory, with the same checks as the usual path.
	digest := sha256.Sum256([]byte(dir))
	return fmt.Sprintf("/tmp/ao-cli-auth-%d-%x/v1.sock", os.Geteuid(), digest[:12]), nil
}

func private(path string, mode os.FileMode) bool {
	return ownedBy(path, mode, os.Geteuid())
}

func ownedBy(path string, mode os.FileMode, uid int) bool {
	info, err := os.Lstat(path)
	if err != nil || info.Mode().Type() != mode || info.Mode().Perm()&0o077 != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int64(stat.Uid) == int64(uid)
}

func listen(dir string) (net.Listener, error) {
	name, err := socketPath(dir)
	if err != nil {
		return nil, err
	}
	folder := filepath.Dir(name)
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return nil, err
	}
	if !private(folder, os.ModeDir) {
		return nil, os.ErrPermission
	}
	if private(name, os.ModeSocket) {
		conn, err := net.DialTimeout("unix", name, 100*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil, syscall.EADDRINUSE
		}
		if errors.Is(err, syscall.ECONNREFUSED) {
			if err := os.Remove(name); err != nil {
				return nil, err
			}
		}
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: name, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(name, 0o600); err != nil {
		_ = listener.Close()
		return nil, err
	}
	return listener, nil
}

func dial(ctx context.Context, dir string) (net.Conn, error) {
	name, err := socketPath(dir)
	if err != nil {
		return nil, err
	}
	if !private(filepath.Dir(name), os.ModeDir) || !private(name, os.ModeSocket) {
		return nil, os.ErrPermission
	}
	return (&net.Dialer{}).DialContext(ctx, "unix", name)
}

func sameUser(conn net.Conn, _ bool) bool {
	socket, ok := conn.(*net.UnixConn)
	if !ok {
		return false
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return false
	}
	var match bool
	return raw.Control(func(fd uintptr) { match = peerMatches(fd, os.Geteuid()) }) == nil && match
}
