package persistenthost

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	protocolCodexPool  Protocol = "codex-pool"
	protocolClaudePool Protocol = "claude-pool"
)

type poolRequest struct {
	ID          string            `json:"id"`
	Fingerprint string            `json:"fingerprint,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
}

func connectPool(ctx context.Context, cfg Config) (*Transport, error) {
	pool, err := poolConfig(cfg)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	recovered := make(map[string]struct{})
	for {
		tr, err := ConnectOrStart(ctx, pool)
		if err == nil {
			return tr, nil
		}
		switch {
		case errors.Is(err, ErrNotRunning):
		case errors.Is(err, ErrOwnershipInconclusive):
			d, readErr := readDescriptor(pool.DataDir, pool.SessionID)
			if readErr != nil {
				return nil, err
			}
			if _, done := recovered[d.Token]; done {
				return nil, err
			}
			recovered[d.Token] = struct{}{}
			progressed, recoverErr := recoverSharedHost(ctx, pool, d.Token, func(id string) bool {
				return id != pool.ownSessionID()
			})
			if recoverErr != nil {
				return nil, recoverErr
			}
			if progressed {
				continue
			}
			tr, retryErr := ConnectOrStart(ctx, pool)
			if retryErr != nil {
				return nil, retryErr
			}
			return tr, nil
		default:
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func poolConfig(cfg Config) (Config, error) {
	dir := filepath.Join(cfg.DataDir, "codex-servers")
	protocol := protocolCodexPool
	req := &poolRequest{ID: cfg.SessionID}
	if cfg.Protocol == ProtocolACP {
		dir = filepath.Join(cfg.DataDir, "claude-servers")
		protocol = protocolClaudePool
		req.Fingerprint = cfg.OwnershipFingerprint
		cfg.Env, req.Env = processenv.SplitSession(cfg.Env)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Config{}, err
	}
	hash := sha256.New()
	enc := json.NewEncoder(hash)
	_ = enc.Encode(cfg.Argv)
	_ = enc.Encode(cfg.Env)
	files := []string{os.Args[0], cfg.Argv[0]}
	if protocol == protocolClaudePool && len(cfg.Argv) > 1 {
		files = append(files, cfg.Argv[1])
	}
	for _, file := range files {
		if stat, err := os.Stat(file); err == nil {
			_ = enc.Encode(stat.ModTime())
		}
	}
	key := fmt.Sprintf("%x", hash.Sum(nil))
	return Config{
		SessionID: key, DataDir: dir, Workdir: dir, Argv: cfg.Argv, Env: cfg.Env,
		Protocol: protocol, OwnershipFingerprint: key, newSession: req,
	}, nil
}

type providerPool struct {
	claude   map[int64]*pooledSession
	writeMu  sync.Mutex
	owner    *host
	dir      string
	desc     Descriptor
	mu       sync.Mutex
	sessions map[string]*pooledSession
	threads  map[string]*pooledSession
	active   map[string]string
	calls    map[int64]codexCall
	next     int64
	cleanup  sync.WaitGroup
	closing  bool
}

type pooledSession struct {
	channel int64
	env     map[string]string
	pool    *providerPool
	host    *host
	release func()
	ready   chan struct{}
	queue   [][]byte
	queued  int
	drained chan struct{}
}

// poolDataDir is where this pool's own host descriptor lives, matching the
// directory ConnectOrStart is given for the pool.
func (p *providerPool) poolDataDir() string {
	if p.desc.Protocol == protocolClaudePool {
		return filepath.Join(p.dir, "claude-servers")
	}
	return filepath.Join(p.dir, "codex-servers")
}

func newProviderPool(owner *host, dir string, d Descriptor) *providerPool {
	p := &providerPool{
		owner: owner, dir: dir, desc: d,
		sessions: make(map[string]*pooledSession), threads: make(map[string]*pooledSession),
		calls: make(map[int64]codexCall), active: make(map[string]string),
	}
	if d.Protocol == protocolClaudePool {
		p.claude = make(map[int64]*pooledSession)
	}
	time.AfterFunc(startupTimeout, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if len(p.sessions) == 0 {
			p.stop()
		}
	})
	return p
}

func (p *providerPool) session(req hello) (*host, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closing {
		return nil, ErrNotRunning
	}
	if req.NewSession == nil {
		if s := p.sessions[req.Token]; s != nil {
			select {
			case <-s.host.shutdown:
				if req.Action != "shutdown" {
					return nil, ErrNotRunning
				}
			default:
			}
			return s.host, nil
		}
		return nil, ErrUnauthorized
	}
	if req.Action != "attach" || subtle.ConstantTimeCompare([]byte(req.Token), []byte(p.desc.Token)) != 1 {
		return nil, ErrUnauthorized
	}
	id := req.NewSession.ID
	if p.claude != nil && req.NewSession.Fingerprint == "" {
		return nil, ErrIncompatible
	}
	// The same lock recovery takes before its final owner scan: either this
	// session publishes ownership first, or recovery decides first.
	releaseRecovery, err := acquireRecoveryLock(p.poolDataDir(), p.desc.SessionID)
	if err != nil {
		return nil, ErrOwnershipInconclusive
	}
	defer releaseRecovery()
	unlock, err := acquireHostLock(p.dir, id)
	if err != nil {
		return nil, err
	}
	token, err := randomToken()
	if err != nil {
		unlock()
		return nil, err
	}
	d := Descriptor{Version: ProtocolVersion, SessionID: id, Token: token, Address: p.desc.Address, PID: p.desc.PID, StartedAt: time.Now().UTC()}
	if p.claude != nil {
		d.Protocol = ProtocolACP
		d.OwnershipFingerprint = req.NewSession.Fingerprint
	}
	if err = writeDescriptor(p.dir, d); err != nil {
		unlock()
		return nil, err
	}
	path, _ := descriptorPath(p.dir, id)
	ctx, cancel := context.WithCancel(p.owner.ctx)
	h := &host{ctx: ctx, token: token, pendingRequests: make(map[string]*pendingRequest), shutdown: make(chan struct{})}
	s := &pooledSession{
		pool: p, host: h, ready: make(chan struct{}, 1), drained: make(chan struct{}, 1),
		release: func() {
			if current, err := readDescriptor(p.dir, id); err == nil && current.Token == token {
				_ = os.Remove(path)
			}
			unlock()
		},
	}
	h.stdin = s
	h.cond = sync.NewCond(&h.mu)
	if p.claude != nil {
		h.acp, err = newACPRelay(ctx, filepath.Join(filepath.Dir(path), "acp-prompt.journal"))
		if err != nil {
			cancel()
			s.release()
			return nil, err
		}
		p.next++
		s.channel = p.next
		s.env = req.NewSession.Env
		p.claude[s.channel] = s
		go h.watchPromptStall(ctx)
	}
	go h.watchDetached(ctx, p.dir, id, detachedCheckInterval)
	p.sessions[token] = s
	go s.run()
	go func() {
		<-h.shutdown
		cancel()
		p.remove(s)
	}()
	return h, nil
}

func (s *pooledSession) run() {
	h := s.host
	for {
		select {
		case <-s.ready:
			for {
				s.pool.mu.Lock()
				if len(s.queue) == 0 {
					s.pool.mu.Unlock()
					break
				}
				frame := s.queue[0]
				s.queue[0] = nil
				s.queue = s.queue[1:]
				s.queued -= len(frame)
				s.pool.mu.Unlock()
				if err := h.receive(frame); err != nil {
					_ = s.Close()
					return
				}
			}
		case <-h.shutdown:
			return
		}
	}
}

func (s *pooledSession) Close() error {
	s.host.shutdownOnce.Do(func() { close(s.host.shutdown) })
	return nil
}

// Keep a slow controller off the shared reader and bound its backlog by bytes.
func (s *pooledSession) send(frame []byte) {
	select {
	case <-s.host.shutdown:
		return
	default:
	}
	if s.queued > 0 && s.queued+len(frame) > maxDetachedBytes {
		_ = s.Close()
		return
	}
	s.queue = append(s.queue, frame)
	s.queued += len(frame)
	select {
	case s.ready <- struct{}{}:
	default:
	}
}

func (p *providerPool) close() {
	p.mu.Lock()
	p.stop()
	sessions := p.sessions
	p.sessions = nil
	p.mu.Unlock()
	for _, s := range sessions {
		_ = s.Close()
	}
	for _, s := range sessions {
		s.finish()
	}
	p.cleanup.Wait()
}

func (s *pooledSession) finish() {
	h := s.host
	h.mu.Lock()
	h.cond.Broadcast()
	if h.acp != nil {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(h.ctx), 3*time.Second)
		_ = h.acp.close(ctx)
		cancel()
	}
	h.mu.Unlock()
	s.release()
}

func (p *providerPool) stop() {
	p.closing = true
	p.owner.shutdownOnce.Do(func() { close(p.owner.shutdown) })
}

func (p *providerPool) hasLiveClaudeSession() bool {
	for _, s := range p.claude {
		select {
		case <-s.host.shutdown:
		default:
			return true
		}
	}
	return false
}

func (p *providerPool) remove(s *pooledSession) {
	p.mu.Lock()
	if p.sessions[s.host.token] != s {
		p.mu.Unlock()
		return
	}
	if len(p.sessions) == 1 || (s.channel != 0 && !p.hasLiveClaudeSession()) {
		p.owner.quickStop.Store(s.host.quickStop.Load())
		p.stop()
		p.mu.Unlock()
		return
	}
	var frames []byte
	if s.channel == 0 {
		frames = p.releaseThreads(s)
	}
	p.mu.Unlock()
	if s.channel != 0 {
		select {
		case <-s.drained:
		default:
			_ = s.writeClaude(p.owner.ctx, nil)
			select {
			case <-s.drained:
			case <-p.owner.shutdown:
				return
			}
		}
	} else if len(frames) > 0 {
		ctx, cancel := context.WithTimeout(p.owner.ctx, 3*time.Second)
		s.drainCodex(ctx, frames)
		cancel()
	}
	p.mu.Lock()
	if p.sessions[s.host.token] != s {
		p.mu.Unlock()
		return
	}
	for id, owner := range p.threads {
		if owner == s {
			delete(p.threads, id)
		}
	}
	delete(p.claude, s.channel)
	delete(p.sessions, s.host.token)
	p.cleanup.Add(1)
	if len(p.sessions) == 0 {
		p.stop()
	}
	p.mu.Unlock()
	s.finish()
	p.cleanup.Done()
}

func (s *pooledSession) drainCodex(ctx context.Context, frames []byte) {
	go func() {
		if _, err := s.pool.owner.stdin.Write(frames); err != nil {
			select {
			case s.drained <- struct{}{}:
			default:
			}
		}
	}()
	select {
	case <-s.drained:
	case <-ctx.Done():
	}
}

func (s *pooledSession) Write(data []byte) (int, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return len(data), nil
	}
	if s.channel != 0 {
		if err := s.writeClaude(s.host.ctx, data); err != nil {
			return 0, err
		}
		return len(data), nil
	}
	return s.writeCodex(data)
}

type claudeMessage struct {
	Channel int64             `json:"channel"`
	Frame   json.RawMessage   `json:"frame,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	Closed  bool              `json:"closed,omitempty"`
}

func (s *pooledSession) writeClaude(ctx context.Context, frame []byte) error {
	p := s.pool
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if frame != nil {
		select {
		case <-s.host.shutdown:
			return io.ErrClosedPipe
		default:
		}
	}
	err := json.NewEncoder(p.owner.stdin).Encode(claudeMessage{Channel: s.channel, Frame: frame, Env: s.env})
	s.env = nil
	return err
}

func (p *providerPool) dispatch(data []byte) {
	if p.claude == nil {
		p.dispatchCodex(data)
		return
	}
	var msg claudeMessage
	if json.Unmarshal(data, &msg) != nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if s := p.claude[msg.Channel]; s != nil {
		if msg.Closed {
			_ = s.Close()
			select {
			case s.drained <- struct{}{}:
			default:
			}
		} else if len(msg.Frame) > 0 {
			s.send(append(msg.Frame, '\n'))
		}
	}
}
