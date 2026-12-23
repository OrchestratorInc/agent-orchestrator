package localshell

import (
	"regexp"
	"slices"
	"strings"
)

// gitReads never change a work tree, a local branch or a remote.
var gitReads = []string{
	"annotate", "archive", "blame", "cat-file", "check-attr", "check-ignore", "check-ref-format", "cherry", "count-objects",
	"describe", "diff", "diff-files", "diff-index", "diff-tree", "for-each-ref", "format-patch", "fsck", "grep", "help",
	"log", "ls-files", "ls-remote", "ls-tree", "merge-base", "merge-tree", "name-rev", "patch-id", "range-diff", "rev-list",
	"rev-parse", "shortlog", "show", "show-branch", "show-ref", "status", "var", "verify-commit", "verify-tag", "version",
	"whatchanged",
}

// gitReadActions are the actions that only read, for the commands that also
// write; "" is the command alone.
var gitReadActions = map[string][]string{
	"bisect": {"log", "view"}, "lfs": {"env", "ls-files", "status"}, "notes": {"", "list", "show"},
	"reflog": {"", "show", "exists"}, "remote": {"", "get-url", "prune", "show", "update"},
	"sparse-checkout": {"list"}, "stash": {"list", "show"}, "submodule": {"", "status", "summary"}, "worktree": {"list"},
}

func (s *scan) git(args []value) {
	dir, pwd := s.dir, s.vars["PWD"]
	defer func() { s.dir, s.vars["PWD"] = dir, pwd }()
	for len(args) > 0 && strings.HasPrefix(args[0].text, "-") {
		switch args[0].text {
		case "-C":
			if len(args) > 1 {
				s.cd(args[1:2])
			}
			args = args[min(2, len(args)):]
		case "-c", "--git-dir", "--work-tree", "--namespace", "--config-env":
			args = args[min(2, len(args)):]
		case "--version", "--help", "-h", "-v":
			return
		default:
			args = args[1:]
		}
	}
	if len(args) == 0 {
		return
	}
	sub, rest := args[0], args[1:]
	if !sub.known {
		s.block("name the git command directly")
		return
	}
	if long(rest, "--help") || !s.gitWrites(sub.text, rest) {
		return
	}
	if sub.text == "push" {
		s.block("an orchestrator can't push" + useWorker)
		return
	}
	s.block("git " + sub.text + " changes the repo, which an orchestrator can't do" + useWorker)
}

func (s *scan) gitWrites(sub string, args []value) bool {
	if slices.Contains(gitReads, sub) {
		s.outputFlags(args, "--output")
		if sub == "archive" || sub == "format-patch" {
			s.outputFlags(args, "-o", "--output-directory")
			if sub == "format-patch" && !long(args, "--stdout", "-o", "--output-directory") {
				s.write(here)
			}
		}
		return false
	}
	ops := operands(args)
	if actions, ok := gitReadActions[sub]; ok {
		if len(ops) == 0 {
			return !slices.Contains(actions, "")
		}
		return !slices.Contains(actions, ops[0].text)
	}
	listing := long(args, "-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at")
	switch sub {
	case "fetch":
		return slices.ContainsFunc(ops, func(a value) bool {
			// src:dst writes a local branch; a URL has a colon too.
			return strings.Contains(a.text, ":") && !strings.Contains(a.text, "://") && !strings.HasPrefix(a.text, "git@") &&
				!strings.Contains(a.text, ":refs/remotes/")
		})
	case "clone", "init":
		target := here
		if at := map[string]int{"clone": 1, "init": 0}[sub]; len(operands(args, "-b", "--branch", "--depth", "-o", "-c", "--filter", "--reference")) > at {
			target = operands(args, "-b", "--branch", "--depth", "-o", "-c", "--filter", "--reference")[at]
		}
		s.write(target)
		return false
	case "branch":
		return long(args, "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u", "--delete", "--move", "--copy", "--force",
			"--set-upstream-to", "--unset-upstream", "--edit-description") || (len(ops) > 0 && !listing)
	case "tag":
		return long(args, "-d", "-a", "-s", "-m", "-f", "-F", "-u", "--delete", "--annotate", "--sign", "--force") ||
			(len(ops) > 0 && !listing && !long(args, "-n", "-v", "--verify"))
	case "config":
		if len(ops) > 0 && slices.Contains([]string{"get", "list"}, ops[0].text) {
			return false
		}
		if long(args, "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l") {
			return false
		}
		return len(ops) != 1 || long(args, "--unset", "--unset-all", "--add", "--replace-all", "--edit", "-e", "--remove-section", "--rename-section")
	}
	return true
}

// ghWrites are the gh actions that change code, publish it, or change what a
// repo is or trusts. Comments, reviews, issues and reruns are not here.
var ghWrites = map[string][]string{
	"pr":       {"checkout", "co", "create", "merge", "new", "revert", "update-branch"},
	"repo":     {"archive", "autolink", "create", "delete", "deploy-key", "edit", "fork", "new", "rename", "sync", "unarchive"},
	"release":  {"create", "delete", "delete-asset", "edit", "new", "upload"},
	"workflow": {"disable", "enable", "run"},
	"secret":   {"delete", "remove", "set"},
	"variable": {"delete", "remove", "set"},
	"ssh-key":  {"add", "delete"},
	"gpg-key":  {"add", "delete"},
}

func (s *scan) gh(args []value) {
	ops := operands(args, "-R", "--repo")
	if len(ops) == 0 {
		return
	}
	group, action := ops[0], value{known: true}
	if len(ops) > 1 {
		action = ops[1]
	}
	if group.text == "api" {
		s.ghAPI(args)
		return
	}
	actions, ok := ghWrites[group.text]
	if !group.known || (ok && !action.known) {
		s.block("name the gh command directly")
		return
	}
	if slices.Contains(actions, action.text) {
		reason := "gh " + group.text + " " + action.text + " changes or publishes a repo, which an orchestrator can't do" + useWorker
		if group.text == "pr" && action.text == "merge" {
			reason = "merge pull requests with ao pr merge"
		}
		s.block(reason)
		return
	}
	switch {
	case group.text == "repo" && action.text == "clone":
		if len(ops) > 3 {
			s.write(ops[3])
		} else {
			s.write(here)
		}
	case action.text == "download" && (group.text == "release" || group.text == "run"):
		if dir, ok := flagValue(args, "-D", "--dir"); ok {
			s.write(dir)
		} else {
			s.write(here)
		}
	}
}

// ghDiscussion matches the REST endpoints that post or label, not change code.
var ghDiscussion = regexp.MustCompile(`/(issues|comments|reviews|reactions|labels|assignees|requested_reviewers|replies|notifications)(/|\?|$)`)

func (s *scan) ghAPI(args []value) {
	method, body, mutation, endpoint := "", false, false, ""
	for i := 0; i < len(args); i++ {
		text := args[i].text
		mutation = mutation || strings.Contains(text, "mutation")
		name, attached := text, ""
		if flag, v, ok := strings.Cut(text, "="); ok && strings.HasPrefix(text, "--") {
			name, attached = flag, v
		} else if len(text) > 2 && text[0] == '-' && text[1] != '-' {
			name, attached = text[:2], strings.TrimPrefix(text[2:], "=")
			if name == "-i" { // -iXPOST: -i takes no value
				name = "-" + text[2:3]
				attached = text[3:]
			}
		}
		if !strings.HasPrefix(text, "-") {
			if text != "api" && endpoint == "" {
				endpoint = "/" + strings.TrimPrefix(text, "/")
			}
			continue
		}
		body = body || slices.Contains([]string{"-f", "-F", "--field", "--raw-field", "--input"}, name)
		takesValue := slices.Contains([]string{"-X", "--method", "-f", "-F", "--field", "--raw-field", "--input", "-H", "--header",
			"-q", "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache", "-R", "--repo"}, name)
		if takesValue && attached == "" && i+1 < len(args) {
			i++
			attached = args[i].text
			mutation = mutation || strings.Contains(attached, "mutation")
		}
		if name == "-X" || name == "--method" {
			method = strings.ToUpper(attached)
		}
	}
	switch {
	case method == "GET" || method == "HEAD" || (method == "" && !body):
	case endpoint == "/graphql" && !mutation:
	case endpoint != "/graphql" && ghDiscussion.MatchString(endpoint):
	default:
		s.block("this gh api call can change a repo, which an orchestrator can't do" + useWorker)
	}
}
