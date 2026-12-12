package httpd

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

func acceptingLender() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = ws.Close(websocket.StatusNormalClosure, "")
	})
}

func TestLendRefusesAgentToken(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelManage, nil, time.Time{})
	_, secret, err := registry.Create("bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	state := &authState{agents: registry}
	state.setHash(mobilebridge.HashPassword("secret12"))
	lan := NewLANManager(http.NotFoundHandler(), state, 0, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	lan.SetLender(acceptingLender())
	req := httptest.NewRequest(http.MethodGet, lendPath+"?macHostId=h&macName=Mac", http.NoBody)
	req.RemoteAddr = "192.168.1.50:5555"
	req.Header.Set("Authorization", "Bearer "+secret)
	w := httptest.NewRecorder()
	lan.dispatch().ServeHTTP(w, req)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "GRANT_REFUSED") {
		t.Fatalf("agent token on %s: %d %s, want 403 GRANT_REFUSED", lendPath, w.Code, w.Body)
	}
}

func dialLend(lanPort int, password string) (*http.Response, error) {
	header := http.Header{}
	if password != "" {
		header.Set("Authorization", "Bearer "+password)
	}
	ws, resp, err := websocket.Dial(context.Background(), fmt.Sprintf("ws://127.0.0.1:%d%s?macHostId=h&macName=Mac", lanPort, lendPath), &websocket.DialOptions{HTTPHeader: header})
	if ws != nil {
		_ = ws.CloseNow()
	}
	return resp, err
}

func TestLendAcceptsOwnerToken(t *testing.T) {
	m, lanPort := startLoopbackLAN(t)
	m.SetLender(acceptingLender())
	resp, err := dialLend(lanPort, "secret12")
	if err != nil || resp == nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("owner on %s: err=%v resp=%v, want 101", lendPath, err, resp)
	}
}

func TestLendWithoutLenderIs404(t *testing.T) {
	_, lanPort := startLoopbackLAN(t)
	resp, err := dialLend(lanPort, "secret12")
	if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("no lender: err=%v resp=%v, want 404", err, resp)
	}
}

func TestLendUnauthenticatedIs401(t *testing.T) {
	m, lanPort := startLoopbackLAN(t)
	m.SetLender(acceptingLender())
	resp, err := dialLend(lanPort, "")
	if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no credential: err=%v resp=%v, want 401", err, resp)
	}
}
