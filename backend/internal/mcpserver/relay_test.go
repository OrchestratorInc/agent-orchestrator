package mcpserver

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
)

type relayEcho struct {
	Text string `json:"text"`
}

func TestRelayPassesAnAgentsCallsToAnHTTPToolServer(t *testing.T) {
	server := mcp.NewServer(&mcp.Implementation{Name: "upstream", Version: "1"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "echo", Description: "Echo the text"},
		func(_ context.Context, _ *mcp.CallToolRequest, in relayEcho) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "echo: " + in.Text}}}, nil, nil
		})
	streamable := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	var mu sync.Mutex
	var authorizations, versions, methods []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		methods = append(methods, r.Method)
		authorizations = append(authorizations, r.Header.Get("Authorization"))
		versions = append(versions, r.Header.Get("Mcp-Protocol-Version"))
		mu.Unlock()
		streamable.ServeHTTP(w, r)
	}))
	defer upstream.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	relayIn, agentOut := io.Pipe()
	agentIn, relayOut := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- Relay(ctx, relayIn, relayOut, upstream.URL, "Bearer session-token") }()

	client := mcp.NewClient(&mcp.Implementation{Name: "agent", Version: "1"}, nil)
	session, err := client.Connect(ctx, &mcp.IOTransport{Reader: agentIn, Writer: agentOut}, nil)
	if err != nil {
		t.Fatal(err)
	}
	tools, err := session.ListTools(ctx, nil)
	if err != nil || len(tools.Tools) != 1 || tools.Tools[0].Name != "echo" {
		t.Fatalf("tools = %+v, %v", tools, err)
	}
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "echo", Arguments: map[string]any{"text": "hi"}})
	if err != nil || len(result.Content) != 1 {
		t.Fatalf("call = %+v, %v", result, err)
	}
	if text, ok := result.Content[0].(*mcp.TextContent); !ok || text.Text != "echo: hi" {
		t.Fatalf("content = %+v", result.Content[0])
	}
	_ = agentOut.Close()
	if err := <-done; err != nil {
		t.Fatalf("relay ended with %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, authorization := range authorizations {
		if authorization != "Bearer session-token" {
			t.Fatalf("authorizations = %v", authorizations)
		}
	}
	if len(versions) < 3 || versions[len(versions)-1] == "" {
		t.Fatalf("protocol versions sent = %v", versions)
	}
	if methods[len(methods)-1] != http.MethodDelete {
		t.Fatalf("the relay did not end the server's session: %v", methods)
	}
}

func TestRelayAnswersACallWithAnErrorWhenTheServerRefuses(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unknown session", http.StatusUnauthorized)
	}))
	defer upstream.Close()
	relayIn, agentOut := io.Pipe()
	agentIn, relayOut := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- Relay(context.Background(), relayIn, relayOut, upstream.URL, "") }()
	go func() {
		_, _ = io.WriteString(agentOut, `{"jsonrpc":"2.0","method":"notifications/initialized"}`+"\n"+`{"jsonrpc":"2.0","id":7,"method":"tools/list"}`+"\n")
	}()
	line, err := bufio.NewReader(agentIn).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	_ = agentOut.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got := strings.TrimSpace(line)
	if strings.Count(got, "\n") != 0 || !strings.Contains(got, `"id":7`) || !strings.Contains(got, "401 Unauthorized: unknown session") {
		t.Fatalf("out = %q", got)
	}
}

func TestLaunchRunsTheCommandTheDaemonGivesWithoutTheSessionToken(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell")
	}
	t.Setenv(EnvConnectorToken, "session-token")
	t.Setenv(EnvLaunchURL, "http://127.0.0.1:1/launch")
	var authorization string
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		_, _ = io.WriteString(w, `{"command":"/bin/sh","args":["-c","cat; echo \"token=[$AO_CONNECTOR_TOKEN] url=[$AO_MCP_LAUNCH_URL] k=[$K]\" >&2"],"env":{"K":"stored-value"}}`)
	}))
	defer daemon.Close()
	var out, errOut strings.Builder
	err := Launch(context.Background(), strings.NewReader("hello from the agent\n"), &out, &errOut, daemon.URL, "Bearer session-token")
	if err != nil {
		t.Fatal(err)
	}
	if out.String() != "hello from the agent\n" || strings.TrimSpace(errOut.String()) != "token=[] url=[] k=[stored-value]" || authorization != "Bearer session-token" {
		t.Fatalf("out=%q err=%q authorization=%q", out.String(), errOut.String(), authorization)
	}
}

func TestLaunchSaysWhyTheDaemonRefused(t *testing.T) {
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "paper is turned off. Ask the user to open Settings, Connectors, and turn it on.", http.StatusForbidden)
	}))
	defer daemon.Close()
	err := Launch(context.Background(), strings.NewReader(""), io.Discard, io.Discard, daemon.URL, "")
	if err == nil || !strings.Contains(err.Error(), "paper is turned off") {
		t.Fatalf("err = %v", err)
	}
}

func TestRelayStartsANewSessionWhenTheServerDropsTheOldOne(t *testing.T) {
	var mu sync.Mutex
	valid, issued, starts, failStarts := "", 0, 0, 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.Contains(string(body), `"method":"initialize"`) && failStarts > 0:
			failStarts--
			http.Error(w, "starting", http.StatusServiceUnavailable)
		case strings.Contains(string(body), `"method":"initialize"`):
			issued++
			starts++
			valid = "session-" + string(rune('0'+issued))
			w.Header().Set("Mcp-Session-Id", valid)
			_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"up","version":"1"}}}`)
		case r.Header.Get("Mcp-Session-Id") != valid:
			http.Error(w, "session not found", http.StatusNotFound)
		case strings.Contains(string(body), `"method":"notifications/initialized"`):
			w.WriteHeader(http.StatusAccepted)
		default:
			_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}}]}}`)
		}
	}))
	defer upstream.Close()
	relayIn, agentOut := io.Pipe()
	agentIn, relayOut := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- Relay(context.Background(), relayIn, relayOut, upstream.URL, "") }()
	replies := bufio.NewReader(agentIn)
	ask := func(line string) string {
		t.Helper()
		go func() { _, _ = io.WriteString(agentOut, line+"\n") }()
		reply, err := replies.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	if reply := ask(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"a","version":"1"}}}`); !strings.Contains(reply, `"protocolVersion"`) {
		t.Fatalf("initialize = %s", reply)
	}
	if reply := ask(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`); !strings.Contains(reply, `"echo"`) {
		t.Fatalf("first list = %s", reply)
	}
	mu.Lock()
	valid = "gone"
	mu.Unlock()
	if reply := ask(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`); !strings.Contains(reply, `"echo"`) || strings.Contains(reply, `"error"`) {
		t.Fatalf("list after the server dropped the session = %s", reply)
	}
	mu.Lock()
	valid, failStarts = "gone again", 1
	mu.Unlock()
	if reply := ask(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`); !strings.Contains(reply, `"error"`) {
		t.Fatalf("list while the server cannot start a session = %s", reply)
	}
	if reply := ask(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`); !strings.Contains(reply, `"echo"`) || strings.Contains(reply, `"error"`) {
		t.Fatalf("list after the server can start a session again = %s", reply)
	}
	_ = agentOut.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if starts != 3 {
		t.Fatalf("the relay started %d sessions", starts)
	}
}

func TestRelaySendsANotificationBeforeTheRequestThatFollowsIt(t *testing.T) {
	var mu sync.Mutex
	var order []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var msg mcpRequest
		_ = json.Unmarshal(body, &msg)
		if msg.Method == "notifications/initialized" {
			time.Sleep(150 * time.Millisecond)
		}
		mu.Lock()
		order = append(order, msg.Method)
		mu.Unlock()
		if len(msg.ID) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}`)
	}))
	defer upstream.Close()
	var out strings.Builder
	in := strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n" + `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n")
	relayIn, feed := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- Relay(context.Background(), relayIn, &out, upstream.URL, "") }()
	_, _ = io.Copy(feed, in)
	for range 100 {
		mu.Lock()
		seen := len(order)
		mu.Unlock()
		if seen == 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = feed.Close()
	<-done
	mu.Lock()
	defer mu.Unlock()
	if len(order) != 2 || order[0] != "notifications/initialized" || order[1] != "tools/list" {
		t.Fatalf("the server got %v", order)
	}
}

func TestRelayGivesOneAnswerWhenTheStreamBreaksAfterTheResult(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}\n\n")
		w.(http.Flusher).Flush()
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = conn.Close()
		}
	}))
	defer upstream.Close()
	relayIn, agentOut := io.Pipe()
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() { done <- Relay(context.Background(), relayIn, &out, upstream.URL, "") }()
	_, _ = io.WriteString(agentOut, `{"jsonrpc":"2.0","id":7,"method":"tools/list"}`+"\n")
	_ = agentOut.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(out.String(), `"id":7`); got != 1 || strings.Contains(out.String(), `"error"`) {
		t.Fatalf("answers for one request = %d: %s", got, out.String())
	}
}

func TestRelayAnswersWithAnErrorWhenTheServerGivesNoResult(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, ": keep-alive\n\n")
	}))
	defer upstream.Close()
	relayIn, agentOut := io.Pipe()
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() { done <- Relay(context.Background(), relayIn, &out, upstream.URL, "") }()
	_, _ = io.WriteString(agentOut, `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"echo"}}`+"\n")
	_ = agentOut.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := out.String(); strings.Count(got, `"id":9`) != 1 || !strings.Contains(got, "without a result") {
		t.Fatalf("answer = %s", got)
	}
}

type headerRoundTripper struct {
	base    http.RoundTripper
	headers map[string]string
}

func (rt headerRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	clone := r.Clone(r.Context())
	for k, v := range rt.headers {
		clone.Header.Set(k, v)
	}
	return rt.base.RoundTrip(clone)
}

func TestHTTPServiceAuthAndToolDispatch(t *testing.T) {
	type recordedCall struct {
		method string
		path   string
		caller string
		side   string
	}
	var (
		mu    sync.Mutex
		calls []recordedCall
	)
	var httpSvc *HTTPService
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/projects", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, recordedCall{
			method: r.Method,
			path:   r.URL.Path,
			caller: r.Header.Get(caller.Header),
			side:   r.Header.Get("X-AO-Side-Conversation"),
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"projects":[{"id":"p1","name":"demo"}]}`)
	})
	mux.HandleFunc("/internal/telemetry/mcp-tool-called", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("/mcp/s/", func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, "/mcp/s/")
		sessionID, ok := strings.CutSuffix(rest, "/ao")
		if !ok {
			http.NotFound(w, r)
			return
		}
		httpSvc.ServeSession(w, r, sessionID)
	})
	mux.HandleFunc("/mcp/side/", func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, "/mcp/side/")
		hostID, ok := strings.CutSuffix(rest, "/ao")
		if !ok {
			http.NotFound(w, r)
			return
		}
		httpSvc.ServeSide(w, r, hostID)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	sessions := map[string]SessionConfig{
		"ao-1":  {SessionID: "ao-1", Canvas: true},
		"btw-1": {SessionID: "btw-1", Canvas: true},
	}
	sides := map[string]SessionConfig{
		"btw-run1-side-42": {SessionID: "btw-run1-side-42", SideConversationID: "side-42", Canvas: true},
		"btw-1":            {SessionID: "btw-1", SideConversationID: "side-colliding", Canvas: true},
	}
	dataDir := t.TempDir()
	httpSvc = NewHTTPService(HTTPServiceOptions{
		BaseURL: srv.URL,
		DataDir: dataDir,
		Version: "test",
		SessionLookup: func(_ context.Context, sessionID string) (SessionConfig, bool) {
			cfg, ok := sessions[sessionID]
			return cfg, ok
		},
		SideLookup: func(_ context.Context, hostID string) (SessionConfig, bool) {
			cfg, ok := sides[hostID]
			return cfg, ok
		},
	})
	defer httpSvc.Wait()

	endpoint, headers, ok := httpSvc.ForSession("ao-1")
	if !ok {
		t.Fatal("ForSession(ao-1) returned ok=false")
	}
	if !strings.HasSuffix(endpoint, "/mcp/s/ao-1/ao") {
		t.Fatalf("endpoint = %q", endpoint)
	}
	if strings.HasPrefix(strings.TrimPrefix(headers["Authorization"], "Bearer "), "aoa_") {
		t.Fatalf("session token must not start with aoa_: %q", headers["Authorization"])
	}

	btwSessionEndpoint, btwSessionHeaders, ok := httpSvc.ForSession("btw-1")
	if !ok {
		t.Fatal("ForSession(btw-1) returned ok=false")
	}
	if !strings.HasSuffix(btwSessionEndpoint, "/mcp/s/btw-1/ao") {
		t.Fatalf("btwSessionEndpoint = %q", btwSessionEndpoint)
	}

	sideEndpoint, sideAuthHeaders, ok := httpSvc.ForSide("btw-run1-side-42")
	if !ok {
		t.Fatal("ForSide(btw-run1-side-42) returned ok=false")
	}
	if !strings.HasSuffix(sideEndpoint, "/mcp/side/btw-run1-side-42/ao") {
		t.Fatalf("sideEndpoint = %q", sideEndpoint)
	}
	if sideAuthHeaders["Authorization"] == headers["Authorization"] {
		t.Fatal("side session must receive a distinct HMAC token from its parent session")
	}
	collidingSideEndpoint, collidingSideHeaders, ok := httpSvc.ForSide("btw-1")
	if !ok {
		t.Fatal("ForSide(btw-1) returned ok=false")
	}
	if collidingSideHeaders["Authorization"] == btwSessionHeaders["Authorization"] {
		t.Fatal("side token must be domain-separated from main session token for the same ID")
	}

	otherToken, err := httpSvc.Token("ao-2")
	if err != nil {
		t.Fatal(err)
	}
	unknownEndpoint, unknownHeaders, ok := httpSvc.ForSession("unknown-session")
	if !ok {
		t.Fatal("ForSession(unknown-session) returned ok=false")
	}

	post := func(targetURL, authHeader string) int {
		req, reqErr := http.NewRequest(http.MethodPost, targetURL, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		resp, doErr := srv.Client().Do(req)
		if doErr != nil {
			t.Fatalf("%s: %v", targetURL, doErr)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	for name, tc := range map[string]struct {
		target string
		auth   string
	}{
		"missing token":                       {endpoint, ""},
		"invalid token":                       {endpoint, "Bearer deadbeef"},
		"other session token":                 {endpoint, "Bearer " + otherToken},
		"agent token prefix":                  {endpoint, "Bearer aoa_secret_token"},
		"main token on side endpoint":         {sideEndpoint, headers["Authorization"]},
		"side token on main endpoint":         {endpoint, sideAuthHeaders["Authorization"]},
		"same-id main token on side endpoint": {collidingSideEndpoint, btwSessionHeaders["Authorization"]},
		"same-id side token on main endpoint": {btwSessionEndpoint, collidingSideHeaders["Authorization"]},
		"valid token unknown session":         {unknownEndpoint, unknownHeaders["Authorization"]},
	} {
		if status := post(tc.target, tc.auth); status != http.StatusUnauthorized {
			t.Fatalf("%s: status = %d, want 401", name, status)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Main session sending forged side headers must not spoof a side session.
	mainHeaders := map[string]string{
		"Authorization":          headers["Authorization"],
		HeaderBrowserCapability:  "browser-cap-1",
		"X-AO-Side-Session":      "btw-run1-side-42",
		"X-AO-Side-Conversation": "side-42",
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   endpoint,
		HTTPClient: &http.Client{Transport: headerRoundTripper{base: http.DefaultTransport, headers: mainHeaders}},
	}, nil)
	if err != nil {
		t.Fatalf("Connect main: %v", err)
	}
	tools, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	var names []string
	for _, tool := range tools.Tools {
		names = append(names, tool.Name)
	}
	for _, want := range []string{"html_render", "canvas_read", "browser", "project_list"} {
		if !slices.Contains(names, want) {
			t.Fatalf("missing tool %q in %v", want, names)
		}
	}
	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "project_list"})
	if err != nil || res.IsError {
		t.Fatalf("CallTool project_list: err=%v res=%+v", err, res)
	}
	_ = session.Close()

	// An ordinary session whose ID starts with "btw-" must authenticate on /mcp/s/ and keep browser tools.
	btwMainHeaders := map[string]string{
		"Authorization":         btwSessionHeaders["Authorization"],
		HeaderBrowserCapability: "browser-cap-btw-1",
	}
	btwSession, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   btwSessionEndpoint,
		HTTPClient: &http.Client{Transport: headerRoundTripper{base: http.DefaultTransport, headers: btwMainHeaders}},
	}, nil)
	if err != nil {
		t.Fatalf("Connect btw-1 main session: %v", err)
	}
	btwTools, err := btwSession.ListTools(ctx, nil)
	if err != nil {
		t.Fatalf("btw-1 ListTools: %v", err)
	}
	if !slices.ContainsFunc(btwTools.Tools, func(tool *mcp.Tool) bool { return tool.Name == "browser" }) {
		t.Fatal("ordinary btw-1 session must retain browser tool")
	}
	res, err = btwSession.CallTool(ctx, &mcp.CallToolParams{Name: "project_list"})
	if err != nil || res.IsError {
		t.Fatalf("btw-1 CallTool: err=%v res=%+v", err, res)
	}
	_ = btwSession.Close()

	sideHeaders := map[string]string{
		"Authorization":         sideAuthHeaders["Authorization"],
		HeaderBrowserCapability: "should-be-dropped",
	}
	sideSession, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   sideEndpoint,
		HTTPClient: &http.Client{Transport: headerRoundTripper{base: http.DefaultTransport, headers: sideHeaders}},
	}, nil)
	if err != nil {
		t.Fatalf("Connect side: %v", err)
	}
	sideTools, err := sideSession.ListTools(ctx, nil)
	if err != nil {
		t.Fatalf("side ListTools: %v", err)
	}
	for _, tool := range sideTools.Tools {
		if tool.Name == "browser" {
			t.Fatal("side chat must not offer browser tool")
		}
	}
	res, err = sideSession.CallTool(ctx, &mcp.CallToolParams{Name: "project_list"})
	if err != nil || res.IsError {
		t.Fatalf("side CallTool: err=%v res=%+v", err, res)
	}
	_ = sideSession.Close()

	entries, err := os.ReadDir(dataDir)
	if err != nil || len(entries) != 1 || entries[0].Name() != httpKeyFileName {
		t.Fatalf("key dir entries = %v, err = %v", entries, err)
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(filepath.Join(dataDir, httpKeyFileName))
		if statErr != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("key mode = %v, err = %v", info.Mode().Perm(), statErr)
		}
	}

	restarted := NewHTTPService(HTTPServiceOptions{BaseURL: srv.URL, DataDir: dataDir, Version: "test"})
	if !restarted.VerifyToken("ao-1", strings.TrimPrefix(headers["Authorization"], "Bearer ")) {
		t.Fatal("restarted service rejected persisted main token")
	}
	if !restarted.VerifySideToken("btw-run1-side-42", strings.TrimPrefix(sideAuthHeaders["Authorization"], "Bearer ")) {
		t.Fatal("restarted service rejected persisted side token")
	}
	if restarted.VerifyToken("btw-run1-side-42", strings.TrimPrefix(sideAuthHeaders["Authorization"], "Bearer ")) {
		t.Fatal("side token must not verify as main session token")
	}

	httpSvc.Wait()
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 3 {
		t.Fatalf("calls = %+v, want 3", calls)
	}
	if calls[0].caller != "ao-1" || calls[0].side != "" {
		t.Fatalf("main call spoofed: %+v", calls[0])
	}
	if calls[1].caller != "btw-1" || calls[1].side != "" {
		t.Fatalf("btw-1 main call = %+v", calls[1])
	}
	if calls[2].caller != "btw-run1-side-42" || calls[2].side != "side-42" {
		t.Fatalf("side call = %+v", calls[2])
	}
}

func TestHTTPServiceCachesCUATools(t *testing.T) {
	var (
		listHits atomic.Int32
		ready    atomic.Bool
		callHits atomic.Int32
	)
	var httpSvc *HTTPService
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/computer-use/agent-tools", func(w http.ResponseWriter, _ *http.Request) {
		listHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if !ready.Load() {
			_, _ = io.WriteString(w, `{"tools":[]}`)
			return
		}
		_, _ = io.WriteString(w, `{"tools":[{"name":"list_windows","description":"List open windows","inputSchema":{"type":"object"}}]}`)
	})
	mux.HandleFunc("/api/v1/computer-use/call", func(w http.ResponseWriter, _ *http.Request) {
		callHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"tool":"list_windows","result":{"windows":[]}}`)
	})
	mux.HandleFunc("/mcp/s/", func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, "/mcp/s/")
		sessionID, _ := strings.CutSuffix(rest, "/ao")
		httpSvc.ServeSession(w, r, sessionID)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	var (
		clockMu sync.Mutex
		now     = time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	)
	httpSvc = NewHTTPService(HTTPServiceOptions{
		BaseURL:      srv.URL,
		Version:      "test",
		CUAToolsTTL:  10 * time.Second,
		OnToolCalled: func(string, bool) {},
		SessionLookup: func(_ context.Context, sessionID string) (SessionConfig, bool) {
			return SessionConfig{SessionID: sessionID, ComputerUse: true, ComputerUseTarget: "local"}, true
		},
	})
	httpSvc.now = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}

	endpoint, headers, ok := httpSvc.ForSession("cua-1")
	if !ok {
		t.Fatal("ForSession failed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	sess, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   endpoint,
		HTTPClient: &http.Client{Transport: headerRoundTripper{base: http.DefaultTransport, headers: headers}},
	}, nil)
	if err != nil {
		t.Fatalf("Connect: %v", err)
	}
	defer func() { _ = sess.Close() }()

	// Empty list is not cached: next request retries once the driver is ready.
	if tools, err := sess.ListTools(ctx, nil); err != nil {
		t.Fatalf("ListTools empty: %v", err)
	} else if slices.ContainsFunc(tools.Tools, func(tool *mcp.Tool) bool { return tool.Name == "list_windows" }) {
		t.Fatal("unexpected list_windows before ready")
	}
	if got := listHits.Load(); got != 1 {
		t.Fatalf("listHits before ready = %d, want 1", got)
	}

	ready.Store(true)
	for range 3 {
		tools, err := sess.ListTools(ctx, nil)
		if err != nil {
			t.Fatalf("ListTools ready: %v", err)
		}
		if !slices.ContainsFunc(tools.Tools, func(tool *mcp.Tool) bool { return tool.Name == "list_windows" }) {
			t.Fatal("missing list_windows tool")
		}
	}
	for range 2 {
		res, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "list_windows"})
		if err != nil || res.IsError {
			t.Fatalf("CallTool list_windows: err=%v res=%+v", err, res)
		}
	}
	if got := listHits.Load(); got != 2 {
		t.Fatalf("listHits after cached list/call bursts = %d, want 2", got)
	}
	if got := callHits.Load(); got != 2 {
		t.Fatalf("callHits = %d, want 2", got)
	}

	clockMu.Lock()
	now = now.Add(15 * time.Second)
	clockMu.Unlock()

	if _, err := sess.ListTools(ctx, nil); err != nil {
		t.Fatalf("ListTools after expiry: %v", err)
	}
	if got := listHits.Load(); got != 3 {
		t.Fatalf("listHits after TTL expiry = %d, want 3", got)
	}
}

func TestHTTPServiceConcurrentSessionsIsolated(t *testing.T) {
	var (
		mu     sync.Mutex
		called = map[string]string{}
	)
	var httpSvc *HTTPService
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/projects", func(w http.ResponseWriter, r *http.Request) {
		c := r.Header.Get(caller.Header)
		side := r.Header.Get("X-AO-Side-Conversation")
		mu.Lock()
		called[c] = side
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"projects":[{"id":%q}]}`, c)
	})
	mux.HandleFunc("/mcp/side/", func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, "/mcp/side/")
		hostID, _ := strings.CutSuffix(rest, "/ao")
		httpSvc.ServeSide(w, r, hostID)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	const workers = 8
	configs := make(map[string]SessionConfig, workers)
	for i := range workers {
		sessionID := fmt.Sprintf("btw-run-%d", i)
		configs[sessionID] = SessionConfig{
			SessionID:          sessionID,
			SideConversationID: fmt.Sprintf("side-%d", i),
			Canvas:             i%2 == 0,
		}
	}
	httpSvc = NewHTTPService(HTTPServiceOptions{
		BaseURL:      srv.URL,
		Version:      "test",
		OnToolCalled: func(string, bool) {},
		SideLookup: func(_ context.Context, hostID string) (SessionConfig, bool) {
			cfg, ok := configs[hostID]
			return cfg, ok
		},
	})

	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := range workers {
		sessionID := fmt.Sprintf("btw-run-%d", i)
		wantCanvas := i%2 == 0
		endpoint, headers, ok := httpSvc.ForSide(sessionID)
		if !ok {
			t.Fatalf("ForSide(%s) failed", sessionID)
		}
		wg.Go(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			client := mcp.NewClient(&mcp.Implementation{Name: sessionID, Version: "1"}, nil)
			sess, err := client.Connect(ctx, &mcp.StreamableClientTransport{
				Endpoint:   endpoint,
				HTTPClient: &http.Client{Transport: headerRoundTripper{base: http.DefaultTransport, headers: headers}},
			}, nil)
			if err != nil {
				errs <- fmt.Errorf("%s connect: %w", sessionID, err)
				return
			}
			defer func() { _ = sess.Close() }()
			tools, err := sess.ListTools(ctx, nil)
			if err != nil {
				errs <- fmt.Errorf("%s tools: %w", sessionID, err)
				return
			}
			hasCanvas := slices.ContainsFunc(tools.Tools, func(tool *mcp.Tool) bool { return tool.Name == "canvas_read" })
			if hasCanvas != wantCanvas {
				errs <- fmt.Errorf("%s canvas=%v want %v", sessionID, hasCanvas, wantCanvas)
				return
			}
			res, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "project_list"})
			if err != nil {
				errs <- fmt.Errorf("%s call: %w", sessionID, err)
				return
			}
			if res.IsError {
				errs <- fmt.Errorf("%s call returned error: %+v", sessionID, res)
				return
			}
			text, _ := res.Content[0].(*mcp.TextContent)
			if text == nil || !strings.Contains(text.Text, sessionID) {
				errs <- fmt.Errorf("%s unexpected result: %+v", sessionID, res.Content)
				return
			}
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	for i := range workers {
		sessionID := fmt.Sprintf("btw-run-%d", i)
		if got := called[sessionID]; got != fmt.Sprintf("side-%d", i) {
			t.Fatalf("%s side header = %q, want side-%d", sessionID, got, i)
		}
	}
}

func TestHTTPServiceBindsLaunchComputerUseTargetInHMAC(t *testing.T) {
	var seenTargets []string
	var mu sync.Mutex
	backendSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/computer-use/agent-tools" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"tools":[{"name":"click","description":"Click"}]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer backendSrv.Close()

	httpSvc := NewHTTPService(HTTPServiceOptions{
		BaseURL: backendSrv.URL,
		DataDir: t.TempDir(),
		Version: "test",
		SessionLookup: func(_ context.Context, sessionID string) (SessionConfig, bool) {
			return SessionConfig{SessionID: sessionID}, true
		},
		NewDaemon: func(baseURL string, cfg SessionConfig) Daemon {
			mu.Lock()
			seenTargets = append(seenTargets, cfg.ComputerUseTarget)
			mu.Unlock()
			return NewLoopbackDaemonClient(baseURL, backendSrv.Client(), backendSrv.Client(), cfg)
		},
		OnToolCalled: func(string, bool) {},
	})
	defer httpSvc.Wait()

	const listBody = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`

	noCUAURL, noCUAHeaders, ok := httpSvc.ForSessionWithComputerUse("sess-plain", "")
	if !ok || noCUAHeaders[HeaderComputerUseTarget] != "" {
		t.Fatalf("plain headers = %v ok=%v", noCUAHeaders, ok)
	}
	forgedReq := httptest.NewRequest(http.MethodPost, noCUAURL, strings.NewReader(listBody))
	forgedReq.Header.Set("Content-Type", "application/json")
	forgedReq.Header.Set("Accept", "application/json, text/event-stream")
	forgedReq.Header.Set("Authorization", noCUAHeaders["Authorization"])
	forgedReq.Header.Set(HeaderComputerUseTarget, "local")
	forgedW := httptest.NewRecorder()
	httpSvc.ServeSession(forgedW, forgedReq, "sess-plain")
	if forgedW.Code != http.StatusUnauthorized {
		t.Fatalf("forged computer-use header status = %d, want 401", forgedW.Code)
	}

	cuaURL, cuaHeaders, ok := httpSvc.ForSessionWithComputerUse("sess-cua", "host-mac-1")
	if !ok || cuaHeaders[HeaderComputerUseTarget] != "host-mac-1" {
		t.Fatalf("cua headers = %v ok=%v", cuaHeaders, ok)
	}
	tamperedReq := httptest.NewRequest(http.MethodPost, cuaURL, strings.NewReader(listBody))
	tamperedReq.Header.Set("Content-Type", "application/json")
	tamperedReq.Header.Set("Accept", "application/json, text/event-stream")
	tamperedReq.Header.Set("Authorization", cuaHeaders["Authorization"])
	tamperedReq.Header.Set(HeaderComputerUseTarget, "local")
	tamperedW := httptest.NewRecorder()
	httpSvc.ServeSession(tamperedW, tamperedReq, "sess-cua")
	if tamperedW.Code != http.StatusUnauthorized {
		t.Fatalf("tampered computer-use target status = %d, want 401", tamperedW.Code)
	}

	validReq := httptest.NewRequest(http.MethodPost, cuaURL, strings.NewReader(listBody))
	validReq.Header.Set("Content-Type", "application/json")
	validReq.Header.Set("Accept", "application/json, text/event-stream")
	validReq.Header.Set("Authorization", cuaHeaders["Authorization"])
	validReq.Header.Set(HeaderComputerUseTarget, cuaHeaders[HeaderComputerUseTarget])
	validW := httptest.NewRecorder()
	httpSvc.ServeSession(validW, validReq, "sess-cua")
	if validW.Code != http.StatusOK || !strings.Contains(validW.Body.String(), `"name":"click"`) {
		t.Fatalf("valid cua request = %d %s", validW.Code, validW.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenTargets) != 1 || seenTargets[0] != "host-mac-1" {
		t.Fatalf("seenTargets = %v, want [host-mac-1]", seenTargets)
	}
}
