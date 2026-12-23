package findingstest_test

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/scm/github"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings/findingstest"
)

// The daemon's own store and GitHub reader give the recorded results.

func TestInbox(t *testing.T) {
	findingstest.Inbox(t, func(t *testing.T) func(func(*orchestratorfindings.Inbox) error) error {
		store := sqlitetest.MustOpen(t)
		if err := store.UpsertProject(t.Context(), domain.ProjectRecord{ID: "acme", Path: "/acme", RegisteredAt: time.Unix(0, 0)}); err != nil {
			t.Fatal(err)
		}
		return func(change func(*orchestratorfindings.Inbox) error) error {
			return store.UpdateFindingInbox(t.Context(), "acme", change)
		}
	})
}

func TestScans(t *testing.T) {
	findingstest.Scans(t, func(t *testing.T, baseURL string) orchestratorfindings.GitHub {
		reader, err := github.NewScanReader(github.ProviderOptions{Token: github.StaticTokenSource("test"), RESTBase: baseURL, GraphQLURL: baseURL + "/graphql"})
		if err != nil {
			t.Fatal(err)
		}
		return reader
	})
}
