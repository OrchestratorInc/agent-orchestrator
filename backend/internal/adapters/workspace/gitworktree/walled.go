package gitworktree

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/box"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	walledPinPrefix    = "refs/ao/walled/"
	walledBranchPrefix = "refs/ao/walled-branches/"
)

// The project's git settings can hold tokens, so the walled repository gets only
// these, without the login part of a URL.
var (
	walledSettings = regexp.MustCompile(`^(remote\..+\.(url|pushurl|fetch|promisor|partialclonefilter)|extensions\.(partialclone|worktreeconfig|objectformat)|core\.(repositoryformatversion|autocrlf|eol|safecrlf|symlinks|filemode|ignorecase|precomposeunicode)|user\.(name|email))$`)
	urlLogin       = regexp.MustCompile(`(?i)^(https?://)[^/]*@`)
)

// openWalledRepo returns the walled session's own repository, made on first use.
// It borrows source's objects and has only the refs the session starts from.
func (w *Workspace) openWalledRepo(ctx context.Context, source, root string, cfg *ports.WorkspaceConfig) (string, error) {
	repo := box.Repo(root)
	resolve := w.resolveWorktreeRefsWithBudget
	if cfg.BaseRef != "" {
		resolve = w.resolveWorktreeRefsLocalWithBudget
	}
	refs, err := resolve(ctx, source, cfg.Branch, cfg.BaseBranch)
	if err != nil {
		return "", err
	}
	cfg.BaseRef, cfg.BaseBranch = refs.baseRef, refs.baseRef
	if _, err := os.Stat(filepath.Join(repo, ".git")); err == nil {
		return repo, nil
	}

	git := func(dir string, args ...string) (string, error) {
		out, err := w.run(ctx, w.binary, append([]string{"-C", dir}, args...)...)
		if err != nil {
			return "", errors.Errorf("gitworktree: create walled repository: %w", err)
		}
		return strings.TrimSpace(string(out)), nil
	}
	common, err := git(source, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", err
	}
	objects, err := filepath.EvalSymlinks(filepath.Join(common, "objects"))
	if err != nil {
		return "", errors.Errorf("gitworktree: read project objects: %w", err)
	}

	wanted := []string{refs.baseRef, refs.seedRef}
	if exists, err := w.refExists(ctx, source, "refs/heads/"+cfg.Branch); err != nil {
		return "", err
	} else if exists {
		wanted = append(wanted, "refs/heads/"+cfg.Branch)
	}
	fetch := []string{"-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--quiet", "--no-tags", "--update-shallow", "--no-recurse-submodules", common}
	seen := map[string]bool{}
	for _, ref := range wanted {
		name, err := git(source, "rev-parse", "--symbolic-full-name", ref)
		if err != nil {
			return "", err
		}
		if name == "" || seen[name] {
			continue
		}
		pin := fmt.Sprintf("%s%s/%d", walledPinPrefix, cfg.SessionID, len(seen))
		seen[name] = true
		if _, err := git(source, "update-ref", pin, name); err != nil {
			return "", err
		}
		fetch = append(fetch, "+"+pin+":"+name)
	}
	if len(seen) == 0 {
		return "", errors.New("gitworktree: walled repository has no branch to start from")
	}

	claim := walledBranchPrefix + cfg.Branch
	if _, err := git(source, "update-ref", claim, fmt.Sprintf("%s%s/0", walledPinPrefix, cfg.SessionID), ""); err != nil {
		if claimed, _ := w.refExists(ctx, source, claim); !claimed {
			return "", err
		}
	}

	staged := repo + ".new"
	if err := os.RemoveAll(staged); err != nil {
		return "", errors.Errorf("gitworktree: clear walled repository: %w", err)
	}
	if err := os.MkdirAll(staged, 0o700); err != nil {
		return "", errors.Errorf("gitworktree: create walled repository: %w", err)
	}
	if _, err := git(staged, "init", "--quiet", "--template=", "--initial-branch=orchestrator-unused"); err != nil {
		return "", err
	}
	private := filepath.Join(staged, ".git")
	settings, err := git(source, "config", "--local", "--null", "--list")
	if err != nil {
		return "", err
	}
	for _, setting := range strings.Split(settings, "\x00") {
		key, value, _ := strings.Cut(setting, "\n")
		if !walledSettings.MatchString(key) {
			continue
		}
		value = urlLogin.ReplaceAllString(value, "$1")
		if _, err := git(staged, "config", "--add", key, value); err != nil {
			return "", err
		}
		if key == "remote.origin.url" {
			if err := writeWalledFile(box.Origin(root), []byte(value)); err != nil {
				return "", errors.Errorf("gitworktree: record walled origin: %w", err)
			}
		}
	}
	exclude, err := os.ReadFile(filepath.Join(common, "info", "exclude"))
	if err == nil {
		err = writeWalledFile(filepath.Join(private, "info", "exclude"), exclude)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", errors.Errorf("gitworktree: copy project git settings: %w", err)
	}
	for _, path := range []string{filepath.Join(private, "objects", "info", "alternates"), box.Borrowed(root)} {
		if err := writeWalledFile(path, []byte(objects+"\n")); err != nil {
			return "", errors.Errorf("gitworktree: borrow project objects: %w", err)
		}
	}
	if _, err := git(staged, fetch...); err != nil {
		return "", err
	}
	if _, err := git(staged, "config", "core.alternateRefsCommand", "true"); err != nil {
		return "", err
	}
	if err := os.Rename(staged, repo); err != nil {
		return "", errors.Errorf("gitworktree: create walled repository: %w", err)
	}
	return repo, nil
}

func writeWalledFile(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}
