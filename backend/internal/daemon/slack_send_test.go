package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

func TestSendSlackMessageSaysWhetherItWasSent(t *testing.T) {
	hash := strings.Repeat("a", 64)
	for _, tc := range []struct {
		name, hash, body string
		status           int
		to, code         string
	}{
		{"sent", hash, `{"to":"#dev"}`, http.StatusOK, "#dev", ""},
		{"AO Cloud says why not", hash, `{"code":"SLACK_NOT_IN_CHANNEL","message":"Not sent."}`, http.StatusConflict, "", "SLACK_NOT_IN_CHANNEL"},
		{"no account lists this computer", hash, `{"code":"unauthorized"}`, http.StatusUnauthorized, "", "SLACK_COMPUTER_NOT_LINKED"},
		{"never linked", "", "", 0, "", "SLACK_COMPUTER_NOT_LINKED"},
		{"older AO Cloud", hash, "404 page not found", http.StatusNotFound, "", "SLACK_SEND_UNAVAILABLE"},
		{"refused", hash, `{"code":"invalid_request"}`, http.StatusBadRequest, "", "SLACK_SEND_REFUSED"},
		{"proxy gave up", hash, "", http.StatusGatewayTimeout, "", "SLACK_UNCONFIRMED"},
		{"unreadable answer", hash, "{", http.StatusOK, "", "SLACK_UNCONFIRMED"},
		{"connection lost", hash, "", 0, "", "SLACK_UNCONFIRMED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := mobilebridge.Path(t.TempDir())
			if err := mobilebridge.Save(path, mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: tc.hash}); err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.status == 0 {
					panic(http.ErrAbortHandler)
				}
				var got map[string]string
				if err := json.NewDecoder(r.Body).Decode(&got); err != nil || got["id"] != "m1" || got["projectId"] != "p1" || got["to"] != "dev" || got["text"] != "It works" {
					t.Errorf("body = %v, %v", got, err)
				}
				if r.Method != http.MethodPost || r.URL.Path != "/api/cloud/v1/remote-hosts/h_test/slack-messages" ||
					r.Header.Get("Authorization") != "Bearer "+hash || !strings.Contains(r.Header.Get("X-AO-Host-Signature"), ".") {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			to, err := sendSlackMessage(context.Background(), srv.Client(), srv.URL, "h_test", path, "p1", domain.SlackSent{ID: "m1", To: "dev", Text: "It works"})
			var refused *apierr.Error
			errors.As(err, &refused)
			if to != tc.to || (err == nil) != (tc.code == "") || (refused != nil && refused.Code != tc.code) {
				t.Fatalf("got %q, %v; want %q, %q", to, err, tc.to, tc.code)
			}
		})
	}

	path := mobilebridge.Path(t.TempDir())
	if err := mobilebridge.Save(path, mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: hash}); err != nil {
		t.Fatal(err)
	}
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	_, err := sendSlackMessage(context.Background(), http.DefaultClient, gone.URL, "h_test", path, "p1", domain.SlackSent{ID: "m1", To: "me", Text: "x"})
	var refused *apierr.Error
	if !errors.As(err, &refused) || refused.Code != "SLACK_CLOUD_UNREACHABLE" {
		t.Fatalf("unreachable = %v", err)
	}
}
