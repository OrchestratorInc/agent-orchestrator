package cli

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// `ao mcp` is what an outside agent's MCP client starts, and the fallback for
// an install without the ao-mcp executable.
func TestMCPCommandServesTheTools(t *testing.T) {
	if help, _, err := executeCLI(t, Deps{}, "--help"); err != nil || !strings.Contains(help, "\n  mcp ") {
		t.Fatalf("ao --help does not list mcp: err=%v", err)
	}
	send := startMCPTestClient(t)
	stdout := send(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	if !strings.Contains(stdout, `"session_list"`) {
		t.Fatalf("ao mcp: %s", stdout)
	}
}

func TestMCPBrowserRunOnlyDoesNotExposeSessionTools(t *testing.T) {
	setBrowserIdentity(t)
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_BROWSER_SCRIPTS", "1")
	t.Setenv("AO_COMPUTER_USE", "1")
	for _, enabled := range []bool{true, false} {
		if !enabled {
			t.Setenv("AO_BROWSER_SCRIPTS", "0")
		}
		send := startMCPTestClient(t, "--browser-run-only")
		var reply struct {
			Result struct{ Tools []struct{ Name string } }
		}
		if err := json.Unmarshal([]byte(send(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)), &reply); err != nil {
			t.Fatal(err)
		}
		tools := reply.Result.Tools
		if enabled && (len(tools) != 1 || tools[0].Name != "browser_run") || !enabled && len(tools) != 0 {
			t.Fatalf("enabled=%t tools=%v", enabled, tools)
		}
	}
}

func startMCPTestClient(t *testing.T, flags ...string) func(string) string {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var errOut bytes.Buffer
	done := make(chan error, 1)
	go func() {
		defer inR.Close()
		done <- executeWithDeps(Deps{In: inR, Out: outW, Err: &errOut, Sleep: func(time.Duration) {}}, append([]string{"mcp"}, flags...))
		_ = outW.Close()
	}()
	replies := bufio.NewScanner(outR)
	replies.Buffer(make([]byte, 0, 1<<20), 16<<20)
	send := func(line string) string {
		t.Helper()
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatalf("write: %v", err)
		}
		for replies.Scan() {
			var reply struct {
				ID json.RawMessage `json:"id"`
			}
			if err := json.Unmarshal(replies.Bytes(), &reply); err != nil {
				t.Fatal(err)
			}
			if reply.ID != nil {
				return replies.Text()
			}
		}
		t.Fatalf("no reply to %s: %v", line, replies.Err())
		return ""
	}

	send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test"}}}`)
	if _, err := io.WriteString(inW, `{"jsonrpc":"2.0","method":"notifications/initialized"}`+"\n"); err != nil {
		t.Fatalf("write: %v", err)
	}
	t.Cleanup(func() {
		_ = inW.Close()
		go func() { _, _ = io.Copy(io.Discard, outR) }()
		if err := <-done; err != nil || errOut.Len() != 0 {
			t.Errorf("ao mcp: err=%v stderr=%s", err, errOut.String())
		}
	})
	return send
}

func TestComputerUsesSessionBindingAndDriverArguments(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "ao-1")
	t.Setenv("AO_COMPUTER_USE", "1")
	t.Setenv("AO_COMPUTER_USE_TARGET", "")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/computer-use/agent-tools":
			_, _ = io.WriteString(w, `{"tools":[{"name":"run_steps","inputSchema":{"type":"object"}}]}`)
		case "/api/v1/computer-use/sessions/ao-1/target":
			_, _ = io.WriteString(w, `{"target":"h_moved"}`)
		case "/api/v1/computer-use/call":
			var got struct {
				SessionID, Tool, Target string
				Arguments               map[string]any
			}
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil || got.SessionID != "ao-1" || got.Tool != "run_steps" || got.Target != "h_mac" || got.Arguments["steps"] == nil {
				t.Errorf("wrong computer-use call: %+v (%v)", got, err)
			}
			_, _ = io.WriteString(w, `{"result":"done","images":[{"path":"screen.png"}]}`)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	if out, _, err := executeCLI(t, deps, "computer", "tools", "--json"); err != nil || !strings.Contains(out, "run_steps") {
		t.Fatalf("tools %s: %v", out, err)
	}
	if _, _, err := executeCLI(t, deps, "computer", "list_windows"); err == nil {
		t.Fatal("computer action without a startup target succeeded")
	}
	t.Setenv("AO_COMPUTER_USE_TARGET", "h_mac")
	if out, _, err := executeCLI(t, deps, "computer", "run_steps", "--input", `{"steps":[]}`); err != nil || !strings.Contains(out, "screen.png") {
		t.Fatalf("call %s: %v", out, err)
	}
	send := startMCPTestClient(t)
	reply := send(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"run_steps","arguments":{"steps":[]}}}`)
	if !strings.Contains(reply, "done") {
		t.Fatalf("MCP run_steps: %s", reply)
	}
}
