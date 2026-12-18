// Package orchestratorshell decides which shell commands an Orchestrator V2
// orchestrator may run. An orchestrator coordinates workers and writes only its
// own artifacts, so its shell is limited to ao, read-only inspection (files,
// git, gh) and writes into its artifacts folder or a temp folder. Anything the
// parser cannot prove fits is refused.
package orchestratorshell

import (
	"os"
	"path/filepath"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// Allowed reports whether command may run for an orchestrator whose writable
// folder is artifactsDir, and why not when it may not.
func Allowed(command, artifactsDir string) (bool, string) {
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil {
		return false, "the command could not be parsed"
	}
	c := checker{artifactsDir: artifactsDir}
	syntax.Walk(file, c.visit)
	if c.reason != "" {
		return false, c.reason
	}
	return true, ""
}

type checker struct {
	artifactsDir string
	reason       string
}

func (c *checker) refuse(reason string) bool {
	if c.reason == "" {
		c.reason = reason
	}
	return false
}

func (c *checker) visit(node syntax.Node) bool {
	if c.reason != "" || node == nil {
		return false
	}
	switch n := node.(type) {
	case *syntax.FuncDecl:
		return c.refuse("defining shell functions is not allowed")
	case *syntax.DeclClause:
		return c.refuse(n.Variant.Value + " is not allowed")
	case *syntax.LetClause:
		return c.refuse("let is not allowed")
	case *syntax.CoprocClause:
		return c.refuse("coproc is not allowed")
	case *syntax.ParamExp:
		if n.Exp != nil && (n.Exp.Op == syntax.AssignUnset || n.Exp.Op == syntax.AssignUnsetOrNull) {
			return c.refuse("assigning inside an expansion is not allowed")
		}
	case *syntax.Redirect:
		if reason := c.redirect(n); reason != "" {
			return c.refuse(reason)
		}
	case *syntax.CallExpr:
		for _, assign := range n.Assigns {
			if protectedVariable(assign.Name.Value) {
				return c.refuse("setting " + assign.Name.Value + " is not allowed")
			}
		}
		if len(n.Args) == 0 {
			return true
		}
		if inner, ok := shellWrapper(n.Args); ok {
			if allowed, reason := Allowed(inner, c.artifactsDir); !allowed {
				return c.refuse(reason)
			}
			return false
		}
		if reason := c.call(n.Args); reason != "" {
			return c.refuse(reason)
		}
	}
	return true
}

// redirect allows reads, descriptor copies and writes into a writable folder.
func (c *checker) redirect(r *syntax.Redirect) string {
	switch r.Op {
	case syntax.RdrIn, syntax.DplIn, syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
		return ""
	}
	target, literal := wordText(r.Word)
	if !literal {
		return "writing to a computed path is not allowed"
	}
	if r.Op == syntax.DplOut && (target == "-" || isDigits(target)) {
		return ""
	}
	switch target {
	case "/dev/null", "/dev/stdout", "/dev/stderr":
		return ""
	}
	if !c.writable(target) {
		return "writing outside the artifacts folder is not allowed: " + target
	}
	return ""
}

// writable reports a literal absolute path inside the artifacts folder or a
// temp folder (the folder itself included).
func (c *checker) writable(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	for _, dir := range writableDirs(c.artifactsDir) {
		if filepath.Clean(path) == filepath.Clean(dir) || sessionartifacts.Contains(dir, path) {
			return true
		}
	}
	return false
}

func writableDirs(artifactsDir string) []string {
	dirs := []string{"/tmp", "/private/tmp", os.TempDir()}
	if artifactsDir != "" {
		dirs = append(dirs, artifactsDir)
	}
	return dirs
}

type arg struct {
	text    string
	literal bool
}

func (c *checker) call(words []*syntax.Word) string {
	name, literal := wordText(words[0])
	if !literal {
		return "running a computed command is not allowed"
	}
	args := make([]arg, 0, len(words)-1)
	for _, word := range words[1:] {
		text, literal := wordText(word)
		args = append(args, arg{text: text, literal: literal})
	}
	if name == "ao" {
		return ""
	}
	if slices.Contains(readOnlyCommands, name) {
		return ""
	}
	check, ok := checkedCommands[name]
	if !ok {
		return name + " is not allowed for an orchestrator"
	}
	if !check.dynamicArgs && hasDynamic(args) {
		return name + " with computed arguments is not allowed"
	}
	if reason := check.fn(c, args); reason != "" {
		return name + ": " + reason
	}
	return ""
}

// readOnlyCommands only read, print or wait, whatever their arguments.
var readOnlyCommands = []string{
	":", "[", "basename", "cat", "cd", "cmp", "column", "comm", "cut", "date",
	"df", "diff", "dirname", "du", "echo", "egrep", "false", "fgrep", "file",
	"grep", "head", "hostname", "id", "jq", "ls", "nl", "printenv", "pwd",
	"realpath", "seq", "sleep", "stat", "tail", "test", "tr", "true", "type",
	"uname", "wait", "wc", "which", "whoami",
}

type commandCheck struct {
	// dynamicArgs allows arguments the parser cannot read, for commands with no
	// flag that writes or runs anything.
	dynamicArgs bool
	fn          func(*checker, []arg) string
}

var checkedCommands = map[string]commandCheck{
	"printf": {fn: func(_ *checker, args []arg) string {
		return refuseFlags(args, "-v")
	}},
	"rg": {fn: func(_ *checker, args []arg) string {
		return refuseFlags(args, "--pre")
	}},
	"sort": {fn: func(_ *checker, args []arg) string {
		if bundledShortFlag(args, 'o') {
			return "-o is not allowed"
		}
		return refuseFlags(args, "--output", "--compress-program")
	}},
	"find": {fn: func(_ *checker, args []arg) string {
		for _, a := range args {
			switch a.text {
			case "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls":
				return a.text + " is not allowed"
			}
		}
		return ""
	}},
	"tree": {fn: func(_ *checker, args []arg) string {
		return refuseFlags(args, "-o")
	}},
	"base64": {fn: func(_ *checker, args []arg) string {
		return refuseFlags(args, "-o", "--output")
	}},
	"uniq": {fn: func(_ *checker, args []arg) string {
		if len(operands(args)) > 1 {
			return "writing an output file is not allowed"
		}
		return ""
	}},
	"env": {fn: func(_ *checker, args []arg) string {
		if len(args) > 0 {
			return "only plain env is allowed"
		}
		return ""
	}},
	"mkdir": {fn: func(c *checker, args []arg) string {
		for _, a := range args {
			switch {
			case a.text == "-p" || a.text == "-v":
			case strings.HasPrefix(a.text, "-"):
				return a.text + " is not allowed"
			case !c.writable(a.text):
				return "only folders inside the artifacts folder may be created"
			}
		}
		return ""
	}},
	"cp": {fn: func(c *checker, args []arg) string {
		for _, a := range args {
			switch a.text {
			case "-r", "-R", "-p", "-v", "-f", "-n":
				continue
			}
			if strings.HasPrefix(a.text, "-") {
				return a.text + " is not allowed"
			}
		}
		files := operands(args)
		if len(files) < 2 || !c.writable(files[len(files)-1]) {
			return "copies may go only into the artifacts folder"
		}
		return ""
	}},
	"git": {fn: checkGit},
	"gh":  {dynamicArgs: true, fn: checkGH},
}

// gitReadOnly lists git subcommands that never write to the work tree or refs;
// the nil entries take any arguments not refused by gitWriteFlags.
var gitReadOnly = map[string]func([]arg) string{
	"status": nil, "log": nil, "diff": nil, "show": nil, "rev-parse": nil,
	"ls-files": nil, "ls-tree": nil, "blame": nil, "shortlog": nil, "describe": nil,
	"merge-base": nil, "cat-file": nil, "show-ref": nil, "rev-list": nil,
	"grep": func(args []arg) string { return refuseFlags(args, "-O", "--open-files-in-pager") },
	"fetch": func(args []arg) string {
		return refuseFlags(args, "--upload-pack", "--recurse-submodules")
	},
	"branch": listOnly("--list", "-l", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"),
	"tag":    listOnly("--list", "-l", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"),
	"remote": func(args []arg) string {
		if ops := operands(args); len(ops) > 0 && ops[0] != "get-url" && ops[0] != "show" {
			return "only listing remotes is allowed"
		}
		return ""
	},
	"worktree": firstOperandIn("list"),
	"stash":    firstOperandIn("list", "show"),
	"reflog":   firstOperandIn("show"),
	"config": func(args []arg) string {
		for _, a := range args {
			switch a.text {
			case "--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin", "--global", "--local":
				return ""
			}
		}
		return "only reading config is allowed"
	},
}

var gitWriteFlags = []string{"--output", "--ext-diff"}

func checkGit(_ *checker, args []arg) string {
	for len(args) > 0 {
		switch flag := args[0].text; {
		case flag == "-C" && len(args) > 1:
			args = args[2:]
		case flag == "--no-pager" || flag == "-P" || flag == "--no-optional-locks":
			args = args[1:]
		case strings.HasPrefix(flag, "-"):
			return flag + " is not allowed"
		default:
			sub, rest := flag, args[1:]
			extra, ok := gitReadOnly[sub]
			if !ok {
				return "git " + sub + " is not allowed for an orchestrator"
			}
			if reason := refuseFlags(rest, gitWriteFlags...); reason != "" {
				return reason
			}
			if extra != nil {
				return extra(rest)
			}
			return ""
		}
	}
	return ""
}

// ghReadOnly lists gh command groups and the subcommands that only read.
var ghReadOnly = map[string][]string{
	"pr":       {"view", "diff", "checks", "list", "status"},
	"issue":    {"view", "list", "status"},
	"run":      {"view", "list", "watch"},
	"workflow": {"view", "list"},
	"repo":     {"view"},
	"release":  {"view", "list"},
	"search":   nil, // every gh search subcommand reads
	"auth":     {"status"},
}

func checkGH(_ *checker, args []arg) string {
	ops := operands(args)
	if len(ops) == 0 {
		return "a gh command is required"
	}
	if !args[0].literal {
		return "computed gh commands are not allowed"
	}
	group := args[0].text
	if group == "api" {
		return checkGHAPI(args[1:])
	}
	subs, ok := ghReadOnly[group]
	if !ok {
		return "gh " + group + " is not allowed for an orchestrator"
	}
	if subs == nil {
		return ""
	}
	if len(args) < 2 || !args[1].literal || !slices.Contains(subs, args[1].text) {
		return "only gh " + group + " " + strings.Join(subs, "/") + " are allowed; merge pull requests with ao pr merge"
	}
	return ""
}

// checkGHAPI allows GET requests: gh api sends a body, and so a write, with
// any field or input flag.
func checkGHAPI(args []arg) string {
	if hasDynamic(args) {
		return "computed gh api arguments are not allowed"
	}
	for i, a := range args {
		switch {
		case a.text == "-X" || a.text == "--method":
			if i+1 >= len(args) || !strings.EqualFold(args[i+1].text, "GET") {
				return "only GET requests are allowed"
			}
		case strings.HasPrefix(a.text, "--method="):
			if !strings.EqualFold(strings.TrimPrefix(a.text, "--method="), "GET") {
				return "only GET requests are allowed"
			}
		case strings.HasPrefix(a.text, "-X") && len(a.text) > 2:
			if !strings.EqualFold(a.text[2:], "GET") {
				return "only GET requests are allowed"
			}
		}
	}
	if reason := refuseFlags(args, "-f", "-F", "--field", "--raw-field", "--input"); reason != "" {
		return "request bodies are not allowed (" + reason + ")"
	}
	return ""
}

func listOnly(listFlags ...string) func([]arg) string {
	return func(args []arg) string {
		listing := false
		for _, a := range args {
			if slices.Contains(listFlags, a.text) || strings.HasPrefix(a.text, "--contains=") ||
				strings.HasPrefix(a.text, "--merged=") || strings.HasPrefix(a.text, "--points-at=") {
				listing = true
			}
			switch a.text {
			case "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u", "--delete", "--move", "--copy",
				"--force", "--set-upstream-to", "--unset-upstream", "--edit-description", "--track", "-s", "-e":
				return a.text + " is not allowed"
			}
			if strings.HasPrefix(a.text, "--set-upstream-to=") {
				return "--set-upstream-to is not allowed"
			}
		}
		if len(operands(args)) > 0 && !listing {
			return "only listing is allowed"
		}
		return ""
	}
}

func firstOperandIn(allowed ...string) func([]arg) string {
	return func(args []arg) string {
		if ops := operands(args); len(ops) == 0 || !slices.Contains(allowed, ops[0]) {
			return "only " + strings.Join(allowed, "/") + " is allowed"
		}
		return ""
	}
}

// refuseFlags refuses any of flags, alone or as --flag=value / -ovalue.
func refuseFlags(args []arg, flags ...string) string {
	for _, a := range args {
		if a.text == "--" {
			return ""
		}
		for _, flag := range flags {
			if a.text == flag || strings.HasPrefix(a.text, flag+"=") ||
				(len(flag) == 2 && flag[0] == '-' && flag[1] != '-' && strings.HasPrefix(a.text, flag)) {
				return flag + " is not allowed"
			}
		}
	}
	return ""
}

// bundledShortFlag reports a short flag given alone or among others (-uo).
func bundledShortFlag(args []arg, flag byte) bool {
	for _, a := range args {
		if a.text == "--" {
			return false
		}
		if len(a.text) > 1 && a.text[0] == '-' && a.text[1] != '-' && strings.IndexByte(a.text[1:], flag) >= 0 {
			return true
		}
	}
	return false
}

func operands(args []arg) []string {
	var out []string
	for _, a := range args {
		if !strings.HasPrefix(a.text, "-") || a.text == "-" {
			out = append(out, a.text)
		}
	}
	return out
}

func hasDynamic(args []arg) bool {
	for _, a := range args {
		if !a.literal {
			return true
		}
	}
	return false
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// systemBinDirs hold the shells an agent's own command wrapper names, such as
// Codex's /bin/zsh -lc.
var systemBinDirs = []string{"/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"}

// shellWrapper unwraps `sh|bash|zsh -c|-lc '<literal>'`.
func shellWrapper(words []*syntax.Word) (string, bool) {
	if len(words) != 3 {
		return "", false
	}
	name, ok1 := wordText(words[0])
	flag, ok2 := wordText(words[1])
	inner, ok3 := wordText(words[2])
	if !ok1 || !ok2 || !ok3 {
		return "", false
	}
	if dir := filepath.Dir(name); name != filepath.Base(name) && !slices.Contains(systemBinDirs, dir) {
		// A shell anywhere else could be a script the agent wrote.
		return "", false
	}
	switch filepath.Base(name) {
	case "sh", "bash", "zsh":
	default:
		return "", false
	}
	if flag != "-c" && flag != "-lc" {
		return "", false
	}
	return inner, true
}

// protectedVariable names variables that change which program runs or which
// config a read-only tool loads.
func protectedVariable(name string) bool {
	switch name {
	case "PATH", "HOME", "ENV", "BASH_ENV", "IFS", "PS4", "PROMPT_COMMAND", "SHELL",
		"EDITOR", "VISUAL", "PAGER", "NODE_OPTIONS", "SHELLOPTS", "BASHOPTS", "CDPATH":
		return true
	}
	for _, prefix := range []string{"GIT_", "GH_", "XDG_", "LD_", "DYLD_", "BASH_FUNC_", "AO_", "JQ_", "RIPGREP_"} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return strings.HasSuffix(name, "PAGER")
}

// wordText returns a word's text when it has no expansion, glob or brace list
// the shell would change.
func wordText(word *syntax.Word) (string, bool) {
	if word == nil {
		return "", false
	}
	var b strings.Builder
	for i, part := range word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			if strings.ContainsAny(p.Value, "*?[{\\") || (i == 0 && strings.HasPrefix(p.Value, "~")) {
				return p.Value, false
			}
			b.WriteString(p.Value)
		case *syntax.SglQuoted:
			if p.Dollar {
				return "", false
			}
			b.WriteString(p.Value)
		case *syntax.DblQuoted:
			for _, inner := range p.Parts {
				lit, ok := inner.(*syntax.Lit)
				if !ok {
					return "", false
				}
				b.WriteString(lit.Value)
			}
		default:
			return "", false
		}
	}
	return b.String(), true
}
