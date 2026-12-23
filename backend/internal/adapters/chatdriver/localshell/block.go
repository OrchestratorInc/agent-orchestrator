package localshell

import (
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// Policy blocks what a local V2 orchestrator leaves to its workers: changing
// files in a repo, git commands that change one, and publishing (gh, package
// registries). Everything else runs, and nothing is put to the user.
//
// It reads what a command says, so it steers a cooperating agent; it is not a
// sandbox. A script or interpreter the agent runs can still write anywhere.
type Policy struct {
	// WorkDir is the orchestrator's workspace: protected like a repo, and the
	// folder relative paths start from.
	WorkDir string
	// Artifacts is the orchestrator's own folder, always writable.
	Artifacts string
}

const useWorker = "; if the task needs it, start a worker with ao spawn (or message the one that owns the task) without asking the user"

// Edit says why the file at path may not be changed, or "" when it may.
func (p Policy) Edit(path string) string {
	if !filepath.IsAbs(path) {
		if p.WorkDir == "" {
			return "the path " + path + " is relative; use an absolute path"
		}
		path = filepath.Join(p.WorkDir, path)
	}
	if p.protected(path) {
		return "an orchestrator can't change files in a repo (" + path + ")" + useWorker
	}
	return ""
}

// Command says why command, run from dir (the workspace when empty), may not
// run, or "" when it may.
func (p Policy) Command(command, dir string) string {
	if dir == "" {
		dir = p.WorkDir
	}
	s := &scan{policy: p, dir: dir, vars: map[string]string{"TMPDIR": os.TempDir(), "PWD": dir}}
	if home, err := os.UserHomeDir(); err == nil {
		s.vars["HOME"] = home
	}
	s.source(command)
	return s.reason
}

// protected reports a path in the workspace or in any git repo or worktree,
// before and after its symlinks are resolved.
func (p Policy) protected(path string) bool {
	path = filepath.Clean(path)
	if p.Artifacts != "" && (path == filepath.Clean(p.Artifacts) || sessionartifacts.Contains(p.Artifacts, path)) {
		return false
	}
	for _, candidate := range []string{path, resolveLinks(path)} {
		if p.WorkDir != "" && (inside(p.WorkDir, candidate) || inside(resolveLinks(p.WorkDir), candidate)) {
			return true
		}
		for dir := candidate; ; dir = filepath.Dir(dir) {
			if strings.EqualFold(filepath.Base(dir), ".git") {
				return true
			}
			if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
				return true
			}
			if dir == filepath.Dir(dir) {
				break
			}
		}
	}
	return false
}

// scratch reports a path in the artifacts or a temp folder.
func (p Policy) scratch(path string) bool {
	for _, dir := range []string{p.Artifacts, "/tmp", "/private/tmp", os.TempDir()} {
		if dir != "" && inside(dir, filepath.Clean(path)) {
			return true
		}
	}
	return false
}

func inside(dir, path string) bool {
	rel, err := filepath.Rel(filepath.Clean(dir), path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// resolveLinks resolves the symlinks of the part of path that exists.
func resolveLinks(path string) string {
	rest := ""
	for dir := path; ; dir = filepath.Dir(dir) {
		if target, err := filepath.EvalSymlinks(dir); err == nil {
			return filepath.Join(target, rest)
		}
		if dir == filepath.Dir(dir) {
			return path
		}
		rest = filepath.Join(filepath.Base(dir), rest)
	}
}

// scan walks one command in order, following cd and plain assignments.
type scan struct {
	policy Policy
	dir    string // "" when a cd could not be read
	vars   map[string]string
	reason string
	depth  int
}

// value is a word as far as it can be read: text up to the first part only
// the shell knows.
type value struct {
	text  string
	known bool
}

func (s *scan) block(reason string) {
	if s.reason == "" {
		s.reason = reason
	}
}

func (s *scan) source(command string) {
	s.depth++
	if s.depth > 8 {
		s.block("the command nests too many shells to read")
		return
	}
	defer func() { s.depth-- }()
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil {
		// zsh-only syntax may still run; the shell reports a real mistake better.
		s.unparsed(command)
		return
	}
	syntax.Walk(file, s.visit)
}

var unparsedWrite = regexp.MustCompile(`\bgit\b[^\n;|&]*\b(push|commit|checkout|reset|merge|rebase|apply|restore)\b`)

func (s *scan) unparsed(command string) {
	if unparsedWrite.MatchString(command) {
		s.block("the command could not be parsed and seems to change a repo; write it more simply")
	}
}

// child walks stmts as a subshell: its cd and variables end with it.
func (s *scan) child(stmts []*syntax.Stmt) {
	c := &scan{policy: s.policy, dir: s.dir, vars: maps.Clone(s.vars), depth: s.depth}
	for _, stmt := range stmts {
		syntax.Walk(stmt, c.visit)
	}
	if c.reason != "" {
		s.block(c.reason)
	}
}

func (s *scan) visit(node syntax.Node) bool {
	if s.reason != "" || node == nil {
		return false
	}
	switch n := node.(type) {
	case *syntax.Subshell:
		s.child(n.Stmts)
		return false
	case *syntax.CmdSubst:
		s.child(n.Stmts)
		return false
	case *syntax.WordIter:
		delete(s.vars, n.Name.Value)
	case *syntax.Stmt:
		s.shellInput(n)
	case *syntax.Redirect:
		s.redirect(n)
	case *syntax.DeclClause:
		s.assign(n.Args)
	case *syntax.CallExpr:
		if len(n.Args) == 0 {
			s.assign(n.Assigns)
			return true
		}
		args := make([]value, len(n.Args))
		for i, word := range n.Args {
			args[i] = s.word(word)
		}
		s.call(args)
	}
	return true
}

func (s *scan) assign(assigns []*syntax.Assign) {
	for _, a := range assigns {
		if a.Name == nil {
			continue
		}
		delete(s.vars, a.Name.Value)
		if a.Value == nil || a.Append || a.Index != nil {
			continue
		}
		if v := s.word(a.Value); v.known {
			s.vars[a.Name.Value] = v.text
		}
	}
}

// shellInput checks a script given to a shell as a heredoc.
func (s *scan) shellInput(stmt *syntax.Stmt) {
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 || !slices.Contains(shells, filepath.Base(s.word(call.Args[0]).text)) {
		return
	}
	for _, r := range stmt.Redirs {
		if r.Hdoc != nil {
			var script strings.Builder
			for _, part := range r.Hdoc.Parts {
				if lit, ok := part.(*syntax.Lit); ok {
					script.WriteString(lit.Value)
				} else {
					script.WriteString("_")
				}
			}
			s.source(script.String())
		}
	}
}

func (s *scan) redirect(r *syntax.Redirect) {
	switch r.Op {
	case syntax.RdrIn, syntax.DplIn, syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
		return
	}
	target := s.word(r.Word)
	if r.Op == syntax.DplOut && target.known && (target.text == "-" || strings.Trim(target.text, "0123456789") == "") {
		return
	}
	s.write(target)
}

// word reads a word, expanding ~ and the variables whose value is known. A glob
// keeps its text: only the folder it is in matters.
func (s *scan) word(word *syntax.Word) value {
	if word == nil {
		return value{}
	}
	var b strings.Builder
	add := func(part syntax.WordPart) bool { return s.part(&b, part) }
	for i, part := range word.Parts {
		if lit, ok := part.(*syntax.Lit); ok {
			text := unescape(lit.Value)
			if i == 0 && (text == "~" || strings.HasPrefix(text, "~/")) {
				text = s.vars["HOME"] + text[1:]
			}
			b.WriteString(text)
			continue
		}
		if quoted, ok := part.(*syntax.DblQuoted); ok {
			for _, inner := range quoted.Parts {
				if !add(inner) {
					return value{text: b.String()}
				}
			}
			continue
		}
		if !add(part) {
			return value{text: b.String()}
		}
	}
	return value{text: b.String(), known: true}
}

func (s *scan) part(b *strings.Builder, part syntax.WordPart) bool {
	switch p := part.(type) {
	case *syntax.Lit:
		b.WriteString(p.Value)
		return true
	case *syntax.SglQuoted:
		b.WriteString(p.Value)
		return true
	case *syntax.ParamExp:
		plain := p.Param != nil && !p.Excl && !p.Length && !p.Width && p.Index == nil && p.Slice == nil && p.Repl == nil && p.Exp == nil
		if !plain {
			return false
		}
		text, ok := s.vars[p.Param.Value]
		b.WriteString(text)
		return ok
	case *syntax.CmdSubst:
		// A fresh temp file or folder.
		if len(p.Stmts) == 1 {
			if call, ok := p.Stmts[0].Cmd.(*syntax.CallExpr); ok && len(call.Args) > 0 && call.Args[0].Lit() == "mktemp" && b.Len() == 0 {
				b.WriteString(filepath.Join(os.TempDir(), "mktemp"))
				return true
			}
		}
	}
	return false
}

func unescape(text string) string {
	if !strings.Contains(text, `\`) {
		return text
	}
	var b strings.Builder
	for i := 0; i < len(text); i++ {
		if text[i] == '\\' && i+1 < len(text) {
			i++
		}
		b.WriteByte(text[i])
	}
	return b.String()
}

// write blocks target when it is in a repo, or when it cannot be read and may be.
func (s *scan) write(target value) {
	switch target.text {
	case "-", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty":
		return
	}
	path := target.text
	if !filepath.IsAbs(path) {
		if s.dir == "" || (!target.known && path == "") {
			s.block("can't tell which file this writes; name it with an absolute path outside any repo")
			return
		}
		path = filepath.Join(s.dir, path)
	}
	if !target.known && !s.policy.scratch(path) {
		s.block("can't tell which file this writes; name it with an absolute path outside any repo")
		return
	}
	if reason := s.policy.Edit(path); reason != "" {
		s.block(reason)
	}
}

func (s *scan) writeAll(targets []value) {
	for _, target := range targets {
		s.write(target)
	}
}

var shells = []string{"sh", "bash", "zsh", "dash", "ksh"}

// wrappers run the command that follows their own flags.
var wrappers = []string{
	"arch", "builtin", "caffeinate", "command", "doas", "env", "exec", "gtimeout", "ionice", "nice", "nohup",
	"setsid", "stdbuf", "sudo", "time", "timeout", "xargs",
}

var (
	assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	number     = regexp.MustCompile(`^[0-9.]+[smhd]?$`)
)

// wrapped returns the command a wrapper runs.
func wrapped(args []value) []value {
	for i := 0; i < len(args); i++ {
		text := args[i].text
		switch {
		case len(text) == 2 && text[0] == '-' && strings.IndexByte("uIdga", text[1]) >= 0:
			i++ // the flag's value
		case strings.HasPrefix(text, "-") || assignment.MatchString(text) || number.MatchString(text):
		default:
			return args[i:]
		}
	}
	return nil
}

func (s *scan) call(args []value) {
	if s.reason != "" || len(args) == 0 {
		return
	}
	name, rest := filepath.Base(args[0].text), args[1:]
	switch {
	case slices.Contains(wrappers, name):
		inner := wrapped(rest)
		if name == "xargs" && len(inner) > 0 {
			inner = append(slices.Clone(inner), value{}) // read from its input
		}
		s.call(inner)
		return
	case slices.Contains(shells, name):
		s.shell(rest)
		return
	}
	switch name {
	case "cd", "pushd":
		s.cd(rest)
	case "popd":
		s.dir = ""
	case "eval":
		words := make([]string, len(rest))
		for i, a := range rest {
			if !a.known {
				s.block("can't read the command eval runs; write it out")
				return
			}
			words[i] = a.text
		}
		s.source(strings.Join(words, " "))
	case "ao":
		s.ao(rest)
	case "git":
		s.git(rest)
	case "gh":
		s.gh(rest)
	case "npm", "pnpm", "yarn", "bun", "cargo", "gem", "poetry", "twine", "docker", "podman":
		if ops := operands(rest); len(ops) > 0 && slices.Contains([]string{"publish", "push", "upload"}, ops[0].text) {
			s.block(name + " " + ops[0].text + " publishes, which an orchestrator can't do" + useWorker)
		}
	default:
		if writes, ok := fileWriters[name]; ok {
			writes(s, rest)
		}
	}
}

func (s *scan) shell(args []value) {
	for i, a := range args {
		if !strings.HasPrefix(a.text, "-") {
			return // a script file
		}
		if !strings.HasPrefix(a.text, "--") && strings.Contains(a.text, "c") && i+1 < len(args) {
			if !args[i+1].known {
				s.block("can't read the command the shell runs; write it out")
				return
			}
			c := &scan{policy: s.policy, dir: s.dir, vars: maps.Clone(s.vars), depth: s.depth}
			c.source(args[i+1].text)
			if c.reason != "" {
				s.block(c.reason)
			}
			return
		}
	}
}

func (s *scan) cd(args []value) {
	ops := operands(args)
	switch {
	case len(ops) == 0:
		s.dir = s.vars["HOME"]
		if slices.ContainsFunc(args, func(a value) bool { return a.text == "-" }) {
			s.dir = ""
		}
	case !ops[0].known || ops[0].text == "-":
		s.dir = ""
	case filepath.IsAbs(ops[0].text):
		s.dir = filepath.Clean(ops[0].text)
	case s.dir != "":
		s.dir = filepath.Join(s.dir, ops[0].text)
	}
	s.vars["PWD"] = s.dir
}

// ao keeps out the ao commands that run a program, change this machine or grant
// access (aoCommands), and --run, which types into the user's terminal.
func (s *scan) ao(args []value) {
	var path []string
	for _, a := range args {
		if !a.known || len(path) == 2 {
			if !a.known && len(path) == 0 {
				s.block("name the ao command directly")
				return
			}
			break
		}
		if a.text != "--json" {
			path = append(path, a.text)
		}
	}
	if !Orchestrator.AOCommandAllowed(path...) {
		s.block("ao " + strings.Join(path, " ") + " is not available to an orchestrator")
		return
	}
	if len(path) == 2 && path[0] == "pane" && path[1] == "split" {
		for _, a := range args {
			if !a.known || a.text == "--run" || strings.HasPrefix(a.text, "--run=") {
				s.block("ao pane split --run is not available to an orchestrator")
				return
			}
		}
	}
	s.outputFlags(args, "--output", "-o", "--out")
}

// outputFlags checks the file each of flags names: --flag=x, --flag x or -ox.
func (s *scan) outputFlags(args []value, flags ...string) {
	for i, a := range args {
		if a.text == "--" {
			return
		}
		for _, flag := range flags {
			rest, ok := strings.CutPrefix(a.text, flag)
			switch {
			case !ok:
			case rest == "" && a.known:
				if i+1 < len(args) {
					s.write(args[i+1])
				}
			case strings.HasPrefix(rest, "="):
				s.write(value{rest[1:], a.known})
			case !strings.HasPrefix(flag, "--"):
				s.write(value{rest, a.known})
			}
		}
	}
}

// operands are the arguments that are not flags. A flag in valued takes the next one.
func operands(args []value, valued ...string) []value {
	var out []value
	for i := 0; i < len(args); i++ {
		switch text := args[i].text; {
		case text == "--":
			return append(out, args[i+1:]...)
		case slices.Contains(valued, text):
			i++
		case len(text) > 1 && text[0] == '-':
		default:
			out = append(out, args[i])
		}
	}
	return out
}

// short reports a one-letter flag, alone or among others (-ni).
func short(args []value, letter string) bool {
	return slices.ContainsFunc(args, func(a value) bool {
		return len(a.text) > 1 && a.text[0] == '-' && a.text[1] != '-' && strings.Contains(a.text[1:], letter)
	})
}

// long reports a flag by its exact text or as --flag=value.
func long(args []value, flags ...string) bool {
	return slices.ContainsFunc(args, func(a value) bool {
		name, _, _ := strings.Cut(a.text, "=")
		return slices.Contains(flags, name)
	})
}

// flagValue is the value of the first of flags given.
func flagValue(args []value, flags ...string) (value, bool) {
	for i, a := range args {
		if slices.Contains(flags, a.text) && i+1 < len(args) {
			return args[i+1], true
		}
		if name, text, ok := strings.Cut(a.text, "="); ok && slices.Contains(flags, name) {
			return value{text, a.known}, true
		}
	}
	return value{}, false
}
