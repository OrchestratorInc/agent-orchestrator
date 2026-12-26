package persistenthost

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

func TestMain(m *testing.M) {
	if len(os.Args) >= 6 && os.Args[1] == "chat-host" {
		err := RunCommand(context.Background(), os.Args[2:])
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestProviderHelper(t *testing.T) {
	if os.Getenv("AO_CHAT_HOST_PROVIDER_HELPER") != "1" {
		return
	}
	if os.Getenv("AO_CHAT_HOST_ACP_HELPER") == "1" {
		runACPProviderHelper()
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var frame struct {
			ID     int64  `json:"id"`
			Method string `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			continue
		}
		switch frame.Method {
		case "account-change":
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"account/updated","params":{"planType":"pro"}}`)
			continue
		case "approval-a":
			_, _ = fmt.Fprintln(os.Stdout, `{"id":700,"method":"item/commandExecution/requestApproval","params":{"threadId":"a","turnId":"ta"}}`)
			continue
		case "thread/unsubscribe":
			var msg struct{ Params struct{ ThreadID string } }
			_ = json.Unmarshal(scanner.Bytes(), &msg)
			_, _ = fmt.Fprintf(os.Stdout, `{"method":"thread/closed","params":{"threadId":%q}}`+"\n", msg.Params.ThreadID)
			continue
		case "emit-turn-started":
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"turn/started","params":{"threadId":"t-1","turn":{"id":"turn-1"}}}`)
			_, _ = fmt.Fprintf(os.Stdout, `{"id":%d,"result":{"ok":true}}`+"\n", frame.ID)
			continue
		case "emit-child-turn-started":
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"turn/started","params":{"threadId":"child-1","turn":{"id":"child-turn-1"}}}`)
			_, _ = fmt.Fprintf(os.Stdout, `{"id":%d,"result":{"ok":true}}`+"\n", frame.ID)
			continue
		case "emit-turn-completed":
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"turn/completed","params":{"threadId":"t-1","turn":{"id":"turn-1"}}}`)
			_, _ = fmt.Fprintf(os.Stdout, `{"id":%d,"result":{"ok":true}}`+"\n", frame.ID)
			continue
		case "emit-child-turn-completed":
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"turn/completed","params":{"threadId":"child-1","turn":{"id":"child-turn-1"}}}`)
			_, _ = fmt.Fprintf(os.Stdout, `{"id":%d,"result":{"ok":true}}`+"\n", frame.ID)
			continue
		}
		if frame.Method == "emit-later" {
			time.Sleep(50 * time.Millisecond)
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"turn/completed","params":{"turn":{"id":"survived"}}}`)
			continue
		}
		if frame.Method == "request-approval" {
			_, _ = fmt.Fprintln(os.Stdout, `{"id":700,"method":"item/commandExecution/requestApproval","params":{"turnId":"turn-live"}}`)
			continue
		}
		if frame.Method == "" && frame.ID == 700 {
			_, _ = fmt.Fprintln(os.Stdout, `{"method":"approval/received","params":{"turnId":"turn-live","threadId":"a"}}`)
			continue
		}
		_, _ = fmt.Fprintf(os.Stdout, `{"id":%d,"result":{"pid":%d}}`+"\n", frame.ID, os.Getpid())
	}
	if os.Getenv("AO_CHAT_HOST_DELAY_EXIT") == "1" {
		time.Sleep(300 * time.Millisecond)
	}
	if os.Getenv("AO_CHAT_HOST_IGNORE_STDIN") == "1" {
		// Like Cursor and Grok: only a signal ends it.
		time.Sleep(10 * time.Second)
	}
	os.Exit(0)
}

func runACPProviderHelper() {
	scanner := bufio.NewScanner(os.Stdin)
	var parkedPromptID json.RawMessage
	for scanner.Scan() {
		var frame struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			continue
		}
		if frame.Method == "" && string(frame.ID) == `"permission-ledger"` && len(parkedPromptID) > 0 {
			_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-session-live","update":{"agent_message_chunk":{"content":{"type":"text","text":"approved"}}}}}`)
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`+"\n", parkedPromptID)
			parkedPromptID = nil
			continue
		}
		switch frame.Method {
		case "initialize":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{}}},"authMethods":[]}}`+"\n", frame.ID)
		case "session/new":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"acp-session-live"}}`+"\n", frame.ID)
		case "session/prompt":
			_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-session-live","update":{"agent_message_chunk":{"content":{"type":"text","text":"before restart"}}}}}`)
			if os.Getenv("AO_CHAT_HOST_ACP_PERMISSION") == "1" {
				parkedPromptID = append(json.RawMessage(nil), frame.ID...)
				_, _ = fmt.Fprintln(os.Stdout, `{"jsonrpc":"2.0","id":"permission-ledger","method":"session/request_permission","params":{"sessionId":"acp-session-live","options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}}`)
				continue
			}
			time.Sleep(100 * time.Millisecond)
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","providerPid":%d}}`+"\n", frame.ID, os.Getpid())
		case "pid":
			_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":{"pid":%d}}`+"\n", frame.ID, os.Getpid())
		}
	}
}

func TestACPHostReplaysAcceptedInteractionAfterAttachmentDies(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{
		SessionID: "acp-command-ledger", DataDir: dataDir, Workdir: t.TempDir(), Protocol: ProtocolACP,
		Env: append(os.Environ(),
			"AO_CHAT_HOST_PROVIDER_HELPER=1",
			"AO_CHAT_HOST_ACP_HELPER=1",
			"AO_CHAT_HOST_ACP_PERMISSION=1",
		),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	t.Cleanup(func() {
		_ = Shutdown(context.Background(), dataDir, cfg.SessionID)
		<-done
	})

	first := awaitAttach(t, d)
	reader := bufio.NewReader(first.Stdout)
	sendFrame(t, first, `{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"acp-session-live","prompt":[]}}`)
	_ = readFrame(t, reader) // prompt update
	permission := readFrame(t, reader)
	requestID := frameMetaString(t, permission, ACPRequestIDMetaKey)
	if requestID == "" {
		t.Fatalf("permission has no stable request id: %s", permission)
	}

	conn := first.Stdin.(net.Conn)
	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	sendFrame(t, first, fmt.Sprintf(
		`{"jsonrpc":"2.0","id":99,"method":"_ao/persistent_interaction_command","params":{"requestId":%q,"kind":"approval","decision":{"id":"allow"}}}`,
		requestID,
	))
	accepted := readFrame(t, reader)
	if !bytes.Contains(accepted, []byte(`"id":99`)) || !bytes.Contains(accepted, []byte(`"eventId"`)) {
		t.Fatalf("command acceptance = %s", accepted)
	}
	_ = first.Stdin.Close() // daemon dies before its SDK answers the provider request

	second := awaitAttach(t, d)
	secondReader := bufio.NewReader(second.Stdout)
	replayedUpdate := readFrame(t, secondReader)
	if !bytes.Contains(replayedUpdate, []byte(`"session/update"`)) {
		t.Fatalf("first replay = %s, want prompt update", replayedUpdate)
	}
	replayedPermission := readFrame(t, secondReader)
	if !bytes.Contains(replayedPermission, []byte(`"session/request_permission"`)) {
		t.Fatalf("second replay = %s, want pending permission", replayedPermission)
	}
	replayedCommand := readFrame(t, secondReader)
	if !bytes.Contains(replayedCommand, []byte(`"_ao/persistent_interaction_command"`)) ||
		!bytes.Contains(replayedCommand, []byte(requestID)) {
		t.Fatalf("third replay = %s, want accepted command", replayedCommand)
	}
	_ = second.Stdin.Close()
}

func TestACPHostPreservesPromptCorrelationAndJournal(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{
		SessionID: "acp-live", DataDir: dataDir, Workdir: t.TempDir(), Protocol: ProtocolACP,
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1", "AO_CHAT_HOST_ACP_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	if d.Protocol != ProtocolACP {
		t.Fatalf("descriptor protocol = %q", d.Protocol)
	}
	first, err := attach(context.Background(), d, false)
	if err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(first.Stdout)
	sendFrame(t, first, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	_ = readFrame(t, reader)
	sendFrame(t, first, `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}`)
	_ = readFrame(t, reader)
	sendFrame(t, first, `{"jsonrpc":"2.0","method":"`+ACPClientStateMethod+`","params":{"sessionId":"acp-session-live","state":{"children":1}}}`)
	pid := requestProviderPID(t, first, 3, "pid")
	sendFrame(t, first, `{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"acp-session-live","prompt":[]}}`)
	update := readFrame(t, reader)
	if !bytes.Contains(update, []byte(`"session/update"`)) || !bytes.Contains(update, []byte(ACPEventIDMetaKey)) {
		t.Fatalf("live update = %s", update)
	}
	_ = first.Stdin.Close()

	second := awaitAttach(t, d)
	if second.ACPState == nil || second.ACPState.SessionID != "acp-session-live" ||
		len(second.ACPState.InitializeResult) == 0 ||
		(!second.ACPState.ActivePrompt && second.ACPState.PendingResultEventID == "") {
		t.Fatalf("reconnect state = %+v", second.ACPState)
	}
	if !second.ACPState.KeepsClientState || string(second.ACPState.ClientState) != `{"children":1}` {
		t.Fatalf("reconnect client state = keeps %v, %s", second.ACPState.KeepsClientState, second.ACPState.ClientState)
	}
	secondReader := bufio.NewReader(second.Stdout)
	replayedUpdate := readFrame(t, secondReader)
	if !bytes.Contains(replayedUpdate, []byte(`"session/update"`)) {
		t.Fatalf("replayed update = %s", replayedUpdate)
	}
	completion := readFrame(t, secondReader)
	if !bytes.Contains(completion, []byte(ACPPromptResultMethod)) ||
		!bytes.Contains(completion, []byte(fmt.Sprintf(`"providerPid":%d`, pid))) {
		t.Fatalf("replayed completion = %s", completion)
	}
	var completed struct {
		Params struct {
			EventID string `json:"eventId"`
		} `json:"params"`
	}
	if err := json.Unmarshal(completion, &completed); err != nil || completed.Params.EventID == "" {
		t.Fatalf("completion event identity: %q: %v", completion, err)
	}
	sendFrame(t, second, fmt.Sprintf(
		`{"jsonrpc":"2.0","method":"_ao/persistent_prompt_ack","params":{"eventId":%q}}`,
		completed.Params.EventID,
	))
	if got := requestProviderPID(t, second, 1, "pid"); got != pid {
		t.Fatalf("provider pid changed across daemon attachment: %d -> %d", pid, got)
	}
	_ = second.Stdin.Close()

	third := awaitAttach(t, d)
	if third.ACPState == nil || third.ACPState.PendingResultEventID != "" || third.ACPState.ActivePrompt {
		t.Fatalf("acknowledged state = %+v", third.ACPState)
	}
	if got := requestProviderPID(t, third, 1, "pid"); got != pid {
		t.Fatalf("provider pid changed after acknowledged replay: %d -> %d", pid, got)
	}
	_ = third.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func sendFrame(t *testing.T, transport *Transport, frame string) {
	t.Helper()
	if _, err := fmt.Fprintln(transport.Stdin, frame); err != nil {
		t.Fatalf("send frame: %v", err)
	}
}

func readFrame(t *testing.T, reader *bufio.Reader) []byte {
	t.Helper()
	line, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read frame: %v", err)
	}
	return line
}

func TestShutdownReleasesHostBeforeFreshReplacement(t *testing.T) {
	cfg := Config{SessionID: "replace", DataDir: t.TempDir(), Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1", "AO_CHAT_HOST_DELAY_EXIT=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	first, err := ConnectOrStart(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = Shutdown(context.Background(), cfg.DataDir, cfg.SessionID) })
	oldPID := requestProviderPID(t, first, 1, "pid")
	_ = first.Stdin.Close()
	if err := Shutdown(context.Background(), cfg.DataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	if _, err := readDescriptor(cfg.DataDir, cfg.SessionID); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("shutdown returned before host released descriptor: %v", err)
	}
	next, err := ConnectOrStart(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = next.Stdin.Close() }()
	if next.Reconnected || requestProviderPID(t, next, 1, "pid") == oldPID {
		t.Fatal("fresh replacement reconnected to the retired provider")
	}
}

func TestHostReconnectsSameProviderAndReplaysDetachedOutput(t *testing.T) {
	dataDir := t.TempDir()
	workdir := t.TempDir()
	cfg := Config{
		SessionID: "project-7",
		DataDir:   dataDir,
		Workdir:   workdir,
		Env:       append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv:      []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	hostDone := make(chan error, 1)
	go func() { hostDone <- Run(context.Background(), cfg) }()

	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	first, err := attach(context.Background(), d, false)
	if err != nil {
		t.Fatalf("first attach: %v", err)
	}
	if _, err := attach(context.Background(), d, true); !errors.Is(err, ErrAttached) {
		t.Fatalf("concurrent attach error = %v, want ErrAttached", err)
	}
	pid := requestProviderPID(t, first, 7, "pid")
	if _, err := fmt.Fprintln(first.Stdin, `{"id":8,"method":"emit-later"}`); err != nil {
		t.Fatalf("send delayed frame: %v", err)
	}
	if err := first.Stdin.Close(); err != nil {
		t.Fatalf("detach: %v", err)
	}

	var second *Transport
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		second, err = attach(context.Background(), d, true)
		if err == nil {
			break
		}
		if !errors.Is(err, ErrAttached) {
			t.Fatalf("reattach: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if second == nil {
		t.Fatal("host never released first controller")
		return
	}
	if !second.Reconnected || second.NextRequestID != 8 {
		t.Fatalf("reattach metadata = reconnected:%v next:%d", second.Reconnected, second.NextRequestID)
	}

	_ = second.Stdin.(interface{ SetReadDeadline(time.Time) error }).SetReadDeadline(time.Now().Add(3 * time.Second))
	line, err := bufio.NewReader(second.Stdout).ReadBytes('\n')
	if err != nil || !json.Valid(line) {
		t.Fatalf("replayed output = %q err=%v", line, err)
	}
	var replay struct {
		Method string `json:"method"`
	}
	_ = json.Unmarshal(line, &replay)
	if replay.Method != "turn/completed" {
		t.Fatalf("replayed method = %q", replay.Method)
	}
	if got := requestProviderPID(t, second, 9, "pid-again"); got != pid {
		t.Fatalf("provider pid changed across daemon detach: %d -> %d", pid, got)
	}
	_ = second.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	select {
	case err := <-hostDone:
		if err != nil {
			t.Fatalf("host exit: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("host did not exit after explicit shutdown")
	}
}

func TestHostPreservesCodexAOMCPURLAndActiveTurnAcrossReconnect(t *testing.T) {
	dataDir := t.TempDir()
	workdir := t.TempDir()
	cfg := Config{
		SessionID: "codex-ao-mcp",
		DataDir:   dataDir,
		Workdir:   workdir,
		Env:       append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv:      []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	hostDone := make(chan error, 1)
	go func() { hostDone <- Run(context.Background(), cfg) }()

	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	reattach := func() *Transport {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			tr, err := attach(context.Background(), d, true)
			if err == nil {
				return tr
			}
			if !errors.Is(err, ErrAttached) {
				t.Fatalf("reattach: %v", err)
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("host never released previous controller")
		return nil
	}

	first, err := attach(context.Background(), d, false)
	if err != nil {
		t.Fatalf("first attach: %v", err)
	}
	const wantURL = "http://127.0.0.1:41001/mcp/s/codex-ao-mcp/ao"
	if _, err := fmt.Fprintf(first.Stdin, `{"id":1,"method":"thread/start","params":{"config":{"mcp_servers":{"ao":{"url":%q}}}}}`+"\n", wantURL); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(first.Stdout)
	if _, err := reader.ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(first.Stdin, `{"id":2,"method":"emit-turn-started"}`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := reader.ReadBytes('\n'); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := fmt.Fprintln(first.Stdin, `{"id":3,"method":"emit-child-turn-started"}`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := reader.ReadBytes('\n'); err != nil {
			t.Fatal(err)
		}
	}
	_ = first.Stdin.Close()

	second := reattach()
	if second.AOMCPURL != wantURL || !second.ActiveTurn || !slices.Equal(second.ActiveTurnThreads, []string{"child-1", "t-1"}) {
		t.Fatalf("reattach while busy: AOMCPURL=%q ActiveTurn=%v ActiveTurnThreads=%v, want %q, true, [child-1 t-1]",
			second.AOMCPURL, second.ActiveTurn, second.ActiveTurnThreads, wantURL)
	}
	if _, err := fmt.Fprintln(second.Stdin, `{"id":4,"method":"emit-turn-completed"}`); err != nil {
		t.Fatal(err)
	}
	secondReader := bufio.NewReader(second.Stdout)
	for range 2 {
		if _, err := secondReader.ReadBytes('\n'); err != nil {
			t.Fatal(err)
		}
	}
	_ = second.Stdin.Close()

	childOnly := reattach()
	if childOnly.AOMCPURL != wantURL || !childOnly.ActiveTurn || !slices.Equal(childOnly.ActiveTurnThreads, []string{"child-1"}) {
		t.Fatalf("reattach with child active: AOMCPURL=%q ActiveTurn=%v ActiveTurnThreads=%v, want %q, true, [child-1]",
			childOnly.AOMCPURL, childOnly.ActiveTurn, childOnly.ActiveTurnThreads, wantURL)
	}
	if _, err := fmt.Fprintln(childOnly.Stdin, `{"id":5,"method":"emit-child-turn-completed"}`); err != nil {
		t.Fatal(err)
	}
	childReader := bufio.NewReader(childOnly.Stdout)
	for range 2 {
		if _, err := childReader.ReadBytes('\n'); err != nil {
			t.Fatal(err)
		}
	}
	_ = childOnly.Stdin.Close()

	third := reattach()
	if third.AOMCPURL != wantURL || third.ActiveTurn || len(third.ActiveTurnThreads) != 0 {
		t.Fatalf("reattach while idle: AOMCPURL=%q ActiveTurn=%v ActiveTurnThreads=%v, want %q, false, []",
			third.AOMCPURL, third.ActiveTurn, third.ActiveTurnThreads, wantURL)
	}
	_ = third.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	select {
	case err := <-hostDone:
		if err != nil {
			t.Fatalf("host exit: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("host did not exit after shutdown")
	}
}

func TestConnectOrStartLaunchesDetachedHost(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{
		SessionID: "detached", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	transport, err := ConnectOrStart(context.Background(), cfg)
	if err != nil {
		t.Fatalf("ConnectOrStart: %v", err)
	}
	t.Cleanup(func() { _ = Shutdown(context.Background(), dataDir, cfg.SessionID) })
	if transport.Reconnected {
		t.Fatal("new detached host reported reconnect")
	}
	d, err := readDescriptor(dataDir, cfg.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	if d.PID == os.Getpid() {
		t.Fatalf("host pid = test pid %d; process was not detached", d.PID)
	}
	if pid := requestProviderPID(t, transport, 1, "pid"); pid == os.Getpid() || pid == d.PID {
		t.Fatalf("provider pid %d was not a distinct child of detached host %d", pid, d.PID)
	}
	_ = transport.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	path, _ := descriptorPath(dataDir, cfg.SessionID)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("detached host did not remove its descriptor after shutdown")
}

func TestHostReplaysUnansweredServerRequestAfterDetach(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{SessionID: "approval", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	first, err := attach(context.Background(), d, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(first.Stdin, `{"id":5,"method":"request-approval"}`); err != nil {
		t.Fatal(err)
	}
	firstReader := bufio.NewReader(first.Stdout)
	line, err := firstReader.ReadBytes('\n')
	if err != nil || !bytes.Contains(line, []byte(`"id":700`)) {
		t.Fatalf("first server request = %q err=%v", line, err)
	}
	_ = first.Stdin.Close()

	second := awaitAttach(t, d)
	secondReader := bufio.NewReader(second.Stdout)
	line, err = secondReader.ReadBytes('\n')
	if err != nil || !bytes.Contains(line, []byte(`"id":700`)) {
		t.Fatalf("replayed server request = %q err=%v", line, err)
	}
	if _, err := fmt.Fprintln(second.Stdin, `{"id":700,"result":{"decision":"accept"}}`); err != nil {
		t.Fatal(err)
	}
	line, err = secondReader.ReadBytes('\n')
	if err != nil || !bytes.Contains(line, []byte(`"method":"approval/received"`)) {
		t.Fatalf("provider did not continue after replayed approval = %q err=%v", line, err)
	}
	_ = second.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestAttachRejectsBadCapabilityAndVersion(t *testing.T) {
	dataDir := t.TempDir()
	workdir := t.TempDir()
	cfg := Config{SessionID: "project-8", DataDir: dataDir, Workdir: workdir,
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	bad := d
	bad.Token = "wrong"
	if _, err := attach(context.Background(), bad, true); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("bad token error = %v", err)
	}
	bad = d
	bad.Version++
	if _, err := attach(context.Background(), bad, true); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("bad version error = %v", err)
	}
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	<-done
}

func TestAttachHonorsContextAfterDial(t *testing.T) {
	address, accepted := silentHandshakePeer(t)
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		_, attachErr := attach(ctx, Descriptor{
			Version: ProtocolVersion,
			Address: address,
			Token:   "token",
		}, true)
		result <- attachErr
	}()

	serverConn := awaitSilentHandshake(t, accepted)
	defer func() { _ = serverConn.Close() }()
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("attach error = %v, want context canceled", err)
		}
	case <-time.After(3 * time.Second):
		_ = serverConn.Close()
		<-result
		t.Fatal("attach ignored its context after connecting")
	}
}

func TestConnectOrStartTimesOutSilentLiveHost(t *testing.T) {
	address, accepted := silentHandshakePeer(t)
	dataDir := t.TempDir()
	const sessionID = "silent-connect"
	workdir := t.TempDir()
	cfg := Config{
		SessionID: sessionID,
		DataDir:   dataDir,
		Workdir:   workdir,
		Argv:      []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	if err := writeDescriptor(dataDir, Descriptor{
		Version: ProtocolVersion, SessionID: sessionID, OwnershipFingerprint: cfg.OwnershipFingerprint,
		Address: address, Token: "token", PID: os.Getpid(),
	}); err != nil {
		t.Fatal(err)
	}

	result := make(chan error, 1)
	go func() {
		_, err := ConnectOrStart(context.Background(), cfg)
		result <- err
	}()

	serverConn := awaitSilentHandshake(t, accepted)
	defer func() { _ = serverConn.Close() }()
	select {
	case err := <-result:
		if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, ErrOwnershipInconclusive) {
			t.Fatalf("connect error = %v, want deadline exceeded ownership-inconclusive error", err)
		}
	case <-time.After(2 * time.Second):
		_ = serverConn.Close()
		<-result
		t.Fatal("connect to silent live host exceeded the handshake limit")
	}
}

func TestConnectOrStartRejectsChangedProviderOwner(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{SessionID: "launch-fingerprint", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}, Protocol: ProtocolACP, OwnershipFingerprint: "owner"}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	_ = awaitDescriptor(t, dataDir, cfg.SessionID)
	t.Cleanup(func() {
		_ = Shutdown(context.Background(), dataDir, cfg.SessionID)
		<-done
	})

	changed := cfg
	changed.OwnershipFingerprint = "different-owner"
	if _, err := ConnectOrStart(context.Background(), changed); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("changed launch error = %v, want ErrIncompatible", err)
	}
}

func TestConnectOrStartReplacesDeadHostOfChangedProviderOwner(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{SessionID: "dead-owner", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}, OwnershipFingerprint: "owner"}
	if _, err := ConnectOrStart(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	d, err := readDescriptor(dataDir, cfg.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	host, err := os.FindProcess(d.PID)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.Kill(); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); processalive.Alive(d.PID) && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}

	cfg.OwnershipFingerprint = "different-owner"
	if _, err := ConnectOrStart(context.Background(), cfg); err != nil {
		t.Fatalf("dead host blocked its replacement: %v", err)
	}
	t.Cleanup(func() { _ = Shutdown(context.Background(), dataDir, cfg.SessionID) })
}

func TestConnectOrStartPreparesOnlyWhenLaunchingProvider(t *testing.T) {
	t.Run("live host", func(t *testing.T) {
		dataDir := t.TempDir()
		cfg := Config{
			SessionID: "prepare-live", DataDir: dataDir, Workdir: t.TempDir(),
			Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
			Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
		}
		done := make(chan error, 1)
		go func() { done <- Run(context.Background(), cfg) }()
		_ = awaitDescriptor(t, dataDir, cfg.SessionID)
		t.Cleanup(func() {
			_ = Shutdown(context.Background(), dataDir, cfg.SessionID)
			<-done
		})
		cfg.ReconnectOnly = true
		prepareCalls := 0
		cfg.Prepare = func(context.Context) (PreparedProvider, error) {
			prepareCalls++
			return PreparedProvider{}, errors.New("must not prepare a live host")
		}
		transport, err := ConnectOrStart(context.Background(), cfg)
		if err != nil {
			t.Fatalf("ConnectOrStart: %v", err)
		}
		_ = transport.Stdin.Close()
		if prepareCalls != 0 {
			t.Fatalf("live host preparation calls = %d", prepareCalls)
		}
	})

	t.Run("new host", func(t *testing.T) {
		dataDir := t.TempDir()
		cfg := Config{
			SessionID: "prepare-new", DataDir: dataDir, Workdir: t.TempDir(),
			Env: os.Environ(), Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
		}
		prepareCalls := 0
		cfg.Prepare = func(context.Context) (PreparedProvider, error) {
			prepareCalls++
			return PreparedProvider{
				Env: append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"), Argv: cfg.Argv,
			}, nil
		}
		transport, err := ConnectOrStart(context.Background(), cfg)
		if err != nil {
			t.Fatalf("ConnectOrStart: %v", err)
		}
		_ = transport.Stdin.Close()
		t.Cleanup(func() { _ = Shutdown(context.Background(), dataDir, cfg.SessionID) })
		if prepareCalls != 1 {
			t.Fatalf("new host preparation calls = %d, want 1", prepareCalls)
		}
	})
}

func TestValidateDescriptorAllowsLegacyRawHostOnly(t *testing.T) {
	cfg := Config{Workdir: t.TempDir(), Argv: []string{"provider"}}
	if err := validateDescriptor(cfg, Descriptor{Protocol: ProtocolRaw}); err != nil {
		t.Fatalf("legacy raw descriptor: %v", err)
	}
	cfg.Protocol = ProtocolACP
	if err := validateDescriptor(cfg, Descriptor{Protocol: ProtocolACP, OwnershipFingerprint: "owner"}); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("legacy ACP descriptor error = %v, want ErrIncompatible", err)
	}
}

func TestShutdownHonorsContextAfterDial(t *testing.T) {
	address, accepted := silentHandshakePeer(t)
	dataDir := t.TempDir()
	const sessionID = "silent-shutdown"
	if err := writeDescriptor(dataDir, Descriptor{
		Version:   ProtocolVersion,
		SessionID: sessionID,
		Address:   address,
		Token:     "token",
		PID:       os.Getpid(),
	}); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() { result <- Shutdown(ctx, dataDir, sessionID) }()

	serverConn := awaitSilentHandshake(t, accepted)
	defer func() { _ = serverConn.Close() }()
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("shutdown error = %v, want context canceled", err)
		}
	case <-time.After(3 * time.Second):
		_ = serverConn.Close()
		<-result
		t.Fatal("shutdown ignored its context after connecting")
	}
}

func TestShutdownPreservesUnknownOwnerButAcceptsConclusiveDeath(t *testing.T) {
	dataDir := t.TempDir()
	if err := Shutdown(context.Background(), dataDir, "missing"); err != nil {
		t.Fatalf("missing host: %v", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	_ = listener.Close()
	for _, tc := range []struct {
		name    string
		version int
		pid     int
		want    error
	}{
		{"dead", ProtocolVersion, 2147483647, nil},
		{"incompatible", ProtocolVersion + 1, os.Getpid(), ErrIncompatible},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := writeDescriptor(dataDir, Descriptor{
				Version: tc.version, SessionID: tc.name, Address: address, PID: tc.pid, Token: "test",
			}); err != nil {
				t.Fatal(err)
			}
			if err := Shutdown(context.Background(), dataDir, tc.name); !errors.Is(err, tc.want) {
				t.Fatalf("shutdown = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestShutdownTimesOutSilentLiveHost(t *testing.T) {
	address, accepted := silentHandshakePeer(t)
	dataDir := t.TempDir()
	const sessionID = "silent-shutdown-timeout"
	if err := writeDescriptor(dataDir, Descriptor{
		Version:   ProtocolVersion,
		SessionID: sessionID,
		Address:   address,
		Token:     "token",
		PID:       os.Getpid(),
	}); err != nil {
		t.Fatal(err)
	}

	result := make(chan error, 1)
	go func() { result <- Shutdown(context.Background(), dataDir, sessionID) }()

	serverConn := awaitSilentHandshake(t, accepted)
	defer func() { _ = serverConn.Close() }()
	select {
	case err := <-result:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("shutdown error = %v, want context deadline exceeded", err)
		}
	case <-time.After(2 * time.Second):
		_ = serverConn.Close()
		<-result
		t.Fatal("shutdown of silent live host exceeded the handshake limit")
	}
}

func TestAttachedTransportOutlivesHandshakeContext(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{SessionID: "context-detached", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)

	ctx, cancel := context.WithCancel(context.Background())
	transport, err := attach(ctx, d, true)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	if pid := requestProviderPID(t, transport, 1, "still-connected"); pid <= 0 {
		t.Fatalf("provider pid after handshake cancellation = %d", pid)
	}

	_ = transport.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

type silentHandshake struct {
	conn net.Conn
	err  error
}

func silentHandshakePeer(t *testing.T) (string, <-chan silentHandshake) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	accepted := make(chan silentHandshake, 1)
	go func() {
		conn, acceptErr := listener.Accept()
		if acceptErr == nil {
			_, acceptErr = bufio.NewReader(conn).ReadBytes('\n')
		}
		accepted <- silentHandshake{conn: conn, err: acceptErr}
	}()
	return listener.Addr().String(), accepted
}

func awaitSilentHandshake(t *testing.T, accepted <-chan silentHandshake) net.Conn {
	t.Helper()
	select {
	case result := <-accepted:
		if result.err != nil {
			t.Fatalf("accept silent handshake: %v", result.err)
		}
		return result.conn
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for silent handshake")
		return nil
	}
}

func TestReconcileKeepsDurableSessionAndStopsOrphan(t *testing.T) {
	dataDir := t.TempDir()
	workdir := t.TempDir()
	start := func(sessionID string) <-chan error {
		done := make(chan error, 1)
		cfg := Config{SessionID: sessionID, DataDir: dataDir, Workdir: workdir,
			Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
			Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
		go func() { done <- Run(context.Background(), cfg) }()
		_ = awaitDescriptor(t, dataDir, sessionID)
		return done
	}
	keepDone := start("keep")
	orphanDone := start("orphan")

	if err := Reconcile(context.Background(), dataDir, map[string]struct{}{"keep": {}}); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	select {
	case err := <-orphanDone:
		if err != nil {
			t.Fatalf("orphan host exit: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("orphan host survived reconciliation")
	}

	d := awaitDescriptor(t, dataDir, "keep")
	transport, err := attach(context.Background(), d, true)
	if err != nil {
		t.Fatalf("kept host is not attachable: %v", err)
	}
	_ = transport.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, "keep"); err != nil {
		t.Fatalf("shutdown kept host: %v", err)
	}
	<-keepDone
}

func TestDetachedHostStopsWhenItLosesItsDescriptor(t *testing.T) {
	interval := detachedCheckInterval
	detachedCheckInterval = 50 * time.Millisecond
	t.Cleanup(func() { detachedCheckInterval = interval })
	for name, lose := range map[string]func(t *testing.T, cfg Config){
		"descriptor deleted": func(t *testing.T, cfg Config) {
			path, _ := descriptorPath(cfg.DataDir, cfg.SessionID)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		},
		"data dir deleted": func(t *testing.T, cfg Config) {
			if err := os.RemoveAll(cfg.DataDir); err != nil {
				t.Fatal(err)
			}
		},
		"descriptor replaced": func(t *testing.T, cfg Config) {
			lock, _ := lockPath(cfg.DataDir, cfg.SessionID)
			if err := os.WriteFile(lock, []byte("2147483647\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := writeDescriptor(cfg.DataDir, Descriptor{SessionID: cfg.SessionID, Address: "127.0.0.1:1", Token: "new-owner"}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if d, err := readDescriptor(cfg.DataDir, cfg.SessionID); err != nil || d.Token != "new-owner" {
					t.Errorf("new owner's descriptor = %+v, %v", d, err)
				}
				if _, err := os.Stat(lock); err != nil {
					t.Errorf("new owner's lock: %v", err)
				}
			})
		},
	} {
		t.Run(name, func(t *testing.T) {
			if name == "data dir deleted" && runtime.GOOS == "windows" {
				t.Skip("the host's open log blocks deleting its directory")
			}
			cfg := Config{
				SessionID: "lost", DataDir: filepath.Join(t.TempDir(), "data"), Workdir: t.TempDir(),
				Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
				Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
			}
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = Run(ctx, cfg)
			}()
			t.Cleanup(func() {
				cancel()
				<-done
			})
			transport := awaitAttach(t, awaitDescriptor(t, cfg.DataDir, cfg.SessionID))
			pid := requestProviderPID(t, transport, 1, "pid")
			_ = transport.Stdin.Close()
			lose(t, cfg)
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("host kept running")
			}
			if processalive.Alive(pid) {
				t.Fatalf("provider %d outlived its host", pid)
			}
		})
	}
}

func TestDetachedLimitCountsOnlyDetachedTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dataDir := t.TempDir()
		if err := writeDescriptor(dataDir, Descriptor{SessionID: "s", Address: "a", Token: "token"}); err != nil {
			t.Fatal(err)
		}
		h := &host{token: "token", shutdown: make(chan struct{})}
		go h.watchDetached(t.Context(), dataDir, "s", time.Minute)
		setClient := func(conn net.Conn) {
			h.mu.Lock()
			h.client = conn
			h.mu.Unlock()
		}
		wait := func(d time.Duration, wantStopped bool) {
			t.Helper()
			time.Sleep(d)
			synctest.Wait()
			select {
			case <-h.shutdown:
				if !wantStopped {
					t.Fatal("host stopped early")
				}
			default:
				if wantStopped {
					t.Fatal("host kept running")
				}
			}
		}
		wait(detachedLimit-time.Minute, false)
		conn, _ := net.Pipe()
		setClient(conn)
		path, _ := descriptorPath(dataDir, "s")
		missing := path + ".gone"
		if err := os.Rename(path, missing); err != nil {
			t.Fatal(err)
		}
		wait(2*detachedLimit, false)
		if err := os.Rename(missing, path); err != nil {
			t.Fatal(err)
		}
		setClient(nil)
		wait(detachedLimit-time.Minute, false)
		wait(2*time.Minute, true)
	})
}

func TestHostLaunchLockFencesConcurrentProvider(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{SessionID: "fenced", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	firstDone := make(chan error, 1)
	go func() { firstDone <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	if err := Run(context.Background(), cfg); !errors.Is(err, ErrHostExists) {
		t.Fatalf("second Run error = %v, want ErrHostExists", err)
	}
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	if err := <-firstDone; err != nil {
		t.Fatal(err)
	}
	if processalive := d.PID; processalive <= 0 {
		t.Fatalf("host descriptor pid = %d", processalive)
	}
}

func TestAcquireHostLockReclaimsDeadOwner(t *testing.T) {
	dataDir := t.TempDir()
	sessionID := "stale-lock"
	dir, err := hostDir(dataDir, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path, err := lockPath(dataDir, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("2147483647\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	release, err := acquireHostLock(dataDir, sessionID)
	if err != nil {
		t.Fatalf("acquire stale host lock: %v", err)
	}
	release()
}

func TestConnectOrStartWaitsForOldControllerToDetach(t *testing.T) {
	dataDir := t.TempDir()
	cfg := Config{SessionID: "overlap", DataDir: dataDir, Workdir: t.TempDir(),
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	d := awaitDescriptor(t, dataDir, cfg.SessionID)
	old, err := attach(context.Background(), d, false)
	if err != nil {
		t.Fatal(err)
	}
	connected := make(chan *Transport, 1)
	connectErr := make(chan error, 1)
	go func() {
		transport, err := ConnectOrStart(context.Background(), cfg)
		if err != nil {
			connectErr <- err
			return
		}
		connected <- transport
	}()
	select {
	case <-connected:
		t.Fatal("replacement attached while old controller still owned the host")
	case err := <-connectErr:
		t.Fatalf("replacement failed during expected overlap: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	_ = old.Stdin.Close()
	var replacement *Transport
	select {
	case replacement = <-connected:
	case err := <-connectErr:
		t.Fatalf("replacement attach: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("replacement did not attach after old controller detached")
	}
	_ = replacement.Stdin.Close()
	if err := Shutdown(context.Background(), dataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	<-done
}

func awaitDescriptor(t *testing.T, dataDir, sessionID string) Descriptor {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		d, err := readDescriptor(dataDir, sessionID)
		if err == nil {
			return d
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("chat host descriptor not published")
	return Descriptor{}
}

func awaitAttach(t *testing.T, d Descriptor) *Transport {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		transport, err := attach(context.Background(), d, true)
		if err == nil {
			return transport
		}
		if !errors.Is(err, ErrAttached) {
			t.Fatalf("attach: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("host never released detached controller")
	return nil
}

func requestProviderPID(t *testing.T, transport *Transport, id int64, method string) int {
	t.Helper()
	if _, err := fmt.Fprintf(transport.Stdin, `{"id":%d,"method":%q}`+"\n", id, method); err != nil {
		t.Fatalf("provider request: %v", err)
	}
	line, err := bufio.NewReader(transport.Stdout).ReadBytes('\n')
	if err != nil {
		t.Fatalf("provider response: %v", err)
	}
	var response struct {
		ID     int64 `json:"id"`
		Result struct {
			PID int `json:"pid"`
		} `json:"result"`
	}
	if err := json.Unmarshal(line, &response); err != nil {
		t.Fatalf("decode provider response %q: %v", line, err)
	}
	if response.ID != id || response.Result.PID <= 0 {
		t.Fatalf("provider response = id:%d pid:%s", response.ID, strconv.Itoa(response.Result.PID))
	}
	return response.Result.PID
}

func TestReconnectOnlyNeverPreparesOrStartsMissingHost(t *testing.T) {
	cfg := Config{SessionID: "missing", DataDir: t.TempDir(), Workdir: t.TempDir(), ReconnectOnly: true}
	cfg.Prepare = func(context.Context) (PreparedProvider, error) {
		t.Fatal("health check prepared a provider launch")
		return PreparedProvider{}, nil
	}
	if _, err := ConnectOrStart(context.Background(), cfg); !errors.Is(err, ErrNotRunning) {
		t.Fatalf("error = %v, want stopped host", err)
	}
	if _, err := readDescriptor(cfg.DataDir, cfg.SessionID); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("health check wrote a descriptor: %v", err)
	}
}

func TestConnectOrStartReportsMissingWorkdir(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "gone")
	cfg := Config{
		SessionID: "missing-dir", DataDir: t.TempDir(), Workdir: missing, Argv: []string{"provider"},
		Prepare: func(context.Context) (PreparedProvider, error) {
			t.Fatal("Prepare ran for invalid workdir")
			return PreparedProvider{}, nil
		},
	}
	_, err := ConnectOrStart(context.Background(), cfg)
	if !errors.Is(err, os.ErrNotExist) || !strings.Contains(err.Error(), missing) || strings.Contains(err.Error(), "fork/exec") {
		t.Fatalf("missing workdir error = %v, want os.ErrNotExist naming %q without fork/exec", err, missing)
	}
	file := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg.Workdir = file
	_, err = ConnectOrStart(context.Background(), cfg)
	if err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("file workdir error = %v, want not a directory", err)
	}
}

func TestFailureOriginStack(t *testing.T) {
	_, err := hostDir("", "../invalid")
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/persistenthost")
	errorstest.RequireStackless(t, ErrCommandUsage)
	errorstest.RequireStackless(t, errACPJournalFull)
	errorstest.RequireStackless(t, ErrAttached)
	errorstest.RequireStackless(t, ErrUnauthorized)
	errorstest.RequireStackless(t, ErrIncompatible)
	errorstest.RequireStackless(t, ErrHostExists)
	errorstest.RequireStackless(t, ErrOwnershipInconclusive)
	errorstest.RequireStackless(t, ErrNotRunning)
}

func attach(ctx context.Context, d Descriptor, reconnected bool) (*Transport, error) {
	return attachSession(ctx, d, reconnected, nil)
}

func newShutdownTestPool(ctx context.Context, t *testing.T, protocol Protocol, stdin io.WriteCloser) *providerPool {
	t.Helper()
	listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	owner := &host{ctx: ctx, listener: listener, stdin: stdin, shutdown: make(chan struct{})}
	owner.pool = newProviderPool(owner, t.TempDir(), Descriptor{SessionID: "pool", Address: listener.Addr().String(), PID: os.Getpid(), Protocol: protocol})
	t.Cleanup(owner.pool.close)
	go func() { _ = owner.accept() }()
	for _, id := range []string{"other", "blocked"} {
		if _, err := owner.pool.session(hello{Action: "attach", NewSession: &poolRequest{ID: id, Fingerprint: id}}); err != nil {
			t.Fatal(err)
		}
	}
	return owner.pool
}

func TestClaudeShutdownRetainsOwnershipUntilCloseConfirmed(t *testing.T) {
	writer, reader := net.Pipe()
	defer func() { _ = writer.Close(); _ = reader.Close() }()
	pool := newShutdownTestPool(t.Context(), t, protocolClaudePool, writer)
	d := awaitDescriptor(t, pool.dir, "blocked")
	channel := pool.sessions[d.Token].channel

	pool.writeMu.Lock()
	ctx, cancel := context.WithTimeout(t.Context(), 3500*time.Millisecond)
	err := Shutdown(ctx, pool.dir, "blocked")
	cancel()
	pool.writeMu.Unlock()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shutdown with a blocked writer returned %v", err)
	}
	_ = reader.SetReadDeadline(time.Now().Add(2 * time.Second))
	var msg claudeMessage
	if err := json.NewDecoder(reader).Decode(&msg); err != nil || msg.Channel != channel || len(msg.Frame) != 0 {
		t.Fatalf("expected close for channel %d, got %v, %v", channel, msg, err)
	}
	if current, err := readDescriptor(pool.dir, "blocked"); err != nil || current.Token != d.Token {
		t.Fatal("ownership changed before close confirmation")
	}
	if release, err := acquireHostLock(pool.dir, "blocked"); !errors.Is(err, ErrHostExists) {
		if err == nil {
			release()
		}
		t.Fatalf("expected lock to remain held, got %v", err)
	}
	ctx, cancel = context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if err := Shutdown(ctx, pool.dir, "blocked"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shutdown before confirmation returned %v", err)
	}
	pool.dispatch([]byte(fmt.Sprintf(`{"channel":%d,"closed":true}`, channel)))
	if err := waitForHostRelease(t.Context(), pool.dir, "blocked", d.Token); err != nil {
		t.Fatal(err)
	}
	if _, err := readDescriptor(pool.dir, "other"); err != nil {
		t.Fatal(err)
	}
}

func TestPooledShutdownInterruptsBlockedController(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	pool := newShutdownTestPool(t.Context(), t, protocolCodexPool, nil)
	owner, dir := pool.owner, pool.dir
	server, client := net.Pipe()
	defer func() { _ = client.Close() }()
	go owner.handle(server)
	d := awaitDescriptor(t, dir, "blocked")
	if err := json.NewEncoder(client).Encode(hello{Version: ProtocolVersion, Action: "attach", Token: d.Token}); err != nil {
		t.Fatal(err)
	}
	var reply helloResponse
	if err := json.NewDecoder(client).Decode(&reply); err != nil || !reply.OK {
		t.Fatalf("attach: %v, %v", reply, err)
	}
	owner.pool.dispatch([]byte(`{"method":"account/rateLimits/updated","params":{}}`))
	_ = client.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := client.Read(make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	if err := Shutdown(ctx, dir, "blocked"); err != nil {
		t.Fatal(err)
	}
	if _, err := readDescriptor(dir, "other"); err != nil {
		t.Fatal(err)
	}
}

func TestSharedCodexIsolatesApprovalReplayAndThreadShutdown(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cfg := Config{ShareCodex: true, DataDir: t.TempDir(), Workdir: t.TempDir(), Env: append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"), Argv: []string{os.Args[0], "-test.run=TestProviderHelper"}}
	open := func(id string) *Transport {
		cfg.SessionID = id
		tr, err := ConnectOrStart(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tr.Stdin.Close(); _ = Shutdown(context.Background(), cfg.DataDir, id) })
		if !tr.SharedCodex {
			t.Fatal("dedicated server")
		}
		_ = tr.Stdin.(net.Conn).SetReadDeadline(time.Now().Add(5 * time.Second))
		return tr
	}
	a, b := open("chat-a"), open("chat-b")
	read := func(tr *Transport, contains string) {
		t.Helper()
		got := readFrame(t, tr.Stdout.(*bufio.Reader))
		if !bytes.Contains(got, []byte(contains)) {
			t.Fatalf("got %s, want %s", got, contains)
		}
	}
	sendFrame(t, a, `{"id":1,"method":"thread/resume","params":{"threadId":"a"}}`)
	sendFrame(t, b, `{"id":1,"method":"thread/resume","params":{"threadId":"b"}}`)
	read(a, `"id":1`)
	read(b, `"id":1`)
	if requestProviderPID(t, a, 2, "pid") != requestProviderPID(t, b, 2, "pid") {
		t.Fatal("compatible chats started two providers")
	}
	sendFrame(t, a, `{"method":"account-change"}`)
	read(a, "account/updated")
	read(b, "account/updated")
	sendFrame(t, a, `{"id":3,"method":"approval-a"}`)
	read(a, "requestApproval")
	_ = a.Stdin.Close()
	sendFrame(t, b, `{"id":3,"method":"thread/resume","params":{"threadId":"a"}}`)
	read(b, "already has an active writer")
	sendFrame(t, b, `{"id":700,"result":{"decision":"accept"}}`)
	if _, err := b.Stdout.(*bufio.Reader).ReadByte(); !errors.Is(err, io.EOF) {
		t.Fatalf("foreign response was not refused: %v", err)
	}
	b = open("chat-b")
	a = open("chat-a")
	if !a.Reconnected {
		t.Fatal("did not reattach")
	}
	read(a, "requestApproval")
	sendFrame(t, a, `{"id":700,"result":{"decision":"decline"}}`)
	read(a, "approval/received")
	if err := Shutdown(ctx, cfg.DataDir, "chat-a"); err != nil {
		t.Fatal(err)
	}
	pid := requestProviderPID(t, b, 4, "pid")
	cfg.Env = append(cfg.Env, "CODEX_HOME="+t.TempDir())
	other := open("chat-c")
	if pid == requestProviderPID(t, other, 1, "pid") {
		t.Fatal("different accounts shared a server")
	}
}

func TestClaudePoolHelper(t *testing.T) {
	if os.Getenv("AO_TEST_CLAUDE_POOL") != "1" {
		return
	}
	if os.Getenv("AO_SESSION_ID") != "" || os.Getenv("AO_BROWSER_CAPABILITY") != "" {
		t.Fatal("shared process inherited a session")
	}
	dec, enc := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	owners := map[int64]string{}
	for {
		var msg claudeMessage
		if dec.Decode(&msg) != nil {
			return
		}
		switch {
		case len(msg.Frame) == 0:
			msg.Closed = true
		case msg.Env != nil:
			id := msg.Env["AO_SESSION_ID"]
			if msg.Env["AO_BROWSER_CAPABILITY"] != "test-"+id {
				t.Fatal("wrong browser capability")
			}
			owners[msg.Channel] = id
			msg.Frame = json.RawMessage(fmt.Sprintf(`{"id":7,"method":"session/request_permission","params":{"sessionId":%q}}`, id))
		default:
			msg.Frame = json.RawMessage(fmt.Sprintf(`{"method":"session/update","params":{"sessionId":%q,"answer":%s}}`, owners[msg.Channel], msg.Frame))
		}
		msg.Env = nil
		if err := enc.Encode(msg); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSharedClaudeIsolatesApprovalsAndReconnect(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	dir, work, account := t.TempDir(), t.TempDir(), t.TempDir()
	open := func(id string) *Transport {
		t.Helper()
		tr, err := ConnectOrStart(ctx, Config{
			DataDir: dir, Workdir: work, SessionID: id,
			Protocol: ProtocolACP, OwnershipFingerprint: "workspace-" + id,
			Prepare: func(context.Context) (PreparedProvider, error) {
				return PreparedProvider{
					ShareClaude: true, Argv: []string{os.Args[0], "-test.run=TestClaudePoolHelper"},
					Env: append(os.Environ(), "AO_TEST_CLAUDE_POOL=1", "AO_SESSION_ID="+id,
						"AO_BROWSER_CAPABILITY=test-"+id, "CLAUDE_CONFIG_DIR="+account),
				}, nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tr.Stdin.Close(); _ = Shutdown(context.Background(), dir, id) })
		if !tr.SharedClaude || tr.ACPState == nil {
			t.Fatal("missing shared ACP relay")
		}
		_ = tr.Stdin.(net.Conn).SetReadDeadline(time.Now().Add(5 * time.Second))
		return tr
	}
	read := func(tr *Transport, id string) []byte {
		t.Helper()
		frame := readFrame(t, tr.Stdout.(*bufio.Reader))
		if !bytes.Contains(frame, []byte(`"sessionId":"`+id+`"`)) {
			t.Fatalf("wrong owner for %s: %s", id, frame)
		}
		return frame
	}
	a, b := open("a"), open("b")
	if awaitDescriptor(t, dir, "a").PID != awaitDescriptor(t, dir, "b").PID {
		t.Fatal("compatible chats used separate hosts")
	}
	for _, tr := range []*Transport{a, b} {
		sendFrame(t, tr, `{"id":1,"method":"session/prompt","params":{"prompt":[]}}`)
	}
	first := frameMetaString(t, read(a, "a"), ACPRequestIDMetaKey)
	other := frameMetaString(t, read(b, "b"), ACPRequestIDMetaKey)
	if first == "" || other == "" || first == other {
		t.Fatal("missing or duplicate approval identity")
	}
	_ = a.Stdin.Close()
	sendFrame(t, b, `{"id":7,"result":{"decision":"deny"}}`)
	if !bytes.Contains(read(b, "b"), []byte("deny")) {
		t.Fatal("lost denial")
	}
	a = open("a")
	if !a.Reconnected || frameMetaString(t, read(a, "a"), ACPRequestIDMetaKey) != first {
		t.Fatal("lost pending approval")
	}
	if err := Shutdown(ctx, dir, "b"); err != nil {
		t.Fatal(err)
	}
	sendFrame(t, a, `{"id":7,"result":{"decision":"allow"}}`)
	if !bytes.Contains(read(a, "a"), []byte("allow")) {
		t.Fatal("lost approval")
	}
	account = t.TempDir()
	open("c")
	if awaitDescriptor(t, dir, "c").PID == awaitDescriptor(t, dir, "a").PID {
		t.Fatal("different accounts shared a host")
	}
}

func TestHungChatHostHelper(t *testing.T) {
	if os.Getenv("AO_HUNG_CHAT_HOST") != "1" {
		return
	}
	dataDir := os.Getenv("AO_HUNG_CHAT_HOST_DATA_DIR")
	sessionID := os.Getenv("AO_HUNG_CHAT_HOST_SESSION")
	release, err := acquireHostLock(dataDir, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	exitFile := os.Getenv("AO_HUNG_CHAT_HOST_EXIT_FILE")
	if exitFile != "" {
		_ = listener.Close()
	}
	if err := writeDescriptor(dataDir, Descriptor{
		Version: ProtocolVersion, SessionID: sessionID, Address: address,
		Protocol: Protocol(os.Getenv("AO_HUNG_CHAT_HOST_PROTOCOL")), OwnershipFingerprint: os.Getenv("AO_HUNG_CHAT_HOST_FINGERPRINT"),
		Token: "hung-token", PID: os.Getpid(), StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
	if exitFile != "" {
		for {
			if _, err := os.Stat(exitFile); err == nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	for {
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		go func() {
			defer func() { _ = conn.Close() }()
			_, _ = io.Copy(io.Discard, conn)
		}()
	}
}

// startHungHost runs a real process that holds the host launch lock, publishes
// a descriptor, and never answers a handshake: the state recovery must judge.
func startHungHost(t *testing.T, dataDir, sessionID string, extraEnv ...string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHungChatHostHelper$")
	cmd.Env = append(append(os.Environ(),
		"AO_HUNG_CHAT_HOST=1",
		"AO_HUNG_CHAT_HOST_DATA_DIR="+dataDir,
		"AO_HUNG_CHAT_HOST_SESSION="+sessionID,
	), extraEnv...)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})
	return cmd
}

func withSingleHostProbe(t *testing.T) {
	t.Helper()
	previousAttempts, previousGap := hostProbeAttempts, hostProbeGap
	hostProbeAttempts, hostProbeGap = 1, time.Millisecond
	t.Cleanup(func() { hostProbeAttempts, hostProbeGap = previousAttempts, previousGap })
}

func recoveryPool(t *testing.T) Config {
	t.Helper()
	pool, err := poolConfig(Config{
		SessionID: "caller", DataDir: t.TempDir(), Workdir: t.TempDir(),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return pool
}

func TestRecoverSharedHostStopsUnresponsiveHostWithNoSessionOwners(t *testing.T) {
	for name, setup := range map[string]func(t *testing.T, pool Config, d Descriptor){
		"no owners": func(*testing.T, Config, Descriptor) {},
		"own stale session": func(t *testing.T, pool Config, d Descriptor) {
			if err := writeDescriptor(filepath.Dir(pool.DataDir), Descriptor{
				Version: ProtocolVersion, SessionID: pool.newSession.ID, Address: d.Address,
				Token: "own-session", PID: d.PID, StartedAt: time.Now().UTC(),
			}); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			withSingleHostProbe(t)
			pool := recoveryPool(t)
			startHungHost(t, pool.DataDir, pool.SessionID)
			d := awaitDescriptor(t, pool.DataDir, pool.SessionID)
			setup(t, pool, d)

			progressed, err := recoverSharedHost(context.Background(), pool, d.Token)
			if err != nil || !progressed {
				t.Fatalf("recover = %t, %v; want a progressed recovery", progressed, err)
			}
			if processalive.Alive(d.PID) {
				t.Fatal("unresponsive host with no other session owners survived")
			}
			if _, err := readDescriptor(pool.DataDir, pool.SessionID); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("descriptor after recovery = %v, want removed", err)
			}
		})
	}
}

func TestRecoverSharedHostRefusesUnverifiedProcessIdentity(t *testing.T) {
	withSingleHostProbe(t)
	pool := recoveryPool(t)
	address, _ := silentHandshakePeer(t)
	d := Descriptor{
		Version: ProtocolVersion, SessionID: pool.SessionID, Address: address,
		Token: "recycled", PID: os.Getpid(), StartedAt: time.Now().Add(-time.Hour).UTC(),
	}
	if err := writeDescriptor(pool.DataDir, d); err != nil {
		t.Fatal(err)
	}
	progressed, err := recoverSharedHost(context.Background(), pool, d.Token)
	if progressed || !errors.Is(err, ErrOwnershipInconclusive) {
		t.Fatalf("recover = %t, %v; want an inconclusive refusal", progressed, err)
	}
}

func TestRecoverSharedHostPreservesHostOwnedByActiveSession(t *testing.T) {
	withSingleHostProbe(t)
	for name, own := range map[string]func(t *testing.T, dataDir string, d Descriptor){
		"attached descriptor": func(t *testing.T, dataDir string, d Descriptor) {
			if err := writeDescriptor(dataDir, Descriptor{
				Version: ProtocolVersion, SessionID: "active", Address: d.Address,
				Token: "session-token", PID: d.PID, StartedAt: time.Now().UTC(),
			}); err != nil {
				t.Fatal(err)
			}
		},
		"starting lock only": func(t *testing.T, dataDir string, d Descriptor) {
			dir, err := hostDir(dataDir, "starting")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			path, _ := lockPath(dataDir, "starting")
			if err := os.WriteFile(path, []byte(strconv.Itoa(d.PID)), 0o600); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			pool := recoveryPool(t)
			startHungHost(t, pool.DataDir, pool.SessionID)
			d := awaitDescriptor(t, pool.DataDir, pool.SessionID)
			own(t, filepath.Dir(pool.DataDir), d)

			progressed, err := recoverSharedHost(context.Background(), pool, d.Token)
			if progressed || !errors.Is(err, ErrHostInUse) {
				t.Fatalf("recover = %t, %v; want ErrHostInUse without progress", progressed, err)
			}
			if !processalive.Alive(d.PID) {
				t.Fatal("host serving an active session was terminated")
			}
		})
	}
}

func TestReconcileRecoversSharedHostWithoutDurableOwner(t *testing.T) {
	withSingleHostProbe(t)
	pool := recoveryPool(t)
	startHungHost(t, pool.DataDir, pool.SessionID)
	d := awaitDescriptor(t, pool.DataDir, pool.SessionID)

	if err := Reconcile(context.Background(), filepath.Dir(pool.DataDir), map[string]struct{}{}); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if processalive.Alive(d.PID) {
		t.Fatal("unresponsive shared host without a durable owner survived")
	}
}

func TestReconcilePreservesSharedHostWithDurableOwner(t *testing.T) {
	withSingleHostProbe(t)
	pool := recoveryPool(t)
	startHungHost(t, pool.DataDir, pool.SessionID)
	d := awaitDescriptor(t, pool.DataDir, pool.SessionID)
	dataDir := filepath.Dir(pool.DataDir)
	if err := writeDescriptor(dataDir, Descriptor{
		Version: ProtocolVersion, SessionID: "live", Address: d.Address,
		Token: "live-token", PID: d.PID, StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}

	if err := Reconcile(context.Background(), dataDir, map[string]struct{}{"live": {}}); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if !processalive.Alive(d.PID) {
		t.Fatal("shared host serving a durable session was terminated")
	}
}

func TestRecoverSharedHostKeepsReplacementDescriptor(t *testing.T) {
	withSingleHostProbe(t)
	pool := recoveryPool(t)
	address, accepted := silentHandshakePeer(t)
	d := Descriptor{
		Version: ProtocolVersion, SessionID: pool.SessionID, Address: address,
		Token: "original", PID: os.Getpid(), StartedAt: time.Now().UTC(),
	}
	if err := writeDescriptor(pool.DataDir, d); err != nil {
		t.Fatal(err)
	}
	type result struct {
		progressed bool
		err        error
	}
	done := make(chan result, 1)
	go func() {
		progressed, err := recoverSharedHost(context.Background(), pool, d.Token)
		done <- result{progressed: progressed, err: err}
	}()
	serverConn := awaitSilentHandshake(t, accepted)
	replacement := d
	replacement.Token = "replacement"
	if err := writeDescriptor(pool.DataDir, replacement); err != nil {
		t.Fatal(err)
	}
	_ = serverConn.Close()
	got := <-done
	if got.err != nil || !got.progressed {
		t.Fatalf("recover = %t, %v; want retry against the replacement", got.progressed, got.err)
	}
	current, err := readDescriptor(pool.DataDir, pool.SessionID)
	if err != nil || current.Token != replacement.Token {
		t.Fatalf("descriptor = %+v, %v; want the replacement kept", current, err)
	}
}

func TestRecoveryLockIsExclusiveAndReleased(t *testing.T) {
	dataDir := t.TempDir()
	release, err := acquireRecoveryLock(dataDir, "pool")
	if err != nil {
		t.Fatal(err)
	}
	second, err := acquireRecoveryLock(dataDir, "pool")
	if err == nil {
		second()
		t.Fatal("second recovery lock acquisition succeeded")
	}
	if !errors.Is(err, ErrHostExists) {
		t.Fatalf("second acquisition = %v, want ErrHostExists", err)
	}
	release()
	again, err := acquireRecoveryLock(dataDir, "pool")
	if err != nil {
		t.Fatalf("lock was not released: %v", err)
	}
	again()
}

func TestProcessIdentityMatchesDescriptorStart(t *testing.T) {
	now := time.Now().UTC()
	if !processIdentityMatches(Descriptor{PID: os.Getpid(), StartedAt: now}) {
		t.Fatal("live process with a current descriptor did not match")
	}
	if processIdentityMatches(Descriptor{PID: os.Getpid(), StartedAt: now.Add(-time.Hour)}) {
		t.Fatal("descriptor older than the process matched a recycled pid")
	}
	if processIdentityMatches(Descriptor{PID: os.Getpid()}) {
		t.Fatal("descriptor without a start time matched")
	}
	if processIdentityMatches(Descriptor{PID: 2147483647, StartedAt: now}) {
		t.Fatal("absent process matched")
	}
}

func recoverableSharedLaunch(t *testing.T) (Config, Config) {
	t.Helper()
	dataDir, workdir := t.TempDir(), t.TempDir()
	cfg := Config{
		ShareCodex: true, SessionID: "chat-recover", DataDir: dataDir, Workdir: workdir,
		Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
		Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
	}
	pool, err := poolConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return cfg, pool
}

func startHungPool(t *testing.T, pool Config, extraEnv ...string) Descriptor {
	t.Helper()
	startHungHost(t, pool.DataDir, pool.SessionID, append(extraEnv,
		"AO_HUNG_CHAT_HOST_PROTOCOL="+string(pool.Protocol),
		"AO_HUNG_CHAT_HOST_FINGERPRINT="+pool.OwnershipFingerprint)...)
	return awaitDescriptor(t, pool.DataDir, pool.SessionID)
}

func writePoolOwner(t *testing.T, cfg Config, pool Descriptor, sessionID string) {
	t.Helper()
	if err := writeDescriptor(cfg.DataDir, Descriptor{
		Version: ProtocolVersion, SessionID: sessionID, Address: pool.Address,
		Token: sessionID + "-token", PID: pool.PID, StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
}

func verifyPoolReplacement(t *testing.T, cfg Config, transport *Transport, old Descriptor) {
	t.Helper()
	if !transport.SharedCodex {
		t.Fatal("replacement is not a shared Codex host")
	}
	_ = transport.Stdin.Close()
	if err := Shutdown(t.Context(), cfg.DataDir, cfg.SessionID); err != nil {
		t.Fatal(err)
	}
	if processalive.Alive(old.PID) {
		t.Fatal("hung host survived a successful replacement")
	}
}

func TestConnectOrStartRecoversHungSharedHost(t *testing.T) {
	withSingleHostProbe(t)
	for _, owner := range []string{"no owners", "same session", "stopped session", "live session", "owner lookup failed"} {
		t.Run(owner, func(t *testing.T) {
			cfg, pool := recoverableSharedLaunch(t)
			hung := startHungPool(t, pool)
			switch owner {
			case "same session":
				writePoolOwner(t, cfg, hung, cfg.SessionID)
			case "stopped session", "live session", "owner lookup failed":
				writePoolOwner(t, cfg, hung, "other-session")
				cfg.LiveSessions = func(context.Context) (map[string]struct{}, error) {
					switch owner {
					case "live session":
						return map[string]struct{}{"other-session": {}}, nil
					case "owner lookup failed":
						return nil, errors.New("owner lookup failed")
					default:
						return map[string]struct{}{}, nil
					}
				}
			}
			// The live-owner case must reach the recovery decision before its deadline.
			timeout := 12 * time.Second
			if owner == "live session" {
				timeout = 4 * time.Second
			}
			ctx, cancel := context.WithTimeout(t.Context(), timeout)
			defer cancel()
			transport, err := ConnectOrStart(ctx, cfg)
			switch owner {
			case "live session", "owner lookup failed":
				expected := ErrHostInUse
				if owner == "owner lookup failed" {
					expected = ErrOwnershipInconclusive
				}
				if !errors.Is(err, expected) || !processalive.Alive(hung.PID) {
					t.Fatalf("ConnectOrStart = %v, want %v with host preserved", err, expected)
				}
			default:
				if err != nil {
					t.Fatalf("ConnectOrStart after a hung shared host: %v", err)
				}
				verifyPoolReplacement(t, cfg, transport, hung)
			}
		})
	}
}

func TestConnectOrStartWaitsForExitingSharedHost(t *testing.T) {
	withSingleHostProbe(t)
	for _, locked := range []bool{false, true} {
		name := "live owner"
		if locked {
			name = "recovery lock held"
		}
		t.Run(name, func(t *testing.T) {
			cfg, pool := recoverableSharedLaunch(t)
			exitFile := filepath.Join(t.TempDir(), "exit")
			exiting := startHungPool(t, pool, "AO_HUNG_CHAT_HOST_EXIT_FILE="+exitFile)
			var release func()
			defer func() {
				if release != nil {
					release()
				}
			}()
			if locked {
				var err error
				release, err = acquireRecoveryLock(pool.DataDir, pool.SessionID)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				writePoolOwner(t, cfg, exiting, "closing-session")
			}
			type result struct {
				tr  *Transport
				err error
			}
			done := make(chan result, 1)
			go func() {
				tr, err := ConnectOrStart(t.Context(), cfg)
				done <- result{tr, err}
			}()
			select {
			case got := <-done:
				t.Fatalf("startup returned before the previous pool exited: %v", got.err)
			case <-time.After(450 * time.Millisecond):
			}
			if err := os.WriteFile(exitFile, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if locked {
				if !waitHostExit(t.Context(), exiting.PID) {
					t.Fatal("previous pool did not exit")
				}
				release()
				release = nil
			}
			got := <-done
			if got.err != nil {
				t.Fatalf("ConnectOrStart after the previous pool exited: %v", got.err)
			}
			verifyPoolReplacement(t, cfg, got.tr, exiting)
		})
	}
}
