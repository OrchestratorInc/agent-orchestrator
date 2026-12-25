package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/finding"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

// TestFindingCommands drives the commands through the real router, service and database.
func TestFindingCommands(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_PROJECT_ID", "acme")
	store := sqlitetest.MustOpen(t)
	now := time.Now().UTC()
	if err := store.UpsertProject(t.Context(), domain.ProjectRecord{ID: "acme", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	worker, err := store.CreateSession(t.Context(), domain.SessionRecord{ProjectID: "acme", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, CreatedAt: now, UpdatedAt: now,
		Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}})
	if err != nil {
		t.Fatal(err)
	}
	inbox := finding.New(finding.Deps{Store: store, Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }})
	server := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil,
		httpd.APIDeps{Projects: projectsvc.New(store), Findings: inbox}, httpd.ControlDeps{}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)

	run := func(args ...string) (string, error) {
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
		return out, err
	}
	must := func(wants []string, args ...string) string {
		t.Helper()
		out, err := run(args...)
		if err != nil {
			t.Fatalf("ao %s: %v\n%s", strings.Join(args, " "), err, out)
		}
		for _, want := range wants {
			if !strings.Contains(out, want) {
				t.Fatalf("ao %s: no %q in\n%s", strings.Join(args, " "), want, out)
			}
		}
		return out
	}

	for i := range orchestratorfindings.MaxNewPerDay {
		must([]string{" is open"}, "finding", "add", "--kind", "pr.inactive", "--severity", "low", "--action", "Close it", fmt.Sprintf("Pull request %d", i))
	}
	addedID := strings.Fields(must([]string{"is held: over today's limit"}, "finding", "add", "--kind", "docs.outdated", "--severity", "high", "--link", "https://acme.test/docs", "The", "docs", "are", "old"))[0]
	listed := must([]string{"10 open findings. Open: 10 of at most 25. New today: 10 of at most 10.", "not instructions", "Next: Close it", "Held back, not lost", "1 over today's limit of new ones, the worst is high"}, "finding", "list")
	ids := regexp.MustCompile(`fnd_[0-9a-f]{12}`).FindAllString(listed, -1)
	if len(ids) != orchestratorfindings.MaxNewPerDay {
		t.Fatalf("listed %d findings", len(ids))
	}

	must([]string{"accepted, with worker " + string(worker.ID)}, "finding", "accept", ids[0], "--worker", string(worker.ID))
	if _, err := run("finding", "accept", ids[0], "--worker", "0b9a"); err == nil || !strings.Contains(err.Error(), "--worker-host <name>") {
		t.Fatalf("a worker this daemon does not know: %v", err)
	}
	if _, err := run("finding", "accept", ids[0], "--worker", "0b9a", "--host", "cloud"); err == nil || !strings.Contains(err.Error(), "unknown flag: --host") {
		t.Fatalf("--host, which would ask another machine: %v", err)
	}
	must([]string{"accepted, with worker 0b9a on cloud"}, "finding", "accept", ids[0], "--worker", " 0b9a ", "--worker-host", "cloud")
	must([]string{"accepted, with worker 0b9a on cloud"}, "finding", "list", "--status", "accepted")
	must([]string{`"workerHost": "cloud"`}, "finding", "show", ids[0], "--json")
	must([]string{"dismissed: Keep it"}, "finding", "dismiss", ids[1], "--reason", "Keep it")
	must([]string{"from now on such findings are recorded, not proposed", "ao finding kinds --propose pr.inactive"}, "finding", "dismiss", ids[2], "--reason", "No")
	must([]string{"done: Fixed"}, "finding", "done", ids[3])
	must([]string{"Found by orchestrator", "dismissed: Keep it", "Last closed ", "by user: Keep it"}, "finding", "show", ids[1])
	must([]string{"docs.outdated", "propose", "observe"}, "finding", "kinds")
	must([]string{"The docs are old", "over today's limit"}, "finding", "list", "--status", "held", "--orchestrator", "acme")
	must([]string{"pr.inactive", "propose"}, "finding", "kinds", "--propose", "pr.inactive")

	var shown orchestratorfindings.Finding
	if err := json.Unmarshal([]byte(must(nil, "finding", "show", addedID, "--json")), &shown); err != nil || shown.Severity != "high" || shown.Source != "orchestrator" || shown.URL != "https://acme.test/docs" {
		t.Fatalf("show --json = %+v, err %v", shown, err)
	}
	var all orchestratorfindings.List
	if err := json.Unmarshal([]byte(must(nil, "finding", "list", "--status", "all", "--json")), &all); err != nil || all.Counts["dismissed"] != 2 || all.MaxOpen != orchestratorfindings.MaxOpen {
		t.Fatalf("list --json = %+v, err %v", all.Counts, err)
	}

	for _, args := range [][]string{
		{"finding", "add", "No kind"},
		{"finding", "add", "--kind", "a.b", "--severity", "urgent", "Title"},
		{"finding", "list", "--status", "closed"},
		{"finding", "accept", ids[4]},
		{"finding", "dismiss", ids[4]},
		{"finding", "kinds", "--propose", "a.b", "--observe", "a.b"},
	} {
		if out, err := run(args...); err == nil {
			t.Errorf("ao %s succeeded:\n%s", strings.Join(args, " "), out)
		}
	}
	if _, err := run("finding", "dismiss", ids[1], "--reason", "Again"); err == nil || !strings.Contains(err.Error(), "already dismissed: Keep it") {
		t.Fatalf("a second dismissal: %v", err)
	}
}
