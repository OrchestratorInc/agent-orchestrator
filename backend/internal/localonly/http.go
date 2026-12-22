package localonly

import (
	"context"
	"errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

const Header = "X-AO-Local-Token"

func Install() {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.DialContext = Dial
	http.DefaultTransport = tr
}

func Dial(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil || (network != "tcp" && network != "tcp4" && network != "tcp6") || (host != "127.0.0.1" && host != "::1" && host != "localhost") {
		return nil, errors.New("network destination is outside local mode")
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		return nil, errors.New("invalid loopback port")
	}
	if host == "localhost" {
		host = "127.0.0.1"
	}
	return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, network, net.JoinHostPort(host, port))
}

type daemonTransport struct{ base http.RoundTripper }

func (d daemonTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	_, _, path, err := config.ResolvePaths()
	if err != nil {
		return nil, err
	}
	info, err := runfile.Read(path)
	if err != nil {
		return nil, err
	}
	if info == nil || len(info.LocalToken) != 64 || req.URL.Scheme != "http" || req.URL.User != nil || req.URL.Host != net.JoinHostPort(config.LoopbackHost, strconv.Itoa(info.Port)) || req.Host != req.URL.Host {
		return nil, errors.New("refusing an unverified local daemon endpoint")
	}
	r := req.Clone(req.Context())
	credential := info.LocalToken
	if key := os.Getenv("AO_SESSION_KEY"); key != "" {
		session := os.Getenv("AO_SESSION_ID")
		if session == "" {
			return nil, errors.New("session identity missing")
		}
		r.Header.Set(caller.Header, session)
		credential = key
	} else if r.Header.Get(caller.Header) != "" {
		return nil, errors.New("missing session credential, restart the agent")
	}
	r.Header.Set(Header, credential)
	return d.base.RoundTrip(r)
}

func Client(timeout time.Duration) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.DialContext = Dial
	return &http.Client{Timeout: timeout, Transport: daemonTransport{tr}, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("local daemon redirects are forbidden") }}
}
