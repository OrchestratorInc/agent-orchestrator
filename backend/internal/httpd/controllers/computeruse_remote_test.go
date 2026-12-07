package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
)

type remoteComputerUseService struct {
	ComputerUse
	allowCalls []bool
	target     *computeruse.SetRemoteTargetRequest
	cleared    bool
	call       *computeruse.RemoteCallRequest
	callErr    error
	lentHost   string
}

func (s *remoteComputerUseService) RemoteSettings(context.Context) (computeruse.RemoteSettings, error) {
	return computeruse.RemoteSettings{AllowRemote: true, Target: &computeruse.RemoteTarget{HostID: "h", Label: "Mac", URL: "https://h.useao.dev"}}, nil
}

func (s *remoteComputerUseService) SetAllowRemote(_ context.Context, allow bool) (computeruse.RemoteSettings, error) {
	s.allowCalls = append(s.allowCalls, allow)
	return computeruse.RemoteSettings{AllowRemote: allow}, nil
}

func (s *remoteComputerUseService) SetRemoteTarget(_ context.Context, request computeruse.SetRemoteTargetRequest) (computeruse.RemoteSettings, error) {
	s.target = &request
	return computeruse.RemoteSettings{Target: &computeruse.RemoteTarget{HostID: request.HostID, Label: request.Label, URL: request.URL}}, nil
}

func (s *remoteComputerUseService) ClearRemoteTarget(context.Context, string) (computeruse.RemoteSettings, error) {
	s.cleared = true
	return computeruse.RemoteSettings{}, nil
}

func (s *remoteComputerUseService) RemoteOffer(context.Context) (computeruse.RemoteOffer, error) {
	return computeruse.RemoteOffer{Offered: true, Platform: "darwin"}, nil
}

func (s *remoteComputerUseService) ServeRemoteCall(_ context.Context, request computeruse.RemoteCallRequest) (computeruse.RemoteCallResult, error) {
	s.call = &request
	if s.callErr != nil {
		return computeruse.RemoteCallResult{}, s.callErr
	}
	return computeruse.RemoteCallResult{Tool: request.Tool, Result: map[string]any{}, Images: []computeruse.RemoteImage{}}, nil
}

func (s *remoteComputerUseService) ServeLentCall(_ context.Context, hostID string, request computeruse.RemoteCallRequest) (computeruse.RemoteCallResult, error) {
	s.lentHost = hostID
	s.call = &request
	return computeruse.RemoteCallResult{Tool: request.Tool, Result: map[string]any{}, Images: []computeruse.RemoteImage{}}, nil
}

func (s *remoteComputerUseService) LentAgentTools(context.Context) ([]computeruse.AgentTool, error) {
	return []computeruse.AgentTool{{Name: "click"}}, nil
}

func TestLentComputerUseRoutes(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc}
	w := httptest.NewRecorder()
	c.lentCall(w, httptest.NewRequest(http.MethodPost, "/api/v1/computer-use/lent/call?hostId=host-1", strings.NewReader(`{"tool":"list_windows","sessionId":"ao-1"}`)))
	if w.Code != http.StatusOK || svc.lentHost != "host-1" || svc.call == nil || svc.call.Tool != "list_windows" || svc.call.SessionID != "ao-1" {
		t.Fatalf("status=%d host=%q call=%+v body=%s", w.Code, svc.lentHost, svc.call, w.Body)
	}
	w = httptest.NewRecorder()
	c.lentCall(w, httptest.NewRequest(http.MethodPost, "/api/v1/computer-use/lent/call", strings.NewReader(`{"tool":"list_windows"}`)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("missing hostId: status=%d", w.Code)
	}
	w = httptest.NewRecorder()
	c.lentAgentTools(w, httptest.NewRequest(http.MethodGet, "/api/v1/computer-use/lent/tools", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"click"`) {
		t.Fatalf("tools status=%d body=%s", w.Code, w.Body)
	}
}

func TestComputerUseRemoteAllowRequiresBoolean(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc}
	for _, body := range []string{`{}`, `{"enabled":null}`, `{"enabled":"yes"}`, `{"enabled":true,"other":1}`} {
		w := httptest.NewRecorder()
		c.setAllowRemote(w, httptest.NewRequest(http.MethodPut, "/api/v1/computer-use/remote/allow", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || len(svc.allowCalls) != 0 {
			t.Fatalf("body=%s status=%d calls=%v", body, w.Code, svc.allowCalls)
		}
	}
	w := httptest.NewRecorder()
	c.setAllowRemote(w, httptest.NewRequest(http.MethodPut, "/api/v1/computer-use/remote/allow", strings.NewReader(`{"enabled":true}`)))
	var got computeruse.RemoteSettings
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || !got.AllowRemote {
		t.Fatalf("status=%d response=%s err=%v", w.Code, w.Body, err)
	}
}

// The credential goes in with the target and never comes back out.
func TestComputerUseRemoteTargetTakesTheCredentialWithoutEchoingIt(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc}
	w := httptest.NewRecorder()
	c.setRemoteTarget(w, httptest.NewRequest(http.MethodPut, "/api/v1/computer-use/remote/target",
		strings.NewReader(`{"hostId":"h","label":"Mac","url":"https://h.useao.dev","credential":"aod_secret"}`)))
	if w.Code != http.StatusOK || svc.target == nil || svc.target.Credential != "aod_secret" {
		t.Fatalf("status=%d target=%+v", w.Code, svc.target)
	}
	if strings.Contains(w.Body.String(), "aod_secret") {
		t.Fatalf("response echoes the credential: %s", w.Body)
	}

	w = httptest.NewRecorder()
	c.clearRemoteTarget(w, httptest.NewRequest(http.MethodDelete, "/api/v1/computer-use/remote/target", nil))
	if w.Code != http.StatusOK || !svc.cleared {
		t.Fatalf("clear status=%d cleared=%v", w.Code, svc.cleared)
	}
}

// asDevice authenticates request as the paired device id, as the LAN
// listener does for a device token.
func asDevice(request *http.Request, id string) *http.Request {
	return request.WithContext(requestscope.WithCredential(request.Context(), requestscope.Credential{Kind: requestscope.CredentialDevice, DeviceID: id}))
}

func TestRemoteComputerUseCallPassesTheServiceAnswerThrough(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc}

	w := httptest.NewRecorder()
	c.remoteCall(w, asDevice(httptest.NewRequest(http.MethodPost, "/api/v1/remote-computer-use/call", strings.NewReader(`{"tool":"list_windows","sessionId":"ao-1","caller":"abc"}`)), "dev-1"))
	if w.Code != http.StatusOK || svc.call == nil || svc.call.Tool != "list_windows" || svc.call.SessionID != "ao-1" {
		t.Fatalf("status=%d call=%+v", w.Code, svc.call)
	}
	// The paired device is the caller, whatever the body says.
	if svc.call.Caller != "dev-1" {
		t.Fatalf("caller = %q, want the device", svc.call.Caller)
	}

	svc.callErr = apierr.Forbidden("COMPUTER_USE_REMOTE_OFF", "off")
	w = httptest.NewRecorder()
	c.remoteCall(w, asDevice(httptest.NewRequest(http.MethodPost, "/api/v1/remote-computer-use/call", strings.NewReader(`{"tool":"list_windows"}`)), "dev-1"))
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "COMPUTER_USE_REMOTE_OFF") {
		t.Fatalf("refused call: status=%d body=%s", w.Code, w.Body)
	}

	w = httptest.NewRecorder()
	c.remoteCall(w, httptest.NewRequest(http.MethodPost, "/api/v1/remote-computer-use/call", strings.NewReader(`not json`)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("bad body: status=%d", w.Code)
	}

	w = httptest.NewRecorder()
	c.remoteOffer(w, httptest.NewRequest(http.MethodGet, "/api/v1/remote-computer-use/status", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"offered":true`) {
		t.Fatalf("offer: status=%d body=%s", w.Code, w.Body)
	}
}

// The name shown on the used computer comes from the paired device that
// authenticated the call, not from its body.
func TestRemoteComputerUseCallerNameComesFromThePairedDevice(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc, DeviceName: func(id string) (string, bool) {
		return "Studio Mac", id == "dev-1"
	}}
	body := `{"tool":"list_windows","caller":"abc","callerName":"Anything I like"}`

	w := httptest.NewRecorder()
	c.remoteCall(w, asDevice(httptest.NewRequest(http.MethodPost, "/api/v1/remote-computer-use/call", strings.NewReader(body)), "dev-1"))
	if w.Code != http.StatusOK || svc.call == nil || svc.call.CallerName != "Studio Mac" || svc.call.Caller != "dev-1" {
		t.Fatalf("device call: status=%d call=%+v", w.Code, svc.call)
	}
}

// Only a paired device's token may drive this computer: the pairing password
// and the account token grant the whole remote-host API in plain HTTP on a
// local network, and a loopback caller is not another computer.
func TestRemoteComputerUseNeedsAPairedDevice(t *testing.T) {
	for name, credential := range map[string]*requestscope.Credential{
		"password": {Kind: requestscope.CredentialPassword},
		"account":  {Kind: requestscope.CredentialAccount},
		"loopback": nil,
	} {
		t.Run(name, func(t *testing.T) {
			svc := &remoteComputerUseService{}
			c := &ComputerUseController{Svc: svc}
			for route, handler := range map[string]http.HandlerFunc{"call": c.remoteCall, "agent-tools": c.remoteAgentTools} {
				request := httptest.NewRequest(http.MethodPost, "/api/v1/remote-computer-use/"+route, strings.NewReader(`{"tool":"list_windows"}`))
				if credential != nil {
					request = request.WithContext(requestscope.WithCredential(request.Context(), *credential))
				}
				w := httptest.NewRecorder()
				handler(w, request)
				if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "COMPUTER_USE_REMOTE_DEVICE_REQUIRED") {
					t.Fatalf("%s: status=%d body=%s", route, w.Code, w.Body)
				}
			}
			if svc.call != nil {
				t.Fatalf("call reached the service: %+v", svc.call)
			}
		})
	}
}

func TestRemoteComputerUseCallBodyIsBounded(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc}
	body := `{"tool":"type_text","arguments":{"text":"` + strings.Repeat("a", computeruse.MaxRemoteCallBodyBytes) + `"}}`
	w := httptest.NewRecorder()
	c.remoteCall(w, httptest.NewRequest(http.MethodPost, "/api/v1/remote-computer-use/call", strings.NewReader(body)))
	if w.Code != http.StatusBadRequest || svc.call != nil {
		t.Fatalf("oversized body: status=%d call=%+v", w.Code, svc.call)
	}
}
