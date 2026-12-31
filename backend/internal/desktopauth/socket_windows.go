package desktopauth

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func pipe(dir string) (string, string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", "", err
	}
	dir, err = filepath.Abs(dir)
	if err != nil {
		return "", "", err
	}
	sid := user.User.Sid.String()
	return fmt.Sprintf(`\\.\pipe\ao-cli-auth-v1-%x`, sha256.Sum256([]byte(sid+":"+strings.ToLower(dir)))), sid, nil
}

func listen(dir string) (net.Listener, error) {
	name, sid, err := pipe(dir)
	if err != nil {
		return nil, err
	}
	cfg := &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + sid + ")"}
	listener, err := winio.ListenPipe(name, cfg)
	if !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return listener, err
	}
	// Windows also reports access denied when the previous helper still owns the pipe.
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	conn, probeErr := winio.DialPipeContext(ctx, name)
	if probeErr == nil {
		owned := sameUser(conn, true)
		_ = conn.Close()
		if owned {
			return nil, syscall.EADDRINUSE
		}
	} else if !errors.Is(probeErr, windows.ERROR_FILE_NOT_FOUND) {
		return nil, err
	}
	// The previous helper may have exited during the probe. Only a free name can bind.
	return winio.ListenPipe(name, cfg)
}

func dial(ctx context.Context, dir string) (net.Conn, error) {
	name, _, err := pipe(dir)
	if err != nil {
		return nil, err
	}
	return winio.DialPipeContext(ctx, name)
}

func sameUser(conn net.Conn, server bool) bool {
	file, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return false
	}
	defer runtime.KeepAlive(conn)
	peerPID := windows.GetNamedPipeClientProcessId
	if server {
		peerPID = windows.GetNamedPipeServerProcessId
	}
	var pid uint32
	if peerPID(windows.Handle(file.Fd()), &pid) != nil {
		return false
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(process) }()
	var token windows.Token
	if windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token) != nil {
		return false
	}
	defer func() { _ = token.Close() }()
	peer, err := token.GetTokenUser()
	if err != nil {
		return false
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	return err == nil && peer.User.Sid.Equals(user.User.Sid)
}
