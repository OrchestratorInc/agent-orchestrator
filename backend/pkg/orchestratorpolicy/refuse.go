package orchestratorpolicy

import (
	"cmp"
	"path/filepath"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// speakers are the programs whose arguments are mostly text for people and
// workers, so a Refusal does not read them. Their substitutions are read as
// commands of their own.
var speakers = []string{"ao", "gh", "glab"}

// refuse blocks a command, an assignment, a loop's words or a redirection that
// contains one of the policy's Refused texts, as written or once its known
// variables are read.
func (s *scan) refuse(node syntax.Node) {
	if len(s.policy.Refused) == 0 || s.reason != "" {
		return
	}
	var texts, programs []string
	add := func(words ...*syntax.Word) {
		for _, word := range words {
			if word != nil {
				texts = append(texts, source(word), s.render(word))
			}
		}
	}
	assigned := func(assigns []*syntax.Assign) {
		for _, a := range assigns {
			add(a.Value)
			if a.Array != nil {
				for _, element := range a.Array.Elems {
					add(element.Value)
				}
			}
		}
	}
	switch n := node.(type) {
	case *syntax.CallExpr:
		assigned(n.Assigns)
		if len(n.Args) == 0 {
			break
		}
		args := s.values(n.Args)
		at := s.runs(args, true)
		program := programName(args[at])
		// Whether a name is this shell's function or the program can be unsure, so
		// a Refusal with Programs counts both.
		behind := s.runs(args, false)
		programs = append([]string{program, programName(args[behind])}, s.finds(programName(args[behind]), args[behind+1:])...)
		if unsure(args, behind) { // "$@" runs what it was given, and any word of that may be the program
			for _, text := range s.passed {
				programs = append(programs, filepath.Base(text))
			}
		}
		script := s.script(args, at)
		for i, word := range n.Args {
			// A function may take a speaker's name.
			spoken := i > at && slices.Contains(speakers, program) && len(s.at.funcs[program]) == 0
			if i != script && !spoken {
				add(word)
			}
		}
	case *syntax.DeclClause:
		assigned(n.Args)
	case *syntax.WordIter:
		add(n.Items...)
	case *syntax.Redirect:
		add(n.Word, n.Hdoc)
	}
	scoped := texts
	if call, ok := node.(*syntax.CallExpr); ok && slices.ContainsFunc(s.values(call.Args), func(a value) bool { return !a.known }) {
		scoped = append(slices.Clone(texts), s.passed...)
	}
	for _, refusal := range s.policy.Refused {
		read := texts
		if len(refusal.Programs) > 0 {
			if !slices.ContainsFunc(programs, func(name string) bool { return slices.Contains(refusal.Programs, name) }) {
				continue
			}
			read = scoped
		}
		if slices.ContainsFunc(read, func(text string) bool { return strings.Contains(text, refusal.Text) }) {
			s.block(cmp.Or(refusal.Reason, "an orchestrator can't use "+refusal.Text))
			return
		}
	}
}

// pass notes words given to a function or a loop. From here on a variable of
// this shell may hold one. They were checked where they are written, except for a
// Refusal with Programs, which needs the program that gets them.
func (s *scan) pass(words []*syntax.Word) {
	if len(s.policy.Refused) == 0 {
		return
	}
	for _, word := range words {
		for _, text := range []string{source(word), s.render(word)} {
			if !slices.Contains(s.passed, text) {
				s.passed = append(slices.Clip(s.passed), text) // subshells keep their own
			}
		}
	}
}

func (s *scan) values(words []*syntax.Word) []value {
	values := make([]value, len(words))
	for i, word := range words {
		values[i] = s.word(word)
	}
	return values
}

func programName(arg value) string { return filepath.Base(strings.TrimPrefix(arg.text, "=")) }

// shellPrefixes are the wrappers after which zsh still looks for a function.
var shellPrefixes = []string{"nocorrect", "noglob", "repeat"}

// runs is the index of the program args run, past the wrappers before it. A
// function with a wrapper's name is no wrapper where the shell looks for one:
// functions is false for a command that another program runs, such as find.
func (s *scan) runs(args []value, functions bool) int {
	at := 0
	for {
		name := programName(args[at])
		options, ok := wrappers[name]
		if !ok || (functions && len(s.at.funcs[name]) > 0) {
			return at
		}
		_, inner := options.wrapped(args[at+1:])
		if len(inner) == 0 {
			return at
		}
		at = len(args) - len(inner)
		functions = functions && slices.Contains(shellPrefixes, name)
	}
}

// unsure reports args whose program, which looks to be at at, may be in a word
// that can't be read: that word itself, one a wrapper before it was given, or
// one find runs.
func unsure(args []value, at int) bool {
	name := programName(args[at])
	if _, wraps := wrappers[name]; !wraps && name != "find" {
		args = args[:at+1]
	}
	return slices.ContainsFunc(args, func(a value) bool { return !a.known })
}

// finds are the programs find runs on what it finds.
func (s *scan) finds(program string, args []value) []string {
	var programs []string
	for i, a := range args {
		if program == "find" && slices.Contains([]string{"-exec", "-execdir", "-ok", "-okdir"}, a.text) && i+1 < len(args) {
			command := args[i+1:]
			programs = append(programs, programName(command[s.runs(command, false)]))
		}
	}
	return programs
}

// script is the index of the word the shell at args[at] runs with -c, or -1. It
// is read as a command of its own, or blocked when it can't be.
func (s *scan) script(args []value, at int) int {
	program := programName(args[at])
	options, ok := shells[program]
	if !ok || program == "fish" {
		return -1
	}
	given, rest := options.read(args[at+1:])
	if len(rest) > 0 && rest[0].text == "-" {
		rest = rest[1:]
	}
	if len(rest) == 0 || !slices.ContainsFunc(given, func(o option) bool { return o.name == "-c" }) {
		return -1
	}
	return len(args) - len(rest)
}

// source is a word as it is written, with its quotes left out.
func source(word *syntax.Word) string {
	var b strings.Builder
	syntax.Walk(word, func(node syntax.Node) bool {
		switch n := node.(type) {
		case *syntax.Lit:
			b.WriteString(n.Value)
		case *syntax.SglQuoted:
			b.WriteString(n.Value)
		case *syntax.CmdSubst, *syntax.ProcSubst:
			return false // read as commands of their own
		}
		return true
	})
	return b.String()
}
