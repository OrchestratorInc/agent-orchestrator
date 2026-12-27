package desktopauth

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net"
	"path/filepath"
	"runtime"
	"strings"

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
	return winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + sid + ")"})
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
