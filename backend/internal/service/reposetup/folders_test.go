package reposetup

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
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

func TestInspectFolderKinds(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	root := t.TempDir()

	empty := mkdir(t, filepath.Join(root, "empty"))
	writeFile(t, filepath.Join(empty, ".DS_Store"), "x")

	files := mkdir(t, filepath.Join(root, "files"))
	writeFile(t, filepath.Join(files, "main.py"), "print(1)\n")
	writeFile(t, filepath.Join(files, ".env"), "SECRET=1\n")
	mkdir(t, filepath.Join(files, "node_modules", "x"))

	withIgnore := mkdir(t, filepath.Join(root, "with-ignore"))
	writeFile(t, filepath.Join(withIgnore, ".gitignore"), "dist/\n")
	mkdir(t, filepath.Join(withIgnore, "dist"))

	unborn := mkdir(t, filepath.Join(root, "unborn"))
	runGit(t, unborn, "init", "-q", "-b", "trunk")
	writeFile(t, filepath.Join(unborn, "a.txt"), "a")

	repo := mkdir(t, filepath.Join(root, "repo"))
	runGit(t, repo, "init", "-q")
	runGit(t, repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	inside := mkdir(t, filepath.Join(repo, "sub"))

	spaced := mkdir(t, filepath.Join(root, "spaced   "))
	runGit(t, spaced, "init", "-q")
	runGit(t, spaced, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")

	bare := filepath.Join(root, "bare.git")
	runGit(t, root, "init", "-q", "--bare", bare)

	nested := mkdir(t, filepath.Join(root, "nested"))
	writeFile(t, filepath.Join(nested, "README"), "x")
	runGit(t, mkdir(t, filepath.Join(nested, "child")), "init", "-q")

	cases := []struct {
		path        string
		kind        FolderKind
		confirm     bool
		gitignore   string
		hasIgnore   bool
		nestedRepos []string
		repoRoot    string
	}{
		{path: empty, kind: FolderEmpty},
		{path: files, kind: FolderFiles, confirm: true, gitignore: "node_modules/\n.env\n"},
		{path: withIgnore, kind: FolderFiles, confirm: true, hasIgnore: true},
		{path: unborn, kind: FolderUnborn, confirm: true},
		{path: repo, kind: FolderRepo},
		{path: spaced, kind: FolderRepo},
		{path: inside, kind: FolderInsideRepo, repoRoot: repo},
		{path: bare, kind: FolderUnsupported},
		{path: nested, kind: FolderFiles, confirm: true, nestedRepos: []string{"child"}},
	}
	for _, tc := range cases {
		facts, err := svc.InspectFolder(ctx, tc.path)
		if err != nil {
			t.Fatalf("InspectFolder(%s): %v", tc.path, err)
		}
		if facts.Kind != tc.kind || facts.NeedsConfirm != tc.confirm || facts.SuggestedGitignore != tc.gitignore || facts.HasGitignore != tc.hasIgnore {
			t.Errorf("InspectFolder(%s) = %+v", filepath.Base(tc.path), facts)
		}
		if strings.Join(facts.NestedRepos, ",") != strings.Join(tc.nestedRepos, ",") {
			t.Errorf("InspectFolder(%s) nested = %v", filepath.Base(tc.path), facts.NestedRepos)
		}
		if tc.repoRoot != "" && !samePath(facts.RepoRoot, tc.repoRoot) {
			t.Errorf("InspectFolder(%s) root = %q", filepath.Base(tc.path), facts.RepoRoot)
		}
	}
	// Inspecting writes nothing.
	if _, err := os.Stat(filepath.Join(files, ".git")); !os.IsNotExist(err) {
		t.Fatalf("inspect made a repo: %v", err)
	}
	for _, bad := range []string{"relative", filepath.Join(root, "missing"), filepath.Join(files, "main.py")} {
		if _, err := svc.InspectFolder(ctx, bad); err == nil {
			t.Errorf("InspectFolder(%q) succeeded", bad)
		}
	}
}

func TestInitFolderEmptyMakesMainWithEmptyCommit(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "new"))
	writeFile(t, filepath.Join(dir, ".DS_Store"), "x")

	facts, err := svc.InitFolder(context.Background(), InitFolderInput{Path: dir})
	if err != nil {
		t.Fatalf("InitFolder: %v", err)
	}
	if facts.Kind != FolderRepo {
		t.Fatalf("kind = %s", facts.Kind)
	}
	if branch := runGit(t, dir, "symbolic-ref", "--short", "HEAD"); branch != domain.DefaultBranchName {
		t.Fatalf("branch = %q", branch)
	}
	if files := runGit(t, dir, "ls-tree", "-r", "--name-only", "HEAD"); files != "" {
		t.Fatalf("empty folder committed %q", files)
	}
	if author := runGit(t, dir, "log", "-1", "--format=%an"); author != "Agent Orchestrator" {
		t.Fatalf("author = %q", author)
	}
	// Its branch is main.
	if branch := runGit(t, dir, "symbolic-ref", "--short", "HEAD"); branch != domain.DefaultBranchName {
		t.Fatalf("branch = %q, want %q", branch, domain.DefaultBranchName)
	}
	// Running it again is a no-op.
	if again, err := svc.InitFolder(context.Background(), InitFolderInput{Path: dir}); err != nil || again.Kind != FolderRepo {
		t.Fatalf("second InitFolder = %+v, %v", again, err)
	}
	if count := runGit(t, dir, "rev-list", "--count", "HEAD"); count != "1" {
		t.Fatalf("commits = %s", count)
	}
}

func TestInitFolderWithFilesNeedsConfirmAndNeverWritesGitignoreSilently(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proj"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "SECRET=1\n")

	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: dir}); !errors.Is(err, ErrFolderNeedsConfirm) {
		t.Fatalf("unconfirmed InitFolder err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
		t.Fatal("unconfirmed init made a repo")
	}

	// Confirmed without a .gitignore: every file is committed, none is written.
	plain := mkdir(t, filepath.Join(t.TempDir(), "plain"))
	writeFile(t, filepath.Join(plain, "a.txt"), "a")
	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: plain, Confirm: true}); err != nil {
		t.Fatalf("InitFolder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(plain, ".gitignore")); !os.IsNotExist(err) {
		t.Fatal("a .gitignore was written without being asked for")
	}
	if files := runGit(t, plain, "ls-tree", "-r", "--name-only", "HEAD"); files != "a.txt" {
		t.Fatalf("committed %q", files)
	}

	// Confirmed with the accepted suggestion: it is written and honoured.
	facts, err := svc.InspectFolder(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	ignore := facts.SuggestedGitignore
	if ignore != ".env\n" {
		t.Fatalf("suggestion = %q", ignore)
	}
	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: dir, Confirm: true, Gitignore: &ignore}); err != nil {
		t.Fatalf("InitFolder: %v", err)
	}
	if files := runGit(t, dir, "ls-tree", "-r", "--name-only", "HEAD"); files != ".gitignore\nmain.go" {
		t.Fatalf("committed %q", files)
	}
}

func TestInitFolderRefusals(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	root := t.TempDir()

	nested := mkdir(t, filepath.Join(root, "nested"))
	writeFile(t, filepath.Join(nested, "a"), "a")
	runGit(t, mkdir(t, filepath.Join(nested, "child")), "init", "-q")
	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: nested, Confirm: true}); !errors.Is(err, ErrFolderNestedRepos) {
		t.Fatalf("nested err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(nested, ".git")); !os.IsNotExist(err) {
		t.Fatal("nested refusal left a repo")
	}

	hasIgnore := mkdir(t, filepath.Join(root, "has-ignore"))
	writeFile(t, filepath.Join(hasIgnore, ".gitignore"), "x\n")
	ignore := "y\n"
	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: hasIgnore, Confirm: true, Gitignore: &ignore}); !errors.Is(err, ErrFolderHasGitignore) {
		t.Fatalf("has-ignore err = %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(hasIgnore, ".gitignore")); string(got) != "x\n" {
		t.Fatalf(".gitignore changed to %q", got)
	}

	repo := mkdir(t, filepath.Join(root, "repo"))
	runGit(t, repo, "init", "-q")
	runGit(t, repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	if _, err := svc.InitFolder(ctx, InitFolderInput{Path: mkdir(t, filepath.Join(repo, "sub"))}); !errors.Is(err, ErrFolderNotInitable) {
		t.Fatalf("inside-repo err = %v", err)
	}

	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, broad := range []string{home, mkdir(t, filepath.Join(home, "Desktop")), mkdir(t, filepath.Join(home, ".ao", "data", "x")), "/"} {
		if _, err := svc.InitFolder(ctx, InitFolderInput{Path: broad, Confirm: true}); !errors.Is(err, ErrFolderUnsafe) {
			t.Errorf("InitFolder(%s) err = %v", broad, err)
		}
	}
}

func TestCheckFolderSafeRefusesSystemAndMediaFolders(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, broad := range []string{
		"/Users", "/Volumes", filepath.Join("/Volumes", "Backup"), "/Applications",
		filepath.Join(home, "Pictures"), filepath.Join(home, "Music"), filepath.Join(home, "Applications"),
		filepath.Join(home, "Library"), filepath.Join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "app"),
	} {
		if err := checkFolderSafe(broad); !errors.Is(err, ErrFolderUnsafe) {
			t.Errorf("checkFolderSafe(%s) = %v", broad, err)
		}
	}
	for _, project := range []string{filepath.Join(home, "Desktop", "app"), filepath.Join(home, "Pictures", "site"), filepath.Join("/Volumes", "Backup", "app")} {
		if err := checkFolderSafe(project); err != nil {
			t.Errorf("checkFolderSafe(%s) = %v", project, err)
		}
	}
}

func TestInitFolderUnbornKeepsItsBranchAndUsersIdentity(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "unborn"))
	runGit(t, dir, "init", "-q", "-b", "trunk")
	runGit(t, dir, "config", "user.name", "Pat")
	runGit(t, dir, "config", "user.email", "pat@example.com")
	writeFile(t, filepath.Join(dir, "a.txt"), "a")

	if _, err := svc.InitFolder(context.Background(), InitFolderInput{Path: dir, Confirm: true}); err != nil {
		t.Fatalf("InitFolder: %v", err)
	}
	if branch := runGit(t, dir, "symbolic-ref", "--short", "HEAD"); branch != "trunk" {
		t.Fatalf("branch = %q", branch)
	}
	if author := runGit(t, dir, "log", "-1", "--format=%an"); author != "Pat" {
		t.Fatalf("author = %q", author)
	}
	if branch := runGit(t, dir, "symbolic-ref", "--short", "HEAD"); branch != "trunk" {
		t.Fatalf("branch = %q, want trunk", branch)
	}
}

func TestInitFolderFailureLeavesFolderAsItWas(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "proj"))
	writeFile(t, filepath.Join(dir, "a.txt"), "a")
	// A pre-commit hook cannot fail it (--no-verify), so break the commit with
	// an unreadable file instead.
	locked := filepath.Join(dir, "locked.txt")
	writeFile(t, locked, "x")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o600) })
	if f, err := os.Open(locked); err == nil {
		_ = f.Close()
		t.Skip("running as a user that can read any file")
	}
	ignore := "dist/\n"
	if _, err := svc.InitFolder(context.Background(), InitFolderInput{Path: dir, Confirm: true, Gitignore: &ignore}); err == nil {
		t.Fatal("InitFolder succeeded")
	}
	for _, name := range []string{".git", ".gitignore"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Errorf("%s left behind: %v", name, err)
		}
	}
}

func TestInitFolderCommitFailureKeepsTheUsersStaging(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	dir := unbornWithStaging(t)
	writeFile(t, filepath.Join(dir, ".git", "refs", "heads", "trunk.lock"), "")
	if _, err := svc.InitFolder(context.Background(), InitFolderInput{Path: dir, Confirm: true}); err == nil {
		t.Fatal("InitFolder succeeded")
	}
	assertStagingUntouched(t, dir)
}

func TestSetRemote(t *testing.T) {
	isolateGit(t)
	ctx := context.Background()
	root := t.TempDir()
	newRepo := func(name string) string {
		dir := mkdir(t, filepath.Join(root, name))
		runGit(t, dir, "init", "-q", "-b", "main")
		runGit(t, dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
		return dir
	}

	t.Run("url", func(t *testing.T) {
		svc, _, _ := newTestService(t)
		dir := newRepo("url")
		facts, err := svc.SetRemote(ctx, RemoteInput{Path: dir, URL: "https://example.com/a.git"})
		if err != nil || facts.OriginURL != "https://example.com/a.git" {
			t.Fatalf("SetRemote = %+v, %v", facts, err)
		}
		if _, err := svc.SetRemote(ctx, RemoteInput{Path: dir, URL: "https://example.com/b.git"}); !errors.Is(err, ErrRemoteExists) {
			t.Fatalf("second SetRemote err = %v", err)
		}
	})

	t.Run("github creates, adds origin and pushes", func(t *testing.T) {
		dir := newRepo("gh")
		// The "GitHub" remote is a local bare repo the fake gh stands in for.
		bare := filepath.Join(root, "remote.git")
		runGit(t, root, "init", "-q", "--bare", bare)
		runGit(t, dir, "config", "url."+bare+".pushInsteadOf", "https://github.com/me/gh.git")
		var calls []string
		svc := New(Deps{GH: func(_ context.Context, d string, args ...string) (string, error) {
			calls = append(calls, strings.Join(args, " "))
			return "", ghSourcePush(args)
		}})
		facts, err := svc.SetRemote(ctx, RemoteInput{Path: dir, GitHub: &GitHubRemote{Owner: "me", Name: "gh"}})
		if err != nil {
			t.Fatalf("SetRemote: %v", err)
		}
		if facts.OriginURL != "https://github.com/me/gh.git" || strings.Join(calls, ";") != "repo create me/gh --private --source "+dir+" --remote origin --push" {
			t.Fatalf("facts = %+v calls = %v", facts, calls)
		}
		if head := runGit(t, bare, "rev-parse", "main"); head != runGit(t, dir, "rev-parse", "HEAD") {
			t.Fatal("main was not pushed")
		}
	})

	t.Run("github create failure adds no origin", func(t *testing.T) {
		dir := newRepo("ghfail")
		svc := New(Deps{GH: func(context.Context, string, ...string) (string, error) {
			return "", errors.New("not logged in")
		}})
		if _, err := svc.SetRemote(ctx, RemoteInput{Path: dir, GitHub: &GitHubRemote{Owner: "me", Name: "x"}}); !errors.Is(err, ErrRemoteCreateFailed) {
			t.Fatalf("err = %v", err)
		}
		if out, err := exec.Command("git", "-C", dir, "remote").Output(); err != nil || strings.TrimSpace(string(out)) != "" {
			t.Fatalf("remotes = %q, %v", out, err)
		}
	})

	t.Run("refusals", func(t *testing.T) {
		svc, _, _ := newTestService(t)
		dir := newRepo("bad")
		empty := mkdir(t, filepath.Join(root, "plain"))
		for _, in := range []RemoteInput{
			{Path: dir},
			{Path: dir, URL: "https://x/y.git", GitHub: &GitHubRemote{Owner: "a", Name: "b"}},
			{Path: dir, URL: "--upload-pack=evil"},
			{Path: dir, GitHub: &GitHubRemote{Owner: "a", Name: "b c"}},
			{Path: dir, GitHub: &GitHubRemote{Owner: "-a", Name: "b"}},
		} {
			if _, err := svc.SetRemote(ctx, in); !errors.Is(err, ErrRemoteInvalid) {
				t.Errorf("SetRemote(%+v) err = %v", in, err)
			}
		}
		if _, err := svc.SetRemote(ctx, RemoteInput{Path: empty, URL: "https://x/y.git"}); !errors.Is(err, ErrRemoteNeedsCommit) {
			t.Errorf("plain folder err = %v", err)
		}
	})
}

// Without a git identity the first commit is the user's GitHub noreply
// address, so the commit pushed to GitHub is not Orchestrator's placeholder.
func TestInitFolderCommitsAsTheGitHubUserWithoutAGitIdentity(t *testing.T) {
	isolateGit(t)
	svc := New(Deps{GH: func(_ context.Context, _ string, args ...string) (string, error) {
		if strings.Join(args, " ") == "api user --jq .id,.login" {
			return "42\nocto", nil
		}
		return "", errors.New("unexpected gh")
	}})
	dir := mkdir(t, filepath.Join(t.TempDir(), "app"))
	if _, err := svc.InitFolder(context.Background(), InitFolderInput{Path: dir}); err != nil {
		t.Fatal(err)
	}
	if got := runGit(t, dir, "log", "-1", "--format=%an <%ae>"); got != "octo <42+octo@users.noreply.github.com>" {
		t.Fatalf("author = %s", got)
	}
}

// A broad folder is refused as too broad even when macOS blocks reading it or
// it is too big to walk; any other unreadable folder gets a clear refusal, not
// a server error.
func TestFolderReadErrorExplainsBlockedAndBroadFolders(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	blocked := fmt.Errorf("open: %w", fs.ErrPermission)
	for _, c := range []struct {
		path string
		in   error
		want error
	}{
		{filepath.Join(home, "Documents"), blocked, ErrFolderUnsafe},
		{home, ErrFolderTooLarge, ErrFolderUnsafe},
		{"/", ErrFolderTooLarge, ErrFolderUnsafe},
		{filepath.Join(home, "Desktop", "app"), blocked, ErrFolderNotReadable},
		{filepath.Join(home, "Desktop", "app"), ErrFolderTooLarge, ErrFolderTooLarge},
	} {
		if got := folderReadError(c.path, c.in); !errors.Is(got, c.want) {
			t.Errorf("folderReadError(%s, %v) = %v, want %v", c.path, c.in, got, c.want)
		}
	}
}

func TestInspectFolderRefusesAnUnreadableFolderClearly(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads any folder")
	}
	isolateGit(t)
	svc, _, _ := newTestService(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "locked"))
	writeFile(t, filepath.Join(dir, "a.txt"), "a")
	if err := os.Chmod(dir, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })

	if _, err := svc.InspectFolder(context.Background(), dir); !errors.Is(err, ErrFolderNotReadable) {
		t.Fatalf("InspectFolder = %v", err)
	}
	if _, err := svc.CheckRepo(context.Background(), dir); !errors.Is(err, ErrFolderNotReadable) {
		t.Fatalf("CheckRepo = %v", err)
	}
}

func newTestService(t *testing.T) (*Service, any, any) {
	t.Helper()
	return New(Deps{}), nil, nil
}

func TestInitFolderLeavesAnIndexItCouldNotInstallForTheNextCall(t *testing.T) {
	isolateGit(t)
	svc, _, _ := newTestService(t)
	dir := unbornWithStaging(t)
	lock := filepath.Join(dir, ".git", "index.lock")
	writeFile(t, lock, "")
	in := InitFolderInput{Path: dir, Confirm: true}
	if _, err := svc.InitFolder(context.Background(), in); err == nil {
		t.Fatal("InitFolder succeeded with the index locked")
	}
	if left := pendingIndexes(t, dir); len(left) != 1 {
		t.Fatalf("pending indexes = %v, want the committed one", left)
	}
	if staged := runGit(t, dir, "show", ":README.md"); staged != "staged" {
		t.Fatalf("staged README = %q", staged)
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.InitFolder(context.Background(), in); err != nil {
		t.Fatalf("InitFolder again: %v", err)
	}
	if status := runGit(t, dir, "status", "--porcelain"); status != "" {
		t.Fatalf("status after the index was installed = %q", status)
	}
	if left := pendingIndexes(t, dir); len(left) != 0 {
		t.Fatalf("pending index left behind: %v", left)
	}
}
