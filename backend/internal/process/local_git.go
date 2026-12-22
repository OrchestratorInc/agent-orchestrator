package process

import (
	"context"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func GitEnvironment() []string {
	env := []string{"GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_ALLOW_PROTOCOL=", "GIT_NO_LAZY_FETCH=1", "GIT_NO_REPLACE_OBJECTS=1", "GIT_PAGER=cat", "LC_ALL=C"}
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(key) {
		case "PATH", "HOME", "USER", "LOGNAME", "USERNAME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "TMPDIR", "TMP", "TEMP", "PATHEXT":
			env = append(env, entry)
		}
	}
	return env
}

func secureManagedCommand(cmd *exec.Cmd, name string, args []string) {
	executable := strings.TrimSuffix(strings.ToLower(filepath.Base(name)), ".exe")
	switch executable {
	case "gh", "glab", "glab.cmd", "glab.bat", "glab.ps1", "gh.cmd", "gh.bat", "gh.ps1", "git-lfs", "git-remote-http", "git-remote-https":
		cmd.Err = errors.New("external SCM integration is unavailable in local mode")
		return
	case "git", "git.cmd", "git.bat":
	default:
		return
	}
	localCopy := false
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env":
			i++
			continue
		case "clone":
			if len(args) < 4 || args[len(args)-3] != "--" || !filepath.IsAbs(args[len(args)-1]) || !LocalRepositoryURL(args[len(args)-2]) {
				cmd.Err = errors.New("only local repository copies are supported")
				return
			}
			for _, flag := range args[i+1 : len(args)-3] {
				if flag != "--progress" && flag != "--no-hardlinks" {
					cmd.Err = errors.New("unsupported copy option")
					return
				}
			}
			localCopy = true
		case "push", "fetch", "pull", "ls-remote", "submodule", "send-pack", "fetch-pack", "remote-https", "remote-http", "credential", "credential-manager", "lfs", "maintenance", "gc":
			cmd.Err = errors.New("remote Git operations are disabled in managed sessions")
			return
		case "remote":
			if i+1 < len(args) && args[i+1] != "get-url" && args[i+1] != "-v" && args[i+1] != "--verbose" {
				cmd.Err = errors.New("remote changes are disabled in managed sessions")
				return
			}
		}
		if !strings.HasPrefix(args[i], "-") {
			break
		}
	}
	cmd.Env = GitEnvironment()
	if localCopy {
		cmd.Env = append(cmd.Env, "GIT_ALLOW_PROTOCOL=file")
	}
	cmd.Args = append([]string{cmd.Args[0], "-c", "core.hooksPath=" + os.DevNull, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "protocol.allow=never", "-c", "log.showSignature=false", "-c", "commit.gpgsign=false", "-c", "credential.helper="}, args...)
}

func LocalRepositoryURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "file" || u.Host != "" || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.Fragment != "" || !strings.HasPrefix(u.Path, "/") || strings.HasPrefix(u.Path, "//") || strings.ContainsAny(u.Path, "\\\x00\r\n") {
		return false
	}
	return true
}

func CheckGitRepository(ctx context.Context, path string) error {
	keys, err := CommandContext(ctx, "git", "-C", path, "config", "--no-includes", "--null", "--name-only", "--list").Output()
	if err != nil {
		return errors.New("cannot inspect local repository configuration")
	}
	return CheckGitKeys(keys)
}

func CheckGitKeys(keys []byte) error {
	for _, key := range strings.Split(strings.ToLower(string(keys)), "\x00") {
		switch {
		case strings.HasPrefix(key, "filter."), strings.HasPrefix(key, "include."), strings.HasPrefix(key, "includeif."),
			key == "core.worktree", key == "core.alternaterefscommand", key == "extensions.partialclone",
			strings.HasSuffix(key, ".promisor"), key == "core.sparsecheckout", key == "core.fsmonitorhookversion":
			return errors.New("review repository-specific Git filters, includes, partial or custom checkouts before managed use")
		}
	}
	return nil
}
