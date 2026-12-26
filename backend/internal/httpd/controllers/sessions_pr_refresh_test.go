package controllers_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakePRRefresher struct{ got []domain.SessionID }

func (f *fakePRRefresher) RequestSessionRefresh(id domain.SessionID) { f.got = append(f.got, id) }

type stubActivity struct{ applied int }

func (a *stubActivity) ApplyActivitySignal(context.Context, domain.SessionID, ports.ActivitySignal) error {
	a.applied++
	return nil
}

func TestSessionsAPI_ActivityRequestsPRRefreshOnlyWhenFlagged(t *testing.T) {
	refresh := &fakePRRefresher{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Activity: &stubActivity{}, PRRefresh: refresh}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	for _, body := range []string{`{"state":"active"}`, `{"state":"active","prMayHaveChanged":true}`} {
		if got, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/activity", body); status != http.StatusOK {
			t.Fatalf("activity = %d; body=%s", status, got)
		}
	}
	if len(refresh.got) != 1 || refresh.got[0] != "ao-1" {
		t.Fatalf("refreshes = %v, want one for ao-1", refresh.got)
	}
}

type fakeCreatedPRClaimer struct {
	session domain.SessionID
	urls    []string
}

func (f *fakeCreatedPRClaimer) ClaimCreatedPRs(id domain.SessionID, urls []string) {
	f.session, f.urls = id, append(f.urls, urls...)
}

func TestSessionsAPI_ActivityHandsCreatedPRsToTheClaimer(t *testing.T) {
	claimer := &fakeCreatedPRClaimer{}
	activity := &stubActivity{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Activity: activity, CreatedPRs: claimer}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	for _, body := range []string{
		`{"state":"active","prMayHaveChanged":true}`,
		`{"state":"active","prMayHaveChanged":true,"createdPRs":["https://github.com/acme/repo/pull/6"]}`,
		`{"prMayHaveChanged":true,"createdPRs":[" https://github.com/acme/repo/pull/7 ","","https://github.com/acme/repo/pull/8"]}`,
	} {
		if got, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/activity", body); status != http.StatusOK {
			t.Fatalf("activity = %d; body=%s", status, got)
		}
	}
	if activity.applied != 2 {
		t.Fatalf("applied %d signals; the created-PR hint must not change activity", activity.applied)
	}
	want := []string{"https://github.com/acme/repo/pull/6", "https://github.com/acme/repo/pull/7", "https://github.com/acme/repo/pull/8"}
	if claimer.session != "ao-1" || !slices.Equal(claimer.urls, want) {
		t.Fatalf("claimed %v for %q, want %v for ao-1", claimer.urls, claimer.session, want)
	}
}
