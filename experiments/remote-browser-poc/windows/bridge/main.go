// rbbridge serves one Docker exec session. Stdout carries only rbhost response bytes.
package main

import (
	"errors"
	"io"
	"net"
	"os"
	"time"
)

func main() {
	conn, err := net.DialTimeout("tcp4", "127.0.0.1:8080", 5*time.Second)
	if err != nil {
		os.Exit(1)
	}
	if err := forward(conn.(*net.TCPConn), os.Stdin, os.Stdout, 2*time.Minute); err != nil {
		os.Exit(1)
	}
}

type responseWriter struct {
	output   io.Writer
	progress chan struct{}
}

func (w responseWriter) Write(p []byte) (int, error) {
	n, err := w.output.Write(p)
	if n > 0 {
		select {
		case w.progress <- struct{}{}:
		default:
		}
	}
	return n, err
}

func forward(conn *net.TCPConn, input io.Reader, output io.Writer, drainTimeout time.Duration) error {
	defer conn.Close()
	request := make(chan error, 1)
	go func() {
		_, err := io.Copy(conn, input)
		if err == nil {
			err = conn.CloseWrite()
		}
		request <- err
	}()
	response := make(chan error, 1)
	progress := make(chan struct{}, 1)
	go func() {
		_, err := io.Copy(responseWriter{output, progress}, conn)
		response <- err
	}()

	select {
	case err := <-response:
		// Docker can leave stdin open after rbhost disconnects. Exit the process
		// without waiting on that pipe.
		return err
	case err := <-request:
		if err != nil {
			return err
		}
	}

	// A half-closed client can still receive a slow reply. Exit when output
	// stops making progress. Open viewers have no deadline.
	idle := time.NewTimer(drainTimeout)
	defer idle.Stop()
	for {
		select {
		case err := <-response:
			return err
		case <-progress:
			idle.Reset(drainTimeout)
		case <-idle.C:
			return errors.New("rbhost response stalled after stdin closed")
		}
	}
}
