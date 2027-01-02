package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

const (
	forwardHostID   = "h_b"
	forwardPassword = "pairing-secret"
)

// forwarded guards what the sessions show, which a test changes.
var forwarded sync.Mutex

// forwardHost is another of the account's machines, behind the listener a real
// daemon has, with sessions that show the given addresses.
func forwardHost(t *testing.T, shown map[string]string) {
	t.Helper()
	setConfigEnv(t)
	t.Setenv(testSuiteEnv, "1")
	t.Setenv("AO_SESSION_ID", "")
	api := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/identity" {
			_, _ = fmt.Fprintf(w, `{"hostId":%q,"apiVersion":1}`, forwardHostID)
			return
		}
		id := strings.TrimPrefix(r.URL.Path, "/api/v1/sessions/")
		forwarded.Lock()
		defer forwarded.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]string{"id": id, "previewUrl": shown[id]}})
	})
	lan := httpd.NewMobileLAN(api, forwardHostID, 0, slog.New(slog.DiscardHandler), nil)
	lan.SetPasswordHash(mobilebridge.HashPassword(forwardPassword))
	port, err := lan.Start(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = lan.Stop(context.Background()) })
	host := accountHost{HostID: forwardHostID, Label: "Build Box", URL: fmt.Sprintf("http://127.0.0.1:%d", port), Token: forwardPassword}
	if err := writeCLILogin(&cliLogin{RefreshToken: "refresh-1", Hosts: []accountHost{host}}); err != nil {
		t.Fatal(err)
	}
}

func shopServer(t *testing.T) *httptest.Server {
	t.Helper()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "shop at "+r.URL.Path) }))
	t.Cleanup(app.Close)
	return app
}

func TestPreviewForwardServesTheAppOfAnotherMachine(t *testing.T) {
	app := shopServer(t)
	shown := map[string]string{"shop-12": app.URL + "/cart"}
	forwardHost(t, shown)

	out, stdout := io.Pipe()
	var stderr lockedBuffer // a refused connection is reported while the test runs
	deps := (&fakeClock{}).deps()
	deps.Out, deps.Err = stdout, &stderr
	cmd := NewRootCommand(deps)
	cmd.SetArgs([]string{"preview", "forward", "shop-12", "--host", "build box"})
	ctx, interrupt := context.WithCancel(t.Context())
	ended := make(chan error, 1)
	go func() {
		err := cmd.ExecuteContext(ctx)
		_ = stdout.Close()
		ended <- err
	}()
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil {
		t.Fatalf("no address: %v, %v", err, <-ended)
	}
	address, err := url.Parse(strings.TrimSpace(line))
	if err != nil || address.Hostname() != "127.0.0.1" || address.Path != "/cart" || strings.HasPrefix(line, app.URL) {
		t.Fatalf("address = %q", line)
	}
	client := &http.Client{Transport: &http.Transport{}, Timeout: 10 * time.Second}
	for range 2 {
		resp, err := client.Get(address.String())
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if string(body) != "shop at /cart" {
			t.Fatalf("body = %q", body)
		}
		client.CloseIdleConnections()
	}

	// The session's app stopped, and its port is now another app's.
	forwarded.Lock()
	shown["shop-12"] = ""
	forwarded.Unlock()
	if resp, err := client.Get(address.String()); err == nil {
		_ = resp.Body.Close()
		t.Fatal("the address reaches an app that is not the session's")
	}

	interrupt()
	if err := <-ended; err != nil {
		t.Fatalf("ended with %v", err)
	}
	if conn, err := net.DialTimeout("tcp", address.Host, time.Second); err == nil {
		_ = conn.Close()
		t.Fatal("the address still answers")
	}
	if !strings.Contains(stderr.String(), "Forwarding to session shop-12 on build box") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestPreviewForwardSaysWhenNoAppRuns(t *testing.T) {
	stopped := shopServer(t)
	stopped.Close()
	forwardHost(t, map[string]string{"shop-1": stopped.URL, "shop-2": "", "shop-3": "https://example.com:8443/"})
	for session, want := range map[string]string{
		"shop-1": "the app of session shop-1 does not run now",
		"shop-2": "session shop-2 shows no app now",
		"shop-3": "session shop-3 shows no app now",
	} {
		_, _, err := executeCLI(t, (&fakeClock{}).deps(), "preview", "forward", session, "--host", "build box")
		var hinted hintedError
		if err == nil || err.Error() != want || !errors.As(err, &hinted) || !strings.Contains(hinted.hint, "Run ao preview start") || !strings.Contains(hinted.hint, "--host "+forwardHostID) {
			t.Errorf("%s: err = %v, hint %q, want %q", session, err, hinted.hint, want)
		}
	}
}

func TestPreviewForwardOnThisComputerPrintsTheAppsOwnAddress(t *testing.T) {
	app := shopServer(t)
	cfg := setConfigEnv(t)
	t.Setenv(testSuiteEnv, "1")
	t.Setenv("AO_SESSION_ID", "")
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintf(w, `{"session":{"id":"shop-12","previewUrl":%q}}`, app.URL)
	}))
	t.Cleanup(daemon.Close)
	writeRunFileFor(t, cfg, daemon)
	deps := (&fakeClock{}).deps()
	deps.ProcessAlive = func(int) bool { return true }
	out, _, err := executeCLI(t, deps, "preview", "forward", "shop-12")
	if err != nil || out != app.URL+"\n" {
		t.Fatalf("out = %q, %v", out, err)
	}
	if out, _, err = executeCLI(t, deps, "preview", "forward", "shop-12", "--json"); err != nil || !strings.Contains(out, `"url": "`+app.URL+`"`) {
		t.Fatalf("out = %q, %v", out, err)
	}
	if _, _, err := executeCLI(t, deps, "preview", "forward", "shop-12", "--host", "cloud"); ExitCode(err) != 2 {
		t.Fatalf("a Cloud session: %v", err)
	}
}
