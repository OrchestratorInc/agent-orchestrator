package orchestratorpolicy

import (
	"path/filepath"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// speakers are the programs whose arguments are mostly text for people and
// workers, so a Refusal does not read them. Their substitutions are read as
// commands of their own.
var speakers = []string{"ao", "gh", "glab"}

// refuse blocks a command, an assignment or a redirection that contains one of
// the policy's Refused texts, as written or once its known variables are read.
func (s *scan) refuse(node syntax.Node) {
	if len(s.policy.Refused) == 0 || s.reason != "" {
		return
	}
	program, texts := "", []string{}
	add := func(word *syntax.Word) {
		if word != nil {
			texts = append(texts, source(word), s.render(word))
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
		if len(n.Args) > 0 {
			program = filepath.Base(s.word(n.Args[0]).text)
		}
		if !slices.Contains(speakers, program) {
			script := s.script(program, n.Args)
			for i, word := range n.Args {
				if i != script {
					add(word)
				}
			}
		}
	case *syntax.DeclClause:
		assigned(n.Args)
	case *syntax.Redirect:
		add(n.Word)
		add(n.Hdoc)
	}
	for _, refusal := range s.policy.Refused {
		for _, text := range texts {
			if !strings.Contains(text, refusal.Text) {
				continue
			}
			// A wrapper (timeout 5 curl ...) names the program among its arguments.
			if len(refusal.Programs) == 0 || slices.ContainsFunc(refusal.Programs, func(name string) bool {
				return program == name || slices.ContainsFunc(texts, func(text string) bool { return filepath.Base(text) == name })
			}) {
				s.block(refusal.Reason)
				return
			}
		}
	}
}

// script is the index of the word a shell runs with -c, or -1. It is read as a
// command of its own, or blocked when it can't be.
func (s *scan) script(program string, words []*syntax.Word) int {
	options, ok := shells[program]
	if !ok || program == "fish" {
		return -1
	}
	args := make([]value, 0, len(words))
	for _, word := range words[1:] {
		args = append(args, s.word(word))
	}
	given, rest := options.read(args)
	if len(rest) > 0 && rest[0].text == "-" {
		rest = rest[1:]
	}
	if len(rest) == 0 || !slices.ContainsFunc(given, func(o option) bool { return o.name == "-c" }) {
		return -1
	}
	return len(words) - len(rest)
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
