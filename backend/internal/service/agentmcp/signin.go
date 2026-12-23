package agentmcp

import (
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	aoerrors "github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// SignIn is an open sign-in: the page to approve it on and whether the CLI
// still waits for the address that page returns to.
type SignIn struct {
	ID               string `json:"id"`
	AuthorizationURL string `json:"authorizationUrl"`
	NeedsAddress     bool   `json:"needsAddress"`
	Output           string `json:"output,omitempty"`
	Error            string `json:"error,omitempty"`
}

type signIn struct {
	key    string
	cancel context.CancelFunc
	write  func([]byte) (int, error)
	mu     sync.Mutex
	out    []byte
	link   string
	err    string
	ready  chan struct{}
	done   chan struct{}
	once   sync.Once
}

var signInLink = regexp.MustCompile(`https?://[^\s\x07\x1b"'<>]+`)

const signInLife = 10 * time.Minute

// StartSignIn runs the harness's own sign-in to a server as the account new
// tasks use and returns its authorization page.
func (s *Service) StartSignIn(ctx context.Context, h domain.AgentHarness, name string) (SignIn, error) {
	if !validName(name) {
		return SignIn{}, ErrInvalid
	}
	argv, env, err := s.command(ctx, h, true, "login", name, "--no-browser")
	if err != nil {
		return SignIn{}, err
	}
	key := string(h) + "\x00" + name
	s.mu.Lock()
	for _, open := range s.signIns {
		if open.key == key {
			open.cancel()
		}
	}
	s.mu.Unlock()
	life, cancel := context.WithTimeout(context.Background(), signInLife)
	stream, err := s.deps.Spawn(life, argv, env)
	if err != nil {
		cancel()
		return SignIn{}, err
	}
	in := &signIn{key: key, cancel: cancel, write: stream.Write, ready: make(chan struct{}), done: make(chan struct{})}
	id := uuid.NewString()
	s.mu.Lock()
	s.signIns[id] = in
	s.mu.Unlock()
	go func() {
		defer func() {
			stopped := life.Err()
			_ = stream.Close()
			cancel()
			in.mu.Lock()
			if in.link == "" {
				in.link = signInLink.FindString(ansi.ReplaceAllString(string(in.out), ""))
			}
			linked := in.link != ""
			in.mu.Unlock()
			result := ""
			switch {
			case !linked:
			case aoerrors.Is(stopped, context.DeadlineExceeded):
				result = "The sign-in timed out. Start again."
			case stopped != nil:
				result = "The sign-in was stopped."
			default:
				result = s.confirmSignIn(h, argv[0], name, env)
			}
			in.mu.Lock()
			in.err = result
			in.mu.Unlock()
			close(in.done)
			in.once.Do(func() { close(in.ready) })
			time.AfterFunc(time.Minute, func() {
				s.mu.Lock()
				delete(s.signIns, id)
				s.mu.Unlock()
			})
		}()
		buf := make([]byte, 4096)
		for {
			n, err := stream.Read(buf)
			in.mu.Lock()
			if len(in.out) < 64<<10 {
				in.out = append(in.out, buf[:n]...)
			}
			if in.link == "" {
				text := string(in.out)
				for _, at := range signInLink.FindAllStringIndex(text, -1) {
					if link := text[at[0]:at[1]]; at[1] < len(text) && strings.Contains(link, "redirect_uri=") {
						in.link = link
						in.once.Do(func() { close(in.ready) })
						break
					}
				}
			}
			in.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	select {
	case <-in.ready:
	case <-time.After(30 * time.Second):
		cancel()
		<-in.done
	case <-ctx.Done():
		cancel()
		return SignIn{}, ctx.Err()
	}
	return in.state(id)
}

func (in *signIn) state(id string) (SignIn, error) {
	in.mu.Lock()
	defer in.mu.Unlock()
	select {
	case <-in.done:
	default:
		return SignIn{ID: id, AuthorizationURL: in.link, NeedsAddress: true}, nil
	}
	if in.link == "" {
		return SignIn{}, aoerrors.Errorf("%w: %s", ErrCommand, tail(in.out))
	}
	return SignIn{ID: id, AuthorizationURL: in.link, Output: tail(in.out), Error: in.err}, nil
}

func (s *Service) confirmSignIn(h domain.AgentHarness, bin, name string, env []string) string {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	failed := "The sign-in did not finish. Start again."
	if h == domain.HarnessCodex {
		out, err := s.run(ctx, env, bin, "mcp", "list", "--json")
		if err != nil {
			return failed
		}
		var listed []struct {
			Name       string `json:"name"`
			AuthStatus string `json:"auth_status"`
		}
		if json.Unmarshal(out, &listed) != nil {
			return failed
		}
		for _, server := range listed {
			if server.Name == name && server.AuthStatus != "not_logged_in" {
				return ""
			}
		}
		return failed
	}
	out, err := s.run(ctx, env, bin, "mcp", "get", name)
	if err != nil {
		return failed
	}
	for _, line := range strings.Split(ansi.ReplaceAllString(string(out), ""), "\n") {
		if status, ok := strings.CutPrefix(strings.TrimSpace(line), "Status:"); ok {
			if strings.Contains(status, "✔") {
				return ""
			}
			return failed + " " + strings.TrimSpace(status)
		}
	}
	return failed
}

// FinishSignIn gives the CLI the address the browser opened after approval
// and waits for it to finish.
func (s *Service) FinishSignIn(ctx context.Context, id, address string) (SignIn, error) {
	s.mu.Lock()
	in := s.signIns[id]
	s.mu.Unlock()
	if in == nil {
		return SignIn{}, ErrSignInUnknown
	}
	address = strings.TrimSpace(address)
	got, err := url.Parse(address)
	if err != nil || got.RawQuery == "" || (got.Scheme != "http" && got.Scheme != "https") || strings.ContainsAny(address, "\r\n\x00\x1b") {
		return SignIn{}, ErrInvalid
	}
	select {
	case <-in.done:
		return in.state(id)
	default:
	}
	if _, err := in.write([]byte(address + "\r")); err != nil {
		return SignIn{}, ErrSignInUnknown
	}
	select {
	case <-in.done:
	case <-time.After(30 * time.Second):
	case <-ctx.Done():
		return SignIn{}, ctx.Err()
	}
	return in.state(id)
}

// SignInState reports whether an open sign-in still waits for the browser.
func (s *Service) SignInState(id string) (SignIn, error) {
	s.mu.Lock()
	in := s.signIns[id]
	s.mu.Unlock()
	if in == nil {
		return SignIn{}, ErrSignInUnknown
	}
	return in.state(id)
}

// CancelSignIn stops an open sign-in.
func (s *Service) CancelSignIn(id string) {
	s.mu.Lock()
	in := s.signIns[id]
	s.mu.Unlock()
	if in != nil {
		in.cancel()
	}
}

func tail(out []byte) string {
	text := strings.TrimSpace(ansi.ReplaceAllString(string(out), ""))
	if len(text) > 600 {
		text = text[len(text)-600:]
	}
	return text
}
