package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func identityRevision(ctx context.Context, t *testing.T, s interface {
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
}, id string) int64 {
	t.Helper()
	row, ok, err := s.GetProject(ctx, id)
	if err != nil || !ok {
		t.Fatalf("get project %s: ok=%v err=%v", id, ok, err)
	}
	return row.IdentityRevision
}

func TestOrchestratorIDIsSetOnceAndNeverChanges(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "web")
	if row, _, _ := s.GetProject(ctx, "web"); row.OrchestratorID != "" {
		t.Fatalf("orchestrator id before any V2 use = %q, want empty", row.OrchestratorID)
	}
	first, err := s.EnsureProjectOrchestratorID(ctx, "web")
	if err != nil {
		t.Fatal(err)
	}
	if parsed, err := uuid.Parse(first); err != nil || parsed.Version() != 4 {
		t.Fatalf("orchestrator id %q is not a UUID v4: %v", first, err)
	}
	if again, err := s.EnsureProjectOrchestratorID(ctx, "web"); err != nil || again != first {
		t.Fatalf("second ensure = %q, %v; want %q", again, err, first)
	}

	if _, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Ops"), Objective: new("Ship")}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateProjectSettings(ctx, "web", "Renamed", domain.ProjectConfig{AgentRules: "be brief"}); err != nil {
		t.Fatal(err)
	}
	if err := s.AddWorkspaceRepo(ctx, "web", domain.WorkspaceRepoRecord{Name: "api", RelativePath: "api", SourcePath: "/src/api", Origin: domain.WorkspaceRepoOriginAdded, RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RemoveAddedWorkspaceRepo(ctx, "web", "api"); err != nil {
		t.Fatal(err)
	}
	row, _, _ := s.GetProject(ctx, "web")
	if err := s.UpsertProject(ctx, row); err != nil {
		t.Fatal(err)
	}
	if row, _, _ := s.GetProject(ctx, "web"); row.OrchestratorID != first {
		t.Fatalf("orchestrator id after edits = %q, want %q", row.OrchestratorID, first)
	}

	seedProject(t, s, "api")
	other, err := s.EnsureProjectOrchestratorID(ctx, "api")
	if err != nil || other == first {
		t.Fatalf("second project's id = %q, %v; want its own", other, err)
	}
}

func TestIdentityRevisionCountsNameObjectiveAndRepoChangesOnly(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "web")
	steps := []struct {
		name string
		do   func() error
		bump bool
	}{
		{"name set", func() error {
			_, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Ops")})
			return err
		}, true},
		{"same name, new color and set-up", func() error {
			_, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Ops"), Color: new("green.drummer"), SetUp: new(true)})
			return err
		}, false},
		{"objective", func() error {
			_, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Ops"), Color: new("green.drummer"), SetUp: new(true), Objective: new("Keep CI green")})
			return err
		}, true},
		{"rename", func() error {
			_, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Release"), Color: new("green.drummer"), SetUp: new(true), Objective: new("Keep CI green")})
			return err
		}, true},
		{"repo added", func() error {
			return s.AddWorkspaceRepo(ctx, "web", domain.WorkspaceRepoRecord{Name: "api", RelativePath: "api", SourcePath: "/src/api", Origin: domain.WorkspaceRepoOriginAdded, RegisteredAt: time.Now()})
		}, true},
		{"repo setup edited", func() error {
			_, err := s.UpdateWorkspaceRepoSetup(ctx, "web", "api", domain.WorkspaceRepoSetup{PostCreate: []string{"npm ci"}})
			return err
		}, false},
		{"repo removed", func() error {
			_, err := s.RemoveAddedWorkspaceRepo(ctx, "web", "api")
			return err
		}, true},
		{"V1 settings save", func() error {
			row, _, _ := s.GetProject(ctx, "web")
			_, err := s.UpdateProjectSettings(ctx, "web", row.DisplayName, domain.ProjectConfig{AgentRules: "be brief"})
			return err
		}, false},
		{"config replaced", func() error {
			_, err := s.ReplaceProjectConfig(ctx, "web", domain.ProjectConfig{AgentRules: "be terse"})
			return err
		}, false},
		{"instructions", func() error {
			rules := "plan first"
			_, _, err := s.SetProjectInstructions(ctx, "web", nil, &rules)
			return err
		}, false},
		{"orchestrator agent", func() error {
			_, err := s.SetProjectOrchestratorAgent(ctx, "web", domain.HarnessCodex)
			return err
		}, false},
		{"display name, with a name of its own", func() error {
			_, err := s.UpdateProjectSettings(ctx, "web", "Web app", domain.ProjectConfig{AgentRules: "be terse"})
			return err
		}, false},
	}
	for _, step := range steps {
		before := identityRevision(ctx, t, s, "web")
		if err := step.do(); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		after := identityRevision(ctx, t, s, "web")
		if want := before + map[bool]int64{true: 1, false: 0}[step.bump]; after != want {
			t.Fatalf("%s: identity revision %d -> %d, want %d", step.name, before, after, want)
		}
	}

	seedProject(t, s, "docs")
	before := identityRevision(ctx, t, s, "docs")
	if _, err := s.UpdateProjectSettings(ctx, "docs", "Docs site", domain.ProjectConfig{}); err != nil {
		t.Fatal(err)
	}
	if after := identityRevision(ctx, t, s, "docs"); after != before+1 {
		t.Fatalf("display name of an orchestrator showing it: revision %d -> %d, want a bump", before, after)
	}
}

func TestConfigSavesKeepFieldsThisVersionDoesNotKnow(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	seedProject(t, s, "web")
	raw := openRawDB(t, dir)
	if _, err := raw.ExecContext(ctx, `UPDATE projects SET config = ? WHERE id = 'web'`,
		`{"agentRules":"old","future":{"limit":3},"identity":{"name":"Ops","rules":["small PRs"]}}`); err != nil {
		t.Fatal(err)
	}
	stored := func() map[string]any {
		t.Helper()
		var config string
		if err := raw.QueryRowContext(ctx, `SELECT config FROM projects WHERE id = 'web'`).Scan(&config); err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		if err := json.Unmarshal([]byte(config), &out); err != nil {
			t.Fatalf("stored config %q: %v", config, err)
		}
		return out
	}
	keepsUnknown := func(after string) {
		t.Helper()
		got := stored()
		if future, _ := got["future"].(map[string]any); future["limit"] != float64(3) {
			t.Fatalf("after %s, top-level unknown field = %v", after, got["future"])
		}
		identity, _ := got["identity"].(map[string]any)
		if rules, _ := identity["rules"].([]any); len(rules) != 1 || rules[0] != "small PRs" {
			t.Fatalf("after %s, identity's unknown field = %v", after, identity)
		}
	}

	if _, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Release"), Objective: new("Ship")}); err != nil {
		t.Fatal(err)
	}
	keepsUnknown("an identity edit")
	if identity, _ := stored()["identity"].(map[string]any); identity["name"] != "Release" || identity["objective"] != "Ship" {
		t.Fatalf("identity edit not saved: %v", identity)
	}

	if _, err := s.UpdateProjectSettings(ctx, "web", "web", domain.ProjectConfig{DefaultBranch: "develop", AgentRules: "new"}); err != nil {
		t.Fatal(err)
	}
	keepsUnknown("a V1 settings save")
	if got := stored(); got["defaultBranch"] != "develop" || got["agentRules"] != "old" {
		t.Fatalf("V1 settings save = %v, want defaultBranch develop and the stored agentRules kept", got)
	}
}

func TestUnreadableConfigIsRefusedAndLeftAlone(t *testing.T) {
	ctx := context.Background()
	for _, broken := range []string{`{"identity": 5}`, `{"agentRules": `} {
		t.Run(broken, func(t *testing.T) {
			dir := t.TempDir()
			s := sqlitetest.MustOpenAt(t, dir)
			seedProject(t, s, "web")
			raw := openRawDB(t, dir)
			if _, err := raw.ExecContext(ctx, `UPDATE projects SET config = ? WHERE id = 'web'`, broken); err != nil {
				t.Fatal(err)
			}
			writes := map[string]func() error{
				"identity edit": func() error {
					_, err := s.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Ops")})
					return err
				},
				"V1 settings save": func() error {
					_, err := s.UpdateProjectSettings(ctx, "web", "web", domain.ProjectConfig{AgentRules: "new"})
					return err
				},
				"config replace": func() error {
					_, err := s.ReplaceProjectConfig(ctx, "web", domain.ProjectConfig{AgentRules: "new"})
					return err
				},
				"orchestrator agent": func() error {
					_, err := s.SetProjectOrchestratorAgent(ctx, "web", domain.HarnessCodex)
					return err
				},
			}
			for name, write := range writes {
				if err := write(); !errors.Is(err, domain.ErrProjectConfigUnreadable) {
					t.Fatalf("%s over an unreadable config: err = %v, want ErrProjectConfigUnreadable", name, err)
				}
				var config string
				if err := raw.QueryRowContext(ctx, `SELECT config FROM projects WHERE id = 'web'`).Scan(&config); err != nil || config != broken {
					t.Fatalf("%s changed the stored config to %q (%v); want it left as %q", name, config, err, broken)
				}
			}
		})
	}
}

func TestReplaceProjectConfigAtRefusesAStaleRevision(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "web")
	read, _, _ := s.GetProject(ctx, "web")
	if _, err := s.ReplaceProjectConfigAt(ctx, "web", read.ConfigRevision, domain.ProjectConfig{Paused: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReplaceProjectConfigAt(ctx, "web", read.ConfigRevision, domain.ProjectConfig{AgentRules: "stale"}); !errors.Is(err, domain.ErrProjectConfigChanged) {
		t.Fatalf("write at a stale revision = %v, want ErrProjectConfigChanged", err)
	}
	fresh, _, _ := s.GetProject(ctx, "web")
	if !fresh.Config.Paused || fresh.Config.AgentRules != "" || fresh.ConfigRevision == read.ConfigRevision {
		t.Fatalf("after the refused write: %+v (revision %s)", fresh.Config, fresh.ConfigRevision)
	}
	if _, err := s.ReplaceProjectConfigAt(ctx, "web", fresh.ConfigRevision, domain.ProjectConfig{Paused: true, AgentRules: "fresh"}); err != nil {
		t.Fatalf("write at the current revision: %v", err)
	}
}

func defaultColors(ctx context.Context, t *testing.T, s interface {
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
}, ids ...string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, id := range ids {
		row, ok, err := s.GetProject(ctx, id)
		if err != nil || !ok {
			t.Fatalf("get project %s: ok=%v err=%v", id, ok, err)
		}
		out[id] = row.DefaultColor
	}
	return out
}

func TestProjectDefaultColorsStayPutWhenOthersAreRemovedOrRecolored(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	at := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for i, id := range []string{"web", "api", "docs"} {
		if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: id, Path: "/tmp/" + id, RegisteredAt: at.Add(time.Duration(i) * time.Minute)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.UpsertWorkspaceProject(ctx, domain.ProjectRecord{ID: "ops", Path: "/tmp/ops", RegisteredAt: at.Add(time.Hour)}, nil); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"web": "blue", "api": "green", "docs": "violet", "ops": "amber"}
	if got := defaultColors(ctx, t, s, "web", "api", "docs", "ops"); !maps.Equal(got, want) {
		t.Fatalf("default colors on create = %v, want %v", got, want)
	}

	if _, err := s.ArchiveProject(ctx, "web", at.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetProjectIdentity(ctx, "api", domain.OrchestratorIdentityEdit{Color: new("violet.drummer")}); err != nil {
		t.Fatal(err)
	}
	delete(want, "web")
	if got := defaultColors(ctx, t, s, "api", "docs", "ops"); !maps.Equal(got, want) {
		t.Fatalf("default colors after a removal and a recolor = %v, want %v", got, want)
	}
	if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: "new", Path: "/tmp/new", RegisteredAt: at.Add(3 * time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if got := defaultColors(ctx, t, s, "new")["new"]; got != "blue" {
		t.Fatalf("new project's default color = %q, want the unused blue", got)
	}
}

func TestSaveProjectDefaultColorsKeepsTheColorsShownBeforeUpgrade(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	at := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for i, id := range []string{"web", "api", "docs", "ops"} {
		if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: id, Path: "/tmp/" + id, RegisteredAt: at.Add(time.Duration(i) * time.Minute)}); err != nil {
			t.Fatal(err)
		}
	}
	raw := openRawDB(t, dir)
	if _, err := raw.ExecContext(ctx, `UPDATE projects SET default_color = ''`); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.ExecContext(ctx, `UPDATE projects SET config = ? WHERE id = 'api'`, `{"identity":{"color":"blue.drummer","setUp":true}}`); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveProjectDefaultColors(ctx); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"web": "green", "api": "", "docs": "violet", "ops": "amber"}
	if got := defaultColors(ctx, t, s, "web", "api", "docs", "ops"); !maps.Equal(got, want) {
		t.Fatalf("backfilled default colors = %v, want the order shown before: %v", got, want)
	}
	for _, id := range []string{"web", "docs", "ops"} {
		if row, _, _ := s.GetProject(ctx, id); row.Config.Identity != nil {
			t.Fatalf("%s identity = %+v after the backfill, want none", id, row.Config.Identity)
		}
	}
	if row, _, _ := s.GetProject(ctx, "api"); row.Config.Identity == nil || row.Config.Identity.Color != "blue.drummer" || !row.Config.Identity.SetUp {
		t.Fatalf("api identity = %+v, want its chosen color and set-up state kept", row.Config.Identity)
	}

	if _, err := s.SetProjectIdentity(ctx, "api", domain.OrchestratorIdentityEdit{Color: new("teal")}); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveProjectDefaultColors(ctx); err != nil {
		t.Fatal(err)
	}
	if got := defaultColors(ctx, t, s, "web", "api", "docs", "ops"); !maps.Equal(got, want) {
		t.Fatalf("default colors after a recolor and a second backfill = %v, want %v", got, want)
	}
}

func TestReadOnlySourceFromBeforeDefaultColorsListsItsProjects(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	seedProject(t, s, "web")
	if _, err := openRawDB(t, dir).ExecContext(ctx, `ALTER TABLE projects DROP COLUMN default_color`); err != nil {
		t.Fatal(err)
	}
	source, err := sqlite.OpenReadOnly(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = source.Close() })
	projects, err := source.ListProjects(ctx)
	if err != nil || len(projects) != 1 || projects[0].ID != "web" || projects[0].DefaultColor != "" {
		t.Fatalf("projects from an older source = %+v, %v; want web with no default color", projects, err)
	}
}

// A question an app restart cut off is asked again, once per lost turn, and never once the user saw it or went on.
func TestOpeningQuestionIsSentAgainOnlyWhenLost(t *testing.T) {
	ctx := context.Background()
	s, session, conversation := seededChatConversation(t)
	const id = "orchestrator-greeting:web:focus"
	send := func(turn, messageID string, origin domain.MessageOrigin) {
		t.Helper()
		if _, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "generation-root",
			domain.ConversationMessage{ID: "m-" + turn, Origin: origin, Text: turn, ClientMessageID: messageID}, turn, testNow); err != nil {
			t.Fatal(err)
		}
		if err := s.BindTurnToProvider(ctx, turn, "p-"+turn, testNow); err != nil {
			t.Fatal(err)
		}
	}
	fail := func(turn string) {
		t.Helper()
		if err := s.SettleTurn(ctx, conversation.ID, "p-"+turn, domain.TurnStateFailed, "controller ended", testNow); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(when string, want domain.OpeningQuestion) {
		t.Helper()
		if got, err := s.OpeningQuestion(ctx, conversation.ID, id); err != nil || got != want {
			t.Fatalf("%s: %+v, %v; want %+v", when, got, err, want)
		}
	}
	expect("never sent", domain.OpeningQuestion{MessageID: id})
	send("one", id, domain.MessageOriginAutomation)
	expect("introducing itself", domain.OpeningQuestion{MessageID: id, Sent: true, Running: true})
	fail("one")
	expect("cut off", domain.OpeningQuestion{MessageID: id + ":one", Lost: true})
	send("two", id+":one", domain.MessageOriginAutomation)
	fail("two")
	expect("cut off again", domain.OpeningQuestion{MessageID: id + ":two", Lost: true})
	send("three", id+":two", domain.MessageOriginAutomation)
	if err := s.UpsertActivity(ctx, conversation.ID, "p-three", domain.ConversationActivity{
		ID: "card", Kind: domain.ActivityKindUserInput, Status: domain.ActivityStatusPending, RequestID: "ask", ProviderItemID: "ask"}, testNow); err != nil {
		t.Fatal(err)
	}
	fail("three")
	expect("cut off with the question open", domain.OpeningQuestion{MessageID: id + ":two", Sent: true, Lost: true})

	s, session, conversation = seededChatConversation(t)
	send("one", id, domain.MessageOriginAutomation)
	fail("one")
	send("own", "typed", domain.MessageOriginHuman)
	expect("the user went on without it", domain.OpeningQuestion{MessageID: id, Sent: true})
}
