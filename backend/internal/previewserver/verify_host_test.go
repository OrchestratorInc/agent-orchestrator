//go:build !windows

package previewserver

import (
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// slowConn takes its first write only after a while, as a slow connection does.
type slowConn struct {
	net.Conn
	once sync.Once
	hold time.Duration
}

func (c *slowConn) Write(p []byte) (int, error) {
	c.once.Do(func() { time.Sleep(c.hold) })
	return c.Conn.Write(p)
}

// What the helper wrote before it ended still arrives on a slow connection.
func TestTheEndOfTheReportArrivesOnASlowConnection(t *testing.T) {
	dir := t.TempDir()
	ao := filepath.Join(dir, "ao")
	if err := os.WriteFile(ao, []byte("#!/bin/sh\nhead -c 60000 /dev/zero\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	m := New(slog.New(slog.DiscardHandler), dir)
	t.Cleanup(m.Close)
	m.executable = func() (string, error) { return ao, nil }
	here, there := net.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- m.TestForAnotherComputer(t.Context(), &slowConn{Conn: there, hold: 1500 * time.Millisecond})
		_ = there.Close()
	}()
	got, err := io.ReadAll(here)
	if err != nil || len(got) != 60000 {
		t.Errorf("%d bytes arrived, err = %v", len(got), err)
	}
	if err := <-done; err != nil {
		t.Error(err)
	}
}

// The helper process gets what the other computer sends, and ends with it.
func TestTestForAnotherComputerEndsWithItsConnection(t *testing.T) {
	dir := t.TempDir()
	ao := filepath.Join(dir, "ao")
	script := "#!/bin/sh\necho \"$1 in $AO_DATA_DIR\"\ncat\necho gone > '" + dir + "/ended'\n"
	if err := os.WriteFile(ao, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	m := New(slog.New(slog.DiscardHandler), dir)
	t.Cleanup(m.Close)
	m.executable = func() (string, error) { return ao, nil }
	here, there := net.Pipe()
	done := make(chan error, 1)
	go func() { done <- m.TestForAnotherComputer(t.Context(), there); _ = there.Close() }()
	if _, err := here.Write([]byte("change\n")); err != nil {
		t.Fatal(err)
	}
	want := VerifyHostCommand + " in " + dir + "\nchange\n"
	got := make([]byte, len(want))
	if _, err := io.ReadFull(here, got); err != nil || string(got) != want {
		t.Fatalf("got %q, %v", got, err)
	}
	_ = here.Close()
	select {
	case err := <-done:
		if err != nil && !strings.Contains(err.Error(), "closed pipe") {
			t.Error(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the helper outlived its connection")
	}
	if _, err := os.Stat(filepath.Join(dir, "ended")); err != nil {
		t.Error(err)
	}
}
