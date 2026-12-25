package localshell

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// maxSteps bounds how much of one command is read.
const maxSteps = 5000

// state is what the shell may be in at one point of a command.
type state struct {
	dirs []string          // folders it may be in; "" is one that could not be read
	vars map[string]string // variables whose value is certain
	made map[string]string // folders the command itself created
	dead bool              // after exit
	// funcs are the bodies each function name may stand for; nil is the command
	// of that name.
	funcs map[string][]*syntax.Stmt
}

func (a state) clone() state {
	return state{dirs: slices.Clone(a.dirs), vars: maps.Clone(a.vars), made: maps.Clone(a.made), dead: a.dead, funcs: maps.Clone(a.funcs)}
}

// join is the state after either a or b.
func join(a, b state) state {
	if a.dead {
		return b.clone()
	}
	out := a.clone()
	if b.dead {
		return out
	}
	for _, dir := range b.dirs {
		if !slices.Contains(out.dirs, dir) {
			out.dirs = append(out.dirs, dir)
		}
	}
	if len(out.dirs) > 16 {
		out.dirs = []string{""}
	}
	differs := func(other map[string]string) func(string, string) bool {
		return func(name, text string) bool { v, ok := other[name]; return !ok || v != text }
	}
	maps.DeleteFunc(out.vars, differs(b.vars))
	maps.DeleteFunc(out.made, differs(b.made))
	for name := range b.funcs {
		out.funcs[name] = either(out.funcs[name], b.funcs[name])
	}
	for name := range out.funcs {
		out.funcs[name] = either(out.funcs[name], b.funcs[name])
	}
	return out
}

func either(a, b []*syntax.Stmt) []*syntax.Stmt {
	command := []*syntax.Stmt{nil}
	if len(a) == 0 {
		a = command
	}
	if len(b) == 0 {
		b = command
	}
	out := slices.Clone(a)
	for _, body := range b {
		if !slices.Contains(out, body) {
			out = append(out, body)
		}
	}
	return out
}

// same reports states that allow the same things.
func same(a, b state) bool {
	covers := func(a, b []string) bool {
		return !slices.ContainsFunc(b, func(dir string) bool { return !slices.Contains(a, dir) })
	}
	return a.dead == b.dead && covers(a.dirs, b.dirs) && covers(b.dirs, a.dirs) && maps.Equal(a.vars, b.vars) && maps.Equal(a.made, b.made) &&
		maps.EqualFunc(a.funcs, b.funcs, slices.Equal[[]*syntax.Stmt])
}

// maxRounds is how often a loop or a recursive function is read before the folder
// it is in counts as unknown.
const maxRounds = 20

// scan walks one command in order. at is the state after the part read so far,
// when that part succeeded; the walkers return the state for when it failed, and
// whether it is sure to succeed.
type scan struct {
	policy Policy
	at     state
	own    []*syntax.Stmt          // functions declared by this shell
	called map[*syntax.Stmt]bool   // shared with subshells
	frames map[*syntax.Stmt]*frame // functions being read, shared with subshells
	frame  *frame                  // the innermost of them
	loops  []*state                // what break and continue leave, for each loop being read
	steps  *int                    // shared with subshells
	reason string
	whole  string          // the command as given
	feeds  string          // the command whose output it reads
	wrote  map[string]bool // files the command writes, shared with subshells
	depth  int
	input  string // what the command reads, as far as known
	listed []item // the temp files the command reads the names of

	traps   []string // commands this shell runs on a signal or at its end
	visited state    // its folders and functions since the first trap
	exits   state    // where it may exit early

	found      string // what {} stands for in find -exec
	foundDepth int
	foundFiles bool
}

// frame is a function being read.
type frame struct {
	entry    state // where it was called
	exit     state // where it left off, as far as known
	returned state // where a return left it
	recurses bool
}

func newScan(policy Policy, dir string) *scan {
	s := &scan{
		policy: policy, called: map[*syntax.Stmt]bool{}, frames: map[*syntax.Stmt]*frame{}, steps: new(int), wrote: map[string]bool{},
		visited: state{dead: true}, exits: state{dead: true},
		at: state{dirs: []string{dir}, vars: map[string]string{"TMPDIR": os.TempDir()}, made: map[string]string{}, funcs: map[string][]*syntax.Stmt{}},
	}
	if home, err := os.UserHomeDir(); err == nil {
		s.at.vars["HOME"] = home
	}
	return s
}

// child runs read as a subshell: its cd, variables and functions end with it.
func (s *scan) child(read func(*scan)) {
	c := *s
	c.at, c.own, c.traps, c.visited, c.exits = s.at.clone(), nil, nil, state{dead: true}, state{dead: true}
	read(&c)
	c.finish()
	s.reason = c.reason
}

// program runs read as another program: it can't end this shell's functions or
// loops, and knows this shell's functions only when they were exported.
func (s *scan) program(read func(*scan)) {
	s.child(func(c *scan) {
		c.frame, c.loops = nil, nil
		for name, bodies := range c.at.funcs {
			c.at.funcs[name] = either(bodies, nil)
		}
		read(c)
	})
}

func (s *scan) subshell(stmts []*syntax.Stmt) {
	s.child(func(c *scan) { c.list(stmts) })
}

// finish reads what the shell may still run once its commands are read: its
// traps, then the functions nothing called.
func (s *scan) finish() {
	s.frame, s.loops = nil, nil
	s.settle(s.exits, false)
	s.at.dead = false
	if traps := s.traps; len(traps) > 0 {
		end := s.at
		s.traps, s.at.dirs, s.at.funcs = nil, s.visited.dirs, s.visited.funcs
		for _, command := range traps {
			s.child(func(c *scan) { c.source(command) })
		}
		s.at = end
	}
	for _, body := range s.own {
		current := false
		for _, bodies := range s.at.funcs {
			current = current || slices.Contains(bodies, body)
		}
		if current && !s.called[body] {
			s.child(func(c *scan) { c.function(body) })
		}
	}
}

// trap notes the command a trap runs. It may run in any folder from here on.
func (s *scan) trap(words []*syntax.Word) {
	for _, word := range words {
		command := s.render(word)
		if strings.HasPrefix(command, "-") && command != "-" {
			continue
		}
		if command != "" && command != "-" && len(words) > 1 {
			s.traps = append(s.traps, command)
			s.visit()
		}
		return
	}
}

// render is word's text with a variable in place of each part that can't be read.
func (s *scan) render(word *syntax.Word) string {
	var b strings.Builder
	add := func(part syntax.WordPart) {
		var text strings.Builder
		if s.part(&text, part) {
			b.WriteString(text.String())
		} else {
			b.WriteString("${unread_part}")
		}
	}
	for _, part := range word.Parts {
		if quoted, ok := part.(*syntax.DblQuoted); ok {
			for _, inner := range quoted.Parts {
				if lit, ok := inner.(*syntax.Lit); ok {
					b.WriteString(quotedEscapes.Replace(lit.Value))
					continue
				}
				add(inner)
			}
			continue
		}
		add(part)
	}
	return b.String()
}

func (s *scan) visit() {
	if len(s.traps) == 0 {
		return
	}
	s.visited = join(s.visited, s.at)
}

func (s *scan) leaveLoop(outer bool) {
	if len(s.loops) == 0 {
		return
	}
	for i, left := range s.loops {
		if outer || i == len(s.loops)-1 {
			*left = join(*left, s.at)
		}
	}
	s.at.dead = true
}

// leave ends the shell here.
func (s *scan) leave() {
	s.exits = join(s.exits, s.at)
	s.at.dead = true
}

func (s *scan) unset(args []value) {
	for _, a := range operands(args) {
		switch {
		case short(args, "f"):
			s.at.funcs[a.text] = nil
		case short(args, "v"):
			delete(s.at.vars, a.text)
		default:
			delete(s.at.vars, a.text)
			s.at.funcs[a.text] = either(s.at.funcs[a.text], nil)
		}
	}
	s.visit()
}

// settle goes on after a part whose result does not matter.
func (s *scan) settle(failed state, sure bool) {
	if !sure {
		s.at = join(s.at, failed)
	}
}

func (s *scan) list(stmts []*syntax.Stmt) (failed state, sure bool) {
	failed = s.at.clone()
	for i, stmt := range stmts {
		if i > 0 {
			s.settle(failed, sure)
		}
		failed, sure = s.stmt(stmt)
	}
	return failed, sure
}

func (s *scan) stmt(n *syntax.Stmt) (failed state, sure bool) {
	if n == nil || s.reason != "" || s.at.dead {
		return s.at.clone(), false
	}
	*s.steps++
	if *s.steps > maxSteps {
		s.block("the command is too long to read; split it up")
		return s.at.clone(), false
	}
	if n.Background {
		s.child(func(c *scan) { c.redirected(n) })
		return s.at.clone(), false
	}
	failed, sure = s.redirected(n)
	if n.Negated {
		s.at, failed = failed, s.at
		return failed, false
	}
	return failed, sure
}

// redirected reads a statement. The shell opens its files before it runs it.
func (s *scan) redirected(n *syntax.Stmt) (failed state, sure bool) {
	before, opens := s.at.clone(), true
	defer func(input string, listed []item) { s.input, s.listed = input, listed }(s.input, s.listed)
	for _, r := range n.Redirs {
		s.substitutions(r)
		s.redirect(r)
		s.reads(r)
		opens = opens && s.opens(r)
	}
	failed, sure = s.command(n.Cmd)
	if !opens { // then the command does not run
		return join(failed, before), false
	}
	return failed, sure
}

// opens reports a redirection that is sure to work.
func (s *scan) opens(r *syntax.Redirect) bool {
	target := s.word(r.Word)
	switch r.Op {
	case syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
		return true
	case syntax.DplIn, syntax.DplOut:
		return target.known && slices.Contains([]string{"-", "0", "1", "2"}, target.text)
	}
	return target.known && target.text == "/dev/null"
}

// substitutions reads the $(...) and <(...) inside node.
func (s *scan) substitutions(node syntax.Node) {
	syntax.Walk(node, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.CmdSubst:
			s.subshell(n.Stmts)
			return false
		case *syntax.ProcSubst:
			s.subshell(n.Stmts)
			return false
		}
		return s.reason == ""
	})
}

func (s *scan) command(cmd syntax.Command) (failed state, sure bool) {
	switch n := cmd.(type) {
	case nil:
	case *syntax.CallExpr:
		s.substitutions(n)
		if len(n.Args) == 0 {
			s.assign(n.Assigns)
			break
		}
		args := make([]value, len(n.Args))
		for i, word := range n.Args {
			args[i] = s.word(word)
		}
		if args[0].text == "trap" {
			s.trap(n.Args[1:])
			break
		}
		if bodies := s.at.funcs[args[0].text]; len(bodies) > 0 && args[0].known {
			return s.functions(bodies, args)
		}
		return s.call(args)
	case *syntax.Block:
		return s.list(n.Stmts)
	case *syntax.TimeClause:
		return s.stmt(n.Stmt)
	case *syntax.BinaryCmd:
		return s.binary(n)
	case *syntax.Subshell:
		s.subshell(n.Stmts)
	case *syntax.CoprocClause:
		s.child(func(c *scan) { c.stmt(n.Stmt) })
	case *syntax.FuncDecl:
		s.at.funcs[n.Name.Value] = []*syntax.Stmt{n.Body}
		s.own = append(s.own, n.Body)
		s.visit()
	case *syntax.IfClause:
		s.ifClause(n)
	case *syntax.WhileClause:
		s.loop(func() {
			failed, _ := s.list(n.Cond)
			after := s.at
			s.each(s.reading(n.Cond), s.listed, n.Do)
			s.at = join(join(s.at, failed), after)
		})
	case *syntax.ForClause:
		s.substitutions(n.Loop)
		s.loop(func() {
			name := ""
			var items []item
			if iter, ok := n.Loop.(*syntax.WordIter); ok {
				name, items = iter.Name.Value, s.items(iter.Items)
			}
			s.each(name, items, n.Do)
		})
	case *syntax.CaseClause:
		s.caseClause(n)
	case *syntax.DeclClause:
		s.substitutions(n)
		s.assign(n.Args)
	default:
		s.substitutions(n)
	}
	return s.at.clone(), false
}

// functions reads a call of each body its name may stand for.
func (s *scan) functions(bodies []*syntax.Stmt, args []value) (failed state, sure bool) {
	before := s.at
	after, failed, sure := state{dead: true}, state{dead: true}, true
	for _, body := range bodies {
		s.at = before.clone()
		var failedBody state
		var sureBody bool
		if body == nil {
			failedBody, sureBody = s.call(args)
		} else {
			failedBody, sureBody = s.function(body)
		}
		after, failed, sure = join(after, s.at), join(failed, failedBody), sure && sureBody
	}
	s.at = after
	return failed, sure
}

// function reads a call of body. A recursive one is read again until neither the
// states it is called in nor the ones it leaves change.
func (s *scan) function(body *syntax.Stmt) (failed state, sure bool) {
	s.called[body] = true
	if f := s.frames[body]; f != nil {
		f.recurses = true
		f.entry = join(f.entry, s.at)
		s.at = f.exit.clone()
		return s.at.clone(), false
	}
	if len(s.frames) > 50 {
		s.block("the command nests too many functions to read")
		return s.at.clone(), false
	}
	f := &frame{entry: s.at.clone(), exit: state{dead: true}}
	outer, loops := s.frame, s.loops
	s.frames[body], s.frame, s.loops = f, f, nil
	defer func() {
		delete(s.frames, body)
		s.frame, s.loops = outer, loops
	}()
	for round := 0; ; round++ {
		if round == maxRounds {
			f.entry.dirs = []string{""}
		}
		entry, exit := f.entry.clone(), f.exit.clone()
		f.returned = state{dead: true}
		s.at = entry.clone()
		failed, sure = s.stmt(body)
		if !f.returned.dead {
			s.at, failed, sure = join(s.at, f.returned), join(failed, f.returned), false
		}
		f.exit = join(f.exit, join(s.at, failed))
		if s.reason != "" || !f.recurses || (same(entry, f.entry) && same(exit, f.exit)) {
			break
		}
		if round > 2*maxRounds {
			s.block("can't tell what a recursive function in the command does; write it more simply")
			break
		}
	}
	if f.recurses && s.at.dead { // it never ends, so the shell stops it
		s.at = f.entry.clone()
	}
	return failed, sure
}

func (s *scan) binary(n *syntax.BinaryCmd) (failed state, sure bool) {
	switch n.Op {
	case syntax.AndStmt:
		failedX, sureX := s.stmt(n.X)
		failedY, sureY := s.stmt(n.Y)
		if !sureX {
			failedY = join(failedY, failedX)
		}
		return failedY, sureX && sureY
	case syntax.OrStmt:
		failedX, sureX := s.stmt(n.X)
		after := s.at
		s.at = failedX
		failedY, sureY := s.stmt(n.Y)
		if sureX {
			s.at = after
		} else {
			s.at = join(after, s.at)
		}
		return failedY, sureX || sureY
	}
	// A pipe: zsh runs its last command in the shell itself, bash does not.
	before := s.at.clone()
	s.child(func(c *scan) { c.stmt(n.X) })
	input, listed, feeds := s.input, s.listed, s.feeds
	s.input, s.listed, s.feeds = s.piped(n.X), s.lists(n.X), printed(n.X)
	s.settle(s.stmt(n.Y))
	s.input, s.listed, s.feeds = input, listed, feeds
	s.at = join(before, s.at)
	return s.at.clone(), false
}

func printed(stmt *syntax.Stmt) string {
	var b strings.Builder
	if err := syntax.NewPrinter().Print(&b, stmt); err != nil {
		return ""
	}
	return b.String()
}

func (s *scan) ifClause(n *syntax.IfClause) {
	failed, sure := s.list(n.Cond)
	s.settle(s.list(n.Then))
	after := s.at
	s.at = failed
	if n.Else != nil {
		if len(n.Else.Cond) == 0 {
			s.settle(s.list(n.Else.Then))
		} else {
			s.ifClause(n.Else)
		}
	}
	if sure {
		s.at = after
	} else {
		s.at = join(after, s.at)
	}
}

// loop reads body until another round changes nothing. It may also not run at all.
func (s *scan) loop(body func()) {
	for round := 0; s.reason == ""; round++ {
		if round == maxRounds {
			s.at.dirs = []string{""}
		}
		if round > 2*maxRounds {
			s.block("can't tell what a loop in the command does; write it more simply")
			return
		}
		before := s.at.clone()
		left := state{dead: true}
		s.loops = append(slices.Clone(s.loops), &left)
		body()
		s.loops = s.loops[:len(s.loops)-1]
		s.at = join(before, join(s.at, left))
		if same(before, s.at) {
			return
		}
	}
}

func (s *scan) caseClause(n *syntax.CaseClause) {
	s.substitutions(n.Word)
	before := s.at.clone()
	after := before
	for _, item := range n.Items {
		for _, pattern := range item.Patterns {
			s.substitutions(pattern)
		}
		s.settle(s.list(item.Stmts))
		after = join(after, s.at)
		if item.Op == syntax.Break {
			s.at = before.clone()
		} else {
			s.at = join(before, s.at)
		}
	}
	s.at = after
}

func (s *scan) assign(assigns []*syntax.Assign) {
	for _, a := range assigns {
		if a.Name == nil {
			continue
		}
		v := s.word(a.Value)
		delete(s.at.vars, a.Name.Value)
		if a.Value != nil && !a.Append && a.Index == nil && v.known {
			s.at.vars[a.Name.Value] = v.text
		}
	}
}

// chdir moves to the folder target names. An existing folder is sure to work;
// otherwise the shell may stay where it is.
func (s *scan) chdir(target value, physically bool) (failed state, sure bool) {
	failed, sure = s.at.clone(), true
	var dirs []string
	for _, from := range s.at.dirs {
		to := ""
		switch {
		case !target.known || target.text == "-":
		case filepath.IsAbs(target.text):
			to = target.text
		case from != "":
			to = from + string(filepath.Separator) + target.text
		}
		if to != "" {
			if physically {
				to = resolveLinks(to)
			}
			to = filepath.Clean(to)
		}
		sure = sure && s.exists(to)
		if !slices.Contains(dirs, to) {
			dirs = append(dirs, to)
		}
	}
	s.at.dirs = dirs
	s.visit()
	return failed, sure
}

func (s *scan) exists(dir string) bool {
	if dir == "" {
		return false
	}
	if info, err := os.Stat(dir); err == nil {
		return info.IsDir()
	}
	if inside(freshTemp(), dir) {
		return true
	}
	for made := range s.at.made {
		if inside(dir, made) {
			return true
		}
	}
	return false
}

// creates notes folders the command makes, for a later cd.
func (s *scan) creates(targets []value) {
	for _, target := range targets {
		if !target.known {
			continue
		}
		for _, path := range s.paths(target.text) {
			s.at.made[filepath.Clean(path)] = ""
		}
	}
}

// paths are the files text may name, one for each folder the shell may be in,
// with any .. left in place: it applies after the links before it.
func (s *scan) paths(text string) []string {
	if filepath.IsAbs(text) {
		return []string{text}
	}
	var out []string
	for _, dir := range s.at.dirs {
		if dir != "" {
			out = append(out, dir+string(filepath.Separator)+text)
		}
	}
	return out
}

// freshTemp stands for the result of $(mktemp).
func freshTemp() string { return filepath.Join(os.TempDir(), "mktemp") }

func isGlob(text string) bool { return strings.ContainsAny(text, "*?[") }
