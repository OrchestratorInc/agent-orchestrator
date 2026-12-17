package store_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	shelltermsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// TestSelectShellTerminalsBySessionID: Session Manager uses this to find and
// close every shell terminal scoped to a session before its worktree is torn
// down, so it must return only that session's rows.
func TestSelectShellTerminalsBySessionID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "portfolio")

	sessA, err := s.CreateSession(ctx, sampleRecord("portfolio"))
	if err != nil {
		t.Fatalf("create session a: %v", err)
	}
	sessB, err := s.CreateSession(ctx, sampleRecord("portfolio"))
	if err != nil {
		t.Fatalf("create session b: %v", err)
	}

	recA1 := shellTerminalRecord("shellterm-a1", "run-1")
	recA1.SessionID = sessA.ID
	recA1.PreviewCapabilityVerifier = "preview-verifier-a1"
	recA2 := shellTerminalRecord("shellterm-a2", "run-1")
	recA2.SessionID = sessA.ID
	recB := shellTerminalRecord("shellterm-b", "run-1")
	recB.SessionID = sessB.ID
	for _, rec := range []shelltermsvc.ShellTerminalRecord{recA1, recA2, recB} {
		if err := s.InsertShellTerminal(ctx, rec); err != nil {
			t.Fatalf("insert %s: %v", rec.HandleID, err)
		}
	}

	got, err := s.SelectShellTerminalsBySessionID(ctx, sessA.ID)
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("terminals = %+v, want only session a's two shells", got)
	}
	for _, rec := range got {
		if rec.SessionID != sessA.ID {
			t.Errorf("terminal %s session id = %q, want %q", rec.HandleID, rec.SessionID, sessA.ID)
		}
		if rec.HandleID == recA1.HandleID && rec.PreviewCapabilityVerifier != recA1.PreviewCapabilityVerifier {
			t.Errorf("preview verifier = %q, want %q", rec.PreviewCapabilityVerifier, recA1.PreviewCapabilityVerifier)
		}
	}
}

func shellTerminalRecord(handleID, appRunID string) shelltermsvc.ShellTerminalRecord {
	return shelltermsvc.ShellTerminalRecord{
		HandleID:   handleID,
		WorkingDir: "/repos/portfolio",
		Title:      "portfolio",
		AppRunID:   appRunID,
		CreatedAt:  time.Now().UTC().Truncate(time.Second),
	}
}

func TestRenameShellTerminalCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "portfolio")
	session, err := s.CreateSession(ctx, sampleRecord("portfolio"))
	if err != nil {
		t.Fatal(err)
	}
	rec := shellTerminalRecord("shellterm-a", "run-1")
	rec.SessionID = session.ID
	if err := s.InsertShellTerminal(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateShellTerminalAppTitle(ctx, rec.HandleID, "Program title"); err != nil {
		t.Fatal(err)
	}

	for _, step := range []struct {
		name, title string
		wantEvents  int
	}{
		{"make stored title explicit", rec.Title, 1},
		{"change explicit title", "Deploy", 1},
		{"repeat explicit title", "Deploy", 0},
	} {
		t.Run(step.name, func(t *testing.T) {
			seq, err := s.LatestSeq(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if got, found, err := s.UpdateShellTerminalTitle(ctx, rec.HandleID, step.title); err != nil || !found || got.Title != step.title || !got.TitleExplicit {
				t.Fatalf("rename = %+v, found = %v, err = %v", got, found, err)
			}
			events, err := s.EventsAfter(ctx, seq, 2)
			if err != nil || len(events) != step.wantEvents {
				t.Fatalf("events = %+v, err = %v; want %d events", events, err, step.wantEvents)
			}
			if step.wantEvents == 0 {
				return
			}
			event := events[0]
			var payload map[string]string
			if err := json.Unmarshal(event.Payload, &payload); err != nil {
				t.Fatal(err)
			}
			if event.Type != cdc.EventSessionUpdated || event.SessionID != string(session.ID) || event.ProjectID != string(session.ProjectID) ||
				payload["id"] != string(session.ID) || payload["shellTerminalHandleId"] != rec.HandleID {
				t.Fatalf("unexpected shell update: %+v, payload = %v", event, payload)
			}
		})
	}
}

func TestInsertAndSelectShellTerminalsByAppRunID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	if err := s.InsertShellTerminal(ctx, shellTerminalRecord("shellterm-a", "run-1")); err != nil {
		t.Fatalf("insert: %v", err)
	}
	if err := s.InsertShellTerminal(ctx, shellTerminalRecord("shellterm-b", "run-2")); err != nil {
		t.Fatalf("insert: %v", err)
	}

	got, err := s.SelectShellTerminalsByAppRunID(ctx, "run-1")
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if len(got) != 1 || got[0].HandleID != "shellterm-a" {
		t.Fatalf("terminals = %+v, want only run-1's shell", got)
	}
	if got[0].ProjectID != "" {
		t.Errorf("project id = %q, want empty for a project-less shell", got[0].ProjectID)
	}
}

// A shell opened with no project stores NULL, not "" — an empty string would
// violate the projects foreign key.
func TestInsertShellTerminalWithoutProjectStoresNullProjectID(t *testing.T) {
	s := newTestStore(t)
	if err := s.InsertShellTerminal(context.Background(), shellTerminalRecord("shellterm-noproject", "run-1")); err != nil {
		t.Fatalf("insert without project: %v", err)
	}
}

func TestInsertShellTerminalWithProjectRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "portfolio")

	rec := shellTerminalRecord("shellterm-withproject", "run-1")
	rec.ProjectID = "portfolio"
	if err := s.InsertShellTerminal(ctx, rec); err != nil {
		t.Fatalf("insert: %v", err)
	}

	got, err := s.SelectShellTerminalsByAppRunID(ctx, "run-1")
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if len(got) != 1 || got[0].ProjectID != "portfolio" {
		t.Fatalf("terminals = %+v, want project portfolio", got)
	}
}

// TestSelectShellTerminalByHandleID: CloseShellTerminal uses this to learn a
// shell's session id before taking that session's teardown gate.
func TestSelectShellTerminalByHandleID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "portfolio")
	sess, err := s.CreateSession(ctx, sampleRecord("portfolio"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	rec := shellTerminalRecord("shellterm-a", "run-1")
	rec.SessionID = sess.ID
	if err := s.InsertShellTerminal(ctx, rec); err != nil {
		t.Fatalf("insert: %v", err)
	}

	got, found, err := s.SelectShellTerminalByHandleID(ctx, "shellterm-a")
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if !found {
		t.Fatal("found = false, want true for an existing row")
	}
	if got.SessionID != sess.ID {
		t.Errorf("session id = %q, want %q", got.SessionID, sess.ID)
	}
}

func TestSelectShellTerminalByHandleIDReportsMissingRow(t *testing.T) {
	s := newTestStore(t)

	_, found, err := s.SelectShellTerminalByHandleID(context.Background(), "shellterm-missing")
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if found {
		t.Error("found = true, want false for an unknown handle")
	}
}

func TestDeleteShellTerminalByHandleIDReportsWhetherRowExisted(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertShellTerminal(ctx, shellTerminalRecord("shellterm-a", "run-1")); err != nil {
		t.Fatalf("insert: %v", err)
	}

	deleted, err := s.DeleteShellTerminalByHandleID(ctx, "shellterm-a")
	if err != nil {
		t.Fatalf("delete: %v", err)
	}
	if !deleted {
		t.Error("deleted = false, want true for an existing row")
	}

	deleted, err = s.DeleteShellTerminalByHandleID(ctx, "shellterm-a")
	if err != nil {
		t.Fatalf("delete again: %v", err)
	}
	if deleted {
		t.Error("deleted = true on the second call, want false")
	}
}

func TestSelectAndDeleteShellTerminalsFromPreviousAppRuns(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, rec := range []shelltermsvc.ShellTerminalRecord{
		shellTerminalRecord("shellterm-orphan1", "run-crashed"),
		shellTerminalRecord("shellterm-orphan2", "run-crashed"),
		shellTerminalRecord("shellterm-current", "run-current"),
	} {
		if err := s.InsertShellTerminal(ctx, rec); err != nil {
			t.Fatalf("insert %s: %v", rec.HandleID, err)
		}
	}

	orphans, err := s.SelectShellTerminalsFromPreviousAppRuns(ctx, "run-current")
	if err != nil {
		t.Fatalf("select orphans: %v", err)
	}
	if len(orphans) != 2 {
		t.Fatalf("orphans = %+v, want 2", orphans)
	}

	cleared, err := s.DeleteShellTerminalsFromPreviousAppRuns(ctx, "run-current")
	if err != nil {
		t.Fatalf("delete orphans: %v", err)
	}
	if cleared != 2 {
		t.Errorf("cleared = %d, want 2", cleared)
	}

	remaining, err := s.SelectShellTerminalsByAppRunID(ctx, "run-current")
	if err != nil {
		t.Fatalf("select current: %v", err)
	}
	if len(remaining) != 1 {
		t.Errorf("remaining = %+v, want the current run's shell untouched", remaining)
	}
}

func TestRestorableShellTerminalsAcrossAppLaunches(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, tc := range []struct {
		id, run   string
		transient bool
	}{
		{"shell-old", "old", false}, {"command-old", "old", true},
		{"shell-new", "new", false}, {"command-new", "new", true},
	} {
		rec := shellTerminalRecord(tc.id, tc.run)
		rec.Transient = tc.transient
		if err := s.InsertShellTerminal(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := s.SelectRestorableShellTerminals(ctx, "new")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 3 {
		t.Fatalf("restorable rows = %+v", rows)
	}
	for _, row := range rows {
		if row.HandleID == "command-old" {
			t.Fatal("restored previous launch's command")
		}
		if row.HandleID == "command-new" && !row.Transient {
			t.Fatal("lost transient lifetime")
		}
	}
}

func endedStoreFixture(t *testing.T) (*sqlite.Store, context.Context, shelltermsvc.ShellTerminalRecord) {
	t.Helper()
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "portfolio")
	sess, err := s.CreateSession(ctx, sampleRecord("portfolio"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	rec := shellTerminalRecord("shellterm-old", "run-1")
	rec.SessionID = sess.ID
	rec.ProjectID = "portfolio"
	rec.Title = "Build"
	rec.TitleExplicit = true
	rec.CreatedAt = time.Date(2026, 11, 9, 9, 0, 0, 0, time.UTC)
	if err := s.InsertShellTerminal(ctx, rec); err != nil {
		t.Fatalf("insert: %v", err)
	}
	return s, ctx, rec
}

func TestMarkShellTerminalEndedSetsEndedAtOnce(t *testing.T) {
	s, ctx, rec := endedStoreFixture(t)
	first := shelltermsvc.ShellTerminalEnd{
		EndedAt:             time.Date(2026, 11, 10, 20, 44, 0, 0, time.UTC),
		WorkingDir:          "/repo/sub",
		AgentHarness:        domain.HarnessClaudeCode,
		AgentConversationID: "0f8c2b9e-3c1a-4d5e-9f00-1a2b3c4d5e6f",
	}

	marked, err := s.MarkShellTerminalEnded(ctx, rec.HandleID, first)
	if err != nil || !marked {
		t.Fatalf("first mark = %v, %v; want true", marked, err)
	}
	later := shelltermsvc.ShellTerminalEnd{EndedAt: first.EndedAt.Add(time.Hour), WorkingDir: "/elsewhere"}
	marked, err = s.MarkShellTerminalEnded(ctx, rec.HandleID, later)
	if err != nil || marked {
		t.Fatalf("second mark = %v, %v; want false", marked, err)
	}
	if marked, err := s.MarkShellTerminalEnded(ctx, "shellterm-ghost", first); err != nil || marked {
		t.Fatalf("unknown handle mark = %v, %v; want false", marked, err)
	}
	got, found, err := s.SelectShellTerminalByHandleID(ctx, rec.HandleID)
	if err != nil || !found {
		t.Fatalf("select = %v, %v", found, err)
	}
	if got.EndedAt == nil || !got.EndedAt.Equal(first.EndedAt) {
		t.Fatalf("ended at = %v, want the first mark %v", got.EndedAt, first.EndedAt)
	}
	if got.WorkingDir != first.WorkingDir || got.LastAgentHarness != first.AgentHarness ||
		got.AgentConversationID != first.AgentConversationID {
		t.Fatalf("saved end = %q %q %q, want the first mark", got.WorkingDir, got.LastAgentHarness, got.AgentConversationID)
	}
}

func TestUpdateShellTerminalAgentHarnessKeepsSameValue(t *testing.T) {
	s, ctx, rec := endedStoreFixture(t)
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessClaudeCode} {
		if err := s.UpdateShellTerminalAgentHarness(ctx, rec.HandleID, harness); err != nil {
			t.Fatalf("update %s: %v", harness, err)
		}
	}
	got, _, err := s.SelectShellTerminalByHandleID(ctx, rec.HandleID)
	if err != nil || got.LastAgentHarness != domain.HarnessClaudeCode {
		t.Fatalf("harness = %q, %v", got.LastAgentHarness, err)
	}
	if err := s.UpdateShellTerminalAgentHarness(ctx, rec.HandleID, domain.HarnessCodex); err != nil {
		t.Fatal(err)
	}
	if got, _, _ := s.SelectShellTerminalByHandleID(ctx, rec.HandleID); got.LastAgentHarness != domain.HarnessCodex {
		t.Fatalf("harness = %q, want a changed harness stored", got.LastAgentHarness)
	}
}

func TestReplaceShellTerminalSwapsEndedRowInPlace(t *testing.T) {
	s, ctx, old := endedStoreFixture(t)
	if _, err := s.MarkShellTerminalEnded(ctx, old.HandleID, shelltermsvc.ShellTerminalEnd{EndedAt: time.Date(2026, 11, 10, 20, 44, 0, 0, time.UTC), WorkingDir: old.WorkingDir}); err != nil {
		t.Fatal(err)
	}
	next := old
	next.HandleID = "shellterm-new"
	next.AppRunID = "run-2"
	next.EndedAt = nil
	next.LastAgentHarness = domain.HarnessClaudeCode

	replaced, err := s.ReplaceShellTerminal(ctx, old.HandleID, next)
	if err != nil || !replaced {
		t.Fatalf("replace = %v, %v; want true", replaced, err)
	}
	if _, found, _ := s.SelectShellTerminalByHandleID(ctx, old.HandleID); found {
		t.Fatal("old row still present after replace")
	}
	got, found, err := s.SelectShellTerminalByHandleID(ctx, next.HandleID)
	if err != nil || !found {
		t.Fatalf("select new = %v, %v", found, err)
	}
	if !got.CreatedAt.Equal(old.CreatedAt) || !got.TitleExplicit || got.Title != "Build" ||
		got.LastAgentHarness != domain.HarnessClaudeCode || got.EndedAt != nil || got.SessionID != old.SessionID {
		t.Fatalf("new row = %+v; want created_at, title, title_explicit and harness carried over, not ended", got)
	}
}

func TestReplaceShellTerminalMissingOldRowChangesNothing(t *testing.T) {
	s, ctx, existing := endedStoreFixture(t)
	next := existing
	next.HandleID = "shellterm-new"
	next.LastAgentHarness = domain.HarnessCodex

	replaced, err := s.ReplaceShellTerminal(ctx, "shellterm-ghost", next)
	if err != nil || replaced {
		t.Fatalf("replace = %v, %v; want false", replaced, err)
	}
	if _, found, _ := s.SelectShellTerminalByHandleID(ctx, next.HandleID); found {
		t.Fatal("replacement row inserted although the old row was missing")
	}
	rows, err := s.SelectShellTerminalsBySessionID(ctx, existing.SessionID)
	if err != nil || len(rows) != 1 || rows[0].HandleID != existing.HandleID {
		t.Fatalf("rows = %+v, %v; want only the untouched existing row", rows, err)
	}
}

func TestUpdateShellTerminalAgentHarnessLeavesEndedRow(t *testing.T) {
	s, ctx, rec := endedStoreFixture(t)
	end := shelltermsvc.ShellTerminalEnd{EndedAt: time.Date(2026, 11, 16, 9, 0, 0, 0, time.UTC), WorkingDir: rec.WorkingDir, AgentHarness: domain.HarnessClaudeCode}
	if marked, err := s.MarkShellTerminalEnded(ctx, rec.HandleID, end); err != nil || !marked {
		t.Fatalf("mark = %v, %v", marked, err)
	}
	if err := s.UpdateShellTerminalAgentHarness(ctx, rec.HandleID, ""); err != nil {
		t.Fatal(err)
	}
	got, _, err := s.SelectShellTerminalByHandleID(ctx, rec.HandleID)
	if err != nil || got.LastAgentHarness != domain.HarnessClaudeCode {
		t.Fatalf("harness = %q, %v; want the saved agent kept", got.LastAgentHarness, err)
	}
}

// Adopting moves a live shell into an app run and never touches an ended one.
func TestAdoptShellTerminalMovesOnlyLiveRows(t *testing.T) {
	s, ctx, rec := endedStoreFixture(t)
	if adopted, err := s.AdoptShellTerminal(ctx, rec.HandleID, "run-2"); err != nil || !adopted {
		t.Fatalf("adopt live = %v, %v; want true", adopted, err)
	}
	got, _, _ := s.SelectShellTerminalByHandleID(ctx, rec.HandleID)
	if got.AppRunID != "run-2" {
		t.Fatalf("app run = %q, want run-2", got.AppRunID)
	}
	end := shelltermsvc.ShellTerminalEnd{EndedAt: time.Date(2026, 11, 17, 9, 0, 0, 0, time.UTC), WorkingDir: rec.WorkingDir}
	if _, err := s.MarkShellTerminalEnded(ctx, rec.HandleID, end); err != nil {
		t.Fatal(err)
	}
	if adopted, err := s.AdoptShellTerminal(ctx, rec.HandleID, "run-3"); err != nil || adopted {
		t.Fatalf("adopt ended = %v, %v; want false", adopted, err)
	}
}
