package main

import (
	"bytes"
	"io"
	"net"
	"testing"
	"time"
)

func startBridge(t *testing.T, in io.Reader, out io.Writer, drain time.Duration) (*net.TCPConn, <-chan error) {
	t.Helper()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.DialTCP("tcp4", nil, listener.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	server, err := listener.AcceptTCP()
	if err != nil {
		client.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { server.Close() })
	if err := server.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- forward(client, in, out, drain) }()
	return server, done
}

func wait(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("bridge did not exit")
		return nil
	}
}

func TestHalfCloseDrainsBinaryResponse(t *testing.T) {
	request := bytes.Repeat([]byte{0, 10, 13, 26, 128, 255}, 32768)
	response := bytes.Repeat([]byte{255, 254, 0, 1}, 32768)
	var output bytes.Buffer
	backend, done := startBridge(t, bytes.NewReader(request), &output, 5*time.Second)
	got, err := io.ReadAll(backend)
	if err != nil || !bytes.Equal(got, request) {
		t.Fatalf("backend read %d request bytes before EOF: %v", len(got), err)
	}
	if _, err := backend.Write(response); err != nil {
		t.Fatal(err)
	}
	if err := backend.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if err := wait(t, done); err != nil || !bytes.Equal(output.Bytes(), response) {
		t.Fatalf("bridge returned %d response bytes: %v", output.Len(), err)
	}
}

func TestBackendEOFExitsWithOpenStdin(t *testing.T) {
	input, writer := io.Pipe()
	defer writer.Close()
	backend, done := startBridge(t, input, io.Discard, 10*time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("open viewer disconnected: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if err := backend.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if err := wait(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestAbandonedClientBoundsDrain(t *testing.T) {
	reader, output := io.Pipe()
	defer reader.Close()
	backend, done := startBridge(t, bytes.NewReader(nil), output, 50*time.Millisecond)
	if _, err := io.ReadAll(backend); err != nil {
		t.Fatal(err)
	}
	// The client is gone, so its stdout pipe can never accept this response.
	if _, err := backend.Write([]byte("reply")); err != nil {
		t.Fatal(err)
	}
	if err := wait(t, done); err == nil {
		t.Fatal("abandoned response did not time out")
	}
}

func TestActiveResponseExtendsDrain(t *testing.T) {
	var output bytes.Buffer
	const idle = 300 * time.Millisecond
	backend, done := startBridge(t, bytes.NewReader(nil), &output, idle)
	if _, err := io.ReadAll(backend); err != nil {
		t.Fatal(err)
	}
	for i := byte(0); i < 6; i++ {
		time.Sleep(idle / 4)
		if _, err := backend.Write([]byte{i}); err != nil {
			t.Fatal(err)
		}
	}
	if err := backend.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if err := wait(t, done); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(output.Bytes(), []byte{0, 1, 2, 3, 4, 5}) {
		t.Fatalf("incomplete reply: %v", output.Bytes())
	}
}
