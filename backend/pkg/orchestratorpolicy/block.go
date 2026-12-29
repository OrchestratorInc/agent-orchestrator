// Package orchestratorpolicy decides what an Orchestrator V2 orchestrator may
// do: everything but changing a repo and publishing. The desktop daemon and AO
// Cloud both decide with it, so a rule changed here changes for both; what
// differs between them is in the Policy each one builds.
package orchestratorpolicy

import (
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorshell"
)

// Policy blocks what a V2 orchestrator leaves to its workers: changing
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
	// AO holds the host's ao commands an orchestrator may run; the zero Shell
	// allows none.
	AO orchestratorshell.Shell
	// Merge is the reason gh pr merge is refused with, since hosts merge differently.
	Merge string
	// Approve is the reason approving a pull request, or dismissing a review, is
	// refused with. Empty allows both.
	Approve string
	// Protected are more folders whose files it may not change, such as the
	// host's own tools and the agent's settings.
	Protected []string
	// Refused are texts a command may not contain, such as the name of a
	// credential only the host's own programs use.
	Refused []Refusal
}

// Refusal refuses a command that contains Text. The arguments of ao, gh and glab
// are not read, since they are mostly prose for people and workers. With Programs,
// only the arguments of those programs are read.
type Refusal struct {
	Text     string
	Programs []string
	Reason   string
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
	if p.hosts(path) {
		return "an orchestrator can't change Orchestrator's own files or the agent's settings (" + path + ")"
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

// hosts reports a path in one of the Protected folders.
func (p Policy) hosts(path string) bool {
	resolved := resolveLinks(path)
	if p.Artifacts != "" && inside(resolveLinks(p.Artifacts), resolved) {
		return false
	}
	return slices.ContainsFunc(p.Protected, func(dir string) bool {
		return dir != "" && (inside(dir, filepath.Clean(path)) || inside(resolveLinks(dir), resolved))
	})
}

// holdsHost reports a folder that one of the Protected folders is in.
func (p Policy) holdsHost(path string) bool {
	return slices.ContainsFunc(p.Protected, func(dir string) bool {
		return dir != "" && (inside(resolveLinks(path), resolveLinks(dir)) || inside(filepath.Clean(path), filepath.Clean(dir)))
	})
}

// globMatches reports whether part of a glob may match name. What brackets and
// braces match is not worked out: they may match anything.
func globMatches(part, name string) bool {
	matched, err := filepath.Match(part, name)
	return matched || err != nil || strings.ContainsAny(part, "[{")
}

// globCovers reports whether the first of parts may name dir.
func globCovers(parts []string, dir string) bool {
	for i, name := range strings.Split(dir, string(filepath.Separator)) {
		if i == len(parts) {
			return false
		}
		if strings.Contains(parts[i], "{") { // may hold a separator
			return true
		}
		if !globMatches(parts[i], name) {
			return false
		}
	}
	return true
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
	for _, dir := range p.Protected {
		if at := resolveLinks(dir); dir != "" && inside(root, at) && levels(at) <= depth {
			return "an orchestrator can't change a folder that holds Orchestrator's own files (" + at + ")"
		}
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
		s.block("this isn't plain bash syntax, so it can't be checked; write it in bash syntax, without zsh-only forms")
		return s.at.clone(), false
	}
	return s.list(file.Stmts)
}

// reads notes what r gives a command to read, in case that is a shell.
func (s *scan) reads(r *syntax.Redirect) {
	switch r.Op {
	case syntax.Hdoc, syntax.DashHdoc:
		if s.input = ""; r.Hdoc != nil {
			s.input = s.render(r.Hdoc)
		}
	case syntax.WordHdoc:
		if text := s.word(r.Word); text.known {
			s.input = text.text
		} else {
			s.input = s.render(r.Word)
		}
	case syntax.RdrIn:
		s.input = ""
	}
}

// piped is the text stmt writes into a pipe, or "" when that can't be read.
func (s *scan) piped(stmt *syntax.Stmt) string {
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 {
		return ""
	}
	switch call.Args[0].Lit() {
	case "echo", "printf":
		words := make([]string, 0, len(call.Args))
		for _, word := range call.Args[1:] {
			if text := s.render(word); !strings.HasPrefix(text, "-") {
				words = append(words, strings.ReplaceAll(text, `\n`, "\n"))
			}
		}
		return strings.Join(words, " ")
	case "cat":
		c := *s
		if c.input = ""; len(call.Args) == 1 {
			for _, r := range stmt.Redirs {
				c.reads(r)
			}
		}
		return c.input
	}
	return ""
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
		if len(p.Stmts) == 1 && b.Len() == 0 {
			if call, ok := p.Stmts[0].Cmd.(*syntax.CallExpr); ok && len(call.Args) > 0 {
				text := lookedUp(call.Args)
				if call.Args[0].Lit() == "mktemp" {
					text = freshTemp()
				}
				b.WriteString(text)
				return text != ""
			}
		}
	}
	return false
}

// lookedUp is the path that which, or command -v, prints for a program.
func lookedUp(words []*syntax.Word) string {
	finds := words[0].Lit() == "which"
	name := ""
	for _, word := range words[1:] {
		text := word.Lit()
		switch {
		case text == "-v" || text == "-p" || text == "-P":
			finds = finds || slices.Contains([]string{"command", "type", "whence"}, words[0].Lit())
		case text == "" || text[0] == '-' || name != "":
			return ""
		default:
			name = text
		}
	}
	if !finds || name == "" || strings.Contains(name, "/") {
		return ""
	}
	dir := "/usr/local/bin"
	if path, err := exec.LookPath(name); err == nil {
		dir = filepath.Dir(path)
	}
	return filepath.Join(dir, name)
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
		if reason == "" && s.mayHost(path) {
			reason = "an orchestrator can't change Orchestrator's own files or the agent's settings, which " + path + " may match; write the path out"
		}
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

// mayHost reports a glob that may name something in one of the Protected
// folders, or that matches too much to tell. It reads a quoted glob as one too.
func (s *scan) mayHost(glob string) bool {
	if len(s.policy.Protected) == 0 || !strings.ContainsAny(glob, "*?[{") {
		return false
	}
	matches, ok := s.expand(glob)
	if !ok {
		return true
	}
	artifacts := s.policy.Artifacts
	exempt := func(path string) bool { return artifacts != "" && inside(resolveLinks(artifacts), path) }
	matches = slices.DeleteFunc(matches, exempt)
	parts := strings.Split(filepath.Clean(glob), string(filepath.Separator))
	named := artifacts == "" || !inside(artifacts, filepath.Clean(glob))
	return slices.ContainsFunc(s.policy.Protected, func(dir string) bool {
		if dir == "" {
			return false
		}
		resolved := resolveLinks(dir)
		return slices.ContainsFunc(matches, func(path string) bool { return inside(resolved, path) }) ||
			(named && (globCovers(parts, filepath.Clean(dir)) || globCovers(parts, resolved)))
	})
}

// expand is the paths glob matches, with their links resolved, so folders that
// link to each other are read once for each part of it. ok is false once the
// command's globs have read maxEntries.
func (s *scan) expand(glob string) (paths []string, ok bool) {
	root := filepath.VolumeName(glob) + string(filepath.Separator)
	paths = []string{root}
	for _, part := range strings.Split(filepath.FromSlash(glob[len(filepath.VolumeName(glob)):]), string(filepath.Separator)) {
		next := map[string]bool{}
		for _, at := range paths {
			if !strings.ContainsAny(part, "*?[{") {
				next[resolveLinks(at+string(filepath.Separator)+part)] = true
				continue
			}
			if *s.listed > maxEntries {
				return nil, false
			}
			if info, err := os.Stat(at); err != nil || !info.IsDir() {
				continue // opening a pipe would wait for its writer
			}
			folder, err := os.Open(at)
			if err != nil {
				continue
			}
			entries, _ := folder.ReadDir(maxEntries - *s.listed + 1)
			_ = folder.Close()
			if *s.listed += len(entries); *s.listed > maxEntries {
				return nil, false
			}
			for _, entry := range entries {
				if !globMatches(part, entry.Name()) {
					continue
				}
				path := filepath.Join(at, entry.Name())
				if entry.Type()&os.ModeSymlink != 0 {
					path = resolveLinks(path)
				}
				next[path] = true
			}
		}
		paths = slices.Collect(maps.Keys(next))
	}
	return paths, true
}

// merge checks a change that may write anywhere under target, such as unpacking
// an archive there.
func (s *scan) merge(target value) {
	s.write(target)
	if len(s.policy.Protected) == 0 || s.reason != "" {
		return
	}
	for _, path := range s.paths(target.text) {
		matches, ok := s.expand(path)
		if !ok {
			s.block("can't tell which folder " + path + " is; write the path out")
			return
		}
		for _, at := range append(matches, path) {
			if s.policy.holdsHost(at) {
				s.block("an orchestrator can't copy or unpack into a folder that holds Orchestrator's own files (" + at + "); use a folder of its own")
				return
			}
		}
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

// shells read a script from -c, a file or their input. zsh, ksh and fish take an
// option's value attached to its letter; sh, bash and dash only as the next word.
var shells = map[string]grammar{
	"sh": bashOptions, "bash": bashOptions, "dash": bashOptions,
	"zsh": {short: "o"}, "ksh": {short: "o"},
	"fish": {short: "cCdDfop", long: []string{"--command", "--init-command", "--debug", "--debug-output", "--features", "--profile", "--profile-startup"}},
}

var bashOptions = grammar{short: "oO", long: []string{"--rcfile", "--init-file"}, detached: true}

// wrappers run the command that follows their own options.
var wrappers = map[string]grammar{
	"arch":       {long: []string{"-arch", "-d", "-e"}},
	"builtin":    {},
	"caffeinate": {short: "tw"},
	"command":    {},
	"doas":       {short: "Cu", assigns: true},
	"env":        {short: "CPSau", long: []string{"--argv0", "--chdir", "--split-string", "--unset"}, assigns: true},
	"exec":       {short: "a"},
	"gtimeout":   timeoutOptions,
	"ionice":     {short: "Pcnpu", long: []string{"--class", "--classdata", "--pgid", "--pid", "--uid"}},
	"nice":       {short: "n", long: []string{"--adjustment"}},
	"nocorrect":  {},
	"noglob":     {},
	"nohup":      {},
	"repeat":     {count: true},
	"setsid":     {},
	"stdbuf":     {short: "eio", long: []string{"--error", "--input", "--output"}},
	"sudo": {short: "CDRTUaghprtu", long: []string{
		"--auth-type", "--chdir", "--chroot", "--close-from", "--command-timeout", "--group", "--host", "--login-class", "--other-user",
		"--prompt", "--role", "--type", "--user",
	}, assigns: true},
	"time":    {short: "fo", long: []string{"--format", "--output"}},
	"timeout": timeoutOptions,
	"xargs":   {short: "EIJLPRSadns", long: []string{"--arg-file", "--delimiter", "--max-args", "--max-chars", "--max-procs", "--process-slot-var"}},
}

var timeoutOptions = grammar{short: "ks", long: []string{"--kill-after", "--signal"}, count: true}

var (
	assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	number     = regexp.MustCompile(`^[0-9.]+[smhd]?$`)
)

// grammar is how a program reads the options before its first operand.
type grammar struct {
	short    string   // letters that take a value
	long     []string // whole words that take a value
	detached bool     // a letter's value is always the next word
	assigns  bool     // NAME=value may come before the command
	count    bool     // a number or duration comes before the command
}

type option struct {
	name  string
	value value
}

func (g grammar) read(args []value) (given []option, rest []value) {
	take := func(name string) {
		next := value{}
		if len(args) > 1 {
			next, args = args[1], args[1:]
		}
		given = append(given, option{name, next})
	}
	for ; len(args) > 0; args = args[1:] {
		arg := args[0]
		name, attached, hasValue := strings.Cut(arg.text, "=")
		switch {
		case arg.text == "--":
			return given, args[1:]
		case len(arg.text) < 2 || (arg.text[0] != '-' && arg.text[0] != '+'):
			return given, args
		case slices.Contains(g.long, name) && hasValue:
			given = append(given, option{name, value{attached, arg.known}})
		case slices.Contains(g.long, name):
			take(name)
		case strings.HasPrefix(name, "--"):
			given = append(given, option{name: name})
		default:
			for i := 1; i < len(arg.text); i++ {
				letter := "-" + arg.text[i:i+1]
				switch {
				case !strings.Contains(g.short, letter[1:]):
					given = append(given, option{name: letter})
				case g.detached || i+1 == len(arg.text):
					take(letter)
				default:
					given = append(given, option{letter, value{arg.text[i+1:], arg.known}})
					i = len(arg.text)
				}
			}
		}
	}
	return given, nil
}

// wrapped splits a wrapper's arguments into its options and the command it runs.
func (g grammar) wrapped(args []value) (given []option, command []value) {
	counted := !g.count
	for {
		more, rest := g.read(args)
		given = append(given, more...)
		if len(rest) == 0 {
			return given, nil
		}
		first := rest[0]
		switch {
		case first.text == "" && !first.known: // options, or the count
		case g.assigns && assignment.MatchString(first.text):
		case !counted && (!first.known || number.MatchString(first.text)):
			return given, rest[1:]
		default:
			return given, rest
		}
		args = rest[1:]
	}
}

// split reads env -S, which splits text into more arguments for env.
func (s *scan) split(text value, rest []value) {
	if !text.known {
		s.block("can't read the command env runs; write it out")
		return
	}
	line := "env " + text.text
	for _, a := range rest {
		if quoted, err := syntax.Quote(a.text, syntax.LangBash); err == nil && a.known {
			line += " " + quoted
		} else {
			line += " ${unread_part}"
		}
	}
	s.source(line)
}

// wrapper reads the command a wrapper runs, in the folder the wrapper picks.
func (s *scan) wrapper(name string, args []value) {
	given, inner := wrappers[name].wrapped(args)
	for _, o := range given {
		switch {
		case (name == "env" && (o.name == "-C" || o.name == "--chdir")) || (name == "sudo" && (o.name == "-D" || o.name == "--chdir")):
			s.chdir(o.value, true)
		case name == "time" && (o.name == "-o" || o.name == "--output"):
			s.write(o.value)
		}
	}
	split := slices.IndexFunc(given, func(o option) bool { return name == "env" && (o.name == "-S" || o.name == "--split-string") })
	if split >= 0 {
		s.split(given[split].value, inner)
		return
	}
	if name == "xargs" {
		s.input = ""
		if len(inner) > 0 {
			inner = append(slices.Clone(inner), value{}) // read from its input
		}
	}
	s.call(inner)
}

func (s *scan) call(args []value) (failed state, sure bool) {
	if s.reason != "" || len(args) == 0 {
		return s.at.clone(), false
	}
	name, rest := filepath.Base(strings.TrimPrefix(args[0].text, "=")), args[1:] // zsh: =git is git's path
	if options, ok := wrappers[name]; ok {
		if name == "command" && looksUp(rest) {
			return s.at.clone(), false // only looks the command up
		}
		if name == "command" || name == "builtin" {
			_, inner := options.wrapped(rest)
			return s.call(inner)
		}
		s.program(func(c *scan) { c.wrapper(name, rest) })
		return s.at.clone(), false
	}
	if _, ok := shells[name]; ok {
		s.shell(name, rest)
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
	case "gh", "glab":
		s.forge(name, rest)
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

func (s *scan) shell(name string, args []value) {
	given, rest := shells[name].read(args)
	if len(rest) > 0 && rest[0].text == "-" {
		rest = rest[1:]
	}
	var scripts []value
	command, input := false, len(rest) == 0 || rest[0].text == "/dev/stdin"
	for _, o := range given {
		switch {
		case name == "fish" && slices.Contains([]string{"-c", "--command", "-C", "--init-command"}, o.name):
			scripts = append(scripts, o.value)
			command = command || o.name == "-c" || o.name == "--command"
		case o.name == "-c":
			command = true
			scripts = append(scripts, rest[:min(1, len(rest))]...)
		case o.name == "-s":
			input = true
		}
	}
	if !command && input {
		scripts = append(scripts, value{s.input, true})
	}
	for _, script := range scripts {
		if !script.known {
			s.block("can't read the command the shell runs; write it out")
			return
		}
		s.program(func(c *scan) {
			c.input = ""
			c.source(script.text)
		})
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
// access (Policy.AO), and --run, which types into the user's terminal.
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
	if !s.policy.AO.AOCommandAllowed(path...) {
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
