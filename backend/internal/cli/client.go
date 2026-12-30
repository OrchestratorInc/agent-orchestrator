package cli

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// commandTimeout bounds a mutating daemon call. Calls do real work (terminal
// launch, hook install), so it is generous compared to the status probe
// timeout. A spawn or a restore runs the project's Setup and has no client
// timeout (postSetupJSON).
const commandTimeout = 2 * time.Minute

// killTimeout outlasts the daemon's own time limits for each step of a kill.
const killTimeout = 10 * time.Minute

// maxDrainedBodyBytes bounds how much of an unused response body the CLI
// discards for keep-alive reuse without an unbounded read.
const maxDrainedBodyBytes = 4 << 10

const agentTokenEnv = "AO_TOKEN"

type rawResponse struct {
	body []byte
	// succeeded is set once the daemon answered 2xx, even if reading body failed.
	succeeded bool
}

const maxRawResponseBytes = 64 << 20

// apiError is the subset of the daemon's JSON error envelope the CLI surfaces.
// RequestID is surfaced so a failed command can be correlated with daemon logs.
type apiError struct {
	Message   string `json:"message"`
	Code      string `json:"code"`
	RequestID string `json:"requestId"`
}

type apiResponseError struct {
	StatusCode int
	ErrorBody  apiError
	// ProviderSwitched is a provider switch that went through before the request failed.
	ProviderSwitched bool
}

var errDaemonUnavailable = errors.New("the Orchestrator daemon is unavailable")

const startDaemonHint = "start it with `ao start`"

// errDaemonNotRunning distinguishes a missing/stale run file from transport
// failures so hooks can keep expected restart noise out of the agent's stderr.
var errDaemonNotRunning = errors.New("the Orchestrator daemon is not running")

// daemonUnavailableError keeps the established user-facing diagnostics while
// giving the few idempotent CLI operations that can safely retry a typed signal.
// Most commands continue returning this error immediately through doJSON.
type daemonUnavailableError struct {
	message string
	cause   error
	hint    string
}

func (e daemonUnavailableError) Error() string     { return e.message }
func (e daemonUnavailableError) errorHint() string { return e.hint }

func (e daemonUnavailableError) Unwrap() error { return e.cause }

func (e daemonUnavailableError) Is(target error) bool {
	return target == errDaemonUnavailable || errors.Is(e.cause, target)
}

// daemonResponseBody marks read failures for retry by idempotent calls. Keeping
// the marker at the reader boundary leaves JSON syntax and value errors intact.
type daemonResponseBody struct{ io.ReadCloser }

func (b daemonResponseBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		return n, daemonUnavailableError{message: err.Error(), cause: err}
	}
	return n, err
}

var apiErrorHints = map[string]string{ // #nosec G101 -- daemon error codes, not credentials
	"SESSION_NOT_FOUND":     "list session ids with `ao session ls`",
	"PROJECT_NOT_FOUND":     "list project ids with `ao project ls`",
	"AUTOMATION_NOT_FOUND":  "list automation ids with `ao automation ls`",
	"GRANT_REFUSED":         "see what this caller may run with `ao whoami`",
	"SERVICE_KEY_FORBIDDEN": "see what this caller may run with `ao whoami`",
	"AGENT_TOKEN_INVALID":   "ask for a new AO_TOKEN, or unset it to act as yourself",
}

func (e apiResponseError) errorHint() string { return apiErrorHints[e.ErrorBody.Code] }

func (e apiResponseError) Error() string {
	if e.ErrorBody.Message == "" {
		return fmt.Sprintf("daemon returned HTTP %d", e.StatusCode)
	}
	return e.ErrorBody.String()
}

// String renders the envelope for the user: "<message> (<code>) [request <id>]",
// omitting whichever parts the daemon left empty.
func (e apiError) String() string {
	msg := e.Message
	if e.Code != "" {
		msg = fmt.Sprintf("%s (%s)", msg, e.Code)
	}
	if e.RequestID != "" {
		msg = fmt.Sprintf("%s [request %s]", msg, e.RequestID)
	}
	return msg
}

// getJSON sends GET /api/v1/<path> to the running daemon and decodes a 2xx
// response into out. A missing daemon or non-2xx API envelope is rendered the
// same way as mutating calls.
func (c *commandContext) getJSON(ctx context.Context, path string, out any) error {
	return c.doJSON(ctx, http.MethodGet, path, nil, out)
}

// Allow streaming for as long as needed, but bound the wait for a response.
func uploadTimeouts(client *http.Client) {
	client.Timeout = 0
	if base, ok := client.Transport.(*http.Transport); ok && base != nil {
		tr := base.Clone()
		tr.ResponseHeaderTimeout = commandTimeout
		client.Transport = tr
	} else if client.Transport == nil {
		if def, ok := http.DefaultTransport.(*http.Transport); ok && def != nil {
			tr := def.Clone()
			tr.ResponseHeaderTimeout = commandTimeout
			client.Transport = tr
		}
	}
}

// postJSON sends body as JSON to POST /api/v1/<path> on the running daemon and
// decodes a 2xx response into out (out may be nil). A non-2xx response becomes
// an error built from the API error envelope. A missing run-file or a stale one
// (dead PID) yields a clear "not running" message rather than a
// connection-refused dump.
func (c *commandContext) postJSON(ctx context.Context, path string, body, out any) error {
	return c.doJSON(ctx, http.MethodPost, path, body, out)
}

// postStream streams body to POST /api/v1/<path> on the running daemon without
// buffering it in memory and decodes a 2xx JSON response into out.
func (c *commandContext) postStream(ctx context.Context, path string, body io.Reader, contentType string, out any) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	info, err := runfile.Read(cfg.RunFilePath)
	if err != nil {
		return err
	}
	if info == nil {
		return daemonUnavailableError{message: "Orchestrator daemon is not running", cause: errDaemonNotRunning, hint: startDaemonHint}
	}
	if !c.daemonAlive(ctx, info) {
		return daemonUnavailableError{message: fmt.Sprintf("Orchestrator daemon is not running (stale run-file at %s)", cfg.RunFilePath), cause: errDaemonNotRunning, hint: startDaemonHint}
	}
	fullPath := "/api/v1/" + strings.TrimPrefix(path, "/")
	url := fmt.Sprintf("http://%s:%d%s", config.LoopbackHost, info.Port, fullPath)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, body) // #nosec G704 -- daemon host is fixed loopback; path is an internal API route.
	if err != nil {
		return err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if err := identifyCaller(req); err != nil {
		return err
	}
	if sideID := os.Getenv("AO_SIDE_CONVERSATION_ID"); sideID != "" {
		req.Header.Set("X-AO-Side-Conversation", sideID)
	}
	client := *c.deps.HTTPClient
	uploadTimeouts(&client)
	resp, err := client.Do(req) // #nosec G704 -- request target is the fixed loopback daemon URL above.
	if err != nil {
		return daemonUnavailableError{message: fmt.Sprintf("call daemon: %v", err), cause: err}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var e apiError
		_ = json.NewDecoder(resp.Body).Decode(&e)
		return apiResponseError{StatusCode: resp.StatusCode, ErrorBody: e}
	}
	if out == nil || resp.StatusCode == http.StatusNoContent {
		_, _ = io.CopyN(io.Discard, resp.Body, maxDrainedBodyBytes)
		return nil
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}

// postSetupJSON is postJSON for a call that runs the project's Setup (a spawn,
// a restore) with no client timeout. The daemon bounds the call by the Setup
// steps' own time limits, and any client limit would be a ceiling under them:
// hanging up cancels the call and its Setup. Interrupting the command closes
// the connection, which cancels it on the daemon.
func (c *commandContext) postSetupJSON(ctx context.Context, path string, body, out any) error {
	return c.doJSONPathWithHeadersAndTimeout(ctx, http.MethodPost, "/api/v1/"+path, body, out, nil, 0)
}

// patchJSON sends body as JSON to PATCH /api/v1/<path> on the running daemon
// and decodes a 2xx response into out.
func (c *commandContext) patchJSON(ctx context.Context, path string, body, out any) error {
	return c.doJSON(ctx, http.MethodPatch, path, body, out)
}

// putJSON sends body as JSON to PUT /api/v1/<path> on the running daemon and
// decodes a 2xx response into out.
func (c *commandContext) putJSON(ctx context.Context, path string, body, out any) error {
	return c.doJSON(ctx, http.MethodPut, path, body, out)
}

// deleteJSON sends DELETE /api/v1/<path> to the running daemon and decodes a
// 2xx response into out.
func (c *commandContext) deleteJSON(ctx context.Context, path string, out any) error {
	return c.doJSON(ctx, http.MethodDelete, path, nil, out)
}

func (c *commandContext) doJSON(ctx context.Context, method, path string, body, out any) error {
	return c.doJSONPath(ctx, method, "/api/v1/"+path, body, out)
}

func (c *commandContext) postLoopbackJSON(ctx context.Context, path string, body any) error {
	return (&commandContext{deps: c.deps}).doJSONPath(ctx, http.MethodPost, path, body, nil)
}

func (c *commandContext) doJSONPath(ctx context.Context, method, path string, body, out any) error {
	return c.doJSONPathWithHeaders(ctx, method, path, body, out, nil)
}

const accessCheckPath = "/api/v1/access/check"

// accessCheckRequest and accessCheckResponse mirror the daemon's access check
// DTOs. The CLI keeps its own copy so it need not import httpd.
type accessCheckRequest struct {
	Method string `json:"method"`
	Path   string `json:"path"`
	Body   any    `json:"body,omitempty"`
}

type accessCheckResponse struct {
	Action string `json:"action"`
	Level  string `json:"level"`
	Grant  string `json:"grant"`
	Target struct {
		Session string `json:"session"`
		Project string `json:"project"`
	} `json:"target"`
	Allowed bool   `json:"allowed"`
	Message string `json:"message"`
}

// dryRunResult ends a --dry-run command at its first changing call.
type dryRunResult struct {
	allowed bool
	message string
}

func (d dryRunResult) Error() string { return cmp.Or(d.message, "dry run") }

func (c *commandContext) checkAccess(ctx context.Context, method, path string, body any, headers map[string]string) error {
	if c.dry != nil {
		return *c.dry
	}
	verdict, err := c.accessVerdict(ctx, method, path, body, headers)
	if err != nil {
		return err
	}
	return c.reportVerdict(method, path, verdict)
}

func (c *commandContext) accessVerdict(ctx context.Context, method, path string, body any, headers map[string]string) (accessCheckResponse, error) {
	var verdict accessCheckResponse
	err := c.doJSONPathWithHeaders(ctx, http.MethodPost, accessCheckPath, accessCheckRequest{Method: method, Path: path, Body: body}, &verdict, headers)
	var responseErr apiResponseError
	if errors.As(err, &responseErr) && responseErr.StatusCode == http.StatusNotFound && responseErr.ErrorBody.Code != "CHECK_ROUTE_NOT_FOUND" {
		responseErr.ErrorBody.Message = "--dry-run needs a newer Orchestrator on the machine it checks; update it and run this again. Nothing was changed"
		err = responseErr
	}
	return verdict, err
}

func (c *commandContext) reportVerdict(method, path string, verdict accessCheckResponse) error {
	c.dry = &dryRunResult{allowed: verdict.Allowed, message: verdict.Message}
	if c.json {
		if err := writeJSON(c.deps.Out, verdict); err != nil {
			return err
		}
		return *c.dry
	}
	what := cmp.Or(verdict.Action, method+" "+path)
	if verdict.Target.Session != "" {
		what += " on " + verdict.Target.Session
	}
	_, _ = fmt.Fprintf(c.deps.Out, "Would run %s\n", what)
	if verdict.Target.Project != "" {
		_, _ = fmt.Fprintf(c.deps.Out, "  project  %s\n", verdict.Target.Project)
	}
	if verdict.Level != "" {
		_, _ = fmt.Fprintf(c.deps.Out, "  needs    %s\n", verdict.Level)
	}
	_, _ = fmt.Fprintf(c.deps.Out, "  you have %s\n", cmp.Or(verdict.Grant, "no limit"))
	outcome, nothing := "Refused.", "Nothing was changed."
	if verdict.Allowed {
		outcome = "Allowed."
	}
	if verdict.Action == "session.send" || verdict.Action == "session.steer" {
		nothing = "Nothing was sent."
	}
	_, _ = fmt.Fprintln(c.deps.Out, outcome, nothing)
	return *c.dry
}

func (c *commandContext) doJSONPathWithHeaders(
	ctx context.Context,
	method, path string,
	body, out any,
	headers map[string]string,
) error {
	return c.doJSONPathWithHeadersAndTimeout(ctx, method, path, body, out, headers, commandTimeout)
}

func (c *commandContext) doJSONPathWithHeadersAndTimeout(
	ctx context.Context,
	method, path string,
	body, out any,
	headers map[string]string,
	timeout time.Duration,
) error {
	if c.dryRun && method != http.MethodGet && path != accessCheckPath {
		return c.checkAccess(ctx, method, path, body, headers)
	}
	payload, upload := body.(*daemonBody)
	if !upload {
		payload = &daemonBody{}
		if body != nil {
			data, err := json.Marshal(body)
			if err != nil {
				return err
			}
			payload.data = data
		}
	}
	var resp *http.Response
	var err error
	switch {
	case upload && (c.local != nil || c.onCloud() && !c.daemonHosted()):
		return errors.New("file attachments are not supported yet on this route")
	case c.local != nil:
		resp, err = c.local.send(ctx, method, path, payload.data, headers, timeout)
	case c.onCloud() && !c.daemonHosted():
		resp, err = c.sendToCloud(ctx, method, path, payload.data, headers, timeout)
	case c.host != "":
		resp, err = c.sendToHost(ctx, method, path, payload, headers, timeout)
	default:
		resp, err = c.sendToDaemon(ctx, method, path, payload, headers, timeout)
	}
	if err != nil {
		return err
	}
	resp.Body = daemonResponseBody{ReadCloser: resp.Body}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var e apiError
		_ = json.NewDecoder(resp.Body).Decode(&e)
		return apiResponseError{StatusCode: resp.StatusCode, ErrorBody: e, ProviderSwitched: resp.Header.Get("X-AO-Provider-Switched") == "1"}
	}
	if raw, ok := out.(*rawResponse); ok {
		raw.succeeded = true
		raw.body, err = io.ReadAll(io.LimitReader(resp.Body, maxRawResponseBytes+1))
		if err == nil && len(raw.body) > maxRawResponseBytes {
			return fmt.Errorf("the response is over %d MiB; narrow the request", maxRawResponseBytes>>20)
		}
		return err
	}
	if out == nil {
		// Explicitly bodyless call (telemetry/activity hooks, fire-and-forget
		// posts). Drain only a bounded remainder so the connection can be
		// reused without an unbounded read.
		_, _ = io.CopyN(io.Discard, resp.Body, maxDrainedBodyBytes)
		return nil
	}
	// A 204 carries no body by contract; a zero-value out is the legitimate
	// result. Any other 2xx with a required decoded result must carry a
	// JSON document — an empty body is a broken contract, not success.
	if resp.StatusCode == http.StatusNoContent {
		_, _ = io.CopyN(io.Discard, resp.Body, maxDrainedBodyBytes)
		return nil
	}
	// Peek at the first non-whitespace byte before decoding: an empty body
	// surfaces as io.EOF, but a literal JSON null decodes successfully into
	// a zero value. Both are a broken contract for a required result, so
	// both are rejected here rather than silently succeeding.
	br := bufio.NewReader(resp.Body)
	for {
		b, err := br.ReadByte()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return fmt.Errorf("decode response: missing required response body (HTTP %d %s %s): %w", resp.StatusCode, method, path, err)
			}
			return fmt.Errorf("decode response: %w", err)
		}
		if b == ' ' || b == '\t' || b == '\n' || b == '\r' {
			continue
		}
		if b == 'n' {
			if rest, err := br.Peek(3); err == nil && string(rest) == "ull" {
				return fmt.Errorf("decode response: missing required response body (HTTP %d %s %s): null response body", resp.StatusCode, method, path)
			}
		}
		if err := br.UnreadByte(); err != nil {
			return fmt.Errorf("decode response: %w", err)
		}
		break
	}
	if err := json.NewDecoder(br).Decode(out); err != nil {
		if errors.Is(err, io.EOF) {
			return fmt.Errorf("decode response: missing required response body (HTTP %d %s %s): %w", resp.StatusCode, method, path, err)
		}
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}

func (c *commandContext) sendToDaemon(ctx context.Context, method, path string, payload *daemonBody, headers map[string]string, timeout time.Duration) (*http.Response, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	info, err := runfile.Read(cfg.RunFilePath)
	if err != nil {
		return nil, err
	}
	if info == nil {
		return nil, daemonUnavailableError{message: "Orchestrator daemon is not running", cause: errDaemonNotRunning, hint: startDaemonHint}
	}
	if !c.daemonAlive(ctx, info) {
		return nil, daemonUnavailableError{message: fmt.Sprintf("Orchestrator daemon is not running (stale run-file at %s)", cfg.RunFilePath), cause: errDaemonNotRunning, hint: startDaemonHint}
	}
	url := fmt.Sprintf("http://%s:%d%s", config.LoopbackHost, info.Port, path)
	req, err := newJSONRequest(ctx, method, url, payload, headers) // #nosec G704 -- daemon host is fixed loopback; path is an internal API route.
	if err != nil {
		return nil, err
	}
	if err := identifyCaller(req); err != nil {
		return nil, err
	}
	if sideID := os.Getenv("AO_SIDE_CONVERSATION_ID"); sideID != "" {
		req.Header.Set("X-AO-Side-Conversation", sideID)
	}

	// Reuse the injected client's transport (keeps it stubbable in tests) but
	// give daemon API calls far more headroom than the 2s status-probe timeout.
	client := *c.deps.HTTPClient
	client.Timeout = timeout
	if payload != nil && len(payload.files) > 0 {
		uploadTimeouts(&client)
	}
	resp, err := client.Do(req) // #nosec G704 -- request target is the fixed loopback daemon URL above.
	if err != nil {
		return nil, daemonUnavailableError{message: fmt.Sprintf("call daemon: %v", err), cause: err}
	}
	return resp, nil
}

var errNotDelivered = errors.New("nothing was sent")

func (c *commandContext) daemonHosted() bool {
	cfg, err := config.Load()
	if err != nil {
		return false
	}
	info, err := runfile.Read(cfg.RunFilePath)
	return err == nil && info != nil && info.Hosted
}

// sendToHost calls --host's daemon at the address and token the account lists
// for it. A refused token, another machine at the address, or an address that
// stopped answering is retried once if the account now lists it differently.
func (c *commandContext) sendToHost(ctx context.Context, method, path string, payload *daemonBody, headers map[string]string, timeout time.Duration) (*http.Response, error) {
	if c.daemonHosted() {
		headers = maps.Clone(headers)
		if headers == nil {
			headers = map[string]string{}
		}
		headers[caller.HostHeader] = c.host
		return c.sendToDaemon(ctx, method, path, payload, headers, timeout)
	}
	host, err := c.pinHost(ctx, false)
	if err != nil {
		return nil, err
	}
	resp, err := c.callHost(ctx, host, method, path, payload, headers, timeout)
	if err == nil && resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusMisdirectedRequest {
		return resp, nil
	}
	if err != nil && method != http.MethodGet && !errors.Is(err, errNotDelivered) {
		return nil, err
	}
	fresh, refreshErr := c.pinHost(ctx, true)
	if refreshErr != nil || (fresh.URL == host.URL && (err != nil || fresh.Token == host.Token)) {
		return resp, err
	}
	if resp != nil {
		_ = resp.Body.Close()
	}
	return c.callHost(ctx, fresh, method, path, payload, headers, timeout)
}

func (c *commandContext) callHost(ctx context.Context, host accountHost, method, path string, payload *daemonBody, headers map[string]string, timeout time.Duration) (*http.Response, error) {
	base := strings.TrimRight(host.URL, "/")
	client := *c.deps.HTTPClient
	client.Timeout = timeout
	if payload != nil && len(payload.files) > 0 {
		uploadTimeouts(&client)
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if err := c.checkHostIdentity(ctx, &client, host, base); err != nil {
		return nil, err
	}
	req, err := newJSONRequest(ctx, method, base+path, payload, headers)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+host.Token)
	req.Header.Set("X-AO-Expected-Host-ID", host.HostID)
	resp, err := client.Do(req) // #nosec G704 -- the address is one the signed-in account lists for this machine.
	if err != nil {
		return nil, daemonUnavailableError{message: fmt.Sprintf("reach %s: %v", host.Label, err), cause: err}
	}
	if resp.StatusCode == 530 {
		_ = resp.Body.Close()
		return nil, daemonUnavailableError{message: host.Label + " is offline", cause: errNotDelivered}
	}
	return resp, nil
}

func (c *commandContext) checkHostIdentity(ctx context.Context, client *http.Client, host accountHost, _ string) error {
	err := hostcall.CheckIdentity(ctx, client, hostcall.Host(host))
	var unreachable *hostcall.UnreachableError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &unreachable) && unreachable.Offline:
		return daemonUnavailableError{message: host.Label + " is offline", cause: errNotDelivered}
	case unreachable != nil:
		return daemonUnavailableError{message: fmt.Sprintf("reach %s: %v", host.Label, unreachable.Err), cause: errors.Join(errNotDelivered, unreachable.Err)}
	case errors.Is(err, hostcall.ErrIncompatible):
		return fmt.Errorf("%s runs an Orchestrator version this ao cannot talk to; update both to the same release", host.Label)
	}
	return fmt.Errorf("%s's address now reaches another machine; %w", host.Label, errNotDelivered)
}

var aoCommandHint = regexp.MustCompile("`ao [^`]+`")

func (c *commandContext) onHost(hint string) string {
	c.hostMu.Lock()
	id := cmp.Or(c.hostID, c.host)
	flags := " --host " + id
	if c.onCloud() {
		flags = c.hostFlags()
	}
	c.hostMu.Unlock()
	if id == "" {
		return hint
	}
	return aoCommandHint.ReplaceAllStringFunc(hint, func(cmd string) string {
		cmd = strings.TrimSuffix(cmd, "`")
		if name, _, _ := strings.Cut(strings.TrimPrefix(cmd, "`ao "), " "); !hostCommands[name] {
			return cmd + "` on that machine"
		}
		return cmd + flags + "`"
	})
}

func (c *commandContext) pinHost(ctx context.Context, refresh bool) (accountHost, error) {
	c.hostMu.Lock()
	defer c.hostMu.Unlock()
	host, err := c.resolveHost(ctx, refresh)
	if err == nil {
		c.hostID = host.HostID
	}
	return host, err
}

// resolveHost finds --host among the account's machines by ID or name, reading
// the account again when the saved list has no usable match.
func (c *commandContext) resolveHost(ctx context.Context, refresh bool) (accountHost, error) {
	var login *cliLogin
	var err error
	if refresh {
		login, err = c.refreshAccountHosts(ctx)
	} else if login, err = readCLILogin(); err == nil && login == nil {
		err = errNotSignedIn
	}
	if err != nil {
		return accountHost{}, err
	}
	var named []accountHost
	for _, host := range login.Hosts {
		if host.HostID == cmp.Or(c.hostID, c.host) {
			named = []accountHost{host}
			break
		}
		if c.hostID == "" && strings.EqualFold(host.Label, c.host) {
			named = append(named, host)
		}
	}
	switch {
	case len(named) > 1:
		return accountHost{}, fmt.Errorf("%d machines on your account are named %q; pass its ID from `ao hosts`", len(named), c.host)
	case len(named) == 1 && named[0].URL != "":
		return named[0], nil
	case !refresh:
		return c.resolveHost(ctx, true)
	case len(named) == 1:
		return accountHost{}, fmt.Errorf("%s has no address yet; run `ao remote` on it", named[0].Label)
	}
	return accountHost{}, hintedError{fmt.Errorf("no machine named %q on your account", c.host), "list your machines with `ao hosts`"}
}

func newJSONRequest(ctx context.Context, method, target string, payload *daemonBody, headers map[string]string) (*http.Request, error) {
	reader, typ, size, err := payload.reader()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return nil, err
	}
	if typ != "" {
		req.ContentLength = size
		req.Header.Set("Content-Type", typ)
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	return req, nil
}

func identifyCaller(req *http.Request) error {
	callerID := callerSession()
	if raw := os.Getenv(agentTokenEnv); raw != "" && callerID == "" && req.Header.Get("Authorization") == "" {
		token := strings.TrimSpace(raw)
		if !strings.HasPrefix(token, access.TokenPrefix) {
			return exitError{code: exitRefused, err: fmt.Errorf("%s is not an agent token: it must start with %s", agentTokenEnv, access.TokenPrefix)}
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if callerID != "" {
		req.Header.Set(caller.Header, callerID)
	}
	return nil
}

// callerSession is the agent session running this command, so the daemon can
// file the action it takes under that agent's running turn. A shell the user
// opened in the session's terminal tab has none.
func callerSession() string {
	if os.Getenv(caller.ShellTerminalEnv) != "" {
		return ""
	}
	return strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
}
