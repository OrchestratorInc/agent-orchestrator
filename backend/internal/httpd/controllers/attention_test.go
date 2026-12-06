package controllers_test

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attention"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
)

type attentionReport struct {
	id       string
	attended bool
	ttl      time.Duration
}

type fakeAttention struct {
	reports []attentionReport
	shows   []attention.Shows
	forgot  []string
}

func (f *fakeAttention) Report(id string, attended bool, ttl time.Duration, shows attention.Shows) {
	f.reports = append(f.reports, attentionReport{id, attended, ttl})
	f.shows = append(f.shows, shows)
}

func (f *fakeAttention) Forget(id string) { f.forgot = append(f.forgot, id) }

// serveAttention sends one request through the controller as credential would
// arrive from the listener (the zero credential is loopback).
func serveAttention(t *testing.T, tracker controllers.AttentionReporter, credential requestscope.Credential, method, path, body string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	r := chi.NewRouter()
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			next.ServeHTTP(w, req.WithContext(requestscope.WithCredential(req.Context(), credential)))
		})
	})
	(&controllers.AttentionController{Tracker: tracker}).Register(r)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func TestReportAttentionFromDesktops(t *testing.T) {
	for _, credential := range []requestscope.Credential{
		{}, // the desktop on this machine, over loopback
		{Kind: requestscope.CredentialAccount},
		{Kind: requestscope.CredentialPassword},
	} {
		tracker := &fakeAttention{}
		rec := serveAttention(t, tracker, credential, http.MethodPut, "/attention/desk-1", `{"attended":true,"ttlSeconds":60}`, nil)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("%q: status = %d, body %s", credential.Kind, rec.Code, rec.Body)
		}
		want := attentionReport{"desk-1", true, time.Minute}
		if len(tracker.reports) != 1 || tracker.reports[0] != want {
			t.Fatalf("%q: reports = %+v, want %+v", credential.Kind, tracker.reports, want)
		}
	}
}

func TestReportAttentionWithoutTTLLeavesTheDefault(t *testing.T) {
	tracker := &fakeAttention{}
	rec := serveAttention(t, tracker, requestscope.Credential{}, http.MethodPut, "/attention/desk-1", `{"attended":false}`, nil)
	if rec.Code != http.StatusNoContent || len(tracker.reports) != 1 || tracker.reports[0] != (attentionReport{"desk-1", false, 0}) {
		t.Fatalf("status = %d, reports = %+v", rec.Code, tracker.reports)
	}
}

func TestForgetAttention(t *testing.T) {
	tracker := &fakeAttention{}
	rec := serveAttention(t, tracker, requestscope.Credential{Kind: requestscope.CredentialAccount}, http.MethodDelete, "/attention/desk-1", "", nil)
	if rec.Code != http.StatusNoContent || len(tracker.forgot) != 1 || tracker.forgot[0] != "desk-1" {
		t.Fatalf("status = %d, forgot = %v", rec.Code, tracker.forgot)
	}
}

// Callers that never report attention are turned away, so none does by
// mistake. The shared password and account token are accepted whoever holds
// them (see fromDesktop), and are covered by TestReportAttentionFromDesktops.
func TestAttentionRefusesPhonesAndAgents(t *testing.T) {
	cases := map[string]struct {
		credential requestscope.Credential
		header     map[string]string
	}{
		"phone":        {credential: requestscope.Credential{Kind: requestscope.CredentialDevice, DeviceID: "d1"}},
		"agent token":  {credential: requestscope.Credential{Kind: requestscope.CredentialAgent, TokenID: "t1"}},
		"pairing code": {credential: requestscope.Credential{Kind: requestscope.CredentialPairingCode}},
		"agent cli":    {header: map[string]string{caller.Header: "ao-1"}},
	}
	for name, tc := range cases {
		for _, method := range []string{http.MethodPut, http.MethodDelete} {
			tracker := &fakeAttention{}
			rec := serveAttention(t, tracker, tc.credential, method, "/attention/desk-1", `{"attended":true}`, tc.header)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s: status = %d, want 403", name, method, rec.Code)
			}
			if len(tracker.reports)+len(tracker.forgot) != 0 {
				t.Fatalf("%s %s: tracker changed", name, method)
			}
		}
	}
}

func TestReportAttentionRejectsBadInput(t *testing.T) {
	cases := map[string]struct{ path, body string }{
		"bad json":      {"/attention/desk-1", `{`},
		"negative ttl":  {"/attention/desk-1", `{"attended":true,"ttlSeconds":-1}`},
		"long id":       {"/attention/" + strings.Repeat("x", 129), `{"attended":true}`},
		"no attended":   {"/attention/desk-1", `{}`},
		"null attended": {"/attention/desk-1", `{"attended":null}`},
		"no enabled":    {"/attention/desk-1", `{"attended":true,"notifications":{"mutedKinds":["pr_merged"]}}`},
		"null enabled":  {"/attention/desk-1", `{"attended":true,"notifications":{"enabled":null}}`},
		"empty kind":    {"/attention/desk-1", `{"attended":true,"notifications":{"enabled":true,"mutedKinds":[""]}}`},
		"long kind":     {"/attention/desk-1", `{"attended":true,"notifications":{"enabled":true,"mutedKinds":["` + strings.Repeat("k", 65) + `"]}}`},
		"many kinds":    {"/attention/desk-1", `{"attended":true,"notifications":{"enabled":true,"mutedKinds":[` + strings.TrimSuffix(strings.Repeat(`"k",`, 33), ",") + `]}}`},
	}
	for name, tc := range cases {
		tracker := &fakeAttention{}
		rec := serveAttention(t, tracker, requestscope.Credential{}, http.MethodPut, tc.path, tc.body, nil)
		if rec.Code != http.StatusBadRequest || len(tracker.reports) != 0 {
			t.Fatalf("%s: status = %d, reports = %+v", name, rec.Code, tracker.reports)
		}
	}
}

func TestAttentionWithoutTrackerIsNotImplemented(t *testing.T) {
	rec := serveAttention(t, nil, requestscope.Credential{}, http.MethodPut, "/attention/desk-1", `{"attended":true}`, nil)
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501", rec.Code)
	}
}

// A huge ttlSeconds must not overflow into a short lease past the cap.
func TestReportAttentionClampsTTLBeforeConverting(t *testing.T) {
	tracker := &fakeAttention{}
	rec := serveAttention(t, tracker, requestscope.Credential{}, http.MethodPut, "/attention/desk-1", `{"attended":true,"ttlSeconds":18446744074}`, nil)
	if rec.Code != http.StatusNoContent || len(tracker.reports) != 1 || tracker.reports[0].ttl != attention.MaxTTL {
		t.Fatalf("status = %d, reports = %+v, want ttl %v", rec.Code, tracker.reports, attention.MaxTTL)
	}
}

func TestReportAttentionPassesWhatTheDesktopShows(t *testing.T) {
	cases := map[string]struct {
		body string
		want attention.Shows
	}{
		"omitted":      {`{"attended":true}`, attention.Shows{}},
		"muted kinds":  {`{"attended":true,"notifications":{"enabled":true,"mutedKinds":["pr_merged","other"]}}`, attention.Shows{MutedKinds: []string{"pr_merged", "other"}}},
		"showing none": {`{"attended":true,"notifications":{"enabled":false}}`, attention.Shows{None: true}},
	}
	for name, tc := range cases {
		tracker := &fakeAttention{}
		rec := serveAttention(t, tracker, requestscope.Credential{}, http.MethodPut, "/attention/desk-1", tc.body, nil)
		if rec.Code != http.StatusNoContent || len(tracker.shows) != 1 {
			t.Fatalf("%s: status = %d, body %s", name, rec.Code, rec.Body)
		}
		got := tracker.shows[0]
		if got.None != tc.want.None || !slices.Equal(got.MutedKinds, tc.want.MutedKinds) {
			t.Fatalf("%s: shows = %+v, want %+v", name, got, tc.want)
		}
	}
}
