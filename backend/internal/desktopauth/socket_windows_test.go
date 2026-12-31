package desktopauth

import (
	"errors"
	"io"
	"syscall"
	"testing"
)

func TestBusyPipe(t *testing.T) {
	dir := t.TempDir()
	old, err := listen(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	go func() {
		conn, err := old.Accept()
		if err == nil {
			defer conn.Close()
			_, _ = io.Copy(io.Discard, conn)
		}
	}()

	next, err := listen(dir)
	if next != nil {
		next.Close()
	}
	if !errors.Is(err, syscall.EADDRINUSE) {
		t.Fatalf("expected a retry while the first helper owns the pipe, got %v", err)
	}
}
