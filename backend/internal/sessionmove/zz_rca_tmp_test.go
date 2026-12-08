package sessionmove

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestRCAPushRejections(t *testing.T) {
	cases := []struct {
		name  string
		setup func(t *testing.T, f fixture)
		branch string
	}{
		{"df_conflict_parent_exists", func(t *testing.T, f fixture) {
			g(t, f.src, "push", "-q", "origin", "main:refs/heads/ao/vercel-deploy")
		}, "ao/vercel-deploy/root"},
		{"df_conflict_child_exists", func(t *testing.T, f fixture) {
			g(t, f.src, "push", "-q", "origin", "main:refs/heads/ao/jason-ask-update/root/pr")
		}, "ao/jason-ask-update/root"},
		{"server_hook_gh013_like", func(t *testing.T, f fixture) {
			writeFile(t, filepath.Join(f.origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'remote: error: GH013: Repository rule violations found for refs/heads/ao/paythepoolman-research/root.' >&2\necho '- GITHUB PUSH PROTECTION: Push cannot contain secrets' >&2\nexit 1\n", 0o755)
		}, "ao/paythepoolman-research/root"},
		{"control_no_conflict", func(t *testing.T, f fixture) {}, "ao/coastal-luxury-pools-ghl/root"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			g(t, f.src, "branch", "-q", "-m", "feat/x", tc.branch)
			tc.setup(t, f)
			writeFile(t, filepath.Join(f.src, "wip.txt"), "uncommitted\n", 0o644)
			c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
			if err != nil {
				t.Fatal(err)
			}
			err = PushBranch(t.Context(), f.src, c, GitHubFileLimit)
			t.Logf("branch=%s\n  ErrRemoteRejected=%v ErrRemoteAuth=%v ErrRemoteUnreachable=%v\n  err=%v", tc.branch,
				errors.Is(err, ErrRemoteRejected), errors.Is(err, ErrRemoteAuth), errors.Is(err, ErrRemoteUnreachable), err)
		})
	}
	_ = os.Getenv
}

func TestRCAGitHubShapedOutputs(t *testing.T) {
	for name, o := range map[string][2]string{
		"protected_branch": {"!\trefs/heads/x:refs/heads/x\t[remote rejected] (protected branch hook declined)\nDone", "remote: error: GH006: Protected branch update failed for refs/heads/x."},
		"ruleset_gh013":    {"!\tabc:refs/heads/x\t[remote rejected] (push declined due to repository rule violations)\nDone", "remote: error: GH013: Repository rule violations found for refs/heads/x.\nremote: - Cannot create ref due to creations being restricted."},
		"secret_scanning":  {"!\tabc:refs/heads/x\t[remote rejected] (push declined due to repository rule violations)\nDone", "remote: error: GH013: Repository rule violations found for refs/heads/x.\nremote: - GITHUB PUSH PROTECTION\nremote:   Push cannot contain secrets"},
		"workflow_scope":   {"!\tabc:refs/heads/x\t[remote rejected] (refusing to allow an OAuth App to create or update workflow `.github/workflows/deploy.yml` without `workflow` scope)\nDone", ""},
		"workflow_app":     {"!\tabc:refs/heads/x\t[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/deploy.yml` without `workflows` permission)\nDone", ""},
		"df_conflict_gh":   {"!\tabc:refs/heads/ao/a/root\t[remote rejected] (cannot lock ref 'refs/heads/ao/a/root': 'refs/heads/ao/a' exists; cannot create 'refs/heads/ao/a/root')\nDone", ""},
		"file_too_large":   {"!\tabc:refs/heads/x\t[remote rejected] (pre-receive hook declined)\nDone", "remote: error: GH001: Large files detected. You may want to try Git Large File Storage"},
	} {
		err := remoteError(&gitError{args: []string{"push"}, stderr: o[1], err: errors.New("exit status 1")}, o[0])
		t.Logf("%-17s rejected=%v ahead=%v auth=%v", name, errors.Is(err, ErrRemoteRejected), errors.Is(err, ErrRemoteAhead), errors.Is(err, ErrRemoteAuth))
	}
}
