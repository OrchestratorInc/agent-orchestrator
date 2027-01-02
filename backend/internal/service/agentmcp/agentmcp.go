// Package agentmcp manages the tool servers Claude Code and Codex configure
// for themselves, through each CLI's own `mcp` commands.
package agentmcp

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/mattn/go-shellwords"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	aoerrors "github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// Where a server comes from.
const (
	SourceUser     = "user"
	SourcePlugin   = "plugin"
	SourceClaudeAI = "claude.ai"
)

// What the harness reports about a server.
const (
	StatusConnected = "connected"
	StatusNeedsAuth = "needs-auth"
	StatusFailed    = "failed"
	StatusPending   = "pending"
	StatusUnchecked = "unchecked"
	StatusOn        = "on"
	StatusOff       = "off"
)

// ErrUnsupported reports a harness whose tool servers are not managed here.
var ErrUnsupported = aoerrors.New("this agent's tool servers cannot be managed here")

// ErrInvalid reports a server name or target the CLI cannot take.
var ErrInvalid = aoerrors.New("invalid tool server")

// ErrCommand reports the harness CLI refusing a request; the message is its own.
var ErrCommand = aoerrors.New("the agent refused")

// ErrExists reports a name the harness already uses for another server.
var ErrExists = aoerrors.New("a tool server with this name already exists")

// ErrSignInUnknown reports a sign-in that is not open.
var ErrSignInUnknown = aoerrors.New("the sign-in is no longer open")

// Server is one tool server as the harness lists it.
type Server struct {
	Name       string `json:"name"`
	Source     string `json:"source"`
	Plugin     string `json:"plugin,omitempty"`
	Transport  string `json:"transport"`
	Target     string `json:"target"`
	Status     string `json:"status"`
	Detail     string `json:"detail,omitempty"`
	Enabled    *bool  `json:"enabled,omitempty"`
	CanSignIn  bool   `json:"canSignIn"`
	CanSignOut bool   `json:"canSignOut"`
	CanRemove  bool   `json:"canRemove"`
	CanToggle  bool   `json:"canToggle"`
}

// Deps are what the service needs from the daemon.
type Deps struct {
	Binary       func(context.Context, domain.AgentHarness) (string, error)
	AccountEnv   func(context.Context, domain.AgentHarness) (map[string]string, error)
	CodexHome    string
	ClaudeConfig string
	Spawn        func(ctx context.Context, argv, env []string) (ports.Stream, error)
}

// Service runs the harness CLIs. Changes to configuration run as the
// computer's own login, which account folders share; reads and sign-ins run
// as the account new tasks use.
type Service struct {
	deps    Deps
	run     func(ctx context.Context, env []string, argv ...string) ([]byte, error)
	mu      sync.Mutex
	signIns map[string]*signIn
	config  sync.Mutex
}

// New builds the service.
func New(deps Deps) *Service {
	return &Service{deps: deps, run: runCLI, signIns: map[string]*signIn{}}
}

func runCLI(ctx context.Context, env []string, argv ...string) ([]byte, error) {
	cmd := process.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = env
	cmd.Dir, _ = os.UserHomeDir()
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	return out.Bytes(), err
}

func supported(h domain.AgentHarness) bool {
	return h == domain.HarnessClaudeCode || h == domain.HarnessCodex
}

func (s *Service) command(ctx context.Context, h domain.AgentHarness, asAccount bool, args ...string) ([]string, []string, error) {
	if !supported(h) {
		return nil, nil, ErrUnsupported
	}
	bin, err := s.deps.Binary(ctx, h)
	if err != nil {
		return nil, nil, err
	}
	var overlay map[string]string
	if asAccount && s.deps.AccountEnv != nil {
		if overlay, err = s.deps.AccountEnv(ctx, h); err != nil {
			return nil, nil, err
		}
	}
	return append([]string{bin, "mcp"}, args...), processenv.Merge(overlay), nil
}

func (s *Service) exec(ctx context.Context, h domain.AgentHarness, asAccount bool, timeout time.Duration, args ...string) ([]byte, error) {
	argv, env, err := s.command(ctx, h, asAccount, args...)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	out, err := s.run(ctx, env, argv...)
	if err != nil {
		msg := strings.TrimSpace(ansi.ReplaceAllString(string(out), ""))
		if msg == "" {
			msg = err.Error()
		}
		return out, aoerrors.Errorf("%w: %s mcp %s: %s", ErrCommand, filepath.Base(argv[0]), args[0], msg)
	}
	return out, nil
}

// List reports the harness's tool servers.
func (s *Service) List(ctx context.Context, h domain.AgentHarness) ([]Server, error) {
	if h == domain.HarnessCodex {
		out, err := s.exec(ctx, h, true, 30*time.Second, "list", "--json")
		if err != nil {
			return nil, err
		}
		text, _ := os.ReadFile(filepath.Join(s.deps.CodexHome, "config.toml"))
		return parseCodexList(out, codexDeclared(string(text)))
	}
	out, err := s.exec(ctx, h, true, 50*time.Second, "list")
	if err != nil {
		return nil, err
	}
	servers := parseClaudeList(string(out))
	shared := claudeSharedTargets(s.deps.ClaudeConfig)
	for i := range servers {
		if target, ok := shared[servers[i].Name]; !ok || target != servers[i].Target {
			servers[i].CanRemove = false
		}
	}
	return servers, nil
}

// Add declares a server for every account: a URL is a remote server, anything
// else is the command that starts one.
func (s *Service) Add(ctx context.Context, h domain.AgentHarness, name, target string) error {
	target = strings.TrimSpace(target)
	remote := strings.HasPrefix(target, "https://") || strings.HasPrefix(target, "http://")
	fields := []string{target}
	if !remote {
		var err error
		if fields, err = shellwords.Parse(target); err != nil {
			return ErrInvalid
		}
	}
	if !validName(name) || len(fields) == 0 || fields[0] == "" || (remote && strings.ContainsAny(target, " \t\r\n")) {
		return ErrInvalid
	}
	if h == domain.HarnessCodex {
		return s.addCodex(ctx, name, fields, remote)
	}
	var args []string
	switch {
	case remote:
		args = []string{"add", "-s", "user", "-t", "http", name, fields[0]}
	default:
		args = append([]string{"add", "-s", "user", name, "--"}, fields...)
	}
	_, err := s.exec(ctx, h, false, 30*time.Second, args...)
	return err
}

func (s *Service) addCodex(ctx context.Context, name string, fields []string, remote bool) error {
	if !bareTOMLKey.MatchString(name) {
		return ErrInvalid
	}
	s.config.Lock()
	defer s.config.Unlock()
	path := s.codexConfigPath()
	text, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if _, ok := codexDeclared(string(text))[name]; ok {
		return ErrExists
	}
	if !remote {
		_, err := s.exec(ctx, domain.HarnessCodex, false, 30*time.Second, append([]string{"add", name, "--"}, fields...)...)
		return err
	}
	out, err := addCodexURL(string(text), name, fields[0])
	if err != nil {
		return aoerrors.Join(ErrInvalid, err)
	}
	return replaceFile(path, out)
}

func (s *Service) codexConfigPath() string {
	path := filepath.Join(s.deps.CodexHome, "config.toml")
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return resolved
	}
	return path
}

func replaceFile(path, text string) error {
	mode := os.FileMode(0o600)
	if info, err := os.Stat(path); err == nil {
		mode = info.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".ao-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := tmp.WriteString(text); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp.Name(), mode); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// Remove deletes a server the user declared.
func (s *Service) Remove(ctx context.Context, h domain.AgentHarness, name string) error {
	if !validName(name) {
		return ErrInvalid
	}
	args := []string{"remove", name}
	if h == domain.HarnessClaudeCode {
		args = []string{"remove", "-s", "user", name}
	} else {
		s.config.Lock()
		defer s.config.Unlock()
	}
	_, err := s.exec(ctx, h, false, 30*time.Second, args...)
	return err
}

// SignOut forgets the account's sign-in to a server.
func (s *Service) SignOut(ctx context.Context, h domain.AgentHarness, name string) error {
	if !validName(name) {
		return ErrInvalid
	}
	_, err := s.exec(ctx, h, true, 30*time.Second, "logout", name)
	return err
}

// SetEnabled turns a Codex server on or off for every account and session.
func (s *Service) SetEnabled(_ context.Context, h domain.AgentHarness, name string, enabled bool) error {
	if h != domain.HarnessCodex {
		return ErrUnsupported
	}
	s.config.Lock()
	defer s.config.Unlock()
	path := s.codexConfigPath()
	text, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	out, err := setCodexEnabled(string(text), name, enabled)
	if err != nil {
		return aoerrors.Join(ErrInvalid, err)
	}
	return replaceFile(path, out)
}

func validName(name string) bool {
	return name != "" && !strings.HasPrefix(name, "-") && !strings.ContainsAny(name, "\r\n\x00")
}

var ansi = regexp.MustCompile(`\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[\x20-\x2f]*[\x40-\x7e]`)
