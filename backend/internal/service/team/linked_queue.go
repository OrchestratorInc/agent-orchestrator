package team

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	neturl "net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// linkedFallback is the start text when the queue home does not give the
// agent its queue context. The full text comes from the home (linked_context.go).
const linkedFallback = `## Shared project task queue
This native session has its own queue identity. AO could not get your queue role from the queue home at session start.
Before you use the queue, run ao task guide --json. It gives your queue identity, your role, your permissions and the task format.
In chat, use the AO task_cli tool, for example {"args":["guide"]}. The tool adds --json.
Use ASD-STE100 Simplified Technical English for all messages, definitions and work products.
Put a line with Task: T-N in each pull request description. Use your task ID in place of T-N.
Never show credentials. Files stay in your own worktree. Ask before you share changes outside this project.`

// queueHarness reports whether a native chat of this harness may use the shared
// queue. Add a harness here only when it has a chat driver and receives the
// queue instructions and the ao task_cli tool at start.
func queueHarness(harness domain.AgentHarness) bool {
	switch harness {
	case domain.HarnessClaudeCode, domain.HarnessCodex, domain.HarnessMuse, domain.HarnessAgy:
		return true
	}
	return false
}

type linkedQueue struct {
	project domain.ProjectID
	base    string
	client  *http.Client
}

func (q *linkedQueue) matches(id domain.ProjectID) bool {
	return id == q.project || SharedProject.MatchString(string(id))
}

// LinkQueue runs during daemon startup. Never silently fall back to a local DB
// when a linked project cannot reach its authoritative queue.
func (s *Service) LinkQueue(path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var cfg struct{ Project, Address string }
	if err = json.Unmarshal(b, &cfg); err != nil {
		return err
	}
	addr, err := netip.ParseAddrPort(cfg.Address)
	if err != nil || addr.Port() == 0 || (!addr.Addr().IsLoopback() && !netip.MustParsePrefix("100.64.0.0/10").Contains(addr.Addr())) || !safeID.MatchString(cfg.Project) {
		return errors.New("invalid queue link")
	}
	dir := filepath.Dir(path)
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return errors.New("invalid queue CA")
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "worker.pem"), filepath.Join(dir, "worker.key"))
	if err != nil {
		return err
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS13, RootCAs: roots, Certificates: []tls.Certificate{cert}}, IdleConnTimeout: 30 * time.Second}
	s.linked = &linkedQueue{project: domain.ProjectID(cfg.Project), base: "https://" + cfg.Address + "/worker/v1/",
		client: &http.Client{Timeout: 40 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	return nil
}

func (s *Service) forwardQueue(ctx context.Context, project domain.ProjectID, r Request) (json.RawMessage, error) {
	if r.SessionID == "" {
		return nil, apierr.Forbidden("TASK_FORBIDDEN", "A native agent session is required")
	}
	record, err := s.sessions.GetRecord(ctx, domain.SessionID(r.SessionID))
	if err != nil {
		return nil, err
	}
	if record.ProjectID != project || !s.linked.matches(project) || !linkedQueueSession(record) {
		return nil, apierr.Forbidden("TASK_FORBIDDEN", "Only Claude Code, Codex, Muse and Agy chats in the linked project can use this queue")
	}
	return s.linked.forward(ctx, record, "queue", r.Arguments)
}

func linkedQueueSession(record domain.SessionRecord) bool {
	return !record.IsTaskPreparation && record.Mode == domain.SessionModeChat && queueHarness(record.Harness)
}

func (q *linkedQueue) forward(ctx context.Context, record domain.SessionRecord, endpoint string, arguments json.RawMessage) (json.RawMessage, error) {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s/%s/%d", record.ProjectID, record.ID, record.CreatedAt.UnixNano())))
	// The label lets the Principal's desktop find the queue role of this chat.
	// The home never uses it to select the queue identity.
	url := fmt.Sprintf("%s%s/sessions/%s/%x/%s?label=%s", q.base, record.ProjectID, record.Harness, sum[:16], endpoint, neturl.QueryEscape(string(record.ID)))
	return q.post(ctx, url, arguments)
}

// post sends one queue action to the home and maps its error envelope.
func (q *linkedQueue) post(ctx context.Context, url string, arguments json.RawMessage) (json.RawMessage, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(arguments))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := q.client.Do(req)
	offline := apierr.Unavailable("TASK_HOME_UNAVAILABLE", "Queue home unavailable. Retry with the same request ID.")
	if err != nil {
		return nil, offline
	}
	defer resp.Body.Close()
	var out struct {
		Result        json.RawMessage
		Code, Message string
		Details       map[string]any
	}
	if json.NewDecoder(resp.Body).Decode(&out) != nil {
		return nil, offline
	}
	switch resp.StatusCode {
	case 200:
		if len(out.Result) > 0 {
			return out.Result, nil
		}
	case 400:
		return nil, apierr.Invalid(out.Code, out.Message, out.Details)
	case 403:
		return nil, apierr.Forbidden(out.Code, out.Message)
	case 404:
		return nil, apierr.NotFound(out.Code, out.Message)
	case 409:
		return nil, apierr.Conflict(out.Code, out.Message, out.Details)
	}
	return nil, offline
}
