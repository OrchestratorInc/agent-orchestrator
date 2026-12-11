package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// DaemonRequestOptions customizes a single daemon HTTP request.
type DaemonRequestOptions struct {
	Headers map[string]string
	Timeout time.Duration
}

// BrowserDaemon is an optional Daemon capability for endpoints that require
// per-request headers (such as X-AO-Browser-Capability) and an extended HTTP
// deadline.
type BrowserDaemon interface {
	PostJSONWithOptions(ctx context.Context, path string, body, out any, opts DaemonRequestOptions) error
}

// NewDaemonClient calls the daemon the run file names, as the ao CLI does.
func NewDaemonClient() Daemon {
	return daemonClient{http: &http.Client{Timeout: 2 * time.Minute}}
}

type daemonClient struct{ http *http.Client }

const agentTokenEnv = "AO_TOKEN"

func callerSession() string {
	if os.Getenv(caller.ShellTerminalEnv) != "" {
		return ""
	}
	return strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
}

func agentToken() string {
	if callerSession() != "" {
		return ""
	}
	return strings.TrimSpace(os.Getenv(agentTokenEnv))
}

type daemonStatusError struct {
	status int
	text   string
}

func (e daemonStatusError) Error() string { return e.text }

func (d daemonClient) GetJSON(ctx context.Context, path string, out any) error {
	return d.do(ctx, http.MethodGet, path, nil, out, DaemonRequestOptions{})
}

func (d daemonClient) DoJSON(ctx context.Context, method, path string, body, out any) error {
	return d.do(ctx, method, path, body, out, DaemonRequestOptions{})
}

func (d daemonClient) PostJSON(ctx context.Context, path string, body, out any) error {
	return d.do(ctx, http.MethodPost, path, body, out, DaemonRequestOptions{})
}

func (d daemonClient) PostJSONWithOptions(ctx context.Context, path string, body, out any, opts DaemonRequestOptions) error {
	return d.do(ctx, http.MethodPost, path, body, out, opts)
}

// streamDaemon is implemented by daemonClient to stream raw file bytes to the
// daemon without buffering large files in memory.
type streamDaemon interface {
	PostStream(ctx context.Context, path string, body io.Reader, contentType string, out any) error
}

func (d daemonClient) PostStream(ctx context.Context, path string, body io.Reader, contentType string, out any) error {
	resp, err := d.sendReader(ctx, http.MethodPost, path, body, contentType, 0, nil)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	return decodeDaemonResponse(resp, out)
}

func (d daemonClient) Stream(ctx context.Context, path string) (io.ReadCloser, error) {
	resp, err := d.send(ctx, http.MethodGet, path, nil, DaemonRequestOptions{})
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, daemonStatusError{resp.StatusCode, fmt.Sprintf("daemon returned HTTP %d", resp.StatusCode)}
	}
	return resp.Body, nil
}

func (d daemonClient) send(ctx context.Context, method, path string, body any, opts DaemonRequestOptions) (*http.Response, error) {
	var reader io.Reader = http.NoBody
	contentType := ""
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(payload)
		contentType = "application/json"
	}
	timeout := d.http.Timeout
	if opts.Timeout > 0 {
		timeout = opts.Timeout
	}
	return d.sendReader(ctx, method, path, reader, contentType, timeout, opts.Headers)
}

// sendReader sends body to the daemon. A zero timeout means no total request
// deadline (uploads); headers are extra per-request headers.
func (d daemonClient) sendReader(ctx context.Context, method, path string, body io.Reader, contentType string, timeout time.Duration, headers map[string]string) (*http.Response, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	info, err := runfile.Read(cfg.RunFilePath)
	if err != nil {
		return nil, err
	}
	if info == nil || !processalive.Alive(info.PID) {
		return nil, errors.New("the Orchestrator daemon is not running")
	}
	if body == nil {
		body = http.NoBody
	}
	if !strings.HasPrefix(path, "/") {
		path = "/api/v1/" + path
	}
	url := fmt.Sprintf("http://%s:%d%s", config.LoopbackHost, info.Port, path)
	req, err := http.NewRequestWithContext(ctx, method, url, body) // #nosec G704 -- daemon host is fixed loopback; path is an internal API route.
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if id := callerSession(); id != "" {
		req.Header.Set(caller.Header, id)
	} else if token := agentToken(); token != "" {
		if !strings.HasPrefix(token, access.TokenPrefix) {
			return nil, fmt.Errorf("%s is not an agent token: it must start with %s", agentTokenEnv, access.TokenPrefix)
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if side := os.Getenv("AO_SIDE_CONVERSATION_ID"); side != "" {
		req.Header.Set("X-AO-Side-Conversation", side)
	}
	for key, value := range headers {
		if strings.TrimSpace(key) != "" && value != "" {
			req.Header.Set(key, value)
		}
	}
	client := *d.http
	client.Timeout = timeout
	if timeout == 0 {
		// Bound stalled daemon responses after the upload body finishes without
		// imposing a total request timeout that would cut off large uploads.
		base, ok := client.Transport.(*http.Transport)
		if !ok || base == nil {
			base, _ = http.DefaultTransport.(*http.Transport)
		}
		if base != nil {
			tr := base.Clone()
			tr.ResponseHeaderTimeout = 2 * time.Minute
			client.Transport = tr
		}
	}
	resp, err := client.Do(req) // #nosec G704 -- request target is the fixed loopback daemon URL above.
	if err != nil {
		return nil, fmt.Errorf("call daemon: %w", err)
	}
	return resp, nil
}

func (d daemonClient) do(ctx context.Context, method, path string, body, out any, opts DaemonRequestOptions) error {
	if opts.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, opts.Timeout)
		defer cancel()
	}
	resp, err := d.send(ctx, method, path, body, opts)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	return decodeDaemonResponse(resp, out)
}

func decodeDaemonResponse(resp *http.Response, out any) error {
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var e struct{ Message, Code string }
		_ = json.NewDecoder(resp.Body).Decode(&e)
		if e.Message == "" {
			return daemonStatusError{resp.StatusCode, fmt.Sprintf("daemon returned HTTP %d", resp.StatusCode)}
		}
		return daemonStatusError{resp.StatusCode, agentMessage(e.Message, e.Code)}
	}
	if out == nil || resp.StatusCode == http.StatusNoContent {
		return nil
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}

var nextSteps = map[string]string{
	"SESSION_NOT_FOUND":    "session_list lists session ids.",
	"SESSION_TERMINATED":   "Call session_restore, then try again.",
	"PROJECT_NOT_FOUND":    "project_list lists project ids.",
	"AGENT_NOT_FOUND":      "capabilities lists agent ids.",
	"UNKNOWN_AGENT_ID":     "capabilities lists agent ids.",
	"AUTOMATION_NOT_FOUND": "automation_list lists automation ids.",
	"ACTION_NOT_FOUND":     "The actions tool lists action ids.",
	"AGENT_TOKEN_INVALID":  "Ask the user for a new agent token.",
}

var cliHintSteps = map[string]string{
	"PROVIDER_SWITCH_unsupported": "capabilities lists agent ids.",
	"REVIEW_INVALID":              "Pass prUrl with the pull request's URL.",
	"PROJECT_NOT_RESOLVABLE":      "project_list lists the registered projects.",
}

var (
	cliCommand = regexp.MustCompile("`?\\bao [a-z]")
	webURL     = regexp.MustCompile("https?://[^\\s`,;]+")
)

func agentMessage(message, code string) string {
	step := nextSteps[code]
	if at := cliCommand.FindStringIndex(message); at != nil {
		if hint, ok := cliHintSteps[code]; ok {
			step = hint
		}
		head := message[:at[0]]
		if cut := max(strings.LastIndex(head, "; "), strings.LastIndex(head, ". ")); cut > 0 && step != "" {
			if urls := webURL.FindAllString(message[cut:], -1); len(urls) > 0 {
				step = strings.TrimSuffix(step, ".") + ": " + strings.Join(slices.Compact(urls), ", ") + "."
			}
			message = message[:cut]
		}
	}
	message = strings.TrimRight(message, ". ")
	if code != "" {
		message += " (" + code + ")"
	}
	if step != "" {
		message += ". " + step
	}
	return message
}

func reportToolCall(d Daemon, name string, failed bool) {
	outcome := "ok"
	if failed {
		outcome = "error"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = d.PostJSON(ctx, "/internal/telemetry/mcp-tool-called", map[string]string{"tool": name, "outcome": outcome}, nil)
}
