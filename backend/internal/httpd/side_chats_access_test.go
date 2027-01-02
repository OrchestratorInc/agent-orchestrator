package httpd

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

type sideAccessService struct {
	*chatsvc.Service
	calls   atomic.Int64
	changes chan struct{}
}

func (s *sideAccessService) ListIndependentSideChats(context.Context, domain.SessionID) ([]domain.SideConversation, error) {
	s.calls.Add(1)
	return nil, nil
}

func (s *sideAccessService) SendSideQuestion(context.Context, domain.SessionID, string, ports.ChatUserMessage) (domain.SideTurn, error) {
	s.calls.Add(1)
	return domain.SideTurn{ID: "turn"}, nil
}

func (s *sideAccessService) WatchSideChat(context.Context, domain.SessionID, string) (string, <-chan struct{}, func(), error) {
	s.calls.Add(1)
	return "generation", s.changes, func() {}, nil
}

func TestSideChatsOverTheNetworkNeedFullAccess(t *testing.T) {
	dir := t.TempDir()
	devices, err := mobilebridge.LoadAccessDevices(mobilebridge.AccessDevicesPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	device, deviceToken, err := devices.Issue("Laptop", "macos", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	agents, err := access.LoadRegistry(access.TokensPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	grant, err := access.NewGrant(access.LevelManage, nil, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	_, agentToken, err := agents.Create("bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	svc := &sideAccessService{Service: chatsvc.New(chatsvc.Options{}), changes: make(chan struct{})}
	router := NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, APIDeps{Conversations: svc, Access: agents}, ControlDeps{})
	lan := NewMobileLAN(router, "h_test", 0, nil, nil)
	lan.UseDeviceCredentials(devices, mobilebridge.NewPairingCodes(nil))
	lan.UseAgentTokens(agents)
	lan.SetPasswordHash(mobilebridge.HashPassword("secret12"))
	lan.SetAccountTokenHash(mobilebridge.HashPassword("account-token"))
	port, err := lan.StartLoopback(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = lan.Stop(context.Background()) })

	open := func(method, path, token, body string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, fmt.Sprintf("http://127.0.0.1:%d%s", port, path), strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := (&http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}).Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return resp
	}
	status := func(method, path, token, body string) int {
		t.Helper()
		resp := open(method, path, token, body)
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	const sides = "/api/v1/sessions/api-1/conversation/side-chats"
	const question = `{"text":"hi","clientMessageId":"receipt"}`

	for name, token := range map[string]string{"device": deviceToken, "account": "account-token", "password": "secret12"} {
		if got := status(http.MethodGet, sides, token, ""); got != http.StatusOK {
			t.Errorf("%s reading: %d", name, got)
		}
		if got := status(http.MethodPost, sides+"/side/messages", token, question); got != http.StatusAccepted {
			t.Errorf("%s asking: %d", name, got)
		}
		for _, path := range []string{"/api/v1/side-chats/launch/state?appRunId=run", "/mcp/side/side-1/ao"} {
			if got := status(http.MethodGet, path, token, ""); got != http.StatusNotFound {
				t.Errorf("%s reached %s: %d", name, path, got)
			}
		}
	}

	allowed := svc.calls.Load()
	refused := func(name, token string, want int) {
		t.Helper()
		for _, path := range []string{sides, sides + "/side", sides + "/side/draft", sides + "/side/events"} {
			if got := status(http.MethodGet, path, token, ""); got != want {
				t.Errorf("%s GET %s: %d, want %d", name, path, got, want)
			}
		}
		if got := status(http.MethodPost, sides+"/side/messages", token, question); got != want {
			t.Errorf("%s asking: %d, want %d", name, got, want)
		}
	}
	refused("agent token", agentToken, http.StatusForbidden)
	lan.SetViewOnly(true)
	refused("view only device", deviceToken, http.StatusForbidden)
	refused("view only account", "account-token", http.StatusForbidden)
	lan.SetViewOnly(false)
	if got := status(http.MethodGet, sides, "", ""); got != http.StatusUnauthorized {
		t.Errorf("no credential: %d", got)
	}
	if got := svc.calls.Load(); got != allowed {
		t.Fatalf("a refused caller reached side chats %d times", got-allowed)
	}

	stream := open(http.MethodGet, sides+"/side/events", deviceToken, "")
	defer stream.Body.Close()
	lines := bufio.NewReader(stream.Body)
	if line, err := lines.ReadString('\n'); err != nil || line != "event: snapshot\n" {
		t.Fatalf("stream opened with %q, %v", line, err)
	}
	if _, _, err := devices.Revoke(device.ID); err != nil {
		t.Fatal(err)
	}
	svc.changes <- struct{}{}
	rest, err := io.ReadAll(lines)
	if os.IsTimeout(err) {
		t.Fatal("the stream stayed open after its device was removed")
	}
	if strings.Contains(string(rest), "changed") {
		t.Fatalf("a removed device still gets changes: %q", rest)
	}
}
