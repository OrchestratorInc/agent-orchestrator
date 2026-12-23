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
}

func (a state) clone() state {
	return state{dirs: slices.Clone(a.dirs), vars: maps.Clone(a.vars), made: maps.Clone(a.made), dead: a.dead}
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
	return out
}

// scan walks one command in order. at is the state after the part read so far,
// when that part succeeded; the walkers return the state for when it failed, and
// whether it is sure to succeed.
type scan struct {
	policy Policy
	at     state
	funcs  map[string]*syntax.Stmt
	own    []string        // functions declared by this shell
	called map[string]bool // shared with subshells
	steps  *int            // shared with subshells
	reason string
	depth  int
}

func newScan(policy Policy, dir string) *scan {
	s := &scan{
		policy: policy, funcs: map[string]*syntax.Stmt{}, called: map[string]bool{}, steps: new(int),
		at: state{dirs: []string{dir}, vars: map[string]string{"TMPDIR": os.TempDir()}, made: map[string]string{}},
	}
	if home, err := os.UserHomeDir(); err == nil {
		s.at.vars["HOME"] = home
	}
	return s
}

// child runs read as a subshell: its cd, variables and functions end with it.
func (s *scan) child(read func(*scan)) {
	c := *s
	c.at, c.funcs, c.own = s.at.clone(), maps.Clone(s.funcs), nil
	read(&c)
	c.uncalled()
	s.reason = c.reason
}

func (s *scan) subshell(stmts []*syntax.Stmt) {
	s.child(func(c *scan) { c.list(stmts) })
}

// uncalled reads the functions nothing called: a trap or an option may run them.
func (s *scan) uncalled() {
	for _, name := range s.own {
		if !s.called[name] {
			s.called[name] = true
			s.at.dead = false
			s.child(func(c *scan) { c.stmt(s.funcs[name]) })
		}
	}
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
	for _, r := range n.Redirs {
		s.substitutions(r)
		s.redirect(r)
	}
	s.shellInput(n)
	return s.command(n.Cmd)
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
		if body, ok := s.funcs[args[0].text]; ok && args[0].known {
			return s.function(args[0].text, body)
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
		s.funcs[n.Name.Value] = n.Body
		s.own = append(s.own, n.Name.Value)
		s.called[n.Name.Value] = false
	case *syntax.IfClause:
		s.ifClause(n)
	case *syntax.WhileClause:
		s.loop(func() {
			failed, _ := s.list(n.Cond)
			after := s.at
			s.settle(s.list(n.Do))
			s.at = join(join(s.at, failed), after)
		})
	case *syntax.ForClause:
		s.substitutions(n.Loop)
		s.loop(func() {
			if iter, ok := n.Loop.(*syntax.WordIter); ok {
				delete(s.at.vars, iter.Name.Value)
			}
			s.settle(s.list(n.Do))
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

func (s *scan) function(name string, body *syntax.Stmt) (failed state, sure bool) {
	s.called[name] = true
	if s.depth > 8 {
		return s.at.clone(), false
	}
	s.depth++
	defer func() { s.depth-- }()
	return s.stmt(body)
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
	s.settle(s.stmt(n.Y))
	s.at = join(before, s.at)
	return s.at.clone(), false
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

// loop reads body twice, so what one round leaves behind reaches the next. The
// body may also not run at all.
func (s *scan) loop(body func()) {
	for range 2 {
		before := s.at.clone()
		body()
		s.at = join(before, s.at)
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
