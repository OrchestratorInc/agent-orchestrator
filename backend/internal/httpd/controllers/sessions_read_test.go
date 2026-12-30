package controllers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeReadStates struct {
	states map[domain.SessionID]domain.SessionReadState
	err    error
}

func (f *fakeReadStates) SessionReadStates(context.Context, []domain.SessionID) (map[domain.SessionID]domain.SessionReadState, error) {
	return f.states, f.err
}

func (f *fakeReadStates) MarkSessionRead(context.Context, domain.SessionID, time.Time) error {
	return nil
}

func (f *fakeReadStates) MarkSessionUnread(context.Context, domain.SessionID) error { return nil }

func (f *fakeReadStates) MarkSessionViewed(context.Context, domain.SessionID, time.Time) error {
	return nil
}

func TestWithReadStatesFillsRows(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/api/v1/sessions", nil)
	replied := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	views := func() []SessionView {
		unread, read, never := SessionView{}, SessionView{}, SessionView{}
		unread.ID, read.ID, never.ID = "unread-1", "read-1", "never-1"
		return []SessionView{unread, read, never}
	}
	reader := &fakeReadStates{states: map[domain.SessionID]domain.SessionReadState{
		"unread-1": {ReplyAt: replied},
		"read-1":   {ReplyAt: replied, ReadAt: replied},
	}}
	got, err := (&SessionsController{ReadStates: reader}).withReadStates(r, views())
	if err != nil {
		t.Fatalf("withReadStates: %v", err)
	}
	if !got[0].Unread || got[0].ReplyAt == nil || !got[0].ReplyAt.Equal(replied) || got[0].ReadAt != nil {
		t.Fatalf("unread row = %+v", got[0])
	}
	if got[1].Unread || got[1].ReadAt == nil {
		t.Fatalf("read row = %+v", got[1])
	}
	if got[2].Unread || got[2].ReplyAt != nil || got[2].ReadAt != nil {
		t.Fatalf("a session that never replied carries nothing: %+v", got[2])
	}

	failing := &fakeReadStates{err: errors.New("db closed")}
	if _, err := (&SessionsController{ReadStates: failing}).withReadStates(r, views()); err == nil {
		t.Fatal("a failed lookup must be an error, not rows that look read")
	}
}

func TestMarkSessionReadRequestNeedsExactlyOneChange(t *testing.T) {
	at := time.Now()
	for _, tc := range []struct {
		name string
		in   MarkSessionReadRequest
		ok   bool
	}{
		{"read up to", MarkSessionReadRequest{UpTo: &at}, true},
		{"unread", MarkSessionReadRequest{Unread: true}, true},
		{"viewed", MarkSessionReadRequest{Viewed: true}, true},
		{"neither", MarkSessionReadRequest{}, false},
		{"both", MarkSessionReadRequest{UpTo: &at, Unread: true}, false},
	} {
		if got := tc.in.valid(); got != tc.ok {
			t.Errorf("%s: valid() = %v, want %v", tc.name, got, tc.ok)
		}
	}
}
