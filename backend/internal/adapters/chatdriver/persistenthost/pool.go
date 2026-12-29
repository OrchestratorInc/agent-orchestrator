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
	protocolNativePool Protocol = "claude-native-pool"
	protocolCodexPool  Protocol = "codex-pool"
	protocolClaudePool Protocol = "claude-pool"
)

type poolRequest struct {
	Args        []string          `json:"args,omitempty"`
	Workdir     string            `json:"workdir,omitempty"`
	Environment []string          `json:"environment,omitempty"`
	ID          string            `json:"id"`
	Fingerprint string            `json:"fingerprint,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
}

func connectPool(ctx context.Context, cfg Config) (*Transport, error) {
	dir := filepath.Join(cfg.DataDir, "codex-servers")
	protocol := protocolCodexPool
	req := &poolRequest{ID: cfg.SessionID}
	switch cfg.Protocol {
	case ProtocolClaude:
		dir = filepath.Join(cfg.DataDir, "claude-native-servers")
		protocol = protocolNativePool
		req.Fingerprint, req.Args, req.Workdir, req.Environment = cfg.OwnershipFingerprint, cfg.Argv, cfg.Workdir, cfg.Env
		cfg.Argv = cfg.Argv[:1]
		cfg.Env = os.Environ()
	case ProtocolACP:
		dir = filepath.Join(cfg.DataDir, "claude-servers")
		protocol = protocolClaudePool
		req.Fingerprint = cfg.OwnershipFingerprint
		cfg.Env, req.Env = processenv.SplitSession(cfg.Env)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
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
	pool := Config{
		SessionID: key, DataDir: dir, Workdir: dir, Argv: cfg.Argv, Env: cfg.Env,
		Protocol: protocol, OwnershipFingerprint: key, newSession: req,
	}
	ctx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	for {
		tr, err := ConnectOrStart(ctx, pool)
		if !errors.Is(err, ErrNotRunning) && !errors.Is(err, ErrOwnershipInconclusive) {
			return tr, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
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
	channel      int64
	env          map[string]string
	pool         *providerPool
	host         *host
	release      func()
	ready        chan struct{}
	queue        [][]byte
	queued       int
	drained      chan struct{}
	providerDone chan error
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
	native := p.desc.Protocol == protocolNativePool
	if native && (len(req.NewSession.Args) == 0 || !filepath.IsAbs(req.NewSession.Workdir)) {
		return nil, ErrIncompatible
	}
	if (native || p.claude != nil) && req.NewSession.Fingerprint == "" {
		return nil, ErrIncompatible
	}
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
	if native || p.claude != nil {
		d.Protocol = ProtocolACP
		if native {
			d.Protocol = ProtocolClaude
		}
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
			removeDescriptor(p.dir, id, token)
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
	if native {
		r := req.NewSession
		cfg := Config{DataDir: p.dir, SessionID: id, Workdir: r.Workdir, Argv: r.Args, Env: r.Environment, Protocol: ProtocolClaude}
		ready := make(chan struct{})
		s.providerDone = make(chan error, 1)
		go func() {
			s.providerDone <- runProvider(h, cfg, d, ready)
			_ = s.Close()
		}()
		select {
		case <-ready:
		case err := <-s.providerDone:
			cancel()
			s.release()
			return nil, err
		}
	} else {
		go h.watchDetached(ctx, p.dir, id, detachedCheckInterval)
		go s.run()
	}
	p.sessions[token] = s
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
	if s.providerDone != nil {
		<-s.providerDone
	}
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
	if s.channel == 0 && s.providerDone == nil {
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
