package localonly

import (
	"context"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLocalClientPinsAddressAndRejectsRedirects(t *testing.T) {
	for _, addr := range []string{"blocked.invalid:443", "127.0.0.1.invalid:80", "[::ffff:127.0.0.1]:80", "127.0.0.2:80", "127.0.0.1:http", "127.0.0.1:0"} {
		if c, err := Dial(context.Background(), "tcp", addr); err == nil || !(strings.Contains(err.Error(), "local mode") || strings.Contains(err.Error(), "loopback port")) {
			if c != nil {
				c.Close()
			}
			t.Errorf("expected pre-dial rejection for %q: %v", addr, err)
		}
	}
	root := t.TempDir()
	path := filepath.Join(root, "running.json")
	t.Setenv("AO_RUN_FILE", path)
	t.Setenv("AO_SESSION_KEY", "")
	token := strings.Repeat("f", 64)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected second listener contact") }))
	defer other.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(Header) != token {
			t.Error("missing token")
		}
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer first.Close()
	if err := runfile.Write(path, runfile.Info{LocalToken: token, Port: first.Listener.Addr().(*net.TCPAddr).Port}); err != nil {
		t.Fatal(err)
	}
	c := Client(time.Second)
	for _, url := range []string{first.URL, other.URL} {
		resp, err := c.Get(url)
		if resp != nil {
			resp.Body.Close()
		}
		if err == nil {
			t.Errorf("accepted %q", url)
		}
		if url == first.URL && !strings.Contains(err.Error(), "redirects are forbidden") {
			t.Fatalf("redirect failed before control: %v", err)
		}
	}
}
