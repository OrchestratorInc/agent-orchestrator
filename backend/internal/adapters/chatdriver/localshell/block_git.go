package localshell

import (
	"encoding/json"
	"os"
	"path/filepath"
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

// gitValued are the options of init and clone that take the next argument.
var gitValued = map[string][]string{
	"init": {"-b", "--initial-branch", "--template", "--separate-git-dir", "--object-format", "--ref-format"},
	"clone": {
		"-b", "--branch", "-c", "--config", "-j", "--jobs", "-o", "--origin", "-u", "--upload-pack", "--bundle-uri", "--depth",
		"--filter", "--reference", "--reference-if-able", "--ref-format", "--revision", "--separate-git-dir", "--server-option",
		"--shallow-exclude", "--shallow-since", "--template",
	},
}

func (s *scan) git(args []value) {
	dirs := s.at.dirs
	defer func() { s.at.dirs = dirs }()
	for len(args) > 0 && strings.HasPrefix(args[0].text, "-") {
		switch args[0].text {
		case "-C":
			if len(args) > 1 {
				s.chdir(args[1], true)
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
	if long(rest, "--help") || gitDryRun(sub.text, rest) || !s.gitWrites(sub.text, rest) {
		return
	}
	if sub.text == "push" {
		s.block("an orchestrator can't push" + useWorker)
		return
	}
	s.block("git " + sub.text + " changes the repo, which an orchestrator can't do" + useWorker)
}

// gitDryRuns are the options that take a value, for each command that has a dry run.
var gitDryRuns = map[string]grammar{
	"add": {long: []string{"--chmod", "--pathspec-from-file"}}, "clean": {short: "e", long: []string{"--exclude"}}, "mv": {}, "rm": {long: []string{"--pathspec-from-file"}},
	"commit": {short: "CFcmtSu", long: []string{"--author", "--cleanup", "--date", "--file", "--fixup", "--message", "--pathspec-from-file", "--reedit-message", "--reuse-message", "--squash", "--template", "--trailer"}},
	"fetch":  {short: "jo", long: []string{"--deepen", "--depth", "--jobs", "--negotiation-tip", "--refmap", "--server-option", "--shallow-exclude", "--shallow-since", "--upload-pack"}},
	"push":   {short: "o", long: []string{"--exec", "--push-option", "--receive-pack", "--repo"}},
}

// gitDryRun reports a command that only shows what it would do.
func gitDryRun(sub string, args []value) bool {
	options, ok := gitDryRuns[sub]
	dry, off := false, "--no-dry-run"
	for _, o := range options.all(args) {
		switch {
		case o.name == "--dry-run", o.name == "-n" && sub != "commit" && sub != "fetch":
			dry = true
		case strings.HasPrefix(o.name, "--no-d") && strings.HasPrefix(off, o.name): // git also takes --no-dry-r
			dry = false
		}
	}
	return ok && dry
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
		target, at := here, map[string]int{"clone": 1, "init": 0}[sub]
		s.outputFlags(args, "--separate-git-dir")
		if places := operands(args, gitValued[sub]...); len(places) > at {
			target = places[at]
		}
		s.write(target)
		s.creates([]value{target})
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
	"alias":    {"delete", "import", "set"},
	"issue":    {"develop"},
	"pr":       {"checkout", "co", "create", "merge", "new", "revert", "update-branch"},
	"repo":     {"archive", "autolink", "create", "delete", "deploy-key", "edit", "fork", "new", "rename", "sync", "unarchive"},
	"release":  {"create", "delete", "delete-asset", "edit", "new", "upload"},
	"workflow": {"disable", "enable", "run"},
	"secret":   {"delete", "remove", "set"},
	"variable": {"delete", "remove", "set"},
	"ssh-key":  {"add", "delete"},
	"gpg-key":  {"add", "delete"},
}

// glabWrites are the same for GitLab's glab.
var glabWrites = map[string][]string{
	"alias":        {"delete", "set"},
	"mr":           {"accept", "checkout", "create", "create-for", "delete", "for", "merge", "new", "new-for", "rebase"},
	"repo":         {"create", "delete", "fork", "mirror", "new", "prune", "publish", "transfer", "update"},
	"release":      {"create", "delete", "new", "upload"},
	"ci":           {"create", "delete", "run", "run-trig", "trigger"},
	"schedule":     {"create", "delete", "run", "update"},
	"variable":     {"create", "delete", "import", "new", "remove", "set", "update"},
	"securefile":   {"create", "remove", "rm", "update", "upload"},
	"stack":        {"amend", "create", "delete", "first", "last", "move", "new", "next", "prev", "reorder", "save", "switch", "sync"},
	"token":        {"create", "new", "revoke", "rotate"},
	"deploy-token": {"create", "delete", "new", "revoke"},
	"deploy-key":   {"add", "delete"},
	"ssh-key":      {"add", "delete"},
	"gpg-key":      {"add", "delete"},
}

// forgeAliases are the short names gh and glab come with.
var forgeAliases = map[string][]string{
	"gh co": {"pr", "checkout"}, "glab co": {"mr", "checkout"}, "glab pipe": {"ci"}, "glab pipeline": {"ci"}, "glab project": {"repo"},
}

const noApproval = "an orchestrator can't approve pull requests; it can comment or request changes, and the user approves"

// approves reads the flags of gh pr review.
func (s *scan) approves(args []value) bool {
	for _, a := range args {
		if !a.known && (a.text == "-" || a.text == "--") {
			s.block("can't tell whether this approves the pull request; write the flag out")
			return false
		}
	}
	options := grammar{short: "FRb", long: []string{"--body", "--body-file", "--repo"}}
	// gh refuses --approve together with one of these.
	comments := slices.ContainsFunc(options.all(args), func(o option) bool {
		return slices.Contains([]string{"-c", "--comment", "-r", "--request-changes"}, o.name)
	})
	if !comments && slices.ContainsFunc(operands(args, "-F", "-R", "-b", "--body", "--body-file", "--repo"), func(a value) bool { return !a.known }) {
		s.block("can't tell whether this approves the pull request; add --comment or --request-changes")
		return false
	}
	return slices.ContainsFunc(options.all(args), func(o option) bool { return o.name == "-a" || o.name == "--approve" })
}

// forge checks a gh or glab command.
func (s *scan) forge(name string, args []value) {
	valued := []string{"-R", "--repo"}
	writes := ghWrites
	if name == "glab" {
		valued, writes = append(valued, "-g", "--group"), glabWrites
	}
	ops := operands(args, valued...)
	if len(ops) == 0 {
		return
	}
	if words, ok := forgeAliases[name+" "+ops[0].text]; ok && ops[0].known {
		full := []value{}
		for _, word := range words {
			full = append(full, value{word, true})
		}
		ops = append(full, ops[1:]...)
	}
	group, action := ops[0], value{known: true}
	if len(ops) > 1 {
		action = ops[1]
	}
	if group.text == "api" {
		s.forgeAPI(name, args)
		return
	}
	actions, ok := writes[group.text]
	if !group.known || (ok && !action.known) {
		s.block("name the " + name + " command directly")
		return
	}
	if (group.text == "pr" && action.text == "review" && s.approves(args)) || (name == "glab" && group.text == "mr" && action.text == "approve") {
		s.block(noApproval)
		return
	}
	if group.text == "issue" && action.text == "develop" && long(args, "-l", "--list") {
		return
	}
	if slices.Contains(actions, action.text) {
		reason := name + " " + group.text + " " + action.text + " changes or publishes a repo, which an orchestrator can't do" + useWorker
		switch {
		case name == "gh" && group.text == "pr" && action.text == "merge":
			reason = "merge pull requests with ao pr merge"
		case group.text == "alias":
			reason = "an orchestrator can't change " + name + " aliases; write the command out"
		}
		s.block(reason)
		return
	}
	folder := func(flags ...string) {
		if dir, ok := flagValue(args, flags...); ok {
			s.write(dir)
		} else {
			s.write(here)
		}
	}
	switch group.text + " " + action.text {
	case "repo clone", "repo archive": // gh's archive is a change, glab's a download
		if len(ops) > 3 {
			s.write(ops[3])
		} else {
			s.write(here)
		}
	case "release download", "run download":
		folder("-D", "--dir")
	case "job artifact", "ci artifact":
		folder("-p", "--path")
	case "securefile download":
		folder("-p", "--path", "--output-dir")
	}
}

// ghDiscussion matches the REST endpoints that post or label, not change code.
var ghDiscussion = regexp.MustCompile(`^/(notifications|repos/[^/]+/[^/]+/(issues|labels|notifications|comments/[^/]+/reactions|commits/[^/]+/comments|` +
	`pulls/comments/[^/]+|pulls/[^/]+/(comments|reviews|requested_reviewers)|releases/[^/]+/reactions))(/|$)`)

// glabDiscussion is the same for GitLab.
var glabDiscussion = regexp.MustCompile(`^/(todos|projects/[^/]+/(issues|labels|merge_requests/[^/]+/(award_emoji|discussions|draft_notes|notes|unapprove)|` +
	`repository/commits/[^/]+/(comments|discussions)))(/|$)`)

// apiRoutes are the calls that do what an allowed gh or glab command does.
var apiRoutes = map[string][]struct {
	method string
	route  *regexp.Regexp
}{
	"gh": {
		{"POST", regexp.MustCompile(`^/repos/[^/]+/[^/]+/(actions/runs/[^/]+/(rerun|rerun-failed-jobs)|actions/jobs/[^/]+/rerun|check-(runs|suites)/[^/]+/rerequest)$`)},
		{"PATCH", regexp.MustCompile(`^/repos/[^/]+/[^/]+/pulls/[^/]+$`)},
	},
	"glab": {
		{"POST", regexp.MustCompile(`^/projects/[^/]+/(jobs|pipelines)/[^/]+/retry$`)},
		{"PUT", regexp.MustCompile(`^/projects/[^/]+/merge_requests/[^/]+$`)},
	},
}

var (
	ghReview     = regexp.MustCompile(`^/repos/[^/]+/[^/]+/pulls/[^/]+/reviews(/|$)`)
	glabApproval = regexp.MustCompile(`^/projects/[^/]+/merge_requests/[^/]+/approve$`)
	reviewEvent  = regexp.MustCompile(`\bevent["']?[\s:=,]+["']?(APPROVE|COMMENT|REQUEST_CHANGES)\b`)
)

// reviewApproves reports a review whose event is APPROVE, and says so when the
// event can't be read. events are the event fields, input the file --input names.
func (s *scan) reviewApproves(events []value, input value) bool {
	if input.text != "" || !input.known {
		events = append(events, s.inputEvent(input))
	}
	for _, event := range events {
		if event.known && strings.EqualFold(event.text, "APPROVE") {
			return true
		}
		if !event.known {
			s.block("can't tell whether this review approves the pull request; write the event out with -f event=COMMENT, or in the JSON this command passes to --input")
		}
	}
	return false
}

// inputEvent is the event of the review input holds. A body that a program in the
// command makes is judged by the event written in that program.
func (s *scan) inputEvent(input value) value {
	if !input.known {
		return value{}
	}
	if input.text == "-" {
		if s.input != "" {
			return bodyEvent(s.input)
		}
		return writtenEvent(s.feeds)
	}
	event := value{known: filepath.IsAbs(input.text) || !slices.Contains(s.at.dirs, "")}
	for _, path := range s.paths(input.text) {
		switch found := s.fileEvent(filepath.Clean(path), input.text); {
		case found.text == "APPROVE":
			return found
		case !found.known:
			event.known = false
		}
	}
	return event
}

// fileEvent is the event of the review in the file at path, which the command calls name.
func (s *scan) fileEvent(path, name string) value {
	written := writtenEvent(s.whole)
	if s.wrote[path] || inside(freshTemp(), path) {
		return written
	}
	named := strings.Count(s.whole, name) > 1 // a program in the command may write it
	if named && written.text == "APPROVE" {
		return written
	}
	info, err := os.Stat(path)
	if os.IsNotExist(err) && named {
		return written
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxReview {
		return value{}
	}
	text, err := os.ReadFile(path)
	if err != nil {
		return value{}
	}
	if event := bodyEvent(string(text)); !strings.EqualFold(event.text, "APPROVE") {
		return event
	}
	return value{"APPROVE", true}
}

// bodyEvent is the event field of a request body. Without one the review stays pending.
func bodyEvent(text string) value {
	var body map[string]any
	if json.Unmarshal([]byte(text), &body) != nil {
		if strings.Contains(text, "unread_part") {
			return writtenEvent(text)
		}
		return value{}
	}
	event, isText := body["event"].(string)
	return value{event, (isText || body["event"] == nil) && !strings.Contains(event, "unread_part")}
}

// writtenEvent is the event named in the text of a program, APPROVE if there are several.
func writtenEvent(text string) (event value) {
	for _, found := range reviewEvent.FindAllStringSubmatch(text, -1) {
		if event = (value{found[1], true}); event.text == "APPROVE" {
			break
		}
	}
	return event
}

const maxReview = 1 << 20

// resolvesThreads reports a GraphQL document whose only calls resolve or reopen
// review threads.
func resolvesThreads(query string) bool {
	var fields strings.Builder
	braces, parens, quoted := 0, 0, false
	for i := 0; i < len(query); i++ {
		switch c := query[i]; {
		case quoted:
			if c == '\\' {
				i++
			}
			quoted = c != '"'
		case c == '"':
			quoted = true
		case c == '#':
			return false
		case c == '(':
			parens++
		case c == ')':
			parens--
			fields.WriteByte(' ')
		case c == '{':
			braces++
		case c == '}':
			braces--
			fields.WriteByte(' ')
		case braces == 1 && parens == 0:
			fields.WriteByte(c)
		}
	}
	calls := strings.Fields(strings.ReplaceAll(graphQLAlias.ReplaceAllString(fields.String(), " "), ",", " "))
	return braces == 0 && parens == 0 && len(calls) > 0 && !slices.ContainsFunc(calls, func(call string) bool {
		return call != "resolveReviewThread" && call != "unresolveReviewThread"
	})
}

var graphQLAlias = regexp.MustCompile(`\w+\s*:`)

// graphQLRead matches a query document written out in the command.
var graphQLRead = regexp.MustCompile(`^(\s|#[^\n]*\n)*(query\b|fragment\b|\{)`)

func (s *scan) forgeAPI(name string, args []value) {
	discussion := ghDiscussion
	if name == "glab" {
		discussion = glabDiscussion
	}
	method, body, mutation, reads, endpoint := "", false, false, false, ""
	opaque, resolves, endpointKnown, input := false, false, false, value{known: true}
	var events []value
	for i := 0; i < len(args); i++ {
		text := args[i].text
		mutation = mutation || strings.Contains(text, "mutation")
		flag, attached := text, ""
		if long, v, ok := strings.Cut(text, "="); ok && strings.HasPrefix(text, "--") {
			flag, attached = long, v
		} else if len(text) > 2 && text[0] == '-' && text[1] != '-' {
			flag, attached = text[:2], strings.TrimPrefix(text[2:], "=")
			if flag == "-i" { // -iXPOST: -i takes no value
				flag = "-" + text[2:3]
				attached = text[3:]
			}
		}
		if !strings.HasPrefix(text, "-") {
			if text != "api" && endpoint == "" {
				endpoint, _, _ = strings.Cut(strings.TrimPrefix(text, "https://api.github.com"), "?")
				endpoint, endpointKnown = "/"+strings.Trim(endpoint, "/"), args[i].known
			}
			continue
		}
		body = body || slices.Contains([]string{"-f", "-F", "--field", "--raw-field", "--input", "--form"}, flag)
		takesValue := slices.Contains([]string{"-X", "--method", "-f", "-F", "--field", "--raw-field", "--input", "-H", "--header",
			"-q", "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache", "-R", "--repo", "--form", "--output", "--placeholder"}, flag)
		if takesValue && attached == "" && i+1 < len(args) {
			i++
			attached = args[i].text
			mutation = mutation || strings.Contains(attached, "mutation")
		}
		switch flag {
		case "-X", "--method":
			if method = strings.ToUpper(attached); method == "" {
				method = "unread"
			}
		case "-f", "-F", "--field", "--raw-field":
			// -F reads a value that starts with @ from a file or stdin.
			key, text, _ := strings.Cut(attached, "=")
			fromFile := strings.HasPrefix(text, "@") && (flag == "-F" || flag == "--field")
			switch {
			case key == "query":
				reads, resolves = graphQLRead.MatchString(text), args[i].known && resolvesThreads(text)
			case key == "event" || (!args[i].known && attached == key):
				events = append(events, value{text, args[i].known && !fromFile})
			}
		case "--input":
			opaque, input = true, value{strings.TrimPrefix(attached, "="), args[i].known && attached != ""}
		}
	}
	switch {
	case method == "GET" || method == "HEAD" || (method == "" && !body):
	case endpoint == "/graphql" && !mutation && reads && !opaque:
	case endpoint == "/graphql" && resolves && !opaque:
	case endpoint == "/graphql" && mutation && slices.ContainsFunc(args, func(a value) bool { return strings.Contains(a.text, "APPROVE") }):
		s.block(noApproval)
	case endpoint == "/graphql" && mutation:
		s.block("this " + name + " api mutation can change a repo, which an orchestrator can't do; to resolve review threads the user asked you to resolve, " +
			"write out only resolveReviewThread and pass the ids with -F")
	case endpoint == "/graphql":
		s.block("can't tell whether this GraphQL call only reads; write the query out with -f query='query { ... }'")
	case strings.Contains(endpoint, ".."):
		s.block("write the " + name + " api endpoint out without ..")
	case name == "glab" && glabApproval.MatchString(endpoint), name == "gh" && ghReview.MatchString(endpoint) && s.reviewApproves(events, input):
		s.block(noApproval)
	case discussion.MatchString(endpoint):
	case endpointKnown && slices.ContainsFunc(apiRoutes[name], func(r struct {
		method string
		route  *regexp.Regexp
	}) bool {
		return (method == r.method || (method == "" && r.method == "POST")) && r.route.MatchString(endpoint)
	}):
	case !endpointKnown:
		s.block("can't tell what this " + name + " api call changes; write its endpoint out, or use a " + name + " command instead")
	default:
		s.block("this " + name + " api call can change a repo, which an orchestrator can't do" + useWorker)
	}
}
