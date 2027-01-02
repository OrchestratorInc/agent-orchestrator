package gitdefault

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestResolveUsesLiveRemoteHeadInsteadOfCheckedOutBranch(t *testing.T) {
	origin, repo := remoteRepo(t, "dev")
	runGit(t, repo, "switch", "-c", "feature/temporary")
	updater := filepath.Join(filepath.Dir(repo), "updater")
	run(t, "git", "clone", origin, updater)
	configureGit(t, updater)
	if err := os.WriteFile(filepath.Join(updater, "remote.txt"), []byte("new remote tip\n"), 0o644); err != nil {
		t.Fatalf("write remote update: %v", err)
	}
	runGit(t, updater, "add", "remote.txt")
	runGit(t, updater, "commit", "-m", "advance remote default")
	runGit(t, updater, "push", "origin", "dev")
	wantSHA := gitOutput(t, origin, "rev-parse", "refs/heads/dev")

	// Make the local cache stale. The live bare repository still advertises dev.
	runGit(t, repo, "update-ref", "refs/remotes/origin/main", "HEAD")
	runGit(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
	resolution, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if resolution.Branch != "dev" || resolution.Remote != "origin" || resolution.Source != SourceLiveRemoteHead {
		t.Fatalf("resolution = %#v, want live origin/dev (origin %s)", resolution, origin)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/dev" {
		t.Fatalf("cached remote HEAD = %q, want refs/remotes/origin/dev", got)
	}
	if got := gitOutput(t, repo, "rev-parse", resolution.Ref); got != wantSHA {
		t.Fatalf("fetched default SHA = %s, want live remote tip %s", got, wantSHA)
	}
}

func TestResolveFallsBackToCachedHeadWhenRemoteIsOffline(t *testing.T) {
	origin, repo := remoteRepo(t, "trunk")
	if err := os.Rename(origin, origin+".offline"); err != nil {
		t.Fatalf("take origin offline: %v", err)
	}

	resolution, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if resolution.Branch != "trunk" || resolution.Source != SourceCachedRemoteHead {
		t.Fatalf("resolution = %#v, want cached trunk", resolution)
	}
}

func TestResolveNeverFallsBackToCurrentOrConventionalBranch(t *testing.T) {
	repo := localRepo(t, "main")
	runGit(t, repo, "switch", "-c", "feature/temporary")

	_, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
	if !errors.Is(err, ErrUnresolved) {
		t.Fatalf("Resolve error = %v, want ErrUnresolved", err)
	}
	if !strings.Contains(err.Error(), "no remote or Orchestrator-recorded default") {
		t.Fatalf("Resolve error = %v, want missing authoritative metadata detail", err)
	}
}

func TestResolveUsesBranchAORecordedAtInitialization(t *testing.T) {
	repo := localRepo(t, "main")
	runGit(t, repo, "config", "--local", ManagedDefaultConfigKey, "main")
	runGit(t, repo, "switch", "-c", "feature/temporary")

	resolution, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if resolution.Branch != "main" || resolution.Ref != "refs/heads/main" || resolution.Source != SourceAOInitialized {
		t.Fatalf("resolution = %#v, want AO-initialized main", resolution)
	}
}

func TestResolveBackfillsLegacyAOInitializedRepository(t *testing.T) {
	for _, tc := range []struct {
		name    string
		author  string
		email   string
		subject string
	}{
		{name: "initialized folder", author: "Agent Orchestrator", email: "ao@example.com", subject: legacyInitialCommitSubject},
		{name: "workspace root", author: "Developer", email: "developer@example.com", subject: legacyWorkspaceCommitSubject},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := filepath.Join(t.TempDir(), "repo")
			run(t, "git", "init", "-b", legacyDefaultBranch, repo)
			runGit(t, repo, "config", "user.name", tc.author)
			runGit(t, repo, "config", "user.email", tc.email)
			runGit(t, repo, "commit", "--allow-empty", "-m", tc.subject)
			runGit(t, repo, "switch", "-c", "feature/temporary")

			resolution, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
			if err != nil {
				t.Fatalf("Resolve legacy repository: %v", err)
			}
			if resolution.Branch != legacyDefaultBranch || resolution.Ref != "refs/heads/main" || resolution.Source != SourceAOInitialized {
				t.Fatalf("resolution = %#v, want backfilled AO main", resolution)
			}
			if got := gitOutput(t, repo, "config", "--local", "--get", ManagedDefaultConfigKey); got != legacyDefaultBranch {
				t.Fatalf("backfilled marker = %q, want %q", got, legacyDefaultBranch)
			}
		})
	}
}

func TestFindCachedRemoteBranchDoesNotRequireRemoteHead(t *testing.T) {
	_, repo := remoteRepo(t, "main")
	runGit(t, repo, "update-ref", "refs/remotes/origin/feature/resume", "HEAD")
	runGit(t, repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")

	remote, ref, ok, err := New("", nil).FindCachedRemoteBranch(context.Background(), repo, "feature/resume")
	if err != nil {
		t.Fatalf("FindCachedRemoteBranch: %v", err)
	}
	if !ok || remote != "origin" || ref != "refs/remotes/origin/feature/resume" {
		t.Fatalf("cached branch = remote:%q ref:%q ok:%v", remote, ref, ok)
	}
}

func TestResolveRequiresPrimaryRemoteWhenSeveralExist(t *testing.T) {
	repo := localRepo(t, "main")
	runGit(t, repo, "remote", "add", "company", filepath.Join(t.TempDir(), "company.git"))
	runGit(t, repo, "remote", "add", "upstream", filepath.Join(t.TempDir(), "upstream.git"))
	runGit(t, repo, "update-ref", "refs/remotes/upstream/dev", "HEAD")
	runGit(t, repo, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/dev")

	resolver := New("", nil)
	if _, err := resolver.Resolve(context.Background(), context.Background(), repo); !errors.Is(err, ErrUnresolved) {
		t.Fatalf("ambiguous Resolve error = %v, want ErrUnresolved", err)
	}

	runGit(t, repo, "config", "checkout.defaultRemote", "upstream")
	resolution, err := resolver.Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve with checkout.defaultRemote: %v", err)
	}
	if resolution.Remote != "upstream" || resolution.Branch != "dev" || resolution.Source != SourceCachedRemoteHead {
		t.Fatalf("resolution = %#v, want cached upstream/dev", resolution)
	}
}

func TestParseRemoteHEADRequiresSymbolicBranch(t *testing.T) {
	branch, err := parseRemoteHEAD("ref: refs/heads/release/v2\tHEAD\nabc123\tHEAD\n")
	if err != nil || branch != "release/v2" {
		t.Fatalf("parseRemoteHEAD = %q, %v", branch, err)
	}
	if _, err := parseRemoteHEAD("abc123\tHEAD\n"); err == nil {
		t.Fatal("parseRemoteHEAD accepted a detached remote HEAD")
	}
}

func remoteRepo(t *testing.T, defaultBranch string) (string, string) {
	t.Helper()
	root := t.TempDir()
	origin := filepath.Join(root, "origin.git")
	seed := filepath.Join(root, "seed")
	repo := filepath.Join(root, "repo")
	run(t, "git", "init", "--bare", origin)
	run(t, "git", "init", "-b", defaultBranch, seed)
	configureGit(t, seed)
	if err := os.WriteFile(filepath.Join(seed, "README.md"), []byte("seed\n"), 0o644); err != nil {
		t.Fatalf("write seed: %v", err)
	}
	runGit(t, seed, "add", "README.md")
	runGit(t, seed, "commit", "-m", "seed")
	runGit(t, seed, "remote", "add", "origin", origin)
	runGit(t, seed, "push", "origin", defaultBranch)
	runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/"+defaultBranch)
	run(t, "git", "clone", origin, repo)
	configureGit(t, repo)
	return origin, repo
}

func localRepo(t *testing.T, branch string) string {
	t.Helper()
	repo := filepath.Join(t.TempDir(), "repo")
	run(t, "git", "init", "-b", branch, repo)
	configureGit(t, repo)
	runGit(t, repo, "commit", "--allow-empty", "-m", "seed")
	return repo
}

func configureGit(t *testing.T, repo string) {
	t.Helper()
	runGit(t, repo, "config", "user.email", "ao@example.com")
	runGit(t, repo, "config", "user.name", "AO Test")
}

func gitOutput(t *testing.T, repo string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git -C %s %s: %v\n%s", repo, strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func runGit(t *testing.T, repo string, args ...string) {
	t.Helper()
	run(t, "git", append([]string{"-C", repo}, args...)...)
}

func run(t *testing.T, binary string, args ...string) {
	t.Helper()
	cmd := exec.Command(binary, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %s: %v\n%s", binary, strings.Join(args, " "), err, out)
	}
}

func TestResolveAOInitializedEmptyCloneBeforeAndAfterFirstPush(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprint("legacy=", legacy), func(t *testing.T) {
			ctx := context.Background()
			origin := filepath.Join(t.TempDir(), "empty.git")
			run(t, "git", "init", "--bare", "-b", "main", origin)
			repo := filepath.Join(t.TempDir(), "clone")
			run(t, "git", "clone", origin, repo)
			configureGit(t, repo)
			runGit(t, repo, "-c", "user.name=Agent Orchestrator", "commit", "--allow-empty", "-m", "initial commit")
			if !legacy {
				runGit(t, repo, "config", "--local", ManagedDefaultConfigKey, "main")
			}
			runGit(t, repo, "switch", "-c", "feature/work")
			resolver := New("", nil)
			for _, inspect := range []bool{true, false} {
				var got Resolution
				var err error
				if inspect {
					got, err = resolver.Inspect(ctx, repo)
				} else {
					got, err = resolver.Resolve(ctx, ctx, repo)
				}
				if err != nil || got.Ref != "refs/heads/main" || got.Source != SourceAOInitialized {
					t.Fatalf("before first push (inspect=%v): %#v, %v", inspect, got, err)
				}
			}
			runGit(t, repo, "push", "origin", "main:trunk")
			runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/trunk")
			got, err := resolver.Resolve(ctx, ctx, repo)
			if err != nil || got.Branch != "trunk" || got.Source != SourceLiveRemoteHead {
				t.Fatalf("after first push: %#v, %v", got, err)
			}
		})
	}
}

func TestAOInitializedFallbackRejectsExistingRemoteBranches(t *testing.T) {
	origin, repo := remoteRepo(t, "dev")
	runGit(t, repo, "update-ref", "refs/remotes/origin/release", "HEAD")
	runGit(t, repo, "config", "--local", ManagedDefaultConfigKey, "dev")
	runGit(t, repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
	runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/missing")
	_, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
	if !errors.Is(err, ErrUnresolved) {
		t.Fatalf("Resolve = %v, want unresolved remote", err)
	}
}

func TestAOInitializedFallbackDoesNotOverrideKnownRemoteDefault(t *testing.T) {
	origin, _ := remoteRepo(t, "trunk")
	repo := localRepo(t, "main")
	runGit(t, repo, "config", "--local", ManagedDefaultConfigKey, "main")
	runGit(t, repo, "remote", "add", "origin", origin)
	resolver := New("", func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if len(args) > 2 && args[2] == "fetch" {
			return nil, errors.New("fetch unavailable")
		}
		return runCommand(ctx, binary, args...)
	})
	_, err := resolver.Resolve(context.Background(), context.Background(), repo)
	if !errors.Is(err, ErrUnresolved) {
		t.Fatalf("Resolve = %v, want unresolved fetch rather than local main", err)
	}
}

func TestResolveFallsBackToSingleRemoteTrackingBranchWithoutCachedHead(t *testing.T) {
	origin, repo := remoteRepo(t, "trunk")
	runGit(t, repo, "switch", "-c", "feature/temporary")
	runGit(t, repo, "remote", "set-head", "origin", "-d")
	if err := os.Rename(origin, origin+".offline"); err != nil {
		t.Fatalf("take origin offline: %v", err)
	}

	resolution, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if resolution.Branch != "trunk" || resolution.Remote != "origin" || resolution.Ref != "refs/remotes/origin/trunk" || resolution.Source != SourceFallbackRemoteBranch {
		t.Fatalf("resolution = %#v, want fallback origin/trunk", resolution)
	}
	// Fallback must not write refs/remotes/origin/HEAD so a future reachable
	// live lookup still caches the remote's authoritative default.
	if out, err := exec.Command("git", "-C", repo, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD").CombinedOutput(); err == nil {
		t.Fatalf("fallback unexpectedly cached refs/remotes/origin/HEAD = %q", strings.TrimSpace(string(out)))
	}
}

func TestResolveFallsBackToUnambiguousMainOrMasterTrackingBranch(t *testing.T) {
	for _, want := range []string{"main", "master"} {
		t.Run(want, func(t *testing.T) {
			origin, repo := remoteRepo(t, want)
			runGit(t, repo, "update-ref", "refs/remotes/origin/feature/one", "HEAD")
			runGit(t, repo, "switch", "-c", "feature/local")
			runGit(t, repo, "remote", "set-head", "origin", "-d")
			if err := os.Rename(origin, origin+".offline"); err != nil {
				t.Fatalf("take origin offline: %v", err)
			}

			resolution, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
			if err != nil {
				t.Fatalf("Resolve: %v", err)
			}
			if resolution.Branch != want || resolution.Ref != "refs/remotes/origin/"+want || resolution.Source != SourceFallbackRemoteBranch {
				t.Fatalf("resolution = %#v, want fallback origin/%s", resolution, want)
			}
		})
	}
}

func TestFallbackRemoteBranchBatchesRefInspection(t *testing.T) {
	origin, repo := remoteRepo(t, "main")
	for i := 0; i < 20; i++ {
		runGit(t, repo, "update-ref", fmt.Sprintf("refs/remotes/origin/feat/b-%02d", i), "HEAD")
	}
	runGit(t, repo, "remote", "set-head", "origin", "-d")
	if err := os.Rename(origin, origin+".offline"); err != nil {
		t.Fatalf("take origin offline: %v", err)
	}

	var checkRefCalls, revParseCalls int
	resolver := New("", func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		for _, arg := range args {
			if arg == "check-ref-format" {
				checkRefCalls++
			}
			if arg == "rev-parse" {
				revParseCalls++
			}
		}
		return runCommand(ctx, binary, args...)
	})
	got, err := resolver.Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got.Branch != "main" || got.Source != SourceFallbackRemoteBranch {
		t.Fatalf("resolution = %#v, want fallback main", got)
	}
	if checkRefCalls > 1 || revParseCalls > 1 {
		t.Fatalf("fallback ran %d check-ref-format and %d rev-parse calls for 21 tracking branches; want <= 1 each", checkRefCalls, revParseCalls)
	}
}

func TestResolveStaysUnresolvedWhenRemoteTrackingBranchesAreAmbiguous(t *testing.T) {
	for _, tc := range []struct {
		name  string
		first string
		extra string
	}{
		{name: "dev and release", first: "dev", extra: "release"},
		{name: "both main and master", first: "main", extra: "master"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			origin, repo := remoteRepo(t, tc.first)
			runGit(t, repo, "update-ref", "refs/remotes/origin/"+tc.extra, "HEAD")
			runGit(t, repo, "remote", "set-head", "origin", "-d")
			if err := os.Rename(origin, origin+".offline"); err != nil {
				t.Fatalf("take origin offline: %v", err)
			}

			_, err := New("", nil).Resolve(context.Background(), context.Background(), repo)
			if !errors.Is(err, ErrUnresolved) {
				t.Fatalf("Resolve error = %v, want ErrUnresolved", err)
			}
		})
	}
}

func TestResolveRetriesGitHubHTTPSWithGHCredentialHelperOnAuthFailure(t *testing.T) {
	_, repo := remoteRepo(t, "dev")
	runGit(t, repo, "remote", "set-head", "origin", "-d")
	runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/dev")
	runGit(t, repo, "remote", "set-url", "origin", "https://github.com/acme/paceui.com.git")

	var sawRetryLSRemote, sawRetryFetch bool
	resolver := New("", func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		hasGHHelper := strings.Contains(joined, "credential.helper=!gh auth git-credential")
		if strings.Contains(joined, "ls-remote") {
			if !hasGHHelper {
				return nil, commandError{
					command: binary + " " + joined,
					output:  "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
					err:     errors.New("exit status 128"),
				}
			}
			sawRetryLSRemote = true
			return []byte("ref: refs/heads/dev\tHEAD\nabc123\tHEAD\n"), nil
		}
		if slices.Contains(args, "fetch") {
			if !hasGHHelper {
				t.Fatalf("fetch did not reuse gh credential helper args: %v", args)
			}
			sawRetryFetch = true
			runGit(t, repo, "update-ref", "refs/remotes/origin/dev", "HEAD")
			return nil, nil
		}
		return runCommand(ctx, binary, args...)
	})
	resolver.lookPath = func(name string) (string, error) {
		if name == "gh" {
			return "/usr/bin/gh", nil
		}
		return "", exec.ErrNotFound
	}

	got, err := resolver.Resolve(context.Background(), context.Background(), repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !sawRetryLSRemote || !sawRetryFetch {
		t.Fatalf("expected gh credential retry for both ls-remote (%v) and fetch (%v)", sawRetryLSRemote, sawRetryFetch)
	}
	if got.Branch != "dev" || got.Source != SourceLiveRemoteHead {
		t.Fatalf("resolution = %#v, want live dev", got)
	}
}

func TestResolveSkipsGHCredentialRetryForNonGitHubRemote(t *testing.T) {
	_, repo := remoteRepo(t, "dev")
	runGit(t, repo, "remote", "set-head", "origin", "-d")
	runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/dev")
	runGit(t, repo, "remote", "set-url", "origin", "https://gitlab.com/acme/repo.git")

	lsRemoteCalls := 0
	resolver := New("", func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "ls-remote") {
			lsRemoteCalls++
			return nil, commandError{
				command: binary + " " + joined,
				output:  "fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled",
				err:     errors.New("exit status 128"),
			}
		}
		return runCommand(ctx, binary, args...)
	})
	resolver.lookPath = func(string) (string, error) { return "/usr/bin/gh", nil }

	_, err := resolver.Resolve(context.Background(), context.Background(), repo)
	if !errors.Is(err, ErrUnresolved) {
		t.Fatalf("Resolve = %v, want ErrUnresolved", err)
	}
	if lsRemoteCalls != 1 {
		t.Fatalf("ls-remote calls = %d, want 1 (no gh retry for non-GitHub remote)", lsRemoteCalls)
	}
}

func TestRefreshAndResolveKeepCachedHeadWhenFollowRemoteHeadIsNever(t *testing.T) {
	origin, repo := remoteRepo(t, "main")
	runGit(t, origin, "branch", "dev")
	runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/dev")
	runGit(t, repo, "config", "remote.origin.followRemoteHEAD", "never")

	resolver := New("", nil)
	ctx := context.Background()
	if err := resolver.RefreshRemoteHead(ctx, ctx, repo); err != nil {
		t.Fatalf("RefreshRemoteHead: %v", err)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/main" {
		t.Fatalf("after refresh, cached remote HEAD = %q, want refs/remotes/origin/main", got)
	}
	resolution, err := resolver.Resolve(ctx, ctx, repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if resolution.Branch != "main" || resolution.Source != SourceCachedRemoteHead {
		t.Fatalf("resolution = %#v, want cached main", resolution)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/main" {
		t.Fatalf("after resolve, cached remote HEAD = %q, want refs/remotes/origin/main", got)
	}
}

func TestEmptyRemoteFollowRemoteHeadSelectsUpdate(t *testing.T) {
	origin, repo := remoteRepo(t, "main")
	runGit(t, origin, "branch", "dev")
	runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/dev")
	runGit(t, repo, "config", "fetch.followRemoteHEAD", "never")
	runGit(t, repo, "config", "remote.origin.followRemoteHEAD", "")

	resolver := New("", nil)
	ctx := context.Background()
	if err := resolver.RefreshRemoteHead(ctx, ctx, repo); err != nil {
		t.Fatalf("RefreshRemoteHead: %v", err)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/dev" {
		t.Fatalf("after refresh, cached remote HEAD = %q, want refs/remotes/origin/dev", got)
	}
}

func TestSpacedRemoteFollowRemoteHeadStaysUnrecognized(t *testing.T) {
	origin, repo := remoteRepo(t, "main")
	runGit(t, origin, "branch", "dev")
	runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/dev")
	runGit(t, repo, "config", "remote.origin.followRemoteHEAD", " never ")

	resolver := New("", nil)
	ctx := context.Background()
	if err := resolver.RefreshRemoteHead(ctx, ctx, repo); err != nil {
		t.Fatalf("RefreshRemoteHead: %v", err)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/dev" {
		t.Fatalf("after refresh, cached remote HEAD = %q, want refs/remotes/origin/dev", got)
	}
}

func TestLeaveModeKeepsDanglingRemoteHead(t *testing.T) {
	origin, repo := remoteRepo(t, "main")
	runGit(t, origin, "branch", "dev")
	runGit(t, origin, "symbolic-ref", "HEAD", "refs/heads/dev")
	runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/main")
	runGit(t, repo, "config", "remote.origin.followRemoteHEAD", "create")

	resolver := New("", nil)
	ctx := context.Background()
	if err := resolver.RefreshRemoteHead(ctx, ctx, repo); err != nil {
		t.Fatalf("RefreshRemoteHead: %v", err)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/main" {
		t.Fatalf("after refresh, cached remote HEAD = %q, want the dangling refs/remotes/origin/main", got)
	}
	resolution, err := resolver.Resolve(ctx, ctx, repo)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if resolution.Branch != "dev" || resolution.Source != SourceLiveRemoteHead {
		t.Fatalf("resolution = %#v, want live dev", resolution)
	}
	if got := gitOutput(t, repo, "symbolic-ref", "refs/remotes/origin/HEAD"); got != "refs/remotes/origin/main" {
		t.Fatalf("after resolve, cached remote HEAD = %q, want the dangling ref left in place", got)
	}
}

func TestUnbornCloneRequiresOrphanWorktreeSupport(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init")
	runGit(t, repo, "remote", "add", "origin", t.TempDir())
	r := New("git", func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if strings.HasSuffix(strings.Join(args, " "), "worktree add -h") {
			return []byte("usage: git worktree add [-f] [--detach] <path> [<commit-ish>]"), errors.New("exit status 129")
		}
		return runCommand(ctx, binary, args...)
	})
	if err := r.CheckUnbornClone(t.Context(), repo); err == nil || !strings.Contains(err.Error(), "--orphan") {
		t.Fatalf("older Git passed readiness: %v", err)
	}
}
