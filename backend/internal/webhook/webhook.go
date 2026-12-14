// Package webhook posts each new notification to one user-set URL.
package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/approvalnotify"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const (
	fileName     = "webhook.json"
	botsFileName = "bot-webhooks.json"
)

var (
	// ErrInvalidURL reports a URL that is not https or loopback http.
	ErrInvalidURL = errors.New("webhook url must start with https:// (or http:// to this computer)")
	// ErrInvalidKey reports a key that spans lines.
	ErrInvalidKey = errors.New("webhook key must be one line")
	// ErrNotSet reports that no webhook is saved.
	ErrNotSet = errors.New("no webhook is set")
)

// Config is the saved webhook.
type Config struct {
	URL string `json:"url"`
	Key string `json:"key,omitempty"`
}

// Host returns the URL's host.
func (c Config) Host() string {
	u, err := url.Parse(c.URL)
	if err != nil {
		return ""
	}
	return u.Host
}

func path(dataDir string) string { return filepath.Join(dataDir, fileName) }

func load(dataDir string) (Config, bool, error) {
	raw, err := os.ReadFile(path(dataDir)) // #nosec G304 -- the daemon's own data file.
	if errors.Is(err, fs.ErrNotExist) {
		return Config{}, false, nil
	}
	if err != nil {
		return Config{}, false, err
	}
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil || c.URL == "" {
		return Config{}, false, errors.New("webhook file is invalid")
	}
	return c, true, nil
}

// Dispatcher sends every created notification to the saved webhook.
type Dispatcher struct {
	dataDir string
	hostID  string
	log     *slog.Logger
	client  *http.Client
	bots    *http.Client
	retries []time.Duration
	agent   chan Payload
	mu      sync.Mutex
	gen     context.Context
	endGen  context.CancelFunc
	owners  func(context.Context, string) (string, string)

	botActive func(context.Context, string) bool
}

// NewDispatcher builds a dispatcher that reads the webhook from dataDir.
func NewDispatcher(dataDir, hostID string, log *slog.Logger) *Dispatcher {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	d := &Dispatcher{
		dataDir: dataDir, hostID: hostID, log: log,
		client: &http.Client{
			Timeout:       10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		bots: &http.Client{
			Timeout:       10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport:     &http.Transport{DialContext: (&net.Dialer{Timeout: 10 * time.Second, Control: publicOnly}).DialContext},
		},
		retries: []time.Duration{2 * time.Second, 10 * time.Second, 30 * time.Second},
		agent:   make(chan Payload, 64),
	}
	d.newGeneration()
	return d
}

// Config returns the saved webhook; ok is false when none is set.
func (d *Dispatcher) Config() (Config, bool, error) { return load(d.dataDir) }

// Validate trims a webhook and checks its URL and key.
func Validate(c Config) (Config, error) {
	c.URL, c.Key = strings.TrimSpace(c.URL), strings.TrimSpace(c.Key)
	u, err := url.Parse(c.URL)
	if err != nil || u.Host == "" || (u.Scheme != "https" && (u.Scheme != "http" || !loopback(u.Hostname()))) {
		return c, ErrInvalidURL
	}
	if strings.ContainsAny(c.Key, "\r\n") {
		return c, ErrInvalidKey
	}
	return c, nil
}

// Save validates and stores the webhook with mode 0600.
func (d *Dispatcher) Save(c Config) error {
	c, err := Validate(c)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(d.dataDir, 0o700); err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	cur, set, _ := load(d.dataDir)
	if err := hookutil.AtomicWriteFile(path(d.dataDir), raw, 0o600); err != nil {
		return err
	}
	if !set || cur != c {
		d.newGeneration()
	}
	return nil
}

// SaveBot stores the webhook of the bot with this owner id, with mode 0600.
// Events of the sessions that bot owns go there too.
func (d *Dispatcher) SaveBot(id string, c Config) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("webhook owner id is empty")
	}
	c, err := Validate(c)
	if err != nil {
		return err
	}
	return d.editBots(func(bots map[string]Config) { bots[id] = c })
}

func (d *Dispatcher) editBots(edit func(map[string]Config)) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	bots, err := loadBots(d.dataDir)
	if err != nil {
		return err
	}
	edit(bots)
	raw, err := json.Marshal(bots)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(d.dataDir, 0o700); err != nil {
		return err
	}
	return hookutil.AtomicWriteFile(filepath.Join(d.dataDir, botsFileName), raw, 0o600)
}

func loadBots(dataDir string) (map[string]Config, error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, botsFileName)) // #nosec G304 -- the daemon's own data file.
	if errors.Is(err, fs.ErrNotExist) {
		return map[string]Config{}, nil
	}
	if err != nil {
		return nil, err
	}
	bots := map[string]Config{}
	if err := json.Unmarshal(raw, &bots); err != nil {
		return nil, errors.New("bot webhook file is invalid")
	}
	return bots, nil
}

// SetOwners sets how the dispatcher finds the bot that owns a session.
func (d *Dispatcher) SetOwners(owners func(context.Context, string) (string, string)) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.owners = owners
}

// SetBotActive sets how the dispatcher asks, before each delivery, whether a
// bot may still get its sessions' events.
func (d *Dispatcher) SetBotActive(active func(context.Context, string) bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.botActive = active
}

// Remove deletes the saved webhook.
func (d *Dispatcher) Remove() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := os.Remove(path(d.dataDir)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	d.newGeneration()
	return nil
}

func (d *Dispatcher) newGeneration() {
	if d.endGen != nil {
		d.endGen()
	}
	d.gen, d.endGen = context.WithCancel(context.Background())
}

func loopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// Payload is one event's JSON body.
type Payload struct {
	RequestID        string    `json:"requestId,omitempty"`
	ID               string    `json:"id"`
	Type             string    `json:"type"`
	Title            string    `json:"title"`
	Body             string    `json:"body,omitempty"`
	SessionID        string    `json:"sessionId,omitempty"`
	ProjectID        string    `json:"projectId,omitempty"`
	PRURL            string    `json:"prUrl,omitempty"`
	ApprovalID       string    `json:"approvalId,omitempty"`
	HostID           string    `json:"hostId,omitempty"`
	CreatedAt        time.Time `json:"createdAt"`
	botOnly          bool
	requestSessionID string
}

func payloadFor(rec domain.NotificationRecord) Payload {
	p := Payload{
		ID: rec.ID, Type: string(rec.Type), Title: rec.Title, Body: rec.Body, RequestID: rec.ChatRequestID, requestSessionID: string(rec.ChatRequestSessionID),
		SessionID: string(rec.SessionID), ProjectID: string(rec.ProjectID), PRURL: rec.PRURL,
		CreatedAt: rec.CreatedAt.UTC(),
	}
	if rec.Type == domain.NotificationBrowserApproval {
		p.ApprovalID = approvalnotify.ApprovalID(rec.SourceKey)
	}
	return p
}

const (
	typeAgentFinished = "agent_finished"
	typeAgentFailed   = "agent_failed"
	typeAgentStopped  = "agent_stopped"
)

// TurnEnded queues an agent_finished or agent_failed event. It never blocks.
func (d *Dispatcher) TurnEnded(rec domain.SessionRecord, failed bool) {
	typ, title := typeAgentFinished, displayName(rec)+" finished its turn"
	if failed {
		typ, title = typeAgentFailed, displayName(rec)+"'s turn failed"
	}
	d.queue(agentPayload(rec, typ, title, rec.Activity.LastActivityAt))
}

// SessionStopped queues an agent_stopped event. It never blocks.
func (d *Dispatcher) SessionStopped(rec domain.SessionRecord) {
	d.queue(agentPayload(rec, typeAgentStopped, displayName(rec)+" was stopped", time.Now()))
}

// SessionDied queues an agent_failed event for a runtime that ended with no
// stop request. It never blocks.
func (d *Dispatcher) SessionDied(rec domain.SessionRecord) {
	p := agentPayload(rec, typeAgentFailed, displayName(rec)+" stopped unexpectedly", time.Now())
	p.Body = "The agent stopped unexpectedly: its process ended without anyone stopping it."
	d.queue(p)
}

// QuestionRepeated queues a question the person already has a notification
// for, for the bot that owns the session only. It never blocks.
func (d *Dispatcher) QuestionRepeated(rec domain.NotificationRecord) {
	p := payloadFor(rec)
	p.botOnly = true
	d.queue(p)
}

func displayName(rec domain.SessionRecord) string {
	if rec.DisplayName != "" {
		return rec.DisplayName
	}
	return string(rec.ID)
}

func agentPayload(rec domain.SessionRecord, typ, title string, at time.Time) Payload {
	return Payload{
		ID: fmt.Sprintf("%s-%s-%d", typ, rec.ID, at.UnixNano()), Type: typ, Title: title,
		SessionID: string(rec.ID), ProjectID: string(rec.ProjectID), CreatedAt: at.UTC(),
	}
}

func (d *Dispatcher) queue(p Payload) {
	select {
	case d.agent <- p:
	default:
		d.log.Warn("webhook queue full; event dropped", "type", p.Type, "session", p.SessionID)
	}
}

// Run delivers until ctx ends or events closes.
func (d *Dispatcher) Run(ctx context.Context, events <-chan domain.NotificationEvent) {
	for {
		select {
		case <-ctx.Done():
			return
		case event, ok := <-events:
			if !ok {
				return
			}
			if event.Kind == domain.NotificationCreated {
				d.send(ctx, payloadFor(event.Record))
			}
		case p := <-d.agent:
			d.send(ctx, p)
		}
	}
}

func (d *Dispatcher) send(ctx context.Context, p Payload) {
	p.HostID = d.hostID
	d.mu.Lock()
	gen, owners, botActive := d.gen, d.owners, d.botActive
	cfg, set, err := load(d.dataDir)
	d.mu.Unlock()
	if err != nil {
		d.log.Warn("webhook not loaded", "err", err)
	} else if set && !p.botOnly {
		user := p
		user.RequestID = ""
		go d.deliver(ctx, gen, d.client, cfg, user, nil)
	}
	if p.SessionID == "" || owners == nil {
		return
	}
	question := p.RequestID != "" && p.requestSessionID != ""
	if question {
		p.SessionID = p.requestSessionID
	}
	recipient := func() string {
		id := p.SessionID
		seen := map[string]bool{}
		for id != "" && !seen[id] {
			owner, parent := owners(ctx, id)
			if owner != "" || !question {
				return owner
			}
			seen[id] = true
			id = parent
		}
		return ""
	}
	owner := recipient()
	if owner == "" {
		return
	}
	d.mu.Lock()
	bots, err := loadBots(d.dataDir)
	d.mu.Unlock()
	if err != nil {
		d.log.Warn("bot webhooks not loaded", "err", err)
		return
	}
	if bot, ok := bots[owner]; ok {
		go d.deliver(ctx, ctx, d.bots, bot, p, func() bool {
			d.mu.Lock()
			now, err := loadBots(d.dataDir)
			d.mu.Unlock()
			return err == nil && now[owner] == bot &&
				(botActive == nil || botActive(ctx, owner)) && recipient() == owner
		})
	}
}

func (d *Dispatcher) deliver(ctx, gen context.Context, client *http.Client, cfg Config, p Payload, current func() bool) {
	body, err := json.Marshal(p)
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(gen, cancel)
	defer stop()
	for attempt := 0; ; attempt++ {
		if gen.Err() != nil || (current != nil && !current()) {
			return
		}
		code, err := post(ctx, client, cfg, body)
		if err == nil && code/100 == 2 {
			return
		}
		if (err == nil && code != http.StatusTooManyRequests && code < 500) || attempt == len(d.retries) {
			d.log.Warn("webhook delivery failed", "notification", p.ID, "type", p.Type, "status", code, "err", err, "attempts", attempt+1)
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(d.retries[attempt]):
		}
	}
}

// Test sends one test event to the saved webhook and returns the status code.
func (d *Dispatcher) Test(ctx context.Context) (int, error) {
	cfg, set, err := load(d.dataDir)
	if err != nil {
		return 0, err
	}
	if !set {
		return 0, ErrNotSet
	}
	body, err := json.Marshal(Payload{ID: fmt.Sprintf("test-%d", time.Now().UnixNano()), Type: "test", Title: "Test event from Orchestrator", HostID: d.hostID, CreatedAt: time.Now().UTC()})
	if err != nil {
		return 0, err
	}
	return post(ctx, d.client, cfg, body)
}

var sharedAddressSpace = netip.MustParsePrefix("100.64.0.0/10")

func publicOnly(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if ip := ap.Addr().Unmap(); !ip.IsGlobalUnicast() || ip.IsPrivate() || sharedAddressSpace.Contains(ip) {
		return errors.Errorf("bot webhook address %s is not public", ip)
	}
	return nil
}

func post(ctx context.Context, client *http.Client, cfg Config, body []byte) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.URL, bytes.NewReader(body))
	if err != nil {
		return 0, errors.New("invalid webhook url")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Orchestrator-Webhook/1")
	if cfg.Key != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.Key)
	}
	resp, err := client.Do(req)
	if err != nil {
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return 0, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
	return resp.StatusCode, nil
}
