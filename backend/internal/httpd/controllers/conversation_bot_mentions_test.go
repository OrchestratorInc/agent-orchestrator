package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/botmention"
)

type refusingBots struct{ delivered int }

func (b *refusingBots) Prepare(context.Context, domain.SessionID, string, []botmention.Mention) (botmention.Plan, error) {
	return botmention.Plan{}, apierr.Conflict("BOT_PAUSED", "Bo is paused.", nil)
}

func (b *refusingBots) Deliver(context.Context, botmention.Plan, string) { b.delivered++ }

func (b *refusingBots) PendingCloud(context.Context) ([]domain.BotMention, error) { return nil, nil }

func (b *refusingBots) RecordCloud(context.Context, domain.SessionID, string, domain.ProjectID, botmention.CloudOutcome) error {
	b.delivered++
	return nil
}

func TestRefusedBotMentionSendsNothing(t *testing.T) {
	bots := &refusingBots{}
	router := chi.NewRouter()
	(&controllers.ConversationsController{Svc: &fakeConversationService{}, BotMentions: bots}).Register(router)
	for name, tc := range map[string]struct {
		path, body, code string
		status           int
	}{
		"paused bot":  {"/sessions/ao-1/conversation/messages", `{"text":"@Bo hi","clientMessageId":"m1","botMentions":[{"projectId":"web"}]}`, "BOT_PAUSED", http.StatusConflict},
		"attachment":  {"/sessions/ao-1/conversation/messages", `{"text":"@Bo hi","clientMessageId":"m1","botMentions":[{"projectId":"web"}],"attachments":[{"mimeType":"image/png","data":"iVBORw0KGgo="}]}`, "BOT_MENTION_ATTACHMENTS", http.StatusBadRequest},
		"with switch": {"/sessions/ao-1/provider-switch", `{"targetHarness":"codex","idempotencyKey":"k","message":{"text":"@Bo hi","botMentions":[{"projectId":"web"}]}}`, "BOT_MENTIONS_UNSUPPORTED", http.StatusBadRequest},
	} {
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body)))
		if recorder.Code != tc.status || !strings.Contains(recorder.Body.String(), tc.code) {
			t.Fatalf("%s: %d %s", name, recorder.Code, recorder.Body.String())
		}
	}
	for path, body := range map[string]string{
		"/sessions/ao-1/conversation/messages": `{"text":"@Bo hi","clientMessageId":"m1","botMentions":[{"projectId":"web"}]}`,
		"/cloud-bot-mentions":                  `{"sessionId":"ao-1","clientMessageId":"m1","projectId":"web","status":"answered","text":"Forged"}`,
	} {
		request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, request.WithContext(access.WithCaller(request.Context(), access.Caller{Kind: access.CallerSession, ID: "ao-2"})))
		if recorder.Code != http.StatusForbidden || !strings.Contains(recorder.Body.String(), "BOT_MENTIONS_USER_ONLY") {
			t.Fatalf("agent session on %s: %d %s", path, recorder.Code, recorder.Body.String())
		}
	}
	if bots.delivered != 0 {
		t.Fatal("a refused message was delivered")
	}
}

type acceptingBots struct{ refusingBots }

func (b *acceptingBots) Prepare(context.Context, domain.SessionID, string, []botmention.Mention) (botmention.Plan, error) {
	return botmention.Plan{}, nil
}

func TestPickedBotsArePartOfTheMessageIdentity(t *testing.T) {
	svc := &fakeConversationService{}
	router := chi.NewRouter()
	(&controllers.ConversationsController{Svc: svc, BotMentions: &acceptingBots{}}).Register(router)
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/sessions/ao-1/conversation/messages",
		strings.NewReader(`{"text":"@Bo hi","clientMessageId":"m1","botMentions":[{"projectId":"web"},{"projectId":"docs"},{"projectId":"web"}]}`)))
	if got := svc.sent.MentionedProjectIDs; !slices.Equal(got, []domain.ProjectID{"docs", "web"}) {
		t.Fatalf("mentioned = %v", got)
	}
}
