package controllers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	awakesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/awake"
)

type awakeHTTPStub struct {
	AwakeService
	starts int
	err    error
}

func (s *awakeHTTPStub) Status() domain.AwakeState {
	return domain.AwakeState{Sessions: []domain.AwakeSession{}}
}
func (s *awakeHTTPStub) Start(context.Context, domain.StartAwakeRequest) error {
	s.starts++
	return s.err
}
func TestAwakeRejectsMalformedRequestsBeforeMutation(t *testing.T) {
	for _, body := range []string{`{`, `{"unknown":true}`, `{"mode":"indefinite"} {}`, strings.Repeat(" ", 65537) + `{}`} {
		t.Run(body[:min(len(body), 30)], func(t *testing.T) {
			svc := &awakeHTTPStub{}
			c := AwakeController{Svc: svc}
			w := httptest.NewRecorder()
			c.Start(w, httptest.NewRequest(http.MethodPost, "/api/v1/awake/sessions", strings.NewReader(body)))
			if w.Code != 400 || svc.starts != 0 {
				t.Fatalf("status=%d mutations=%d", w.Code, svc.starts)
			}
		})
	}
}
func TestAwakeHTTPValidationAndRuntimeErrors(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
	}{{nil, 200}, {awakesvc.ErrValidation, 400}, {errors.New("journal unavailable"), 500}} {
		svc := &awakeHTTPStub{err: tc.err}
		w := httptest.NewRecorder()
		(&AwakeController{Svc: svc}).Start(w, httptest.NewRequest(http.MethodPost, "/api/v1/awake/sessions", strings.NewReader(`{"mode":"indefinite"}`)))
		if w.Code != tc.status || svc.starts != 1 {
			t.Fatalf("status=%d mutations=%d", w.Code, svc.starts)
		}
	}
	w := httptest.NewRecorder()
	(&AwakeController{}).Status(w, httptest.NewRequest(http.MethodGet, "/api/v1/awake", nil))
	if w.Code != 501 {
		t.Fatalf("missing service status=%d", w.Code)
	}
}

type stubHold struct {
	status  KeepAwakeStatus
	lidFail bool
	calls   [][2]bool
}

func (s *stubHold) AwakeHoldStatus() KeepAwakeStatus { return s.status }
func (s *stubHold) SetAwakeHold(on, lid bool) error {
	s.calls = append(s.calls, [2]bool{on, lid})
	if lid && s.lidFail {
		return errors.New("wake helper setup failed")
	}
	s.status.Enabled, s.status.Active = on, on
	s.status.LidClosed, s.status.LidActive = lid, lid
	return nil
}

type stubDesktopAwake struct {
	AwakeService
	state domain.AwakeState
	stops int
	err   error
}

func (s *stubDesktopAwake) Status() domain.AwakeState { return s.state }
func (s *stubDesktopAwake) StopAll(context.Context) error {
	s.stops++
	if s.err == nil {
		s.state = domain.AwakeState{}
	}
	return s.err
}

func putStayAwake(t *testing.T, c *StayAwakeController, body string) (int, StayAwakeResponse) {
	t.Helper()
	w := httptest.NewRecorder()
	c.Set(w, httptest.NewRequest(http.MethodPut, "/api/v1/stay-awake", strings.NewReader(body)))
	var res StayAwakeResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
	}
	return w.Code, res
}

func laptop() KeepAwakeStatus {
	return KeepAwakeStatus{Supported: true, HasBattery: true, LidSupported: true}
}

func TestStayAwakeOnCoversAClosedLidWhereItCan(t *testing.T) {
	for _, tc := range []struct {
		name  string
		hold  stubHold
		want  StayAwakeResponse
		calls int
	}{
		{"closed lid", stubHold{status: laptop()}, StayAwakeResponse{Supported: true, On: true, Active: true}, 1},
		{"helper setup failed", stubHold{status: laptop(), lidFail: true}, StayAwakeResponse{Supported: true, On: true, Active: true, NeedsLidOpen: true}, 2},
		{"no lid support", stubHold{status: KeepAwakeStatus{Supported: true, HasBattery: true}}, StayAwakeResponse{Supported: true, On: true, Active: true, NeedsLidOpen: true}, 1},
		{"desktop Mac", stubHold{status: KeepAwakeStatus{Supported: true}}, StayAwakeResponse{Supported: true, On: true, Active: true}, 1},
	} {
		code, got := putStayAwake(t, &StayAwakeController{Hold: &tc.hold, Awake: &stubDesktopAwake{}}, `{"on":true}`)
		if code != http.StatusOK || got != tc.want || len(tc.hold.calls) != tc.calls {
			t.Errorf("%s: %d %+v, calls %v", tc.name, code, got, tc.hold.calls)
		}
	}
}

func TestStayAwakeOffReleasesBothOwners(t *testing.T) {
	hold := &stubHold{status: laptop()}
	hold.status.Enabled, hold.status.Active = true, true
	desktop := &stubDesktopAwake{state: domain.AwakeState{Active: true, Sessions: []domain.AwakeSession{{ID: "a"}}}}
	c := &StayAwakeController{Hold: hold, Awake: desktop}
	if code, got := putStayAwake(t, c, `{"on":false}`); code != http.StatusOK || got.On || got.Active {
		t.Fatalf("off: %d %+v", code, got)
	}

	hold.status.Enabled, hold.status.Active = true, true
	desktop.err = errors.New("disk full")
	if code, _ := putStayAwake(t, c, `{"on":false}`); code != http.StatusInternalServerError || hold.status.Enabled {
		t.Fatalf("one failed release must be reported and must not skip the other: %d %+v", code, hold.status)
	}
}

func TestStayAwakeStateCombinesBothOwners(t *testing.T) {
	ended := time.Now()
	paused := laptop()
	paused.Enabled, paused.PauseReason = true, "low_battery"
	for _, tc := range []struct {
		name    string
		hold    KeepAwakeStatus
		desktop domain.AwakeState
		want    StayAwakeResponse
	}{
		{"off", laptop(), domain.AwakeState{Paused: true, Sessions: []domain.AwakeSession{{EndedAt: &ended}}}, StayAwakeResponse{Supported: true}},
		{"turned on at the desktop", laptop(), domain.AwakeState{Active: true, LidActive: true, Sessions: []domain.AwakeSession{{ID: "a"}}}, StayAwakeResponse{Supported: true, On: true, Active: true}},
		{"hold paused", paused, domain.AwakeState{}, StayAwakeResponse{Supported: true, On: true, PauseReason: "low_battery"}},
		{"desktop paused", laptop(), domain.AwakeState{Paused: true, Reason: "critical_heat", Sessions: []domain.AwakeSession{{ID: "a"}}}, StayAwakeResponse{Supported: true, On: true, PauseReason: "critical_heat"}},
		{"not a Mac", KeepAwakeStatus{}, domain.AwakeState{}, StayAwakeResponse{}},
	} {
		c := &StayAwakeController{Hold: &stubHold{status: tc.hold}, Awake: &stubDesktopAwake{state: tc.desktop}}
		if got := c.state(); got != tc.want {
			t.Errorf("%s: %+v, want %+v", tc.name, got, tc.want)
		}
	}
}
