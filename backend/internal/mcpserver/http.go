package mcpserver

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	// HeaderBrowserCapability carries a session's rotated browser capability on HTTP MCP calls.
	HeaderBrowserCapability = "X-AO-Browser-Capability"
	// HeaderComputerUseTarget carries a session's HMAC-signed launch computer-use target.
	HeaderComputerUseTarget = "X-AO-Computer-Use-Target"

	httpKeyFileName    = "ao-mcp.key"
	httpMACDomain      = "ao-mcp-v1\x00"
	httpSideMACDomain  = "ao-mcp-side-v1\x00"
	defaultCUAToolsTTL = 30 * time.Second
)

// HTTPServiceOptions configures an in-process Streamable HTTP MCP endpoint.
type HTTPServiceOptions struct {
	BaseURL         string
	DataDir         string
	RunFile         string
	AgentBrowserURL string
	Version         string
	CUAToolsTTL     time.Duration
	SessionLookup   func(ctx context.Context, sessionID string) (SessionConfig, bool)
	SideLookup      func(ctx context.Context, hostID string) (SessionConfig, bool)
	NewDaemon       func(baseURL string, cfg SessionConfig) Daemon
	OnToolCalled    func(name string, failed bool)
}

// HTTPService serves Orchestrator's built-in MCP tools over loopback Streamable HTTP.
type HTTPService struct {
	dataDir         string
	runFile         string
	agentBrowserURL string
	version         string
	lookup          func(ctx context.Context, sessionID string) (SessionConfig, bool)
	sideLookup      func(ctx context.Context, hostID string) (SessionConfig, bool)
	newDaemonFn     func(baseURL string, cfg SessionConfig) Daemon
	onToolCalled    func(name string, failed bool)

	httpClient   *http.Client
	streamClient *http.Client
	handler      *mcp.StreamableHTTPHandler

	mu       sync.Mutex
	baseURL  string
	tokenKey []byte
	reports  sync.WaitGroup

	cuaMu        sync.Mutex
	cuaTools     []cuaAgentTool
	cuaExpiresAt time.Time
	cuaTTL       time.Duration
	now          func() time.Time
}

type httpSessionConfigKey struct{}

// NewHTTPService constructs a Streamable HTTP MCP service.
func NewHTTPService(opts HTTPServiceOptions) *HTTPService {
	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = Version
	}
	cuaTTL := opts.CUAToolsTTL
	if cuaTTL <= 0 {
		cuaTTL = defaultCUAToolsTTL
	}
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	var pooled *http.Transport
	if ok && baseTransport != nil {
		pooled = baseTransport.Clone()
	} else {
		pooled = &http.Transport{}
	}
	streamTransport := pooled.Clone()
	streamTransport.ResponseHeaderTimeout = 2 * time.Minute

	s := &HTTPService{
		dataDir:         opts.DataDir,
		runFile:         opts.RunFile,
		agentBrowserURL: strings.TrimSpace(opts.AgentBrowserURL),
		version:         version,
		lookup:          opts.SessionLookup,
		sideLookup:      opts.SideLookup,
		newDaemonFn:     opts.NewDaemon,
		onToolCalled:    opts.OnToolCalled,
		httpClient:      &http.Client{Timeout: 2 * time.Minute, Transport: pooled},
		streamClient:    &http.Client{Transport: streamTransport},
		baseURL:         strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/"),
		cuaTTL:          cuaTTL,
		now:             time.Now,
	}
	s.handler = mcp.NewStreamableHTTPHandler(s.serverForRequest, &mcp.StreamableHTTPOptions{
		Stateless:           true,
		MaxRequestBodyBytes: maxRelayMessage,
	})
	return s
}

// SetBaseURL updates the loopback base URL used for generated endpoint URLs and daemon callbacks.
func (s *HTTPService) SetBaseURL(baseURL string) {
	s.mu.Lock()
	s.baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	s.mu.Unlock()
}

// Token returns the per-session hex HMAC-SHA256 bearer token.
func (s *HTTPService) Token(sessionID string) (string, error) {
	return s.scopedToken(httpMACDomain, sessionID)
}

// SideToken returns the per-side-host hex HMAC-SHA256 bearer token.
func (s *HTTPService) SideToken(hostID string) (string, error) {
	return s.scopedToken(httpSideMACDomain, hostID)
}

func (s *HTTPService) scopedToken(macDomain, id string) (string, error) {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return "", errors.New("session id is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hmacTokenLocked(macDomain, trimmed)
}

// VerifyToken reports whether bearer is the valid HMAC token for sessionID.
func (s *HTTPService) VerifyToken(sessionID, bearer string) bool {
	return s.verifyScopedToken(httpMACDomain, sessionID, bearer)
}

// VerifySideToken reports whether bearer is the valid HMAC token for a side host.
func (s *HTTPService) VerifySideToken(hostID, bearer string) bool {
	return s.verifyScopedToken(httpSideMACDomain, hostID, bearer)
}

func (s *HTTPService) verifyScopedToken(macDomain, id, bearer string) bool {
	trimmed := strings.TrimSpace(id)
	token := strings.TrimSpace(bearer)
	if trimmed == "" || token == "" || strings.HasPrefix(token, access.TokenPrefix) {
		return false
	}
	s.mu.Lock()
	want, err := s.hmacTokenLocked(macDomain, trimmed)
	s.mu.Unlock()
	if err != nil {
		return false
	}
	return hmac.Equal([]byte(want), []byte(token))
}

func tokenSubject(id, computerUseTarget string) (string, bool) {
	trimmedID := strings.TrimSpace(id)
	target := strings.TrimSpace(computerUseTarget)
	if trimmedID == "" || strings.ContainsRune(trimmedID, 0) || strings.ContainsRune(target, 0) {
		return "", false
	}
	if target == "" {
		return trimmedID, true
	}
	return trimmedID + "\x00cua:" + target, true
}

// ForSession returns the loopback HTTP MCP endpoint URL and auth headers for sessionID.
func (s *HTTPService) ForSession(sessionID string) (endpointURL string, headers map[string]string, ok bool) {
	return s.ForSessionWithComputerUse(sessionID, "")
}

// ForSessionWithComputerUse returns the loopback HTTP MCP endpoint URL and auth headers for sessionID and its launch computer-use target.
func (s *HTTPService) ForSessionWithComputerUse(sessionID, computerUseTarget string) (endpointURL string, headers map[string]string, ok bool) {
	return s.endpointFor(httpMACDomain, "/mcp/s/", sessionID, computerUseTarget)
}

// ForSide returns the loopback HTTP MCP endpoint URL and auth headers for a side host.
func (s *HTTPService) ForSide(hostID string) (endpointURL string, headers map[string]string, ok bool) {
	return s.ForSideWithComputerUse(hostID, "")
}

// ForSideWithComputerUse returns the loopback HTTP MCP endpoint URL and auth headers for a side host and its launch computer-use target.
func (s *HTTPService) ForSideWithComputerUse(hostID, computerUseTarget string) (endpointURL string, headers map[string]string, ok bool) {
	return s.endpointFor(httpSideMACDomain, "/mcp/side/", hostID, computerUseTarget)
}

func (s *HTTPService) endpointFor(macDomain, pathPrefix, id, computerUseTarget string) (endpointURL string, headers map[string]string, ok bool) {
	trimmed := strings.TrimSpace(id)
	target := strings.TrimSpace(computerUseTarget)
	subject, valid := tokenSubject(trimmed, target)
	if !valid {
		return "", nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.baseURL == "" {
		return "", nil, false
	}
	token, err := s.hmacTokenLocked(macDomain, subject)
	if err != nil {
		return "", nil, false
	}
	endpointURL = s.baseURL + pathPrefix + url.PathEscape(trimmed) + "/ao"
	headers = map[string]string{"Authorization": "Bearer " + token}
	if target != "" {
		headers[HeaderComputerUseTarget] = target
	}
	return endpointURL, headers, true
}

// ServeSession authenticates and serves one Streamable HTTP MCP request for sessionID.
func (s *HTTPService) ServeSession(w http.ResponseWriter, r *http.Request, sessionID string) {
	id := strings.TrimSpace(sessionID)
	cuaTarget := strings.TrimSpace(r.Header.Get(HeaderComputerUseTarget))
	subject, valid := tokenSubject(id, cuaTarget)
	if !valid || !s.verifyScopedToken(httpMACDomain, subject, bearerToken(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	cfg, ok := s.resolveSessionConfig(r, id, false, cuaTarget)
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	access.NoteCaller(r.Context(), access.Caller{Kind: access.CallerSession, ID: id})
	ctx := context.WithValue(r.Context(), httpSessionConfigKey{}, cfg)
	s.handler.ServeHTTP(w, r.WithContext(ctx))
}

// ServeSide authenticates and serves one Streamable HTTP MCP request for a side chat host.
func (s *HTTPService) ServeSide(w http.ResponseWriter, r *http.Request, hostID string) {
	id := strings.TrimSpace(hostID)
	cuaTarget := strings.TrimSpace(r.Header.Get(HeaderComputerUseTarget))
	subject, valid := tokenSubject(id, cuaTarget)
	if !valid || !s.verifyScopedToken(httpSideMACDomain, subject, bearerToken(r)) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	cfg, ok := s.resolveSessionConfig(r, id, true, cuaTarget)
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	access.NoteCaller(r.Context(), access.Caller{Kind: access.CallerSession, ID: id})
	ctx := context.WithValue(r.Context(), httpSessionConfigKey{}, cfg)
	s.handler.ServeHTTP(w, r.WithContext(ctx))
}

// Wait blocks until background tool-telemetry posts have completed.
func (s *HTTPService) Wait() {
	s.reports.Wait()
}

func (s *HTTPService) resolveSessionConfig(r *http.Request, id string, side bool, cuaTarget string) (SessionConfig, bool) {
	var cfg SessionConfig
	if side {
		if s.sideLookup == nil {
			return SessionConfig{}, false
		}
		lookedUp, ok := s.sideLookup(r.Context(), id)
		if !ok {
			return SessionConfig{}, false
		}
		cfg = lookedUp
	} else if s.lookup != nil {
		lookedUp, ok := s.lookup(r.Context(), id)
		if !ok {
			return SessionConfig{}, false
		}
		cfg = lookedUp
	}
	cfg.SessionID = id
	cfg.Token = ""
	cfg.ShellTerminal = false
	if cuaTarget != "" {
		cfg.ComputerUse = true
		cfg.ComputerUseTarget = cuaTarget
	}
	if cfg.DataDir == "" {
		cfg.DataDir = s.dataDir
	}
	if cfg.RunFile == "" {
		cfg.RunFile = s.runFile
	}
	if cfg.AgentBrowserURL == "" {
		cfg.AgentBrowserURL = s.agentBrowserURL
	}
	if side || cfg.SideConversationID != "" {
		cfg.BrowserCapability = ""
	} else if capability := strings.TrimSpace(r.Header.Get(HeaderBrowserCapability)); capability != "" {
		cfg.BrowserCapability = capability
	}
	return cfg, true
}

func (s *HTTPService) serverForRequest(r *http.Request) *mcp.Server {
	cfg, ok := r.Context().Value(httpSessionConfigKey{}).(SessionConfig)
	if !ok {
		return nil
	}
	daemon := s.daemonFor(cfg)
	if daemon == nil {
		return nil
	}
	srv := newServer(daemon, cfg, s.version)
	srv.cuaTools = func(ctx context.Context) ([]cuaAgentTool, error) {
		return s.cachedCUATools(ctx, daemon)
	}
	if s.onToolCalled != nil {
		srv.toolCalled = s.onToolCalled
	} else {
		srv.toolCalled = func(name string, failed bool) {
			s.reports.Go(func() { reportToolCall(daemon, name, failed) })
		}
	}
	return srv.mcp
}

func (s *HTTPService) cachedCUATools(ctx context.Context, daemon Daemon) ([]cuaAgentTool, error) {
	now := s.now()
	s.cuaMu.Lock()
	if len(s.cuaTools) > 0 && now.Before(s.cuaExpiresAt) {
		tools := s.cuaTools
		s.cuaMu.Unlock()
		return tools, nil
	}
	s.cuaMu.Unlock()

	var response struct {
		Tools []cuaAgentTool `json:"tools"`
	}
	if err := daemon.GetJSON(ctx, "computer-use/agent-tools", &response); err != nil {
		return nil, err
	}
	if len(response.Tools) == 0 {
		return nil, nil
	}
	tools := append([]cuaAgentTool(nil), response.Tools...)
	s.cuaMu.Lock()
	s.cuaTools = tools
	s.cuaExpiresAt = s.now().Add(s.cuaTTL)
	s.cuaMu.Unlock()
	return tools, nil
}

func (s *HTTPService) daemonFor(cfg SessionConfig) Daemon {
	s.mu.Lock()
	baseURL := s.baseURL
	s.mu.Unlock()
	if s.newDaemonFn != nil {
		return s.newDaemonFn(baseURL, cfg)
	}
	if baseURL == "" {
		return nil
	}
	return NewLoopbackDaemonClient(baseURL, s.httpClient, s.streamClient, cfg)
}

func (s *HTTPService) hmacTokenLocked(macDomain, id string) (string, error) {
	if s.tokenKey == nil {
		key, err := loadOrCreateHTTPKey(s.dataDir)
		if err != nil {
			return "", err
		}
		s.tokenKey = key
	}
	mac := hmac.New(sha256.New, s.tokenKey)
	_, _ = mac.Write([]byte(macDomain))
	_, _ = mac.Write([]byte(id))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

func loadOrCreateHTTPKey(dataDir string) ([]byte, error) {
	if dataDir == "" {
		key := make([]byte, sha256.Size)
		if _, err := rand.Read(key); err != nil {
			return nil, errors.WithStack(err)
		}
		return key, nil
	}
	path := filepath.Join(dataDir, httpKeyFileName)
	key, err := os.ReadFile(path) // #nosec G304 -- path is the daemon's own data file.
	if errors.Is(err, fs.ErrNotExist) || (err == nil && len(key) < sha256.Size) {
		key = make([]byte, sha256.Size)
		if _, err := rand.Read(key); err != nil {
			return nil, errors.WithStack(err)
		}
		if err := writeKeyAtomically(path, key); err != nil {
			return nil, err
		}
		return key, nil
	}
	if err != nil {
		return nil, errors.WithStack(err)
	}
	return key, nil
}

func writeKeyAtomically(path string, key []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.WithStack(err)
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return errors.WithStack(err)
	}
	name := tmp.Name()
	defer func() { _ = os.Remove(name) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return errors.WithStack(err)
	}
	if _, err := tmp.Write(key); err != nil {
		_ = tmp.Close()
		return errors.WithStack(err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return errors.WithStack(err)
	}
	if err := tmp.Close(); err != nil {
		return errors.WithStack(err)
	}
	return errors.WithStack(os.Rename(name, path))
}

func bearerToken(r *http.Request) string {
	scheme, value, ok := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(value)
}
