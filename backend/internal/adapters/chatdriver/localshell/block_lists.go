package localshell

import (
	"os"
	"path/filepath"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// item is one value a loop or xargs goes over. found is set when it stands for
// anything find finds in a folder (see scan.found).
type item struct {
	text       string
	found      string
	foundDepth int
	foundFiles bool
	splits     bool // a name in it has characters that xargs or $(...) splits at
	lines      bool // a name in it has a line break
}

const maxItems = 200

// each reads a loop's body with its variable unread. If that is blocked and every
// item is known, it reads the body once for each item instead.
func (s *scan) each(name string, items []item, body []*syntax.Stmt) {
	delete(s.at.vars, name)
	start := s.at.clone()
	s.settle(s.list(body))
	if s.reason == "" || name == "" || len(items) == 0 {
		return
	}
	s.reason = ""
	after := state{dead: true}
	found, depth, files := s.found, s.foundDepth, s.foundFiles
	for _, it := range items {
		s.at = start.clone()
		s.at.vars[name] = it.text
		if it.found != "" {
			s.found, s.foundDepth, s.foundFiles = it.found, it.foundDepth, it.foundFiles
		}
		s.settle(s.list(body))
		s.found, s.foundDepth, s.foundFiles = found, depth, files
		after = join(after, s.at)
	}
	s.at = after
}

// items are the values words stand for, or nil when one can't be read.
func (s *scan) items(words []*syntax.Word) []item {
	var out []item
	for _, word := range words {
		if listed := s.substituted(word); listed != nil {
			if slices.ContainsFunc(listed, func(it item) bool { return it.splits }) {
				return nil
			}
			out = append(out, listed...)
			continue
		}
		v := s.word(word)
		if !v.known || strings.Contains(v.text, "{") {
			return nil
		}
		texts := []string{v.text}
		if slices.ContainsFunc(word.Parts, func(part syntax.WordPart) bool { _, ok := part.(*syntax.ParamExp); return ok }) {
			if _, ok := s.at.vars["IFS"]; ok {
				return nil
			}
			texts = strings.Fields(v.text) // bash splits an unquoted variable
		}
		for _, text := range texts {
			out = append(out, item{text: text})
		}
	}
	if len(out) > maxItems {
		return nil
	}
	return out
}

// substituted is what the command in $(...) or <(...) lists.
func (s *scan) substituted(word *syntax.Word) []item {
	if word == nil || len(word.Parts) != 1 {
		return nil
	}
	var stmts []*syntax.Stmt
	switch part := word.Parts[0].(type) {
	case *syntax.CmdSubst:
		stmts = part.Stmts
	case *syntax.ProcSubst:
		stmts = part.Stmts
	}
	if len(stmts) != 1 {
		return nil
	}
	return s.lists(stmts[0])
}

// reading is the variable of a loop on read, or "" when what it reads may not be
// whole names from s.listed.
func (s *scan) reading(cond []*syntax.Stmt) string {
	if len(cond) != 1 || len(cond[0].Redirs) > 0 {
		return ""
	}
	call, ok := cond[0].Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 || call.Args[0].Lit() != "read" {
		return ""
	}
	for _, a := range call.Assigns {
		if v := s.word(a.Value); a.Name.Value != "IFS" || (a.Value != nil && (!v.known || v.text != "")) {
			return ""
		}
	}
	given, names := grammar{short: "Ndnptu"}.read(s.words(call.Args[1:]))
	for _, o := range given {
		if o.name != "-r" && (o.name != "-d" || !o.value.known || (o.value.text != "" && o.value.text != `\0`)) {
			return ""
		}
	}
	byLine := !slices.ContainsFunc(given, func(o option) bool { return o.name == "-d" })
	if len(names) != 1 || !names[0].known || (byLine && hasLines(s.listed)) {
		return ""
	}
	return names[0].text
}

func (s *scan) words(words []*syntax.Word) []value {
	out := make([]value, len(words))
	for i, word := range words {
		out[i] = s.word(word)
	}
	return out
}

// lists are the paths stmt prints, when it prints only absolute paths in a temp
// folder or the artifacts. It is nil otherwise.
func (s *scan) lists(stmt *syntax.Stmt) []item {
	for _, r := range stmt.Redirs {
		if target := s.word(r.Word); !target.known || target.text != "/dev/null" || r.N == nil || r.N.Value != "2" {
			return nil
		}
	}
	if pipe, ok := stmt.Cmd.(*syntax.BinaryCmd); ok && pipe.Op == syntax.Pipe {
		if listed := s.lists(pipe.X); s.filters(pipe.Y) && !hasLines(listed) {
			return listed
		}
		return nil
	}
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 || len(s.at.funcs[call.Args[0].Lit()]) > 0 {
		return nil
	}
	args := s.words(call.Args[1:])
	var paths []string
	switch call.Args[0].Lit() {
	case "find":
		return s.finds(args)
	case "echo", "printf":
		prints := call.Args[0].Lit() == "printf"
		if prints && (len(args) == 0 || (args[0].text != `%s\n` && args[0].text != `%s\0`)) {
			return nil
		}
		if prints || (len(args) > 0 && args[0].text == "-n") {
			args = args[1:]
		}
		for _, a := range args {
			if !a.known || strings.Contains(a.text, `\`) {
				return nil
			}
			paths = append(paths, strings.Fields(a.text)...)
		}
	case "ls":
		if short(args, "l") || short(args, "s") || short(args, "i") || short(args, "F") || short(args, "p") || short(args, "R") || short(args, "m") {
			return nil
		}
		for _, a := range operands(args) {
			if !a.known || (!short(args, "d") && listsFolder(a.text)) {
				return nil
			}
			paths = append(paths, a.text)
		}
	}
	if len(paths) > maxItems {
		return nil
	}
	var out []item
	for _, path := range paths {
		if !s.temporary(path) {
			return nil
		}
		names := []string{path}
		if isGlob(path) {
			matches, _ := filepath.Glob(path)
			names = append(names, matches...)
		}
		out = append(out, item{text: path, splits: slices.ContainsFunc(names, splitsUp), lines: slices.ContainsFunc(names, hasLine)})
	}
	return out
}

// splitsUp reports a path that xargs reads as something else.
func splitsUp(path string) bool { return strings.ContainsAny(path, " \t\n\\'\"") }

func hasLine(path string) bool { return strings.Contains(path, "\n") }

func hasLines(items []item) bool {
	return slices.ContainsFunc(items, func(it item) bool { return it.lines })
}

// oddNames reports a folder with names that split up, and with names that have a
// line break. A folder too large to tell counts as both.
func oddNames(root string) (splits, lines bool) {
	seen := 0
	_ = filepath.WalkDir(resolveLinks(root), func(path string, _ os.DirEntry, err error) error {
		seen++
		splits = splits || seen > maxEntries || splitsUp(path)
		if lines = seen > maxEntries || hasLine(path); lines {
			return filepath.SkipAll
		}
		if err != nil {
			return filepath.SkipDir
		}
		return nil
	})
	return splits, lines
}

func (s *scan) temporary(path string) bool {
	return filepath.IsAbs(path) && !strings.Contains(path, "{") && s.policy.scratch(path)
}

// listsFolder reports a path for which ls prints bare names.
func listsFolder(path string) bool {
	paths := []string{path}
	if isGlob(path) {
		paths, _ = filepath.Glob(path)
	}
	return slices.ContainsFunc(paths, func(path string) bool {
		info, err := os.Stat(path)
		return err == nil && info.IsDir()
	})
}

func (s *scan) finds(args []value) []item {
	if long(args, "-printf", "-exec", "-execdir", "-ok", "-okdir", "-ls") {
		return nil
	}
	reach, filesOnly := findReach(args, args)
	var out []item
	for _, root := range findRoots(args) {
		if !root.known || !s.temporary(root.text) {
			return nil
		}
		found := filepath.Join(root.text, "found")
		splits, lines := oddNames(root.text)
		out = append(out, item{found, found, reach, filesOnly, splits, lines})
	}
	return out
}

// filters reports a command that prints some of the lines it reads, unchanged.
func (s *scan) filters(stmt *syntax.Stmt) bool {
	call, ok := stmt.Cmd.(*syntax.CallExpr)
	if !ok || len(stmt.Redirs) > 0 || len(call.Args) == 0 || len(s.at.funcs[call.Args[0].Lit()]) > 0 {
		return false
	}
	args := s.words(call.Args[1:])
	if slices.ContainsFunc(args, func(a value) bool {
		name, _, _ := strings.Cut(a.text, "=")
		return strings.HasPrefix(name, "--") && !slices.Contains([]string{"--lines", "--numeric-sort", "--reverse", "--unique"}, name)
	}) {
		return false
	}
	switch call.Args[0].Lit() {
	case "grep", "egrep":
		for _, letter := range []string{"o", "c", "n", "b", "H", "l", "L", "r", "R", "f"} {
			if short(args, letter) {
				return false
			}
		}
		patterns := operands(args, "-e", "-m")
		return len(patterns) == map[bool]int{true: 0, false: 1}[long(args, "-e")]
	case "head", "tail":
		return !short(args, "c") && !short(args, "v") && len(operands(args, "-n", "--lines")) == 0
	case "sort":
		return !short(args, "o") && len(operands(args, "-k", "-t")) == 0
	case "uniq":
		return !short(args, "c") && len(operands(args)) == 0
	case "tr":
		return len(args) == 2 && args[0].text == `\n` && args[1].text == `\0`
	}
	return false
}

// xargs reads the command xargs runs with its input unread, then, if that is
// blocked, with each path it is known to read.
func (s *scan) xargs(given []option, command []value) {
	listed := s.listed
	s.input, s.listed = "", nil
	if len(command) == 0 {
		return
	}
	s.child(func(c *scan) { c.call(append(slices.Clone(command), value{})) })
	if s.reason == "" || len(listed) == 0 {
		return
	}
	token, whole := "", false
	for _, o := range given {
		switch o.name {
		case "-a", "--arg-file":
			return
		case "-d", "--delimiter":
			if !o.value.known || !slices.Contains([]string{`\n`, `\0`, "\n"}, o.value.text) {
				return
			}
			whole = !hasLines(listed)
		case "-0", "--null":
			whole = true
		case "-I", "-J":
			token = o.value.text
		}
	}
	if !whole && slices.ContainsFunc(listed, func(it item) bool { return it.splits }) {
		s.reason = "some of these file names have spaces or quotes, which xargs splits; use find with -print0 and xargs -0"
		return
	}
	s.reason = ""
	for _, it := range listed {
		words := slices.Clone(command)
		if token == "" {
			words = append(words, value{it.text, true})
		}
		for i, word := range words {
			if token != "" {
				words[i].text = strings.ReplaceAll(word.text, token, it.text)
			}
		}
		s.child(func(c *scan) {
			if it.found != "" {
				c.found, c.foundDepth, c.foundFiles = it.found, it.foundDepth, it.foundFiles
			}
			c.call(words)
		})
	}
}
