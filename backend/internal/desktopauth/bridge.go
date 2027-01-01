// Package desktopauth connects a local CLI to the running desktop, independently
// of the daemon and its HTTP listeners. Only Electron can renew a desktop token.
package desktopauth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// Request asks about the account or requests access for an already selected user.
type Request struct {
	CloudURL     string `json:"cloudUrl"`
	UserID       string `json:"userId"`
	IdentityOnly bool   `json:"identityOnly"`
}

// Credential contains only the fields Electron can lend to a local command.
type Credential struct {
	UserID      string `json:"userId"`
	Email       string `json:"email"`
	AccessToken string `json:"accessToken,omitempty"`
}

// Match the desktop control-plane policy before either side of the bridge
// handles a credential. Only local development can use plain HTTP.
func (r Request) validTarget() bool {
	u, err := url.Parse(r.CloudURL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	host := u.Hostname()
	return u.Scheme == "http" && (strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback())
}

func (r Request) filter(c Credential) Credential {
	if c.UserID == "" {
		return Credential{}
	}
	if r.IdentityOnly || r.UserID != c.UserID {
		c.AccessToken = ""
	}
	return c
}

// Lookup returns an empty credential for an absent or signed-out desktop.
// A timeout or interrupted exchange leaves the desktop account unknown.
func Lookup(ctx context.Context, dir string, request Request) (Credential, error) {
	if !request.validTarget() {
		return Credential{}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := dial(ctx, dir)
	if err != nil {
		var timeout net.Error
		if errors.As(err, &timeout) && timeout.Timeout() {
			return Credential{}, err
		}
		return Credential{}, nil
	}
	defer func() { _ = conn.Close() }()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if !sameUser(conn, true) {
		return Credential{}, errors.New("cannot verify the desktop user")
	}
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return Credential{}, err
	}
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return Credential{}, err
	}
	var c Credential
	if err := json.NewDecoder(io.LimitReader(conn, 64<<10)).Decode(&c); err != nil {
		return Credential{}, err
	}
	if err := ctx.Err(); err != nil {
		return Credential{}, err
	}
	return request.filter(c), nil
}

// Serve runs as a child of Electron. One request at a time keeps each reply
// paired with its caller even if the caller disconnects during a refresh.
func Serve(dir string, in io.Reader, out io.Writer) error {
	listener, err := listen(dir)
	if err != nil && !errors.Is(err, syscall.EADDRINUSE) {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	responses := make(chan Credential)
	go func() {
		defer close(responses)
		defer cancel()
		decoder := json.NewDecoder(in)
		for {
			var c Credential
			if decoder.Decode(&c) != nil {
				return
			}
			select {
			case responses <- c:
			case <-ctx.Done():
				return
			}
		}
	}()
	for delay := 100 * time.Millisecond; errors.Is(err, syscall.EADDRINUSE); delay = min(2*delay, 2*time.Second) {
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
			listener, err = listen(dir)
		}
	}
	if err != nil {
		return err
	}
	closeListener := func() { _ = listener.Close() }
	defer closeListener()
	stop := context.AfterFunc(ctx, closeListener)
	defer stop()
	for {
		conn, err := listener.Accept()
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		if err != nil {
			return err
		}
		err = serveOne(conn, out, responses)
		if err != nil {
			return err
		}
	}
}

func serveOne(conn net.Conn, out io.Writer, responses <-chan Credential) error {
	defer func() { _ = conn.Close() }()
	if !sameUser(conn, false) || conn.SetReadDeadline(time.Now().Add(time.Second)) != nil {
		return nil
	}
	var req Request
	if json.NewDecoder(io.LimitReader(conn, 4096)).Decode(&req) != nil || !req.validTarget() {
		return nil
	}
	if err := json.NewEncoder(out).Encode(req); err != nil {
		return err
	}
	c, ok := <-responses
	if !ok {
		return nil
	}
	if conn.SetWriteDeadline(time.Now().Add(time.Second)) == nil {
		_ = json.NewEncoder(conn).Encode(req.filter(c)) //nolint:gosec // G117: the access token travels only over the verified same-user connection.
	}
	return nil
}
