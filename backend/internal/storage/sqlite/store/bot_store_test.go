package store_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/cdc"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	sqlite "github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func sampleBot(id, name string) domain.Bot {
	now := time.Now().UTC().Truncate(time.Second)
	return domain.Bot{
		ID:      domain.BotID(id),
		OwnerID: domain.LocalBotOwnerID,
		Name:    name,
		Color:   "violet",
		Settings: domain.BotSettings{
			Worker:            domain.RoleOverride{Harness: domain.HarnessCodex},
			Reviewers:         []domain.ReviewerConfig{{Harness: domain.ReviewerClaudeCode}},
			AutoReview:        true,
			AskBeforeSessions: 3,
		},
		CreatedAt: now,
		UpdatedAt: now,
	}
}

func sampleBotRepo(id, name, path string) domain.BotRepo {
	return domain.BotRepo{
		ID:            domain.BotRepoID(id),
		Name:          name,
		Path:          path,
		OriginURL:     "https://github.com/acme/" + name + ".git",
		DefaultBranch: "main",
		Setup: domain.BotRepoSetup{
			Env:        map[string]string{"NODE_ENV": "test"},
			Symlinks:   []string{".env"},
			PostCreate: []string{"npm ci"},
			PreRemove:  []string{"echo bye"},
		},
		AddedAt: time.Now().UTC().Truncate(time.Second),
	}
}

func botSession(botID domain.BotID, kind domain.SessionKind) domain.SessionRecord {
	rec := sampleRecord("")
	rec.Kind = kind
	rec.BotID = botID
	return rec
}

func TestBotInsertGetRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	bot := sampleBot("b-1", "Bot 1")
	repo := sampleBotRepo("r-1", "api", "/src/api")
	if err := s.InsertBot(ctx, bot, []domain.BotRepo{repo}); err != nil {
		t.Fatalf("insert bot: %v", err)
	}

	got, ok, err := s.GetBot(ctx, bot.ID)
	if err != nil || !ok {
		t.Fatalf("get bot: ok=%v err=%v", ok, err)
	}
	if got.Name != bot.Name || got.Color != bot.Color ||
		got.OwnerID != domain.LocalBotOwnerID || got.Runtime != domain.BotRuntimeLocal ||
		got.HomeSessionID != "" || !got.CreatedAt.Equal(bot.CreatedAt) {
		t.Fatalf("bot round-trip mismatch: %+v", got)
	}
	if got.Settings.Version != domain.BotSettingsVersion || got.Settings.Worker.Harness != domain.HarnessCodex ||
		len(got.Settings.Reviewers) != 1 || !got.Settings.AutoReview ||
		got.Settings.AskBeforeSessions != 3 {
		t.Fatalf("settings round-trip mismatch: %+v", got.Settings)
	}

	repos, err := s.ListBotRepos(ctx, bot.ID)
	if err != nil || len(repos) != 1 {
		t.Fatalf("list repos: %+v err=%v", repos, err)
	}
	r := repos[0]
	if r.ID != repo.ID || r.BotID != bot.ID || r.Path != repo.Path || r.OriginURL != repo.OriginURL ||
		r.DefaultBranch != "main" || r.Setup.Env["NODE_ENV"] != "test" || len(r.Setup.PostCreate) != 1 ||
		len(r.Setup.Symlinks) != 1 || len(r.Setup.PreRemove) != 1 {
		t.Fatalf("repo round-trip mismatch: %+v", r)
	}

	if _, ok, err := s.GetBot(ctx, "missing"); ok || err != nil {
		t.Fatalf("get missing bot: ok=%v err=%v", ok, err)
	}
}

func TestBotNameUniqueAndReusableAfterDelete(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), nil); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Bot 1"), nil); !errors.Is(err, domain.ErrBotNameExists) {
		t.Fatalf("duplicate name: err=%v, want ErrBotNameExists", err)
	}
	if err := s.InsertBot(ctx, func() domain.Bot { b := sampleBot("b-3", "Bot 1"); b.OwnerID = "someone-else"; return b }(), nil); err != nil {
		t.Fatalf("another owner may use the name: %v", err)
	}
	if ok, err := s.DeleteBot(ctx, "b-1"); err != nil || !ok {
		t.Fatalf("delete: ok=%v err=%v", ok, err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Bot 1"), nil); err != nil {
		t.Fatalf("name of a deleted bot should be reusable: %v", err)
	}
}

func TestBotListUpdateAndDelete(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Alpha"), nil); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Beta"), []domain.BotRepo{sampleBotRepo("r-2", "api", "/src/api")}); err != nil {
		t.Fatal(err)
	}

	updated := sampleBot("b-1", "Alpha Prime")
	updated.UpdatedAt = updated.UpdatedAt.Add(time.Minute)
	if ok, err := s.UpdateBot(ctx, updated); err != nil || !ok {
		t.Fatalf("update: ok=%v err=%v", ok, err)
	}
	if ok, err := s.UpdateBot(ctx, sampleBot("nope", "X")); err != nil || ok {
		t.Fatalf("update unknown: ok=%v err=%v", ok, err)
	}
	clash := sampleBot("b-1", "Beta")
	if _, err := s.UpdateBot(ctx, clash); !errors.Is(err, domain.ErrBotNameExists) {
		t.Fatalf("rename onto live name: err=%v", err)
	}

	if ok, err := s.DeleteBot(ctx, "b-2"); err != nil || !ok {
		t.Fatalf("delete: ok=%v err=%v", ok, err)
	}
	if ok, err := s.DeleteBot(ctx, "b-2"); err != nil || ok {
		t.Fatalf("delete again: ok=%v err=%v", ok, err)
	}
	if ok, err := s.DeleteBot(ctx, "nope"); err != nil || ok {
		t.Fatalf("delete unknown: ok=%v err=%v", ok, err)
	}
	if _, ok, err := s.GetBot(ctx, "b-2"); err != nil || ok {
		t.Fatalf("get deleted bot: ok=%v err=%v", ok, err)
	}
	if repos, err := s.ListBotRepos(ctx, "b-2"); err != nil || len(repos) != 0 {
		t.Fatalf("deleted bot's repos = %+v err=%v", repos, err)
	}

	live, err := s.ListBots(ctx, domain.LocalBotOwnerID)
	if err != nil || len(live) != 1 || live[0].Name != "Alpha Prime" {
		t.Fatalf("bots = %+v err=%v", live, err)
	}
	other, err := s.ListBots(ctx, "someone-else")
	if err != nil || len(other) != 0 {
		t.Fatalf("other owner bots = %+v err=%v", other, err)
	}
}

func TestBotRepoUniquenessPerBot(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{
		sampleBotRepo("r-1", "api", "/src/api"),
		sampleBotRepo("r-2", "api", "/src/other"),
	})
	if !errors.Is(err, domain.ErrBotRepoNameExists) {
		t.Fatalf("duplicate repo name: err=%v", err)
	}
	if _, ok, _ := s.GetBot(ctx, "b-1"); ok {
		t.Fatal("a failed insert must not leave the bot behind")
	}
	err = s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{
		sampleBotRepo("r-1", "api", "/src/api"),
		sampleBotRepo("r-2", "web", "/src/api"),
	})
	if !errors.Is(err, domain.ErrBotRepoPathExists) {
		t.Fatalf("duplicate repo path: err=%v", err)
	}
	// The same repo may belong to two bots.
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{sampleBotRepo("r-1", "api", "/src/api")}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Bot 2"), []domain.BotRepo{sampleBotRepo("r-2", "api", "/src/api")}); err != nil {
		t.Fatalf("second bot on the same repo: %v", err)
	}
}

// TestBotReplaceReposKeepsIDsAndSessionLinks checks that replacing the repo
// list keeps the id of a repo the bot still has, so sessions working in it stay
// linked, and clears the link of sessions whose repo was removed.
func TestBotReplaceReposKeepsIDsAndSessionLinks(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{
		sampleBotRepo("r-api", "api", "/src/api"),
		sampleBotRepo("r-web", "web", "/src/web"),
	}); err != nil {
		t.Fatal(err)
	}
	apiRec := botSession("b-1", domain.KindWorker)
	apiRec.BotRepoID = "r-api"
	apiSession, err := s.CreateSession(ctx, apiRec)
	if err != nil {
		t.Fatal(err)
	}
	webRec := botSession("b-1", domain.KindWorker)
	webRec.BotRepoID = "r-web"
	webSession, err := s.CreateSession(ctx, webRec)
	if err != nil {
		t.Fatal(err)
	}

	moved := sampleBotRepo("ignored-new-id", "api", "/src/api-moved")
	moved.DefaultBranch = "trunk"
	repos, err := s.ReplaceBotRepos(ctx, "b-1", []domain.BotRepo{
		moved,
		// Takes the removed repo's path, which removals-first allows.
		sampleBotRepo("r-docs", "docs", "/src/web"),
	})
	if err != nil {
		t.Fatalf("replace repos: %v", err)
	}
	if len(repos) != 2 || repos[0].ID != "r-api" || repos[0].Path != "/src/api-moved" ||
		repos[0].DefaultBranch != "trunk" || repos[1].ID != "r-docs" {
		t.Fatalf("replaced repos = %+v", repos)
	}

	got, ok, err := s.GetSession(ctx, apiSession.ID)
	if err != nil || !ok || got.BotRepoID != "r-api" {
		t.Fatalf("kept repo session: %+v ok=%v err=%v", got.BotRepoID, ok, err)
	}
	got, ok, err = s.GetSession(ctx, webSession.ID)
	if err != nil || !ok || got.BotRepoID != "" || got.BotID != "b-1" {
		t.Fatalf("removed repo session should keep its bot and lose its repo: %+v ok=%v err=%v", got, ok, err)
	}

	if _, err := s.ReplaceBotRepos(ctx, "b-1", []domain.BotRepo{
		sampleBotRepo("x", "dup", "/a"), sampleBotRepo("y", "dup", "/b"),
	}); !errors.Is(err, domain.ErrBotRepoNameExists) {
		t.Fatalf("duplicate names in replacement: err=%v", err)
	}
	if _, err := s.ReplaceBotRepos(ctx, "missing", nil); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("replace repos of unknown bot: err=%v", err)
	}
	cleared, err := s.ReplaceBotRepos(ctx, "b-1", nil)
	if err != nil || len(cleared) != 0 {
		t.Fatalf("clear repos: %+v err=%v", cleared, err)
	}
}

func TestBotSessionsCarryBotParentAndRepo(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{sampleBotRepo("r-1", "api", "/src/api")}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Bot 2"), nil); err != nil {
		t.Fatal(err)
	}

	homeRec := botSession("b-1", domain.KindBot)
	// Terminated so the permanent delete below accepts it.
	homeRec.IsTerminated = true
	home, err := s.CreateSession(ctx, homeRec)
	if err != nil {
		t.Fatalf("create bot home session: %v", err)
	}
	if home.ProjectID != "" || home.Kind != domain.KindBot {
		t.Fatalf("home session = %+v, want kind bot and no project", home)
	}
	if err := s.SetBotHomeSession(ctx, "b-1", home.ID, time.Now().UTC()); err != nil {
		t.Fatalf("set home session: %v", err)
	}
	if err := s.SetBotHomeSession(ctx, "missing", home.ID, time.Now().UTC()); !errors.Is(err, domain.ErrBotNotFound) {
		t.Fatalf("set home session on unknown bot: err=%v", err)
	}

	childRec := botSession("b-1", domain.KindWorker)
	childRec.BotRepoID = "r-1"
	childRec.ParentSessionID = home.ID
	child, err := s.CreateSession(ctx, childRec)
	if err != nil {
		t.Fatalf("create child: %v", err)
	}
	if _, err := s.CreateSession(ctx, botSession("b-2", domain.KindWorker)); err != nil {
		t.Fatal(err)
	}
	seedProject(t, s, "mer")
	if _, err := s.CreateSession(ctx, sampleRecord("mer")); err != nil {
		t.Fatal(err)
	}

	got, ok, err := s.GetSession(ctx, child.ID)
	if err != nil || !ok {
		t.Fatalf("get child: ok=%v err=%v", ok, err)
	}
	if got.BotID != "b-1" || got.BotRepoID != "r-1" || got.ParentSessionID != home.ID || got.ProjectID != "" {
		t.Fatalf("child links = bot %q repo %q parent %q project %q", got.BotID, got.BotRepoID, got.ParentSessionID, got.ProjectID)
	}

	mine, err := s.ListSessionsByBot(ctx, "b-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(mine) != 2 || mine[0].ID != home.ID || mine[1].ID != child.ID {
		t.Fatalf("bot sessions = %+v, want home then child", mine)
	}
	all, err := s.ListAllSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var sawChild bool
	for _, rec := range all {
		if rec.ID == child.ID {
			sawChild = rec.BotID == "b-1" && rec.ParentSessionID == home.ID
		}
	}
	if !sawChild {
		t.Fatal("ListAllSessions must carry bot links")
	}

	// Deleting the home session clears the bot's pointer and the child's
	// parent link but leaves both rows.
	if ok, err := s.DeleteTerminatedSession(ctx, home.ID); err != nil || !ok {
		t.Fatalf("delete home: ok=%v err=%v", ok, err)
	}
	bot, _, err := s.GetBot(ctx, "b-1")
	if err != nil || bot.HomeSessionID != "" {
		t.Fatalf("bot home after delete = %q err=%v", bot.HomeSessionID, err)
	}
	got, ok, err = s.GetSession(ctx, child.ID)
	if err != nil || !ok || got.ParentSessionID != "" || got.BotID != "b-1" {
		t.Fatalf("child after parent delete = %+v ok=%v err=%v", got, ok, err)
	}

	// Deleting the bot leaves its sessions as history with no bot link.
	if ok, err := s.DeleteBot(ctx, "b-1"); err != nil || !ok {
		t.Fatalf("delete bot: ok=%v err=%v", ok, err)
	}
	got, ok, err = s.GetSession(ctx, child.ID)
	if err != nil || !ok || got.BotID != "" || got.BotRepoID != "" {
		t.Fatalf("child after bot delete = %+v ok=%v err=%v", got, ok, err)
	}
}

func TestBotChangesEmitCDC(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	start := latestSeq(t, s)

	bot := sampleBot("b-1", "Bot 1")
	if err := s.InsertBot(ctx, bot, []domain.BotRepo{sampleBotRepo("r-1", "api", "/src/api")}); err != nil {
		t.Fatal(err)
	}
	bot.Color = "red"
	if _, err := s.UpdateBot(ctx, bot); err != nil {
		t.Fatal(err)
	}
	// An update that changes nothing visible is silent.
	if _, err := s.UpdateBot(ctx, bot); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReplaceBotRepos(ctx, "b-1", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReplaceBotRepos(ctx, "b-1", []domain.BotRepo{sampleBotRepo("r-2", "web", "/src/web")}); err != nil {
		t.Fatal(err)
	}
	// Deleting the bot takes its repo with it in one bot_deleted event.
	if _, err := s.DeleteBot(ctx, "b-1"); err != nil {
		t.Fatal(err)
	}

	events, err := s.EventsAfter(ctx, start, 100)
	if err != nil {
		t.Fatal(err)
	}
	want := []cdc.EventType{
		cdc.EventBotCreated, // bot row
		cdc.EventBotUpdated, // repo inserted
		cdc.EventBotUpdated, // color
		cdc.EventBotUpdated, // repo removed
		cdc.EventBotUpdated, // repo added
		cdc.EventBotDeleted, // bot and its repo
	}
	if len(events) != len(want) {
		t.Fatalf("events = %+v, want %d bot events", events, len(want))
	}
	for i, e := range events {
		if e.Type != want[i] || e.ProjectID != "" || e.SessionID != "" {
			t.Fatalf("event %d = %+v, want %s with no project or session", i, e, want[i])
		}
		var payload struct {
			BotID string `json:"botId"`
		}
		if err := json.Unmarshal(e.Payload, &payload); err != nil || payload.BotID != "b-1" {
			t.Fatalf("event %d payload = %s err=%v", i, e.Payload, err)
		}
	}
}

func latestSeq(t *testing.T, s *sqlite.Store) int64 {
	t.Helper()
	seq, err := s.LatestSeq(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return seq
}

// A bot's home session must be one it started; another bot's session, or a
// session no bot started, is refused and the link is left as it was.
func TestBotHomeSessionMustBelongToTheBot(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"b-1", "b-2"} {
		if err := s.InsertBot(ctx, sampleBot(id, "Bot "+id), nil); err != nil {
			t.Fatal(err)
		}
	}
	own, err := s.CreateSession(ctx, botSession("b-1", domain.KindBot))
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.CreateSession(ctx, botSession("b-2", domain.KindBot))
	if err != nil {
		t.Fatal(err)
	}
	plain, err := s.CreateSession(ctx, sampleRecord(""))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetBotHomeSession(ctx, "b-1", own.ID, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	for _, id := range []domain.SessionID{other.ID, plain.ID} {
		if err := s.SetBotHomeSession(ctx, "b-1", id, time.Now().UTC()); !errors.Is(err, domain.ErrBotSessionNotOwned) {
			t.Fatalf("home session %s: err = %v, want ErrBotSessionNotOwned", id, err)
		}
	}
	got, _, err := s.GetBot(ctx, "b-1")
	if err != nil || got.HomeSessionID != own.ID {
		t.Fatalf("home session after refusals = %q, err = %v; want %q", got.HomeSessionID, err, own.ID)
	}
}

// A session may only link a repo its own bot owns.
func TestBotSessionRepoMustBelongToItsBot(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{sampleBotRepo("r-1", "api", "/src/api")}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Bot 2"), []domain.BotRepo{sampleBotRepo("r-2", "api", "/src/api")}); err != nil {
		t.Fatal(err)
	}
	mismatched := botSession("b-1", domain.KindWorker)
	mismatched.BotRepoID = "r-2"
	if _, err := s.CreateSession(ctx, mismatched); !errors.Is(err, domain.ErrBotRepoNotOwned) {
		t.Fatalf("session of b-1 in b-2's repo: err = %v, want ErrBotRepoNotOwned", err)
	}
	noBot := sampleRecord("")
	noBot.BotRepoID = "r-1"
	if _, err := s.CreateSession(ctx, noBot); !errors.Is(err, domain.ErrBotRepoNotOwned) {
		t.Fatalf("session with no bot in a bot repo: err = %v, want ErrBotRepoNotOwned", err)
	}
	matched := botSession("b-1", domain.KindWorker)
	matched.BotRepoID = "r-1"
	if _, err := s.CreateSession(ctx, matched); err != nil {
		t.Fatalf("session in its own bot's repo: %v", err)
	}
}

// Two kept repos can swap paths in one replace, keeping their ids.
func TestBotReplaceReposSwapsPaths(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{
		sampleBotRepo("r-api", "api", "/src/api"),
		sampleBotRepo("r-web", "web", "/src/web"),
	}); err != nil {
		t.Fatal(err)
	}
	got, err := s.ReplaceBotRepos(ctx, "b-1", []domain.BotRepo{
		sampleBotRepo("x", "api", "/src/web"),
		sampleBotRepo("y", "web", "/src/api"),
	})
	if err != nil {
		t.Fatalf("swap paths: %v", err)
	}
	byName := map[string]domain.BotRepo{}
	for _, repo := range got {
		byName[repo.Name] = repo
	}
	if byName["api"].ID != "r-api" || byName["api"].Path != "/src/web" ||
		byName["web"].ID != "r-web" || byName["web"].Path != "/src/api" {
		t.Fatalf("after swap: %+v", got)
	}
}

// A new bot cannot start out linked to a session: none can belong to it yet.
func TestBotInsertRefusesAHomeSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), nil); err != nil {
		t.Fatal(err)
	}
	other, err := s.CreateSession(ctx, botSession("b-1", domain.KindBot))
	if err != nil {
		t.Fatal(err)
	}
	bot := sampleBot("b-2", "Bot 2")
	bot.HomeSessionID = other.ID
	if err := s.InsertBot(ctx, bot, nil); !errors.Is(err, domain.ErrBotSessionNotOwned) {
		t.Fatalf("insert with another bot's session: err = %v, want ErrBotSessionNotOwned", err)
	}
	if _, found, err := s.GetBot(ctx, "b-2"); err != nil || found {
		t.Fatalf("refused bot was stored: found=%v err=%v", found, err)
	}
}

// Bots no longer have rules. A row an earlier build saved with rules in its
// settings still reads, and the rules are dropped.
func TestBotSettingsIgnoreRetiredRules(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dataDir)
	if err := s.InsertBot(ctx, sampleBot("b-1", "Alpha"), nil); err != nil {
		t.Fatal(err)
	}
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	if _, err := raw.ExecContext(ctx, `UPDATE bots SET settings = json_set(settings, '$.rules', 'Small PRs only.') WHERE id = 'b-1'`); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.GetBot(ctx, "b-1")
	if err != nil || !ok {
		t.Fatalf("get bot with retired rules: ok=%v err=%v", ok, err)
	}
	if got.Settings.AskBeforeSessions != 3 || !got.Settings.AutoReview {
		t.Fatalf("settings = %+v", got.Settings)
	}
	if _, err := s.UpdateBot(ctx, got); err != nil {
		t.Fatal(err)
	}
	var settings string
	if err := raw.QueryRowContext(ctx, `SELECT settings FROM bots WHERE id = 'b-1'`).Scan(&settings); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(settings, "rules") {
		t.Fatalf("settings after a save = %s, want no rules", settings)
	}
}

// A worker's repos are recorded at spawn and read back on restore. A repo
// removed from the bot drops out, and another bot's repo is refused.
func TestSessionBotReposRecordedAndDroppedWithTheirRepo(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if err := s.InsertBot(ctx, sampleBot("b-1", "Bot 1"), []domain.BotRepo{
		sampleBotRepo("r-web", "web", "/src/web"), sampleBotRepo("r-api", "api", "/src/api"), sampleBotRepo("r-docs", "docs", "/src/docs"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertBot(ctx, sampleBot("b-2", "Bot 2"), []domain.BotRepo{sampleBotRepo("r-other", "other", "/src/other")}); err != nil {
		t.Fatal(err)
	}
	worker, err := s.CreateSession(ctx, botSession("b-1", domain.KindWorker))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetSessionBotRepos(ctx, worker.ID, []domain.BotRepoID{"r-web", "r-docs", "r-api"}); err != nil {
		t.Fatalf("record repos: %v", err)
	}
	// In the order chosen, not by id or by when the repo was added.
	if got, err := s.ListSessionBotRepoIDs(ctx, worker.ID); err != nil || !slices.Equal(got, []domain.BotRepoID{"r-web", "r-docs", "r-api"}) {
		t.Fatalf("repos = %v, %v", got, err)
	}
	if err := s.SetSessionBotRepos(ctx, worker.ID, []domain.BotRepoID{"r-other"}); !errors.Is(err, domain.ErrBotRepoNotOwned) {
		t.Fatalf("another bot's repo err = %v, want ErrBotRepoNotOwned", err)
	}

	repos, err := s.ListBotRepos(ctx, "b-1")
	if err != nil {
		t.Fatal(err)
	}
	var kept []domain.BotRepo
	for _, repo := range repos {
		if repo.ID != "r-api" {
			kept = append(kept, repo)
		}
	}
	if _, err := s.ReplaceBotRepos(ctx, "b-1", kept); err != nil {
		t.Fatalf("remove api: %v", err)
	}
	if got, err := s.ListSessionBotRepoIDs(ctx, worker.ID); err != nil || !slices.Equal(got, []domain.BotRepoID{"r-web", "r-docs"}) {
		t.Fatalf("repos after removing api = %v, %v", got, err)
	}
}
