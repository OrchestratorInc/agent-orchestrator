package claudenative

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/backgroundtasks"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

const (
	turnControlLimit   = 5 * time.Second
	taskHibernateGrace = 10 * time.Second
)

type object = map[string]any
type catalog struct {
	ID     string
	Models []struct {
		Value, DisplayName, ResolvedModel string
		SupportedEffortLevels             []string
	}
	Commands                      []struct{ Name, Description, ArgumentHint string }
	Model, Effort, Mode, Endpoint string
	Permissions                   ports.PermissionMode
	BypassBlocked                 bool
}
type reply struct {
	ID       string `json:"request_id"`
	Subtype  string
	Response json.RawMessage
	Error    string
}

type interruptAttempt struct {
	turn string
	done chan struct{}
	err  error
}

type conversation struct {
	driver          *driver
	cfg             ports.ChatStartConfig
	proc            *persistenthost.Transport
	info            catalog
	events          chan ports.ChatEvent
	done            chan struct{}
	start           sync.Once
	cleanup         func() error
	closeOnce       sync.Once
	closeErr        error
	startErr        error
	writeMu         sync.Mutex
	settingsMu      sync.Mutex
	serversMu       sync.Mutex
	servers         acp.ClaudeToolServers
	eventsMu        sync.RWMutex
	eventsClosed    bool
	postTurnMCP     sync.Once
	mu              sync.Mutex
	calls           map[string]chan reply
	steers          map[string]chan bool
	withdrawing     int
	requests        map[string]request
	turn            string
	latestSteer     string
	turnUUIDs       map[string]bool
	inCycle         bool
	turnModel       string
	lastServedModel string
	prepared        object
	idle            chan struct{}
	accepted        chan struct{}
	committed       string
	interrupted     bool
	interrupt       *interruptAttempt
	busy            bool
	compacting      bool
	permissions     ports.PermissionMode
	autoModeRefusal string
	revision        uint64
	compact         chan error
	stream          stream
	tasks           backgroundtasks.Tracker
	changed         func()
	ready           bool
	taskEndedAt     time.Time
	ambientTasks    map[string]string
	taskStarts      map[string]taskStart
	launches        map[string]taskLaunch
	launchOrder     []string
	taskDir         string
	blockingTasks   map[string]bool
}

func newConversation(d *driver, cfg ports.ChatStartConfig, t *persistenthost.Transport) *conversation {
	c := &conversation{
		driver:        d,
		cfg:           cfg,
		proc:          t,
		events:        make(chan ports.ChatEvent, 128),
		done:          make(chan struct{}),
		calls:         make(map[string]chan reply),
		requests:      make(map[string]request),
		permissions:   ports.NormalizePermissionMode(cfg.Permissions),
		ambientTasks:  make(map[string]string),
		taskStarts:    make(map[string]taskStart),
		launches:      make(map[string]taskLaunch),
		blockingTasks: make(map[string]bool),
	}
	c.tasks.SessionID = string(cfg.SessionID)
	c.tasks.Store = backgroundtasks.NewFileStore(cfg.DataDir)
	return c
}

func (c *conversation) initialize(ctx context.Context, request object) error {
	raw, err := c.control(ctx, request)
	if err != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.startErr != nil {
			return c.startErr
		}
		return errors.Errorf("Claude Code initialization failed: %w", err)
	}
	var init struct {
		catalog
		Settings bool `json:"settings_applied"`
		MCP      bool `json:"mcp_servers_applied"`
		Account  struct{ APIProvider, TokenSource, APIKeySource, SubscriptionType string }
		Work     *struct {
			Tasks *int `json:"background_tasks"`
			Crons *int `json:"session_crons"`
			Busy  *bool
		} `json:"work_in_flight"`
	}
	if json.Unmarshal(raw, &init) != nil || init.Models == nil || init.Commands == nil {
		return errors.Errorf("%w: Claude Code did not return its models and commands. Update Claude Code", ports.ErrChatDriverIncompatible)
	}
	if !init.Settings || request["mcpServers"] != nil && !init.MCP || init.Account.APIProvider == "" {
		return errors.Errorf("%w: Claude Code did not confirm the launch settings, MCP servers or account. Update Claude Code", ports.ErrChatDriverIncompatible)
	}
	a := init.Account
	if a.APIProvider == "firstParty" && a.TokenSource == "none" && (a.APIKeySource == "" || a.APIKeySource == "none") && a.SubscriptionType == "" {
		return ports.ErrChatAuthRequired
	}
	if err := c.verifySources(ctx); err != nil {
		return err
	}
	info := init.catalog
	info.ID = c.info.ID
	info.BypassBlocked = c.info.BypassBlocked
	info.Model, info.Effort, info.Mode = c.cfg.Model, c.cfg.Effort, permissionMode(c.cfg.Permissions)
	if c.cfg.ReadOnly || c.cfg.NoFileEdits || c.cfg.DisableTools {
		info.Mode = "default"
	}
	info.Endpoint = endpoint(c.cfg)
	var autoRefusal string
	perms := ports.NormalizePermissionMode(c.cfg.Permissions)
	if info.Mode == "auto" {
		applied, refusal, err := c.requestAutoMode(ctx, "default")
		if err != nil {
			return err
		}
		info.Mode = applied
		autoRefusal = refusal
		if applied != "auto" {
			perms = ports.PermissionModeDefault
		}
	}
	info.Permissions = perms
	c.mu.Lock()
	c.info = info
	c.permissions = perms
	c.autoModeRefusal = autoRefusal
	if w := init.Work; w != nil && w.Tasks != nil && *w.Tasks == 0 && w.Crons != nil && *w.Crons == 0 && w.Busy != nil && !*w.Busy {
		c.ready = true
	}
	c.mu.Unlock()
	return c.write(object{"type": "ao_session", "data": info})
}

func (c *conversation) verifySources(ctx context.Context) error {
	dir, err := c.driver.plugin.NativeSessionConfigDir(ctx, c.cfg.Env)
	if err != nil {
		return err
	}
	var sources struct{ Sources []struct{ Source string } }
	for _, setting := range []struct{ key, dir, name string }{
		{"userSettings", dir, "settings.json"},
		{"projectSettings", c.cfg.WorkspacePath, ".claude/settings.json"},
		{"localSettings", c.cfg.WorkspacePath, ".claude/settings.local.json"},
	} {
		root, err := os.OpenRoot(setting.dir)
		if err != nil {
			continue
		}
		fi, err := root.Stat(setting.name)
		_ = root.Close()
		if err != nil || !fi.Mode().IsRegular() || fi.Size() == 0 {
			continue
		}
		if sources.Sources == nil {
			raw, err := c.control(ctx, object{"subtype": "get_settings"})
			if err != nil {
				return err
			}
			if json.Unmarshal(raw, &sources) != nil {
				return ports.ErrChatDriverIncompatible
			}
		}
		found := false
		for _, s := range sources.Sources {
			if s.Source == setting.key {
				found = true
				break
			}
		}
		if !found {
			return errors.Errorf("%w: Claude Code did not load %s. Check Claude Code settings", ports.ErrChatDriverIncompatible, filepath.Join(setting.dir, setting.name))
		}
	}
	return nil
}

func endpoint(cfg ports.ChatStartConfig) string {
	for _, s := range cfg.MCPServers {
		if s.Name == "ao" {
			return s.URL
		}
	}
	return ""
}
func (c *conversation) NeedsEndpointRefresh() bool           { return c.info.Endpoint != endpoint(c.cfg) }
func (c *conversation) ProviderConversationID() string       { return c.info.ID }
func (c *conversation) Capabilities() ports.ChatCapabilities { return capabilities() }
func (c *conversation) Events() <-chan ports.ChatEvent       { return c.events }
func (c *conversation) PreservesProviderOnClose() bool       { return !c.cfg.Ephemeral }
func (c *conversation) ReconnectedLive() bool                { return c.proc.Reconnected }

func (c *conversation) ActivateLiveReconnect(ctx context.Context, turn string) error {
	if !c.proc.Reconnected {
		return nil
	}
	state := c.proc.Claude
	if turn != state.Turn && (turn != "" || state.Result == "") {
		return ports.ErrChatRecoveryInconclusive
	}
	if turn != "" {
		c.mu.Lock()
		c.turn = turn
		c.latestSteer = turn
		c.turnUUIDs = map[string]bool{turn: true}
		c.idle = make(chan struct{})
		c.accepted = make(chan struct{})
		c.mu.Unlock()
	} else if state.Result != "" {
		c.committed = state.Result
		if err := c.AcknowledgeProviderEvent(ctx, "claude-result:"+state.Result); err != nil {
			return err
		}
	}
	c.startReader()
	return nil
}

func (c *conversation) AcknowledgeProviderEvent(_ context.Context, id string) error {
	if !strings.HasPrefix(id, "claude-result:") {
		return nil
	}
	return c.write(object{"type": "ao_ack", "id": strings.TrimPrefix(id, "claude-result:")})
}

func (c *conversation) startReader() { c.start.Do(func() { go c.read(c.info.ID) }) }
func (c *conversation) closeEvents() {
	c.eventsMu.Lock()
	if !c.eventsClosed {
		c.eventsClosed = true
		close(c.events)
	}
	c.eventsMu.Unlock()
}
func (c *conversation) read(session string) {
	defer func() {
		_ = c.detach()
		c.closeEvents()
	}()
	var replay int64
	if c.proc.Claude != nil {
		replay = c.proc.Claude.ReplayBytes
	}
	reader := bufio.NewReader(c.proc.Stdout)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			select {
			case <-c.done:
				return
			default:
			}
			c.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: errors.Errorf("Claude Code disconnected: %w", err)})
			return
		}
		var m frame
		if err := json.Unmarshal(line, &m); err != nil || m.Type == "" {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: errors.Errorf("%w: invalid Claude Code response", ports.ErrChatDriverIncompatible)})
			return
		}
		if m.Type == "result" && m.Parent == "" && (m.IsError || m.Subtype != "success") {
			c.mu.Lock()
			if c.info.Models == nil && !c.proc.Reconnected && c.turn == "" {
				_, c.startErr = m.failure(c.cfg.Model)
				c.mu.Unlock()
				return
			}
			c.mu.Unlock()
		}
		if m.SessionID != "" && m.SessionID != session && m.Parent == "" && (m.Type == "result" || m.Type == "system" && m.Subtype == "init") {
			c.emit(ports.ChatEvent{Kind: ports.ChatEventError, Err: errors.Errorf("%w: Claude Code returned a different session ID", ports.ErrChatRecoveryInconclusive)})
			return
		}
		if replay > 0 {
			m.replayed = true
			replay -= int64(len(line))
		}
		if c.committed != "" && !m.taskEvent() {
			if m.Type == "result" && m.UUID == c.committed {
				c.committed = ""
			}
			continue
		}
		if m.Type == "control_response" {
			c.mu.Lock()
			ch := c.calls[m.Response.ID]
			delete(c.calls, m.Response.ID)
			if steer := c.steers[m.Response.ID]; steer != nil && m.Response.Subtype == "error" {
				close(steer)
				delete(c.steers, m.Response.ID)
			}
			c.mu.Unlock()
			if ch != nil {
				ch <- m.Response
			}
			continue
		}
		c.handle(m)
	}
}

func (c *conversation) emit(e ports.ChatEvent) {
	c.eventsMu.RLock()
	defer c.eventsMu.RUnlock()
	if c.eventsClosed {
		return
	}
	select {
	case c.events <- e:
	case <-c.done:
	}
}

func (c *conversation) write(data object) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	select {
	case <-c.done:
		return io.ErrClosedPipe
	default:
	}
	return json.NewEncoder(c.proc.Stdin).Encode(data)
}

func (c *conversation) control(ctx context.Context, req object) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, ports.ChatStartHandshakeLimit)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	id := uuid.NewString()
	return c.call(ctx, id, object{"type": "control_request", "request_id": id, "request": req}, req["subtype"])
}

func (c *conversation) call(ctx context.Context, id string, data object, operation any) (json.RawMessage, error) {
	ch := make(chan reply, 1)
	c.mu.Lock()
	c.calls[id] = ch
	c.mu.Unlock()
	defer func() { c.mu.Lock(); delete(c.calls, id); c.mu.Unlock() }()
	if err := c.write(data); err != nil {
		return nil, err
	}
	select {
	case r := <-ch:
		if r.Subtype != "success" {
			return nil, errors.Errorf("Claude Code rejected %v: %s", operation, r.Error)
		}
		return r.Response, nil
	case <-ctx.Done():
		return nil, errors.Errorf("Claude Code did not answer %v: %w", operation, ctx.Err())
	case <-c.done:
		return nil, io.ErrClosedPipe
	}
}

func (c *conversation) detach() error {
	c.closeOnce.Do(func() {
		close(c.done)
		if c.proc != nil && c.proc.Stdin != nil {
			c.closeErr = c.proc.Stdin.Close()
		}
		c.start.Do(func() { c.closeEvents() })
	})
	return c.closeErr
}
func (c *conversation) Close() error {
	if c.cfg.Ephemeral {
		return c.Terminate()
	}
	return c.detach()
}
func (c *conversation) Terminate() error {
	err := c.detach()
	ctx, cancel := context.WithTimeout(context.Background(), ports.ChatStartHandshakeLimit)
	defer cancel()
	err = errors.Join(err, persistenthost.Shutdown(ctx, c.cfg.DataDir, string(c.cfg.SessionID)))
	if err == nil && c.cleanup != nil {
		err = c.cleanup()
	}
	return err
}
func (c *conversation) IdleTimeout() time.Duration {
	if c.proc != nil && c.proc.SharedClaude {
		return 2 * time.Minute
	}
	return 0
}
func (c *conversation) CanHibernate(context.Context) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.ready || c.busy || c.inCycle || c.compacting || c.compact != nil || c.turn != "" || len(c.requests) > 0 || c.hasTasks() {
		return false, nil
	}
	if !c.taskEndedAt.IsZero() && time.Since(c.taskEndedAt) < taskHibernateGrace {
		return false, nil
	}
	return true, nil
}
func (c *conversation) Hibernate() error { return c.Terminate() }

func prompt(msg ports.ChatUserMessage, id string) (object, error) {
	var blocks []object
	if msg.Text != "" {
		blocks = append(blocks, object{"type": "text", "text": msg.Text})
	}
	for _, item := range msg.Content {
		switch item.Type {
		case "image":
			if item.MIMEType == "" || item.Data == "" {
				return nil, ports.ErrChatSteerContentUnsupported
			}
			blocks = append(blocks, object{"type": "image", "source": object{"type": "base64", "media_type": item.MIMEType, "data": item.Data}})
		case "resource", "resource_link":
			text := item.URI
			if item.Text != "" {
				text += "\n" + item.Text
			}
			blocks = append(blocks, object{"type": "text", "text": text})
		default:
			return nil, ports.ErrChatSteerContentUnsupported
		}
	}
	if len(blocks) == 0 {
		return nil, errors.New("Chat message has no content")
	}
	var content any = blocks
	if len(msg.Content) == 0 {
		content = msg.Text
	}
	return object{"type": "user", "uuid": id, "message": object{"role": "user", "content": content}, "parent_tool_use_id": nil}, nil
}

func (c *conversation) SendTurn(ctx context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	var empty ports.ChatTurnRef
	id := uuid.NewString()
	body, err := prompt(msg, id)
	if err != nil {
		return empty, err
	}
	if err := c.apply(ctx, msg.Settings); err != nil {
		return empty, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turn != "" {
		return empty, ports.ErrChatTurnNotSteerable
	}
	c.idle = make(chan struct{})
	c.accepted = make(chan struct{})
	c.turn, c.latestSteer, c.turnModel, c.prepared, c.interrupted, c.interrupt = id, id, c.info.Model, body, false, nil
	c.turnUUIDs = map[string]bool{id: true}
	return ports.ChatTurnRef{ProviderTurnID: id}, nil
}

func (c *conversation) StartDeferredTurn(id string) error {
	c.mu.Lock()
	if c.turn != id || c.prepared == nil {
		c.mu.Unlock()
		return ports.ErrChatNoActiveTurn
	}
	data := c.prepared
	c.prepared = nil
	c.mu.Unlock()
	return c.write(object{"type": "ao_prompt", "turn": id, "data": data})
}
func (c *conversation) DiscardDeferredTurn(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turn == id && c.prepared != nil {
		c.clearTurn()
	}
}
func (c *conversation) clearTurn() {
	if c.idle != nil {
		close(c.idle)
		c.idle = nil
	}
	turn := c.turn
	c.turn, c.latestSteer, c.turnModel, c.prepared, c.accepted = "", "", "", nil, nil
	c.interrupted, c.interrupt = false, nil
	clear(c.turnUUIDs)
	c.withdrawing = 0
	for id, req := range c.requests {
		if req.turn == turn {
			delete(c.requests, id)
		}
	}
	clear(c.blockingTasks)
	c.endSteers()
}
func (c *conversation) WaitTurnIdle(ctx context.Context) error {
	c.mu.Lock()
	idle := c.idle
	c.mu.Unlock()
	if idle == nil {
		return nil
	}
	select {
	case <-idle:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return io.ErrClosedPipe
	}
}
func (c *conversation) Steer(ctx context.Context, turn string, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	var empty ports.ChatTurnRef
	id := uuid.NewString()
	body, err := prompt(msg, id)
	if err != nil {
		return empty, err
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	c.mu.Lock()
	if c.turn == "" || turn != c.turn {
		c.mu.Unlock()
		return empty, ports.ErrChatNoSteerableTurn
	}
	if c.interrupted || c.withdrawing > 0 || c.prepared != nil || c.compact != nil {
		c.mu.Unlock()
		return empty, ports.ErrChatTurnNotSteerable
	}
	body["priority"] = "next"
	if domain.UserSentMessage(msg.Origin, msg.SenderSessionID, msg.AuthoredByUser) &&
		len(c.requests) == 0 && len(c.stream.tools) == 0 && len(c.blockingTasks) == 0 {
		body["priority"] = "now"
	}
	if c.steers == nil {
		c.steers = make(map[string]chan bool)
	}
	taken := make(chan bool, 1)
	c.steers[id] = taken
	c.mu.Unlock()
	defer func() { c.mu.Lock(); delete(c.steers, id); c.mu.Unlock() }()
	if err := c.write(object{"type": "ao_steer", "turn": turn, "id": id, "data": body}); err != nil {
		return empty, err
	}
	ctx, cancel := context.WithTimeout(ctx, turnControlLimit)
	defer cancel()
	select {
	case ok := <-taken:
		if ok {
			return ports.ChatTurnRef{ProviderTurnID: turn, Taken: true}, nil
		}
	case <-ctx.Done():
	case <-c.done:
	}
	return empty, errors.New("Claude Code did not confirm the message")
}

func (c *conversation) endSteers() {
	for id, ch := range c.steers {
		close(ch)
		delete(c.steers, id)
	}
}

func (c *conversation) WithdrawPendingSteers() func() { return c.WithdrawPendingSteersFor("") }

func (c *conversation) WithdrawPendingSteersFor(turn string) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turn == "" || turn != "" && turn != c.turn {
		return nil
	}
	turn = c.turn
	c.withdrawing++
	c.endSteers()
	return sync.OnceFunc(func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.turn == turn {
			c.withdrawing--
		}
	})
}

func (c *conversation) Interrupt(ctx context.Context, id string) error {
	c.mu.Lock()
	if c.turn == "" || id != "" && id != c.turn {
		c.mu.Unlock()
		return ports.ErrChatNoActiveTurn
	}
	turn, accepted, idle, prior := c.turn, c.accepted, c.idle, c.interrupt
	c.mu.Unlock()
	if prior != nil && prior.turn == turn {
		select {
		case <-prior.done:
			return prior.err
		case <-idle:
			return nil
		case <-c.done:
			return io.ErrClosedPipe
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ctx, cancel := context.WithTimeout(ctx, turnControlLimit)
	defer cancel()
	if accepted != nil {
		select {
		case <-accepted:
		case <-idle:
			return ports.ErrChatNoActiveTurn
		case <-c.done:
			return io.ErrClosedPipe
		case <-ctx.Done():
			return errors.Errorf("Claude Code did not acknowledge the prompt: %w", ctx.Err())
		}
	}
	c.mu.Lock()
	if c.turn != turn {
		c.mu.Unlock()
		return ports.ErrChatNoActiveTurn
	}
	if prior = c.interrupt; prior != nil && prior.turn == turn {
		c.mu.Unlock()
		select {
		case <-prior.done:
			return prior.err
		case <-idle:
			return nil
		case <-c.done:
			return io.ErrClosedPipe
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	attempt := &interruptAttempt{turn: turn, done: make(chan struct{})}
	c.interrupt = attempt
	c.interrupted = true
	c.endSteers()
	c.mu.Unlock()
	requestID := uuid.NewString()
	data := object{"type": "control_request", "request_id": requestID, "request": object{"subtype": "interrupt"}}
	_, err := c.call(ctx, requestID, object{"type": "ao_interrupt", "turn": turn, "id": requestID, "data": data}, "interrupt")
	var pendingIDs []string
	c.mu.Lock()
	attempt.err = err
	close(attempt.done)
	if err != nil {
		if c.interrupt == attempt {
			c.interrupt = nil
		}
		if c.turn == turn {
			c.interrupted = false
		}
	} else if c.turn == turn {
		for reqID, req := range c.requests {
			if req.turn == turn && !req.answering {
				req.answering = true
				c.requests[reqID] = req
				pendingIDs = append(pendingIDs, reqID)
			}
		}
	}
	c.mu.Unlock()
	for _, reqID := range pendingIDs {
		_ = c.answer(reqID, deny("The user stopped this turn."), object{"resolvedBy": "stop"})
	}
	return err
}
func (c *conversation) Compact(ctx context.Context) (ports.ChatCompactionResult, error) {
	var result ports.ChatCompactionResult
	ref, err := c.SendTurn(ctx, ports.ChatUserMessage{Text: "/compact"})
	if err != nil {
		return result, err
	}
	ch := make(chan error, 1)
	c.mu.Lock()
	c.compact = ch
	c.mu.Unlock()
	if err := c.StartDeferredTurn(ref.ProviderTurnID); err != nil {
		return result, err
	}
	select {
	case err := <-ch:
		return result, err
	case <-ctx.Done():
		return result, ctx.Err()
	case <-c.done:
		return result, io.ErrClosedPipe
	}
}

func (c *conversation) ValidateModelSwitch(ctx context.Context, model string) error {
	if c.driver == nil || c.driver.plugin == nil {
		return nil
	}
	return claudeacp.ValidateModel(ctx, c.driver.plugin, model)
}
