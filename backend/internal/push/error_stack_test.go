package push

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(server.Close)
	client := NewExpoClient("")
	client.sendURL = server.URL
	_, err := client.sendBatch(context.Background(), []Message{{}})
	errorstest.RequireOriginStack(t, err, "push")
}
