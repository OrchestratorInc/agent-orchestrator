//go:build windows

package persistenthost

import (
	"context"
	"errors"
	"net"
	"os"
	"strconv"
	"testing"
	"time"
)

func TestHostProcessIdentityRejectsReusedPID(t *testing.T) {
	pid := os.Getpid()
	if !hostProcessAlive(pid, time.Now()) {
		t.Fatal("The live host must remain available")
	}
	if hostProcessAlive(pid, time.Now().Add(-24*time.Hour)) {
		t.Fatal("The process started after the saved host record")
	}
}

func TestReusedPIDAllowsReconnectAndLockRecovery(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "reused-pid"
	dir, err := hostDir(dataDir, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	listener.Close()
	old := time.Now().Add(-24 * time.Hour)
	d := Descriptor{Version: ProtocolVersion, SessionID: sessionID, Address: address,
		Token: "stale", PID: os.Getpid(), StartedAt: old}
	if err := writeDescriptor(dataDir, d); err != nil {
		t.Fatal(err)
	}
	cfg := Config{DataDir: dataDir, SessionID: sessionID, ReconnectOnly: true}
	if _, err := ConnectOrStart(context.Background(), cfg); !errors.Is(err, ErrNotRunning) {
		t.Fatalf("Reconnect returned %v, expected stopped host", err)
	}
	lock, _ := lockPath(dataDir, sessionID)
	if err := os.WriteFile(lock, []byte(strconv.Itoa(os.Getpid())), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(lock, old, old); err != nil {
		t.Fatal(err)
	}
	release, err := acquireHostLock(dataDir, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if _, err := acquireHostLock(dataDir, sessionID); !errors.Is(err, ErrHostExists) {
		t.Fatalf("Live lock returned %v, expected existing host", err)
	}
}
