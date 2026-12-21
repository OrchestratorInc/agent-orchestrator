package github

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestWatchedPRCurrentChecks(t *testing.T) {
	checks := []any{actionsCheckRun("Go", "lint", "FAILURE", 1), actionsCheckRun("Go", "lint", "SUCCESS", 2)}
	rollup := map[string]any{"state": "FAILURE", "contexts": map[string]any{"nodes": checks}}
	commit := map[string]any{"commit": map[string]any{"statusCheckRollup": rollup}}
	pr := map[string]any{"commits": map[string]any{"nodes": []any{commit}}}
	if got := watchedPR(pr).CI; got != ports.WatchedCIPassed {
		t.Fatal(got)
	}
}

func TestWatchedThreadsCursor(t *testing.T) {
	page := watchedThreads(map[string]any{"totalCount": float64(101), "nodes": make([]any, 100), "pageInfo": map[string]any{"hasPreviousPage": true, "startCursor": "older"}})
	if !page.Partial || page.Before != "older" || page.Read != 100 || page.Total != 101 {
		t.Fatal(page)
	}
}
