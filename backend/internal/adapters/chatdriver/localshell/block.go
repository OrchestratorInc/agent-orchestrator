package localshell

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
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
		path = p.WorkDir + string(filepath.Separator) + path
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
	s := newScan(p, dir)
	s.source(command)
	s.finish()
	return s.reason
}

// protected reports a path in the workspace or in any git repo or worktree,
// before and after its symlinks are resolved.
func (p Policy) protected(path string) bool {
	resolved := resolveLinks(path)
	if p.Artifacts != "" && inside(resolveLinks(p.Artifacts), resolved) {
		return false
	}
	for _, candidate := range []string{filepath.Clean(path), resolved} {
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
		if dir != "" && inside(resolveLinks(dir), resolveLinks(path)) {
			return true
		}
	}
	return false
}

func inside(dir, path string) bool {
	rel, err := filepath.Rel(filepath.Clean(dir), path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// resolveLinks follows the symlinks of the part of path that exists, applying each
// .. to the folder a link leads to, as the system does.
func resolveLinks(path string) string {
	separator := string(filepath.Separator)
	root := filepath.VolumeName(path) + separator
	todo := strings.Split(filepath.FromSlash(path[len(filepath.VolumeName(path)):]), separator)
	at := root
	for links := 0; len(todo) > 0; {
		part := todo[0]
		todo = todo[1:]
		switch part {
		case "", ".":
			continue
		case "..":
			at = filepath.Dir(at)
			continue
		}
		next := filepath.Join(at, part)
		target, err := os.Readlink(next)
		if err != nil || links == 255 {
			at = next
			continue
		}
		links++
		if filepath.IsAbs(target) {
			at = filepath.VolumeName(target) + separator
			target = target[len(filepath.VolumeName(target)):]
		}
		todo = append(strings.Split(filepath.FromSlash(target), separator), todo...)
	}
	return at
}

// maxEntries bounds the search of a folder tree for a repo.
const maxEntries = 200000

// everything is the depth of a change to a whole folder tree.
const everything = 1 << 30

// holdsRepo says why a change to the first depth levels under path may reach the
// workspace or a git repo, or "". whole is set for a change that also reaches
// what is in a folder this user can't list, such as moving it.
func (p Policy) holdsRepo(path string, depth int, whole bool) string {
	const holds = "an orchestrator can't change a folder that holds a repo ("
	root := resolveLinks(path)
	levels := func(at string) int {
		rel, err := filepath.Rel(root, at)
		if err != nil || rel == "." {
			return 0
		}
		return strings.Count(rel, string(filepath.Separator)) + 1
	}
	if work := resolveLinks(p.WorkDir); p.WorkDir != "" && inside(root, work) && (levels(work) < depth || (levels(work) == depth && emptyFolder(work))) {
		return holds + work + ")" + useWorker
	}
	reason, seen := "", 0
	_ = filepath.WalkDir(root, func(at string, entry os.DirEntry, err error) error {
		seen++
		switch {
		case seen > maxEntries:
			reason = "too many files in " + path + " to check it for repos; change smaller parts of it"
			return filepath.SkipAll
		case err != nil:
			if whole && !os.IsNotExist(err) {
				reason = "can't list " + at + " to check it for repos"
				return filepath.SkipAll
			}
			return filepath.SkipDir
		case entry.Name() == ".git":
			reason = holds + filepath.Dir(at) + ")" + useWorker
			return filepath.SkipAll
		case entry.IsDir() && levels(at) >= depth:
			return filepath.SkipDir
		}
		return nil
	})
	return reason
}

func emptyFolder(path string) bool {
	entries, err := os.ReadDir(path)
	return err == nil && len(entries) == 0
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

func (s *scan) source(command string) (failed state, sure bool) {
	s.depth++
	defer func() { s.depth-- }()
	if s.depth > 8 {
		s.block("the command nests too many shells to read")
		return s.at.clone(), false
	}
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil {
		// zsh-only syntax may still run; the shell reports a real mistake better.
		s.unparsed(command)
		return s.at.clone(), false
	}
	return s.list(file.Stmts)
}

var unparsedWrite = regexp.MustCompile(`\bgit\b[^\n;|&]*\b(push|commit|checkout|reset|merge|rebase|apply|restore)\b`)

func (s *scan) unparsed(command string) {
	if unparsedWrite.MatchString(command) {
		s.block("the command could not be parsed and seems to change a repo; write it more simply")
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
			s.program(func(c *scan) { c.source(script.String()) })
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
				text = s.at.vars["HOME"] + text[1:]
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
		text, ok := s.at.vars[p.Param.Value]
		if p.Param.Value == "PWD" && len(s.at.dirs) == 1 {
			text, ok = s.at.dirs[0], s.at.dirs[0] != ""
		}
		b.WriteString(text)
		return ok
	case *syntax.CmdSubst:
		// A fresh temp file or folder.
		if len(p.Stmts) == 1 {
			if call, ok := p.Stmts[0].Cmd.(*syntax.CallExpr); ok && len(call.Args) > 0 && call.Args[0].Lit() == "mktemp" && b.Len() == 0 {
				b.WriteString(freshTemp())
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
	unread := !filepath.IsAbs(target.text) && (slices.Contains(s.at.dirs, "") || (!target.known && target.text == ""))
	for _, path := range s.paths(target.text) {
		if unread || (!target.known && !s.policy.scratch(path)) {
			unread = true
			break
		}
		reason := s.policy.Edit(path)
		if s.found != "" && reason == "" && inside(s.found, filepath.Clean(path)) {
			reason = s.policy.holdsRepo(filepath.Dir(s.found), s.foundDepth, false)
		}
		if reason != "" {
			s.block(reason)
			return
		}
	}
	if unread {
		s.block("can't tell which file this writes; name it with an absolute path outside any repo")
	}
}

func (s *scan) writeAll(targets []value) {
	for _, target := range targets {
		s.write(target)
	}
}

// tree checks a change to the first depth levels under each target.
func (s *scan) tree(targets []value, depth int, whole bool) {
	s.writeAll(targets)
	for _, target := range targets {
		for _, path := range s.paths(target.text) {
			paths := []string{path}
			if isGlob(path) {
				paths, _ = filepath.Glob(path)
			}
			for _, path := range paths {
				if s.reason != "" {
					return
				}
				if s.found != "" && !s.foundFiles && inside(s.found, filepath.Clean(path)) {
					path = filepath.Dir(s.found)
				}
				if reason := s.policy.holdsRepo(path, depth, whole); reason != "" {
					s.block(reason)
				}
			}
		}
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

func (s *scan) call(args []value) (failed state, sure bool) {
	if s.reason != "" || len(args) == 0 {
		return s.at.clone(), false
	}
	name, rest := filepath.Base(args[0].text), args[1:]
	switch {
	case slices.Contains(wrappers, name):
		inner := wrapped(rest)
		if name == "xargs" && len(inner) > 0 {
			inner = append(slices.Clone(inner), value{}) // read from its input
		}
		if name == "command" && looksUp(rest) {
			return s.at.clone(), false // only looks the command up
		}
		if name == "command" || name == "builtin" {
			return s.call(inner)
		}
		s.program(func(c *scan) { c.call(inner) })
		return s.at.clone(), false
	case slices.Contains(shells, name):
		s.shell(rest)
		return s.at.clone(), false
	}
	switch name {
	case "cd", "pushd":
		return s.cd(name, rest)
	case "popd":
		return s.chdir(value{}, false)
	case "exit":
		s.leave()
	case "return":
		if s.frame != nil {
			s.frame.returned = join(s.frame.returned, s.at)
			s.at.dead = true
		}
	case "break", "continue":
		s.leaveLoop(len(rest) > 0)
	case "unset":
		s.unset(rest)
	case "eval":
		words := make([]string, len(rest))
		for i, a := range rest {
			if !a.known {
				s.block("can't read the command eval runs; write it out")
				return s.at.clone(), false
			}
			words[i] = a.text
		}
		return s.source(strings.Join(words, " "))
	case "ao":
		s.ao(rest)
	case "git":
		s.git(rest)
	case "gh":
		s.gh(rest)
	case "npm", "pnpm", "yarn", "bun", "cargo", "gem", "poetry", "twine", "docker", "podman":
		if action := publishes(rest); action != "" {
			s.block(name + " " + action + " publishes, which an orchestrator can't do" + useWorker)
		}
	default:
		if writes, ok := fileWriters[name]; ok {
			writes(s, rest)
		}
	}
	return s.at.clone(), false
}

// looksUp reports command -v, which only says what a name runs.
func looksUp(args []value) bool {
	for _, a := range args {
		if !strings.HasPrefix(a.text, "-") || a.text == "--" {
			return false
		}
		if strings.ContainsAny(a.text, "vV") {
			return true
		}
	}
	return false
}

// publishes is the publishing action args name, or "". A word after a flag may be
// the flag's value or the action, so both that word and the next one count.
func publishes(args []value) string {
	for i, a := range args {
		if strings.HasPrefix(a.text, "-") {
			continue
		}
		if slices.Contains([]string{"publish", "push", "upload"}, a.text) {
			return a.text
		}
		if i == 0 || !strings.HasPrefix(args[i-1].text, "-") || strings.Contains(args[i-1].text, "=") {
			return ""
		}
	}
	return ""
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
			s.program(func(c *scan) { c.source(args[i+1].text) })
			return
		}
	}
}

func (s *scan) cd(name string, args []value) (failed state, sure bool) {
	ops := operands(args)
	target := value{}
	switch {
	case len(ops) > 0:
		target = ops[0]
	case name == "cd":
		target = value{s.at.vars["HOME"], s.at.vars["HOME"] != ""}
	}
	return s.chdir(target, short(args, "P"))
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
