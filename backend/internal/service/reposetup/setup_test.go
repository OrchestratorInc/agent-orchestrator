package reposetup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/gitdefault"
)

// fakeGitHub stands in for gh: it knows one user and one org, records repo
// creations, and pushes land in a local bare repo per created repository.
type fakeGitHub struct {
	t       *testing.T
	root    string
	global  string
	created []string
}

func newFakeGitHub(t *testing.T) *fakeGitHub {
	t.Helper()
	root := t.TempDir()
	global := filepath.Join(root, "gitconfig")
	if err := os.WriteFile(global, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	return &fakeGitHub{t: t, root: root, global: global}
}

func (f *fakeGitHub) run(_ context.Context, _ string, args ...string) (string, error) {
	switch strings.Join(args, " ") {
	case "api user --jq .login":
		return "me", nil
	case "api user/orgs --jq .[].login":
		return "acme\n", nil
	}
	if len(args) >= 3 && args[0] == "repo" && args[1] == "create" {
		f.created = append(f.created, strings.Join(args[2:4], " "))
		bare := filepath.Join(f.root, strings.ReplaceAll(args[2], "/", "_")+".git")
		runGit(f.t, f.root, "init", "-q", "--bare", bare)
		runGit(f.t, f.root, "config", "--file", f.global, "url."+bare+".pushInsteadOf", "https://github.com/"+args[2]+".git")
		return "", ghSourcePush(args)
	}
	return "", errors.New("unexpected gh " + strings.Join(args, " "))
}

// ghSourcePush does what `gh repo create --source DIR --remote origin --push`
// does once the repository exists: add origin and push the current branch.
func ghSourcePush(args []string) error {
	source := ""
	for i, arg := range args {
		if arg == "--source" && i+1 < len(args) {
			source = args[i+1]
		}
	}
	if source == "" {
		return nil
	}
	if out, err := exec.Command("git", "-C", source, "remote", "add", "origin", "https://github.com/"+args[2]+".git").CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	if out, err := exec.Command("git", "-C", source, "push", "--quiet", "-u", "origin", "HEAD").CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	return nil
}

func newSetupService(t *testing.T, gh *fakeGitHub) (*Service, any) {
	t.Helper()
	return New(Deps{GH: gh.run}), nil
}

func TestCheckRepo(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	root := t.TempDir()

	ready := mkdir(t, filepath.Join(root, "ready"))
	runGit(t, ready, "init", "-q", "-b", "main")
	runGit(t, ready, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	runGit(t, ready, "remote", "add", "origin", "https://example.com/ready.git")
	check, err := svc.CheckRepo(ctx, ready)
	if err != nil || !check.Ready || len(check.Gaps) != 0 || check.Owners != nil {
		t.Fatalf("ready = %+v, %v", check, err)
	}

	local := mkdir(t, filepath.Join(root, "local"))
	runGit(t, local, "init", "-q", "-b", "main")
	runGit(t, local, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	check, err = svc.CheckRepo(ctx, local)
	if err != nil || check.Ready || len(check.Gaps) != 1 || check.Gaps[0].ID != GapNoRemote {
		t.Fatalf("local = %+v, %v", check, err)
	}

	plain := mkdir(t, filepath.Join(root, "My App"))
	writeFile(t, filepath.Join(plain, "main.go"), "package main\n")
	check, err = svc.CheckRepo(ctx, plain)
	if err != nil || check.Ready || check.Gaps[0].ID != GapNotGit || check.Name != "My-App" {
		t.Fatalf("plain = %+v, %v", check, err)
	}
	opts := check.Gaps[0].Options
	if len(opts) != 2 || opts[0].ID != OptionCreateGitHub || !opts[0].Recommended || opts[1].ID != OptionPickOther {
		t.Fatalf("options = %+v", opts)
	}
	if strings.Join(check.Owners, ",") != "me,acme" {
		t.Fatalf("owners = %v", check.Owners)
	}

	// Folders that can never be a bot repo are refused, not offered a fix.
	nested := mkdir(t, filepath.Join(root, "nested"))
	runGit(t, mkdir(t, filepath.Join(nested, "child")), "init", "-q")
	if _, err := svc.CheckRepo(ctx, nested); !errors.Is(err, ErrFolderNestedRepos) {
		t.Fatalf("nested err = %v", err)
	}
	if _, err := svc.CheckRepo(ctx, mkdir(t, filepath.Join(ready, "sub"))); !errors.Is(err, ErrFolderNotInitable) {
		t.Fatalf("inside err = %v", err)
	}
}

func TestPlanRepoSetupPreviewsTheFirstCommit(t *testing.T) {
	isolateGit(t)
	svc, _ := newSetupService(t, newFakeGitHub(t))
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "src", "a.ts"), "a")
	writeFile(t, filepath.Join(dir, "src", "b.ts"), "bb")
	writeFile(t, filepath.Join(dir, "package.json"), "{}")
	writeFile(t, filepath.Join(dir, ".env.local"), "KEY=1")
	writeFile(t, filepath.Join(dir, "node_modules", "x", "i.js"), "x")
	writeFile(t, filepath.Join(dir, "node_modules", "y.js"), "y")

	plan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if plan.Repository != "acme/proto" || !plan.Private || !plan.NewCommit {
		t.Fatalf("plan = %+v", plan)
	}
	if plan.Gitignore != "node_modules/\n.env.*\n" {
		t.Fatalf("gitignore = %q", plan.Gitignore)
	}
	if plan.IncludedFiles != 3 || plan.IncludedBytes != 5 {
		t.Fatalf("included %d files %d bytes: %+v", plan.IncludedFiles, plan.IncludedBytes, plan.Included)
	}
	if got := groupNames(plan.Included); got != "src/2,package.json1" {
		t.Fatalf("included = %s", got)
	}
	if got := groupNames(plan.LeftOut); got != "node_modules/2,.env.local1!" {
		t.Fatalf("left out = %s", got)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
		t.Fatal("plan made a repo")
	}

	// Without the suggested .gitignore, everything is committed.
	no := false
	plan, err = svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no})
	if err != nil || plan.Gitignore != "" || plan.IncludedFiles != 6 || len(plan.LeftOut) != 0 {
		t.Fatalf("plan without gitignore = %+v, %v", plan, err)
	}

	for _, bad := range []RepoSetupInput{
		{Path: dir, Option: OptionPickOther, Owner: "acme"},
		{Path: dir, Option: OptionCreateGitHub},
		{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Name: "bad name"},
	} {
		if _, err := svc.PlanRepoSetup(ctx, bad); err == nil {
			t.Errorf("plan %+v succeeded", bad)
		}
	}
}

func groupNames(groups []RepoFileGroup) string {
	parts := make([]string, 0, len(groups))
	for _, g := range groups {
		name := g.Name
		if g.Dir {
			name += "/"
		}
		part := name + strconv.Itoa(g.Files)
		if g.Secret {
			part += "!"
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, ",")
}

func TestApplyRepoSetupCreatesAndPushes(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")

	res, err := svc.ApplyRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	var ids []string
	for _, step := range res.Steps {
		ids = append(ids, step.ID+"="+step.Detail)
	}
	if got := strings.Join(ids, ","); got != "git_init="+dir+",gitignore=,first_commit=2,github_created=private,pushed=main" {
		t.Fatalf("steps = %s", got)
	}
	if !res.Check.Ready || res.Repository != "acme/proto" || res.URL != "https://github.com/acme/proto" {
		t.Fatalf("result = %+v", res)
	}
	if strings.Join(gh.created, ";") != "acme/proto --private" {
		t.Fatalf("created = %v", gh.created)
	}
	if files := runGit(t, dir, "ls-files"); files != ".gitignore\nmain.go" {
		t.Fatalf("committed %q", files)
	}
	bare := filepath.Join(gh.root, "acme_proto.git")
	if runGit(t, bare, "rev-parse", "main") != runGit(t, dir, "rev-parse", "HEAD") {
		t.Fatal("main was not pushed")
	}

	// Ready now: applying again does nothing.
	again, err := svc.ApplyRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil || len(again.Steps) != 0 || !again.Check.Ready || len(gh.created) != 1 {
		t.Fatalf("again = %+v, %v", again, err)
	}
}

// gh adds origin once it has created the repository, so a push that fails
// after that leaves an origin with nothing on it. Apply takes the origin off
// and undoes its own init, so a retry plans the same steps again and never
// reports a repo with nothing pushed as set up.
func TestApplyRepoSetupUndoesItselfWhenThePushFails(t *testing.T) {
	isolateGit(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	svc := New(Deps{GH: func(_ context.Context, _ string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			runGit(t, dir, "remote", "add", "origin", "git@github.com:acme/proto.git")
			return "", errors.New("Permission denied (publickey)")
		}
		return "me", nil
	}})
	_, err := svc.ApplyRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if !errors.Is(err, ErrRemotePushFailed) || !strings.Contains(err.Error(), "acme/proto was created on GitHub") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the failed setup left .git behind: %v", err)
	}
	check, err := svc.CheckRepo(context.Background(), dir)
	if err != nil || check.Ready {
		t.Fatalf("check after a failed push = %+v, %v", check, err)
	}
}

func TestApplyRepoSetupOnALocalRepoOnlyAddsGitHub(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	dir := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	runGit(t, dir, "init", "-q", "-b", "main")
	runGit(t, dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	public := false
	res, err := svc.ApplyRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "me", Private: &public})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(res.Steps) != 2 || res.Steps[0].ID != "github_created" || res.Steps[0].Detail != "public" || !res.Check.Ready {
		t.Fatalf("result = %+v", res)
	}
	if count := runGit(t, dir, "rev-list", "--count", "HEAD"); count != "1" {
		t.Fatalf("commits = %s", count)
	}
}

func TestApplyRepoSetupReportsEachPlannedStep(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"}

	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if got := strings.Join(plan.Steps, ","); got != "git_init,gitignore,first_commit,github_created,pushed" {
		t.Fatalf("plan steps = %s", got)
	}
	var events []string
	res, err := svc.ApplyRepoSetupWithProgress(ctx, in, func(p RepoSetupProgress) { events = append(events, p.Step+":"+p.State) })
	if err != nil || !res.Check.Ready {
		t.Fatalf("apply = %+v, %v", res, err)
	}
	var want []string
	for _, step := range plan.Steps {
		want = append(want, step+":running", step+":done")
	}
	if strings.Join(events, ",") != strings.Join(want, ",") {
		t.Fatalf("events = %v, want %v", events, want)
	}

	// A repo without an origin only gets the GitHub steps; with no gitignore wanted, no gitignore step.
	lib := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	runGit(t, lib, "init", "-q", "-b", "main")
	runGit(t, lib, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	libPlan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: lib, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil || strings.Join(libPlan.Steps, ",") != "github_created,pushed" {
		t.Fatalf("lib plan = %+v, %v", libPlan.Steps, err)
	}
	no := false
	other := mkdir(t, filepath.Join(t.TempDir(), "other"))
	writeFile(t, filepath.Join(other, ".env"), "KEY=1\n")
	otherPlan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: other, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no})
	if err != nil || strings.Join(otherPlan.Steps, ",") != "git_init,first_commit,github_created,pushed" {
		t.Fatalf("other plan = %+v, %v", otherPlan.Steps, err)
	}
}

func TestSecretsAtAnyDepthAreListedAndNeedAYes(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, "api", ".env"), "KEY=1\n")
	writeFile(t, filepath.Join(dir, "api", ".env.example"), "KEY=\n")
	writeFile(t, filepath.Join(dir, "certs", "server.pem"), "-----BEGIN-----\n")
	writeFile(t, filepath.Join(dir, "deploy", "id_rsa"), "key\n")

	facts, err := svc.InspectFolder(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{".env", "*.pem", "id_rsa"} {
		if !strings.Contains(facts.SuggestedGitignore, line+"\n") {
			t.Fatalf("suggested gitignore %q lacks %s", facts.SuggestedGitignore, line)
		}
	}
	if strings.Contains(facts.SuggestedGitignore, ".env.*") {
		t.Fatalf("an .env.example alone must not add .env.*: %q", facts.SuggestedGitignore)
	}

	// With the suggested .gitignore (the default) nothing secret is pushed.
	plan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil || len(plan.Secrets) != 0 {
		t.Fatalf("plan with gitignore: secrets %v, %v", plan.Secrets, err)
	}

	// Without it, every secret-looking file is listed, at any depth.
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	plan, err = svc.PlanRepoSetup(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(plan.Secrets, ","); got != "api/.env,certs/server.pem,deploy/id_rsa" {
		t.Fatalf("secrets = %s", got)
	}
	_, err = svc.ApplyRepoSetup(ctx, in)
	var secretsErr *RepoSecretsError
	if !errors.As(err, &secretsErr) || len(secretsErr.Files) != 3 {
		t.Fatalf("apply without a yes = %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(dir, ".git")); !errors.Is(statErr, os.ErrNotExist) || len(gh.created) != 0 {
		t.Fatal("a refused apply must change nothing")
	}
	in.PushSecrets = true
	if res, err := svc.ApplyRepoSetup(ctx, in); err != nil || !res.Check.Ready {
		t.Fatalf("apply with a yes = %+v, %v", res, err)
	}
	if files := runGit(t, dir, "ls-files"); !strings.Contains(files, "api/.env") {
		t.Fatalf("committed %q", files)
	}
}

func TestCommittedSecretsOfALocalRepoNeedAYes(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	writeFile(t, filepath.Join(dir, "config", "credentials.json"), "{}\n")
	runGit(t, dir, "init", "-q", "-b", "main")
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x")
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"}
	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil || strings.Join(plan.Secrets, ",") != "config/credentials.json" {
		t.Fatalf("plan secrets = %v, %v", plan.Secrets, err)
	}
	if _, err := svc.ApplyRepoSetup(ctx, in); !errors.Is(err, ErrRepoHasSecrets) || len(gh.created) != 0 {
		t.Fatalf("apply = %v (created %v)", err, gh.created)
	}
}

// git lists an ignored folder and then what is inside it again (certs/ and
// certs/server.pem); the preview counts each file once and marks a folder that
// holds a secret-looking file as secret.
func TestPlanRepoSetupCountsLeftOutFoldersOnce(t *testing.T) {
	isolateGit(t)
	svc, _ := newSetupService(t, newFakeGitHub(t))
	dir := mkdir(t, filepath.Join(t.TempDir(), "secrets"))
	writeFile(t, filepath.Join(dir, "app.js"), "a")
	writeFile(t, filepath.Join(dir, ".env.local"), "KEY=1")
	writeFile(t, filepath.Join(dir, "certs", "server.pem"), "-----BEGIN-----\n")
	writeFile(t, filepath.Join(dir, "config", "prod", ".env"), "KEY=1")

	plan, err := svc.PlanRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if got := groupNames(plan.LeftOut); got != "certs/1!,config/1!,.env.local1!" {
		t.Fatalf("left out = %s", got)
	}
	if got := groupNames(plan.Included); got != "app.js1" {
		t.Fatalf("included = %s", got)
	}
}

func unbornWithStaging(t *testing.T) string {
	t.Helper()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	runGit(t, dir, "init", "-q", "-b", "trunk")
	writeFile(t, filepath.Join(dir, "README.md"), "staged\n")
	runGit(t, dir, "add", "README.md")
	writeFile(t, filepath.Join(dir, "README.md"), "edited\n")
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	return dir
}

func assertStagingUntouched(t *testing.T, dir string) {
	t.Helper()
	if status := runGit(t, dir, "status", "--porcelain"); status != "AM README.md\n?? main.go" {
		t.Fatalf("status = %q", status)
	}
	if staged := runGit(t, dir, "show", ":README.md"); staged != "staged" {
		t.Fatalf("staged README = %q", staged)
	}
	if _, err := exec.Command("git", "-C", dir, "rev-parse", "--verify", "--quiet", "HEAD").Output(); err == nil {
		t.Fatal("HEAD left behind")
	}
	leftovers, _ := filepath.Glob(filepath.Join(dir, ".git", "ao-setup-index-*"))
	if len(leftovers) != 0 {
		t.Fatalf("temporary index left behind: %v", leftovers)
	}
}

func TestPlanRepoSetupCountsFilesAlreadyStaged(t *testing.T) {
	isolateGit(t)
	svc, _ := newSetupService(t, newFakeGitHub(t))
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	runGit(t, dir, "init", "-q", "-b", "trunk")
	writeFile(t, filepath.Join(dir, "README.md"), "hi\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")
	writeFile(t, filepath.Join(dir, "gone.txt"), "x")
	runGit(t, dir, "add", "-f", "README.md", ".env", "gone.txt")
	if err := os.Remove(filepath.Join(dir, "gone.txt")); err != nil {
		t.Fatal(err)
	}
	plan, err := svc.PlanRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if got := groupNames(plan.Included); got != ".env1!,README.md1" || plan.IncludedFiles != 2 {
		t.Fatalf("included = %s (%d)", got, plan.IncludedFiles)
	}
	if strings.Join(plan.Secrets, ",") != ".env" {
		t.Fatalf("secrets = %v", plan.Secrets)
	}
}

func TestApplyRepoSetupKeepsTheUsersStagingWhenGitHubFails(t *testing.T) {
	isolateGit(t)
	dir := unbornWithStaging(t)
	failing := New(Deps{GH: func(_ context.Context, _ string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			return "", errors.New("HTTP 422")
		}
		return "me", nil
	}})
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	if _, err := failing.ApplyRepoSetup(context.Background(), in); err == nil {
		t.Fatal("apply succeeded")
	}
	assertStagingUntouched(t, dir)

	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	if _, err := svc.ApplyRepoSetup(context.Background(), in); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if status := runGit(t, dir, "status", "--porcelain"); status != "" {
		t.Fatalf("status after setup = %q", status)
	}
	if files := runGit(t, dir, "ls-files"); files != "README.md\nmain.go" {
		t.Fatalf("index = %q", files)
	}
	leftovers, _ := filepath.Glob(filepath.Join(dir, ".git", "ao-setup-index-*"))
	if len(leftovers) != 0 {
		t.Fatalf("temporary index left behind: %v", leftovers)
	}
}

func TestApplyRepoSetupKeepsASplitIndexReadableWhenGitHubFails(t *testing.T) {
	isolateGit(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	runGit(t, dir, "init", "-q", "-b", "trunk")
	runGit(t, dir, "config", "core.splitIndex", "true")
	runGit(t, dir, "config", "splitIndex.maxPercentChange", "0")
	runGit(t, dir, "config", "splitIndex.sharedIndexExpire", "now")
	writeFile(t, filepath.Join(dir, "README.md"), "staged\n")
	runGit(t, dir, "add", "README.md")
	writeFile(t, filepath.Join(dir, "README.md"), "edited\n")
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	failing := New(Deps{GH: func(_ context.Context, _ string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			return "", errors.New("HTTP 422")
		}
		return "me", nil
	}})
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	if _, err := failing.ApplyRepoSetup(context.Background(), in); err == nil {
		t.Fatal("apply succeeded")
	}
	assertStagingUntouched(t, dir)
}

func TestACheckThroughASymlinkLeavesARunningSetupsIndex(t *testing.T) {
	isolateGit(t)
	dir := unbornWithStaging(t)
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(dir, alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	var svc *Service
	svc = New(Deps{GH: func(ctx context.Context, _ string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			if _, err := svc.CheckRepo(ctx, alias); err != nil {
				t.Errorf("check through the alias: %v", err)
			}
			return "", errors.New("HTTP 422")
		}
		return "me", nil
	}})
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	if _, err := svc.ApplyRepoSetup(context.Background(), in); err == nil {
		t.Fatal("apply succeeded")
	}
	assertStagingUntouched(t, dir)
}

func TestACheckOfASubfolderLeavesItsParentsRunningSetup(t *testing.T) {
	isolateGit(t)
	dir := unbornWithStaging(t)
	child := mkdir(t, filepath.Join(dir, "child"))
	writeFile(t, filepath.Join(child, "b.txt"), "b\n")
	gh := newFakeGitHub(t)
	var svc *Service
	svc = New(Deps{GH: func(ctx context.Context, cwd string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			_, _ = svc.CheckRepo(ctx, child)
		}
		return gh.run(ctx, cwd, args...)
	}})
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	if _, err := svc.ApplyRepoSetup(context.Background(), in); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if status := runGit(t, dir, "status", "--porcelain"); status != "" {
		t.Fatalf("status after setup = %q, want the first commit's staging", status)
	}
}

func TestApplyRepoSetupReportsAPendingIndexThatIsGone(t *testing.T) {
	isolateGit(t)
	dir := unbornWithStaging(t)
	gh := newFakeGitHub(t)
	svc := New(Deps{GH: func(ctx context.Context, cwd string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			for _, path := range pendingIndexes(t, dir) {
				_ = os.Remove(path)
			}
		}
		return gh.run(ctx, cwd, args...)
	}})
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	if _, err := svc.ApplyRepoSetup(context.Background(), in); !errors.Is(err, errPendingIndexGone) {
		t.Fatalf("apply err = %v, want the gone pending index reported", err)
	}
}

func pendingIndexes(t *testing.T, dir string) []string {
	t.Helper()
	found, err := filepath.Glob(filepath.Join(dir, ".git", "ao-setup-index-*"))
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func TestApplyRepoSetupKeepsStagingTheUserChangedDuringSetup(t *testing.T) {
	isolateGit(t)
	dir := unbornWithStaging(t)
	gh := newFakeGitHub(t)
	svc := New(Deps{GH: func(ctx context.Context, cwd string, args ...string) (string, error) {
		if len(args) > 1 && args[0] == "repo" && args[1] == "create" {
			writeFile(t, filepath.Join(dir, "notes.txt"), "mine\n")
			runGit(t, dir, "add", "notes.txt")
		}
		return gh.run(ctx, cwd, args...)
	}})
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	_, err := svc.ApplyRepoSetup(context.Background(), in)
	if !errors.Is(err, ErrStagingChanged) || !strings.Contains(err.Error(), "acme/proto was created and pushed") {
		t.Fatalf("apply err = %v", err)
	}
	if files := runGit(t, dir, "ls-files"); files != "README.md\nnotes.txt" {
		t.Fatalf("index = %q, want the user's", files)
	}
	if staged := runGit(t, dir, "show", ":README.md"); staged != "staged" {
		t.Fatalf("staged README = %q", staged)
	}
	if left := pendingIndexes(t, dir); len(left) != 0 {
		t.Fatalf("pending index left behind: %v", left)
	}
	check, err := svc.CheckRepo(context.Background(), dir)
	if err != nil || !check.Ready {
		t.Fatalf("check = %+v, %v", check, err)
	}
	if files := runGit(t, dir, "ls-files"); files != "README.md\nnotes.txt" {
		t.Fatalf("index after check = %q, want the user's", files)
	}
}

func TestApplyRepoSetupLeavesAnIndexItCouldNotInstallForTheNextCheck(t *testing.T) {
	isolateGit(t)
	dir := unbornWithStaging(t)
	lock := filepath.Join(dir, ".git", "index.lock")
	writeFile(t, lock, "")
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no}
	if _, err := svc.ApplyRepoSetup(context.Background(), in); err == nil || errors.Is(err, ErrStagingChanged) {
		t.Fatalf("apply err = %v, want the index lock", err)
	}
	if left := pendingIndexes(t, dir); len(left) != 1 {
		t.Fatalf("pending indexes = %v, want the committed one", left)
	}
	if _, err := svc.CheckRepo(context.Background(), dir); err == nil {
		t.Fatal("check reported the folder while its index could not be installed")
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	check, err := svc.CheckRepo(context.Background(), dir)
	if err != nil || !check.Ready {
		t.Fatalf("check = %+v, %v", check, err)
	}
	if status := runGit(t, dir, "status", "--porcelain"); status != "" {
		t.Fatalf("status after the index was installed = %q", status)
	}
	if left := pendingIndexes(t, dir); len(left) != 0 {
		t.Fatalf("pending index left behind: %v", left)
	}
}

func TestSetupEmptyClone(t *testing.T) {
	isolateGit(t)
	svc := New(Deps{GH: func(context.Context, string, ...string) (string, error) {
		t.Fatal("empty clone setup contacted GitHub")
		return "", nil
	}})
	ctx := t.Context()
	root := t.TempDir()
	remote := filepath.Join(root, "origin.git")
	path := filepath.Join(root, "renamed")
	runGit(t, root, "init", "--bare", "-b", "trunk", remote)
	runGit(t, root, "clone", remote, path)
	check, err := svc.CheckRepo(ctx, path)
	if err != nil || check.Ready || len(check.Gaps) != 1 || check.Gaps[0].ID != GapNoCommit {
		t.Fatalf("check = %+v, %v", check, err)
	}
	if opts := check.Gaps[0].Options; len(opts) != 2 || opts[0].ID != OptionFirstCommit || len(opts[0].Inputs) != 0 || opts[1].ID != OptionPickOther {
		t.Fatalf("options = %+v", opts)
	}
	in := RepoSetupInput{Path: path, Option: OptionFirstCommit}
	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil || !plan.NewCommit || plan.Branch != "trunk" || plan.Repository != "" || strings.Join(plan.Steps, ",") != "first_commit" || plan.Confirmation == "" {
		t.Fatalf("plan = %+v, %v", plan, err)
	}
	if _, err := svc.ApplyRepoSetup(ctx, in); !errors.Is(err, ErrRepoOptionInvalid) {
		t.Fatalf("unconfirmed apply = %v", err)
	}
	in.Confirmation = plan.Confirmation
	writeFile(t, filepath.Join(path, ".env"), "staged")
	runGit(t, path, "add", ".env")
	writeFile(t, filepath.Join(path, ".env"), "unstaged")
	writeFile(t, filepath.Join(path, "notes"), "untracked")
	before := runGit(t, path, "status", "--porcelain")
	var progress []string
	result, err := svc.ApplyRepoSetupWithProgress(ctx, in, func(p RepoSetupProgress) { progress = append(progress, p.Step+":"+p.State) })
	if err != nil || !result.Check.Ready || result.Repository != "" || result.URL != "" || strings.Join(progress, ",") != "first_commit:running,first_commit:done" {
		t.Fatalf("apply = %+v, %v, %v", result, progress, err)
	}
	if runGit(t, path, "ls-tree", "HEAD") != "" || runGit(t, path, "show", ":.env") != "staged" || runGit(t, path, "status", "--porcelain") != before {
		t.Fatal("commit included files or changed user staging")
	}
	if runGit(t, path, "remote", "get-url", "origin") != remote || runGit(t, remote, "for-each-ref") != "" || runGit(t, path, "branch", "--show-current") != "trunk" {
		t.Fatal("changed the branch or remote")
	}
	if resolved, err := gitdefault.New("git", nil).Inspect(ctx, path); err != nil || resolved.Ref != "refs/heads/trunk" {
		t.Fatalf("default before first push = %+v, %v", resolved, err)
	}
	if result, err := svc.ApplyRepoSetup(ctx, in); err != nil || !result.Check.Ready || len(result.Steps) != 0 {
		t.Fatalf("repeat apply = %+v, %v", result, err)
	}
}

func TestFirstCommitRechecksBeforeApplying(t *testing.T) {
	isolateGit(t)
	ctx := t.Context()
	path := unbornWithStaging(t)
	svc := New(Deps{GH: func(context.Context, string, ...string) (string, error) {
		t.Fatal("unexpected GitHub call")
		return "", nil
	}})
	create := RepoSetupInput{Path: path, Option: OptionCreateGitHub, Owner: "me"}
	if _, err := svc.PlanRepoSetup(ctx, create); err != nil {
		t.Fatal(err)
	}
	origin := "git@example.com:team/other.git"
	runGit(t, path, "remote", "add", "origin", origin)
	if _, err := svc.ApplyRepoSetup(ctx, create); !errors.Is(err, ErrRepoOptionInvalid) {
		t.Fatalf("stale create = %v", err)
	}
	in := RepoSetupInput{Path: path, Option: OptionFirstCommit}
	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	in.Confirmation = plan.Confirmation
	runGit(t, path, "symbolic-ref", "HEAD", "refs/heads/changed")
	if _, err := svc.ApplyRepoSetup(ctx, in); !errors.Is(err, ErrRepoOptionInvalid) {
		t.Fatalf("branch changed = %v", err)
	}
	runGit(t, path, "symbolic-ref", "HEAD", "refs/heads/"+plan.Branch)
	runGit(t, path, "remote", "set-url", "origin", "git@example.com:team/replacement.git")
	if _, err := svc.ApplyRepoSetup(ctx, in); !errors.Is(err, ErrRepoOptionInvalid) {
		t.Fatalf("origin changed = %v", err)
	}
	runGit(t, path, "remote", "remove", "origin")
	if _, err := svc.ApplyRepoSetup(ctx, in); !errors.Is(err, ErrRepoOptionInvalid) {
		t.Fatalf("lost origin = %v", err)
	}
	runGit(t, path, "remote", "add", "origin", origin)
	canceled, cancel := context.WithCancel(ctx)
	defer cancel()
	if _, err := svc.ApplyRepoSetupWithProgress(canceled, in, func(RepoSetupProgress) { cancel() }); err == nil {
		t.Fatal("expected cancellation")
	}
	assertStagingUntouched(t, path)
	writeFile(t, filepath.Join(path, ".git", "config.lock"), "")
	if _, err := svc.ApplyRepoSetup(ctx, in); err == nil {
		t.Fatal("expected recording the default branch to fail")
	}
	assertStagingUntouched(t, path)
}
