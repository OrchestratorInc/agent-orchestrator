package controllers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/computeruse"
)

type remoteComputerUseService struct {
	ComputerUse
	deviceCalls []string
	toolsCaller []string
	call        *computeruse.RemoteCallRequest
	callErr     error
	lentHost    string
	cleared     bool
	updated     []string
}

func (s *remoteComputerUseService) UpdateRemoteTarget(_ context.Context, hostID, url, credential string) (computeruse.RemoteSettings, error) {
	s.updated = []string{hostID, url, credential}
	return computeruse.RemoteSettings{}, nil
}

func (s *remoteComputerUseService) ClearRemoteTarget(context.Context) (computeruse.RemoteSettings, error) {
	s.cleared = true
	return computeruse.RemoteSettings{}, nil
}

func (s *remoteComputerUseService) RemoteSettings(context.Context) (computeruse.RemoteSettings, error) {
	return computeruse.RemoteSettings{Target: &computeruse.RemoteTarget{HostID: "h", Label: "Mac", URL: "https://h.useao.dev"}}, nil
}

func (s *remoteComputerUseService) SetRemoteDevice(_ context.Context, deviceID string, on bool) (computeruse.RemoteSettings, error) {
	s.deviceCalls = append(s.deviceCalls, fmt.Sprintf("%s=%v", deviceID, on))
	return computeruse.RemoteSettings{Devices: []computeruse.RemoteDevice{{DeviceID: deviceID, On: on}}}, nil
}

func (s *remoteComputerUseService) RemoteAgentTools(_ context.Context, deviceID, name, hostID string) ([]computeruse.AgentTool, error) {
	s.toolsCaller = []string{deviceID, name, hostID}
	return []computeruse.AgentTool{}, nil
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

func TestComputerUseRemoteDeviceRequiresBoolean(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc}
	put := func(body string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPut, "/api/v1/computer-use/remote/devices/dev-1", strings.NewReader(body))
		routes := chi.NewRouteContext()
		routes.URLParams.Add("deviceId", "dev-1")
		w := httptest.NewRecorder()
		c.setRemoteDevice(w, request.WithContext(context.WithValue(request.Context(), chi.RouteCtxKey, routes)))
		return w
	}
	for _, body := range []string{`{}`, `{"on":null}`, `{"on":"yes"}`, `{"on":true,"other":1}`} {
		if w := put(body); w.Code != http.StatusBadRequest || len(svc.deviceCalls) != 0 {
			t.Fatalf("body=%s status=%d calls=%v", body, w.Code, svc.deviceCalls)
		}
	}
	w := put(`{"on":false}`)
	var got computeruse.RemoteSettings
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK || len(got.Devices) != 1 || !reflect.DeepEqual(svc.deviceCalls, []string{"dev-1=false"}) {
		t.Fatalf("status=%d response=%s calls=%v err=%v", w.Code, w.Body, svc.deviceCalls, err)
	}
}

func TestComputerUseRemoteTargetClears(t *testing.T) {
	svc := &remoteComputerUseService{}
	router := chi.NewRouter()
	(&ComputerUseController{Svc: svc}).Register(router)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/computer-use/remote/target", nil))
	if w.Code != http.StatusOK || !svc.cleared {
		t.Fatalf("status=%d cleared=%v body=%s", w.Code, svc.cleared, w.Body)
	}
}

func TestComputerUseRemoteTargetUpdates(t *testing.T) {
	svc := &remoteComputerUseService{}
	router := chi.NewRouter()
	(&ComputerUseController{Svc: svc}).Register(router)
	w := httptest.NewRecorder()
	body := strings.NewReader(`{"hostId":"host-mac","url":"http://new:3011","credential":"aod_new"}`)
	router.ServeHTTP(w, httptest.NewRequest(http.MethodPatch, "/computer-use/remote/target", body))
	if w.Code != http.StatusOK || !reflect.DeepEqual(svc.updated, []string{"host-mac", "http://new:3011", "aod_new"}) {
		t.Fatalf("status=%d updated=%v body=%s", w.Code, svc.updated, w.Body)
	}
}

// The tools read names the paired device, its registered name and the host
// it says it is, so the used computer can add its row.
func TestRemoteComputerUseToolsNameTheCaller(t *testing.T) {
	svc := &remoteComputerUseService{}
	c := &ComputerUseController{Svc: svc, DeviceName: func(string) (string, bool) { return "Studio Mac", true }}
	w := httptest.NewRecorder()
	c.remoteAgentTools(w, asDevice(httptest.NewRequest(http.MethodGet, "/api/v1/remote-computer-use/agent-tools?callerHostId=host-1", nil), "dev-1"))
	if w.Code != http.StatusOK || !reflect.DeepEqual(svc.toolsCaller, []string{"dev-1", "Studio Mac", "host-1"}) {
		t.Fatalf("status=%d caller=%v", w.Code, svc.toolsCaller)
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
