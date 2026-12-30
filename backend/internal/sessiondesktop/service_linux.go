package sessiondesktop

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type service struct {
	ctx      context.Context
	data     string
	sessions Sessions
	mu       sync.Mutex
	active   map[domain.SessionID]*screen
	wait     sync.WaitGroup
}

type screen struct {
	ctx                     context.Context
	cancel                  context.CancelFunc
	display                 *display
	mu                      sync.Mutex
	connected, agent, human bool
	lastInput, detached     time.Time
	authorized              func() bool
	generation              int64
}

// New returns the optional desktop viewer and its shutdown function.
func New(ctx context.Context, data string, sessions Sessions) (Viewer, func()) {
	if os.Getenv(DeviceEnv) == "" {
		return nil, func() {}
	}
	ctx, cancel := context.WithCancel(ctx)
	s := &service{ctx: ctx, data: data, sessions: sessions, active: make(map[domain.SessionID]*screen)}
	return s.view, func() {
		s.mu.Lock()
		cancel()
		s.mu.Unlock()
		s.wait.Wait()
	}
}

func (s *service) live(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool) {
	rec, ok, err := s.sessions.GetSession(ctx, id)
	return rec, err == nil && ok && !rec.IsTerminated && rec.MovedTo == nil && rec.MoveStarted == "" && rec.HibernatedAt == nil
}

func (s *service) attach(id domain.SessionID, allowed func() bool) (*screen, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return nil, errors.New("desktop service stopped")
	}
	rec, ok := s.live(s.ctx, id)
	if !ok {
		return nil, errors.New("open a running session on this host")
	}
	b := s.active[id]
	if b == nil {
		if len(s.active) >= 2 {
			return nil, errors.New("stop one of the two running desktops")
		}
		ctx, cancel := context.WithCancel(s.ctx)
		d, err := openDisplay(ctx, filepath.Join(s.data, "screens"), rec.Metadata.WorkspacePath)
		if err != nil {
			cancel()
			return nil, err
		}
		key := AgentKey(id)
		ln, err := net.Listen("unix", Socket(s.data, key))
		if err != nil {
			d.close()
			cancel()
			return nil, err
		}
		b = &screen{ctx: ctx, cancel: cancel, display: d, generation: rec.CleanupGeneration, authorized: allowed}
		s.active[id] = b
		go b.serveAgent(ln, key, id)
		s.wait.Go(func() { s.watch(b, ln, id) })
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.connected || b.ctx.Err() != nil || rec.CleanupGeneration != b.generation || !allowed() {
		return nil, errors.New("desktop busy")
	}
	b.connected = true
	b.authorized = func() bool {
		if b.ctx.Err() != nil || !allowed() {
			return false
		}
		current, ok := s.live(b.ctx, id)
		return ok && current.CleanupGeneration == b.generation
	}
	return b, nil
}

func (s *service) watch(b *screen, ln net.Listener, id domain.SessionID) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	defer func() {
		b.cancel()
		_ = ln.Close()
		b.mu.Lock()
		b.display.close()
		b.mu.Unlock()
		s.mu.Lock()
		delete(s.active, id)
		s.mu.Unlock()
	}()
	for {
		select {
		case <-b.ctx.Done():
			return
		case <-b.display.dead:
			return
		case <-ticker.C:
			b.mu.Lock()
			expired := !b.authorized() || (!b.connected && time.Since(b.detached) > 2*time.Minute)
			if b.human && time.Since(b.lastInput) > 2*time.Minute {
				b.human = false
			}
			b.mu.Unlock()
			if expired {
				return
			}
		}
	}
}

func (s *service) view(w http.ResponseWriter, r *http.Request, allowed func() bool) {
	id := domain.SessionID(r.URL.Query().Get("session"))
	if id == "" || len(id) > 256 || !allowed() {
		http.Error(w, "desktop unavailable", http.StatusForbidden)
		return
	}
	ws, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = ws.CloseNow() }()
	ws.SetReadLimit(2048)
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	var first action
	if wsjson.Read(ctx, ws, &first) != nil || first.Type != "start" || !allowed() {
		return
	}
	b, err := s.attach(id, allowed)
	if err != nil {
		_ = wsjson.Write(ctx, ws, map[string]string{"error": err.Error()})
		return
	}
	defer func() {
		b.mu.Lock()
		b.connected = false
		b.human = false
		b.agent = false
		b.detached = time.Now()
		b.mu.Unlock()
	}()
	for {
		ctx, cancel := context.WithTimeout(b.ctx, 15*time.Second)
		var a action
		err := wsjson.Read(ctx, ws, &a)
		cancel()
		if err != nil || !b.authorized() {
			return
		}
		if a.Type == "stop" {
			b.cancel()
			return
		}
		ctx, cancel = context.WithTimeout(b.ctx, 4*time.Second)
		err = b.reply(ctx, ws, a)
		cancel()
		if err != nil {
			return
		}
	}
}

func (b *screen) reply(ctx context.Context, ws *websocket.Conn, a action) error {
	if a.Type == "frame" {
		data, err := b.display.frame(ctx)
		if err != nil || !b.authorized() {
			return errors.New("frame unavailable")
		}
		return ws.Write(ctx, websocket.MessageBinary, data)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	var err error
	switch a.Type {
	case "status":
	case "take":
		b.human = true
		b.agent = false
		b.lastInput = time.Now()
	case "release":
		b.human = false
	case "allow":
		if !b.human {
			b.agent = true
		}
	case "pause":
		b.agent = false
	case "browser":
		if b.human {
			err = b.display.browser(b.ctx)
		}
	default:
		if b.human {
			b.lastInput = time.Now()
			err = b.display.input(ctx, a)
		}
	}
	result := map[string]any{"human": b.human, "agent": b.agent}
	if err != nil {
		result["error"] = err.Error()
	}
	return wsjson.Write(ctx, ws, result)
}

type call struct {
	Key, Session string
	Args         []string
}
type result struct {
	Error string
	JPEG  []byte
}

func (b *screen) serveAgent(ln net.Listener, key string, id domain.SessionID) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		var req call
		if json.NewDecoder(io.LimitReader(c, 16384)).Decode(&req) == nil && subtle.ConstantTimeCompare([]byte(req.Key), []byte(key)) == 1 && req.Session == string(id) {
			frame, err := b.agentAction(req.Args)
			out := result{JPEG: frame}
			if err != nil {
				out.Error = err.Error()
			}
			_ = json.NewEncoder(c).Encode(out)
		}
		_ = c.Close()
	}
}

func (b *screen) agentAction(args []string) ([]byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.human {
		return nil, errors.New("DESKTOP_HELD_BY_PERSON")
	}
	if !b.connected || !b.agent || !b.authorized() || b.ctx.Err() != nil {
		return nil, errors.New("ask the viewer to allow the agent on this desktop")
	}
	if len(args) > 0 {
		switch args[0] {
		case "launch":
			if len(args) > 1 {
				return nil, b.display.spawn(b.ctx, false, nil, args[1:]...)
			}
		case "browser":
			return nil, b.display.browser(b.ctx)
		case "screenshot":
			return b.display.frame(b.ctx)
		case "click":
			if len(args) == 3 {
				x, e1 := strconv.Atoi(args[1])
				y, e2 := strconv.Atoi(args[2])
				if e1 == nil && e2 == nil {
					return nil, b.display.input(b.ctx, action{Type: "click", X: x, Y: y})
				}
			}
		case "key", "type":
			if len(args) == 2 {
				return nil, b.display.input(b.ctx, action{Type: args[0], Text: args[1]})
			}
		}
	}
	return nil, errors.New("use launch /absolute/path [args], browser, screenshot, click X Y, key KEY or type TEXT")
}
