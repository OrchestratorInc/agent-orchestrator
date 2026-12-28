//go:build !windows

package gitrun

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fakeGit has Run start script instead of git, with short limits.
func fakeGit(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	stall, settle := StallLimit, SettleLimit
	StallLimit, SettleLimit = time.Second, 5*time.Second
	t.Cleanup(func() { StallLimit, SettleLimit = stall, settle })
}

func TestRunEndsOnlyASilentCommand(t *testing.T) {
	folder := t.TempDir()
	fakeGit(t, `case "$1" in
silent) sleep 30 ;;
listing) sleep 2; echo 'c0ffee refs/heads/main' ;;
answering) sleep 2; printf 'Receiving objects:  10%% (1/9)\r' >&2; sleep 30 ;;
prepared) echo 'Counting objects: 100% (1/1), done.' >&2; sleep 30 ;;
moving) for i in 1 2 3 4 5 6; do printf 'Receiving objects:  %s%% (1/9)\r' $i >&2; sleep 0.3; done ;;
writing) for i in 1 2 3 4 5 6; do echo more >> "$2/lfs"; sleep 0.3; done ;;
checking) echo 'Receiving objects: 100% (9/9), done.' >&2; sleep 2 ;;
resolving) printf 'Receiving objects: 100%% (9/9), done.\nResolving deltas:  10%% (1/9)\r' >&2; sleep 2 ;;
esac`)
	for _, tc := range []struct {
		command string
		folder  string
		want    error
	}{
		{command: "silent", want: ErrStalled},
		{command: "listing"},
		{command: "answering", want: ErrStalled},
		{command: "prepared", want: ErrStalled},
		{command: "moving"},
		{command: "writing", folder: folder},
		{command: "checking"},
		{command: "resolving"},
	} {
		t.Run(tc.command, func(t *testing.T) {
			t.Parallel()
			if _, _, err := Run(t.Context(), Command{Args: []string{tc.command, tc.folder}, EndSilent: true, Folder: tc.folder}); !errors.Is(err, tc.want) {
				t.Fatalf("Run = %v, want %v", err, tc.want)
			}
		})
	}
}

// A helper that outlives git and holds its output open must neither keep Run
// waiting nor turn a push that landed into a failure.
func TestRunDoesNotWaitForAHelperThatOutlivesGit(t *testing.T) {
	fakeGit(t, "sleep 10 & echo pushed")
	start := time.Now()
	out, _, err := Run(t.Context(), Command{})
	if err != nil || out != "pushed\n" {
		t.Fatalf("Run = %q, %v; want git's success", out, err)
	}
	if took := time.Since(start); took > 8*time.Second {
		t.Fatalf("Run waited %s for the helper", took)
	}
}

func TestRunLetsACancelledGitRemoveItsLock(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "index.lock")
	fakeGit(t, "trap \"rm -f '"+lock+"'; exit 1\" TERM; touch '"+lock+"'; sleep 30 & wait")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(lock); err == nil {
				cancel()
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	if _, _, err := Run(ctx, Command{}); err == nil {
		t.Fatal("Run reported a cancelled command as done")
	}
	if _, err := os.Stat(lock); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("git's lock file is still there: %v", err)
	}
}
