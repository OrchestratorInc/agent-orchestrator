package gitdefault

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// failing runs git for real, except that the first command whose arguments
// contain match fails the way the real runner reports a failed git: its
// arguments, a real exit status and git's output, in the error text.
func failing(match, output string) Runner {
	failed := false
	return func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if !failed && strings.Contains(strings.Join(args, " "), match) {
			failed = true
			exitErr := exec.CommandContext(ctx, binary, "rev-parse", "--verify", "--quiet", "refs/heads/ao-errid-no-such-ref").Run() //nolint:gosec // G204: the test's own git
			var exit *exec.ExitError
			if !errors.As(exitErr, &exit) {
				panic("could not make a git exit status: " + fmt.Sprint(exitErr))
			}
			return []byte(output), fmt.Errorf("%s %s: %w: %s", binary, strings.Join(args, " "), exit, output)
		}
		return runCommand(ctx, binary, args...)
	}
}

func requireID(t *testing.T, name string, err error, want errid.ID) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: no error, want %s", name, want)
	}
	if got, ok := errid.Of(err); !ok || got != want {
		t.Fatalf("%s: error %q has ID %q, want %s", name, err, got, want)
	}
}

func TestPlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()

	t.Run("InitialBranchRead", func(t *testing.T) {
		repo := localRepo(t, "main")
		runGit(t, repo, "switch", "--detach")
		requireID(t, "detached HEAD", New("", nil).RecordInitialBranch(ctx, repo), errid.GitdefaultInitialBranchReadExitedNonZero)
	})

	t.Run("InitialBranchRecord", func(t *testing.T) {
		repo := localRepo(t, "main")
		err := New("", failing("config --local", "error: could not lock config file .git/config: File exists")).RecordInitialBranch(ctx, repo)
		requireID(t, "config locked", err, errid.GitdefaultInitialBranchRecordLocked)

		if runtime.GOOS != "windows" && os.Geteuid() != 0 {
			// Real git cannot lock the config of a repository whose .git is read-only.
			repo := localRepo(t, "main")
			gitDir := filepath.Join(repo, ".git")
			if err := os.Chmod(gitDir, 0o555); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(gitDir, 0o755) })
			requireID(t, "read-only .git", New("", nil).RecordInitialBranch(ctx, repo), errid.GitdefaultInitialBranchRecordPermissionDenied)
		}
	})

	t.Run("RemoteSelect", func(t *testing.T) {
		_, repo := remoteRepo(t, "main")
		runGit(t, repo, "remote", "add", "upstream", repo)
		runGit(t, repo, "remote", "rename", "origin", "fork")
		_, err := New("", nil).Inspect(ctx, repo)
		requireID(t, "two remotes", err, errid.GitdefaultRemoteSelectNoPrimaryRemote)

		runGit(t, repo, "config", "checkout.defaultRemote", "gone")
		_, err = New("", nil).Inspect(ctx, repo)
		requireID(t, "configured remote missing", err, errid.GitdefaultRemoteSelectDefaultRemoteMissing)
	})

	t.Run("CachedDefaultResolve", func(t *testing.T) {
		_, repo := remoteRepo(t, "main")
		runGit(t, repo, "remote", "set-head", "origin", "-d")
		_, err := New("", nil).Inspect(ctx, repo)
		requireID(t, "no cached HEAD", err, errid.GitdefaultCachedDefaultResolveNoCachedHead)
	})

	t.Run("RequestedBranchValidate", func(t *testing.T) {
		_, repo := remoteRepo(t, "main")
		_, _, _, err := New("", nil).FindCachedRemoteBranch(ctx, repo, "bad..name")
		requireID(t, "invalid name", err, errid.GitdefaultRequestedBranchValidateInvalidBranch)
	})

	t.Run("LiveDefaultResolve", func(t *testing.T) {
		origin, repo := remoteRepo(t, "main")
		runGit(t, repo, "remote", "set-head", "origin", "-d")
		runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/main")
		if err := os.Rename(origin, origin+".offline"); err != nil {
			t.Fatal(err)
		}
		_, err := New("", nil).Resolve(ctx, ctx, repo)
		if !errors.Is(err, ErrUnresolved) {
			t.Fatalf("err = %v, want ErrUnresolved", err)
		}
		requireID(t, "remote gone", err, errid.GitdefaultLiveDefaultResolveRemoteNotFound)

		_, repo = remoteRepo(t, "main")
		runGit(t, repo, "remote", "set-head", "origin", "-d")
		runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/main")
		_, err = New("", failing("ls-remote", "fatal: unable to access 'https://example.invalid/r.git/': Could not resolve host: example.invalid")).Resolve(ctx, ctx, repo)
		requireID(t, "offline", err, errid.GitdefaultLiveDefaultResolveNetwork)

		_, repo = remoteRepo(t, "main")
		runGit(t, repo, "remote", "set-head", "origin", "-d")
		runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/main")
		_, err = New("", failing("ls-remote", "fatal: Authentication failed for 'https://example.invalid/r.git/'")).Resolve(ctx, ctx, repo)
		requireID(t, "signed out", err, errid.GitdefaultLiveDefaultResolveNotSignedIn)

		// Cancelled while asking the remote: the remote's answer is not the cause.
		cancelled, cancel := context.WithCancel(ctx)
		defer cancel()
		_, repo = remoteRepo(t, "main")
		cancelDuringLookup := func(runCtx context.Context, binary string, args ...string) ([]byte, error) {
			if strings.Contains(strings.Join(args, " "), "ls-remote") {
				cancel()
				return nil, runCtx.Err()
			}
			return runCommand(runCtx, binary, args...)
		}
		runGit(t, repo, "remote", "set-head", "origin", "-d")
		runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/main")
		_, err = New("", cancelDuringLookup).Resolve(cancelled, cancelled, repo)
		requireID(t, "cancelled", err, errid.GitdefaultLiveDefaultResolveCancelled)
	})

	t.Run("CachedHeadRecord", func(t *testing.T) {
		_, repo := remoteRepo(t, "main")
		_, err := New("", failing("symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main", "fatal: could not write ref")).Resolve(ctx, ctx, repo)
		requireID(t, "cache write", err, errid.GitdefaultCachedHeadRecordExitedNonZero)
	})

	t.Run("RecordedDefaultResolve", func(t *testing.T) {
		repo := localRepo(t, "trunk")
		_, err := New("", nil).Resolve(ctx, ctx, repo)
		requireID(t, "nothing recorded", err, errid.GitdefaultRecordedDefaultResolveNoRecordedDefault)

		runGit(t, repo, "config", "--local", ManagedDefaultConfigKey, "gone")
		_, err = New("", nil).Resolve(ctx, ctx, repo)
		requireID(t, "recorded branch missing", err, errid.GitdefaultRecordedDefaultResolveRefMissing)
	})

	t.Run("RecordedDefaultBackfill", func(t *testing.T) {
		repo := localRepo(t, legacyDefaultBranch)
		runGit(t, repo, "commit", "--allow-empty", "--amend", "-m", legacyWorkspaceCommitSubject)
		_, err := New("", failing("config --local "+ManagedDefaultConfigKey+" main", "error: could not lock config file")).Resolve(ctx, ctx, repo)
		requireID(t, "backfill write", err, errid.GitdefaultRecordedDefaultBackfillLocked)
	})

	t.Run("RefreshHeadLookup", func(t *testing.T) {
		origin, repo := remoteRepo(t, "main")
		if err := os.Rename(origin, origin+".offline"); err != nil {
			t.Fatal(err)
		}
		requireID(t, "remote gone", New("", nil).RefreshRemoteHead(ctx, ctx, repo), errid.GitdefaultRefreshHeadLookupRemoteNotFound)
	})

	t.Run("RefreshBranchValidate", func(t *testing.T) {
		_, repo := remoteRepo(t, "main")
		advertisesBadName := func(ctx context.Context, binary string, args ...string) ([]byte, error) {
			if strings.Contains(strings.Join(args, " "), "ls-remote") {
				return []byte("ref: refs/heads/bad..name\tHEAD\n"), nil
			}
			return runCommand(ctx, binary, args...)
		}
		requireID(t, "invalid name", New("", advertisesBadName).RefreshRemoteHead(ctx, ctx, repo), errid.GitdefaultRefreshBranchValidateInvalidBranch)
	})

	t.Run("RefreshFetch", func(t *testing.T) {
		_, repo := remoteRepo(t, "main")
		runGit(t, repo, "remote", "set-head", "origin", "-d")
		err := New("", failing(" fetch ", "fatal: unable to access 'https://example.invalid/r.git/': Could not resolve host: example.invalid")).RefreshRemoteHead(ctx, ctx, repo)
		requireID(t, "offline", err, errid.GitdefaultRefreshFetchNetwork)
	})
}

// Review regressions: causes come from git's own output and from the context
// that stopped the work, never from the command line.
func TestCausesIgnoreArgumentsAndHonorContexts(t *testing.T) {
	ctx := context.Background()

	repo := filepath.Join(t.TempDir(), "timeout-repo")
	run(t, "git", "init", "-b", "main", repo)
	configureGit(t, repo)
	runGit(t, repo, "commit", "--allow-empty", "-m", "seed")
	runGit(t, repo, "switch", "--detach")
	requireID(t, "folder named timeout", New("", nil).RecordInitialBranch(ctx, repo), errid.GitdefaultInitialBranchReadExitedNonZero)

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	_, repo = remoteRepo(t, "main")
	_, _, _, err := New("", nil).FindCachedRemoteBranch(cancelled, repo, "main")
	requireID(t, "cancelled name check", err, errid.GitdefaultRequestedBranchValidateCancelled)

	if runtime.GOOS == "windows" {
		return
	}
	// The remote budget runs out while ls-remote runs: the lookup is killed,
	// and the cause is the budget's, not the kill's.
	_, repo = remoteRepo(t, "main")
	runGit(t, repo, "remote", "set-head", "origin", "-d")
	runGit(t, repo, "update-ref", "-d", "refs/remotes/origin/main")
	remoteCtx, stopRemote := context.WithCancel(ctx)
	killedLookup := func(runCtx context.Context, binary string, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "ls-remote") {
			stopRemote()
			killErr := exec.Command("sh", "-c", "kill -9 $$").Run()
			return nil, fmt.Errorf("%s %s: %w: ", binary, strings.Join(args, " "), killErr)
		}
		return runCommand(runCtx, binary, args...)
	}
	_, err = New("", killedLookup).Resolve(ctx, remoteCtx, repo)
	requireID(t, "remote budget cancelled", err, errid.GitdefaultLiveDefaultResolveCancelled)
}

// A name check killed because its context ended is the context's cause.
func TestKilledNameCheckTakesTheContextCause(t *testing.T) {
	expired, cancel := context.WithTimeout(context.Background(), 0)
	defer cancel()
	killed := fmt.Errorf("invalid default branch %q: %w", "main", errors.New("signal: killed"))
	if got := invalidBranchCause(expired, killed); got != errid.CauseTimeout {
		t.Fatalf("expired context: cause %d, want timeout", got)
	}
	if got := invalidBranchCause(context.Background(), killed); got != errid.GitdefaultCauseInvalidBranch {
		t.Fatalf("live context: cause %d, want InvalidBranch", got)
	}
}
