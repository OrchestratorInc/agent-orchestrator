package codexappserver

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/commanddetail"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type codexOnly struct{ ports.ChatDriver }

func (c codexOnly) Driver(domain.AgentHarness) (ports.ChatDriver, error) { return c, nil }
func (codexOnly) SupportsChat(domain.AgentHarness) bool                  { return true }

// Probe leaves the scripted server's only connection to Start.
func (codexOnly) Probe(context.Context) (ports.ChatCapabilities, error) {
	return capabilities(), nil
}

// Item shapes captured from codex-cli 0.177.1: an isError result arrives as status
// "failed" with error null, and _meta is passed through.
func TestCodexBrowserRunSurvivesSaveAndReload(t *testing.T) {
	const savedTextLimit = 272 * 1024 // codexreader.maxBrowserRunTextBytes
	engineFull := strings.Repeat("é", 128*1024) + "\n... [output truncated]"
	text := func(s string) string {
		raw, _ := json.Marshal(map[string]string{"type": "text", "text": s})
		return string(raw)
	}
	image := `{"type":"image","mimeType":"image/png","data":"` + strings.Repeat("A", 20_000) + `"}`
	cases := []struct {
		tool, status, content, meta string
		want                        domain.ActivityStatus
		output                      string
		cut                         bool
	}{
		{"browser_run", "failed", text("BrowserEngineError: ref is stale"), "null", domain.ActivityStatusFailed, "", false},
		{"browser_run", "failed", text(strings.Repeat("a", 13232)) + "," + text("BrowserEngineError: x"), "null", domain.ActivityStatusFailed, strings.Repeat("a", 13232) + "\nBrowserEngineError: x", false},
		{"browser_run", "failed", text("The user still has control."), `{"ao/userControl":"held"}`, domain.ActivityStatusCompleted, "", false},
		{"browser_run", "failed", text("rows: 3") + "," + text("BrowserEngineError: x"), "null", domain.ActivityStatusFailed, "", false},
		{"browser_run", "completed", text("Oops! Error, isError true, status failed"), "null", domain.ActivityStatusCompleted, "", false},
		{"browser_run", "completed", text("Oops! Error\n" + strings.Repeat("d", 9*1024)), "null", domain.ActivityStatusCompleted, "Oops! Error\n" + strings.Repeat("d", 9*1024), false},
		{"browser_run", "completed", text(engineFull) + "," + image, "null", domain.ActivityStatusCompleted, engineFull + "\n[image image/png]", false},
		{"browser_run", "completed", text(strings.Repeat("b", savedTextLimit+1)), "null", domain.ActivityStatusCompleted, strings.Repeat("b", savedTextLimit), true},
		{"dump", "failed", text(strings.Repeat("c", 13232)), `{"ao/userControl":"held"}`, domain.ActivityStatusFailed, "", false},
	}

	ctx, dir := context.Background(), t.TempDir()
	st := sqlitetest.MustOpenAt(t, dir)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: dir, RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	session, err := st.CreateSession(ctx, domain.SessionRecord{ID: "p-1", ProjectID: "p", Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	driver, srv := newTestDriver(t)
	svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Drivers: codexOnly{driver}, Log: slog.New(slog.DiscardHandler),
		NewID: rand.Text, Now: time.Now})
	ctrl, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: session.ID, ProjectID: "p", Harness: domain.HarnessCodex, WorkspacePath: dir})
	if err != nil {
		t.Fatal(err)
	}
	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	for i, c := range cases {
		head := fmt.Sprintf(`"params":{"threadId":"thread-1","turnId":"turn-1","item":{"type":"mcpToolCall","id":"i%d","server":"ao","tool":%q,"arguments":{},"error":null`, i, c.tool)
		srv.push(`{"method":"item/started",` + head + `,"status":"inProgress","result":null}}}`)
		srv.push(`{"method":"item/completed",` + head + `,"status":"` + c.status + `","result":{"content":[` + c.content + `],"structuredContent":null,"_meta":` + c.meta + `}}}}`)
	}
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed","items":[]}}}`)
	settled := func(st *sqlite.Store) []domain.ConversationActivity {
		rows, err := st.LoadConversationSnapshot(ctx, ctrl.ConversationID())
		if err != nil {
			t.Fatal(err)
		}
		if len(rows.Turns) != 1 || rows.Turns[0].State != domain.TurnStateCompleted {
			return nil
		}
		return rows.Activities
	}
	for deadline := time.Now().Add(5 * time.Second); settled(st) == nil; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("turn never settled")
		}
	}
	_ = svc.Stop(ctx, session.ID)
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := sqlite.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reopened.Close() }()

	rows := settled(reopened)
	if len(rows) != len(cases) {
		t.Fatalf("reloaded %d rows, want %d", len(rows), len(cases))
	}
	for i, c := range cases {
		var detail map[string]any
		if err := json.Unmarshal(rows[i].Detail, &detail); err != nil {
			t.Fatal(err)
		}
		output, _ := detail["output"].(string)
		if rows[i].Status != c.want || output != c.output || (detail["outputTruncated"] == true) != c.cut {
			t.Errorf("case %d: status %q, %d output bytes, truncated=%v; want %q, %d, %v",
				i, rows[i].Status, len(output), detail["outputTruncated"], c.want, len(c.output), c.cut)
		}
		if result, _ := json.Marshal(detail["result"]); c.tool == "browser_run" && c.output == "" {
			var want any
			_ = json.Unmarshal([]byte("["+c.content+"]"), &want)
			if blocks, _ := json.Marshal(want); !strings.Contains(string(result), string(blocks)) {
				t.Errorf("case %d: small result was not kept whole: %s", i, result)
			}
		}
		if c.tool != "browser_run" && len(rows[i].Detail) > commanddetail.MaxToolPayloadChars {
			t.Errorf("case %d: another tool stored %d bytes", i, len(rows[i].Detail))
		}
	}
}
