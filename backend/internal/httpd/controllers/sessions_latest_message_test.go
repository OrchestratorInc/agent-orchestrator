package controllers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestLatestMessageLineReadsFirstPlainLine(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"", ""},
		{"\n\n  \n", ""},
		{"## Done\n\nAll **green** now", "Done"},
		{"```go\nfunc x() {}\n```", "func x() {}"},
		{"> - Fixed `ao report`   spacing", "Fixed ao report spacing"},
		{"\x1b[31mred\x1b[0m", "[31mred[0m"},
		{strings.Repeat("a", 400), strings.Repeat("a", latestMessageMaxRunes-1) + "…"},
	} {
		if got := latestMessageLine(tc.in, nil); got != tc.want {
			t.Errorf("latestMessageLine(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

type fakeLatestMessages struct {
	texts map[domain.SessionID]string
	err   error
	asked []domain.SessionID
}

func (f *fakeLatestMessages) SessionLatestMessages(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	f.asked = append(f.asked, ids...)
	return f.texts, f.err
}

// Only chat sessions are looked up, and a failed read keeps each row's own
// metadata line instead of failing the list.
func TestWithLatestMessagesFillsChatRows(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/api/v1/sessions", nil)
	views := func() []SessionView {
		chat := SessionView{LatestMessage: "from hooks"}
		chat.ID, chat.Mode = "chat-1", domain.SessionModeChat
		tui := SessionView{LatestMessage: "terminal reply"}
		tui.ID, tui.Mode = "tui-1", domain.SessionModeTUI
		return []SessionView{chat, tui}
	}

	reader := &fakeLatestMessages{texts: map[domain.SessionID]string{"chat-1": "# Shipped\nmore", "tui-1": "ignored"}}
	got := (&SessionsController{LatestMessages: reader}).withLatestMessages(r, views())
	if got[0].LatestMessage != "Shipped" || got[1].LatestMessage != "terminal reply" {
		t.Fatalf("lines = %q, %q", got[0].LatestMessage, got[1].LatestMessage)
	}
	if len(reader.asked) != 1 || reader.asked[0] != "chat-1" {
		t.Fatalf("asked = %v, want only the chat session", reader.asked)
	}

	failing := &fakeLatestMessages{err: errors.New("db closed")}
	got = (&SessionsController{LatestMessages: failing}).withLatestMessages(r, views())
	if got[0].LatestMessage != "from hooks" {
		t.Fatalf("failed read line = %q, want the metadata line", got[0].LatestMessage)
	}
}

type fakeSessionRecords struct{ SessionService }

func (fakeSessionRecords) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	return domain.SessionRecord{ID: id, ProjectID: "other", DisplayName: "Secret __init__"}, nil
}

func TestWithLatestMessagesNamesOnlySessionsTheGrantReaches(t *testing.T) {
	reader := &fakeLatestMessages{texts: map[domain.SessionID]string{"chat-1": "**ao://sessions/other/other-1** is done"}}
	for _, tc := range []struct {
		projects []string
		want     string
	}{
		{nil, "Secret __init__ is done"},
		{[]string{"mine"}, "a session is done"},
		{[]string{"mine", "other"}, "Secret __init__ is done"},
	} {
		chat := SessionView{}
		chat.ID, chat.Mode = "chat-1", domain.SessionModeChat
		r := httptest.NewRequest(http.MethodGet, "/api/v1/sessions", nil)
		r = r.WithContext(access.WithCaller(r.Context(), access.Caller{Kind: access.CallerToken, Grant: &access.Grant{Level: access.LevelRead, Projects: tc.projects}}))
		got := (&SessionsController{Svc: fakeSessionRecords{}, LatestMessages: reader}).withLatestMessages(r, []SessionView{chat})
		if got[0].LatestMessage != tc.want {
			t.Errorf("grant for %v: latest message = %q, want %q", tc.projects, got[0].LatestMessage, tc.want)
		}
	}
}
