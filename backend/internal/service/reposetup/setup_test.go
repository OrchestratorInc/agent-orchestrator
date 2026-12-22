package reposetup

import (
	"context"
	"errors"

	"os"

	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func newSetupService(t *testing.T) *Service {
	t.Helper()
	return New(Deps{GH: func(context.Context, string, ...string) (string, error) {
		t.Fatal("local setup attempted gh")
		return "", nil
	}})
}

func TestCheckRepo(t *testing.T) {
	isolateGit(t)
	svc := newSetupService(t)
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
	if err != nil || !check.Ready || len(check.Gaps) != 0 || len(check.Owners) != 0 {
		t.Fatalf("local = %+v, %v", check, err)
	}

	plain := mkdir(t, filepath.Join(root, "My App"))
	writeFile(t, filepath.Join(plain, "main.go"), "package main\n")
	check, err = svc.CheckRepo(ctx, plain)
	if err != nil || check.Ready || check.Gaps[0].ID != GapNotGit || check.Name != "My-App" {
		t.Fatalf("plain = %+v, %v", check, err)
	}
	opts := check.Gaps[0].Options
	if len(opts) != 2 || opts[0].ID != OptionInitLocal || !opts[0].Recommended || opts[1].ID != OptionPickOther {
		t.Fatalf("options = %+v", opts)
	}
	if len(check.Owners) != 0 {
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
	svc := newSetupService(t)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "src", "a.ts"), "a")
	writeFile(t, filepath.Join(dir, "src", "b.ts"), "bb")
	writeFile(t, filepath.Join(dir, "package.json"), "{}")
	writeFile(t, filepath.Join(dir, ".env.local"), "KEY=1")
	writeFile(t, filepath.Join(dir, "node_modules", "x", "i.js"), "x")
	writeFile(t, filepath.Join(dir, "node_modules", "y.js"), "y")

	plan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionInitLocal})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if plan.Repository != "proto" || !plan.Private || !plan.NewCommit {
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
	plan, err = svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionInitLocal, Gitignore: &no})
	if err != nil || plan.Gitignore != "" || plan.IncludedFiles != 6 || len(plan.LeftOut) != 0 {
		t.Fatalf("plan without gitignore = %+v, %v", plan, err)
	}

	for _, bad := range []RepoSetupInput{
		{Path: dir, Option: OptionPickOther, Owner: "acme"},
		{Path: dir, Option: OptionCreateGitHub},
		{Path: dir, Option: OptionInitLocal, Name: "bad name"},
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

func TestLocalApplyRepoSetupOnlyCreatesLocalCommit(t *testing.T) {
	isolateGit(t)
	svc := newSetupService(t)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")

	res, err := svc.ApplyRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionInitLocal})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	var ids []string
	for _, step := range res.Steps {
		ids = append(ids, step.ID+"="+step.Detail)
	}
	if got := strings.Join(ids, ","); got != "git_init="+dir+",gitignore=,first_commit=2" {
		t.Fatalf("steps = %s", got)
	}
	if !res.Check.Ready || res.Repository != "proto" || res.URL != "" {
		t.Fatalf("result = %+v", res)
	}
	if out := runGit(t, dir, "remote"); out != "" {
		t.Fatalf("unexpected remote: %s", out)
	}
	if files := runGit(t, dir, "ls-files"); files != ".gitignore\nmain.go" {
		t.Fatalf("committed %q", files)
	}
	// Ready now: applying again does nothing.
	again, err := svc.ApplyRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionInitLocal})
	if err != nil || len(again.Steps) != 0 || !again.Check.Ready {
		t.Fatalf("again = %+v, %v", again, err)
	}
}

func TestLocalRepoSetupRefusesRemoteCreation(t *testing.T) {
	isolateGit(t)
	dir := t.TempDir()
	_, err := newSetupService(t).ApplyRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "me"})
	if !errors.Is(err, ErrRepoOptionInvalid) {
		t.Fatalf("expected remote refusal, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created repository before refusal")
	}
}

func TestApplyRepoSetupReportsEachPlannedStep(t *testing.T) {
	isolateGit(t)
	svc := newSetupService(t)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")
	in := RepoSetupInput{Path: dir, Option: OptionInitLocal}

	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if got := strings.Join(plan.Steps, ","); got != "git_init,gitignore,first_commit" {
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

	lib := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	runGit(t, lib, "init", "-q", "-b", "main")
	runGit(t, lib, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	libPlan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: lib, Option: OptionInitLocal})
	if err != nil || strings.Join(libPlan.Steps, ",") != "" {
		t.Fatalf("lib plan = %+v, %v", libPlan.Steps, err)
	}
	no := false
	other := mkdir(t, filepath.Join(t.TempDir(), "other"))
	writeFile(t, filepath.Join(other, ".env"), "KEY=1\n")
	otherPlan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: other, Option: OptionInitLocal, Gitignore: &no})
	if err != nil || strings.Join(otherPlan.Steps, ",") != "git_init,first_commit" {
		t.Fatalf("other plan = %+v, %v", otherPlan.Steps, err)
	}
}

func TestSecretsAtAnyDepthAreListedAndNeedAYes(t *testing.T) {
	isolateGit(t)
	svc := newSetupService(t)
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
	plan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionInitLocal})
	if err != nil || len(plan.Secrets) != 0 {
		t.Fatalf("plan with gitignore: secrets %v, %v", plan.Secrets, err)
	}

	// Without it, every secret-looking file is listed, at any depth.
	no := false
	in := RepoSetupInput{Path: dir, Option: OptionInitLocal, Gitignore: &no}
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
	if _, statErr := os.Stat(filepath.Join(dir, ".git")); !errors.Is(statErr, os.ErrNotExist) {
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

func TestLocalRepoSetupShowsExistingSecretsWithoutPublishing(t *testing.T) {
	isolateGit(t)
	svc := newSetupService(t)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	writeFile(t, filepath.Join(dir, "config", "credentials.json"), "{}\n")
	runGit(t, dir, "init", "-q", "-b", "main")
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x")
	in := RepoSetupInput{Path: dir, Option: OptionInitLocal}
	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil || strings.Join(plan.Secrets, ",") != "config/credentials.json" {
		t.Fatalf("plan secrets = %v, %v", plan.Secrets, err)
	}
	if _, err := svc.ApplyRepoSetup(ctx, in); err != nil {
		t.Fatalf("local repo was not usable: %v", err)
	}
}

// git lists an ignored folder and then what is inside it again (certs/ and
// certs/server.pem); the preview counts each file once and marks a folder that
// holds a secret-looking file as secret.
func TestPlanRepoSetupCountsLeftOutFoldersOnce(t *testing.T) {
	isolateGit(t)
	svc := newSetupService(t)
	dir := mkdir(t, filepath.Join(t.TempDir(), "secrets"))
	writeFile(t, filepath.Join(dir, "app.js"), "a")
	writeFile(t, filepath.Join(dir, ".env.local"), "KEY=1")
	writeFile(t, filepath.Join(dir, "certs", "server.pem"), "-----BEGIN-----\n")
	writeFile(t, filepath.Join(dir, "config", "prod", ".env"), "KEY=1")

	plan, err := svc.PlanRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionInitLocal})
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
