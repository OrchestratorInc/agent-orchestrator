package bot

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// isolateGit keeps the user's git config out of a test: no global identity,
// hooks or default branch.
func isolateGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	// A service built without a GH fake runs the real gh: keep it signed
	// out, so it fails at once instead of reading the user's account.
	t.Setenv("GH_CONFIG_DIR", t.TempDir())
	t.Setenv("GH_TOKEN", "")
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_ENTERPRISE_TOKEN", "")
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func mkdir(t *testing.T, path string) string {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestSetRemoteRefreshesBotRepoOrigin(t *testing.T) {
	isolateGit(t)
	ctx := context.Background()
	store := newFakeStore()
	events := &[]string{}
	svc := New(Deps{
		Store:    store,
		Sessions: &fakeSessions{store: store, events: events},
		Folders:  &fakeFolders{events: events},
	})
	dir := mkdir(t, filepath.Join(t.TempDir(), "app"))
	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: dir}); err != nil {
		t.Fatal(err)
	}
	// A repo held from before the add-time check, with no origin yet.
	bot := domain.Bot{ID: "bot-1", OwnerID: domain.LocalBotOwnerID, Name: "B", HomeSessionID: "home-1"}
	before := domain.BotRepo{ID: "repo-1", BotID: bot.ID, Name: "app", Path: dir, DefaultBranch: domain.DefaultBranchName}
	if err := store.InsertBot(ctx, bot, []domain.BotRepo{before}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetRemote(ctx, RemoteInput{Path: dir, URL: "https://example.com/app.git"}); err != nil {
		t.Fatalf("SetRemote: %v", err)
	}
	after := store.repos[bot.ID][0]
	if after.ID != before.ID || after.OriginURL != "https://example.com/app.git" {
		t.Fatalf("repo after = %+v", after)
	}
}
