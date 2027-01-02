// Package commanddetail normalizes provider command and tool metadata for AO's
// durable conversation activity contract.
package commanddetail

import (
	"strings"

	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/syntax"
)

// UnwrapShell removes one conventional `<shell> -lc '<command>'` wrapper.
//
// A quoted script is read as the shell reads that one word. A script that cannot be
// read so is left in its wrapper: a timeline must not show a command that never ran.
func UnwrapShell(command string) string {
	for _, flag := range []string{" -lc ", " -c "} {
		if idx := strings.Index(command, flag); idx > 0 && looksLikeShell(command[:idx]) {
			inner := strings.TrimSpace(command[idx+len(flag):])
			if !strings.HasPrefix(inner, "'") && !strings.HasPrefix(inner, `"`) {
				return inner
			}
			if script, ok := quotedWord(inner); ok {
				return script
			}
			return command
		}
	}
	return command
}

func quotedWord(text string) (string, bool) {
	var words []*syntax.Word
	err := syntax.NewParser().Words(strings.NewReader(text), func(word *syntax.Word) bool {
		words = append(words, word)
		return len(words) < 2
	})
	if err != nil || len(words) != 1 {
		return "", false
	}
	for _, part := range words[0].Parts {
		quoted, isQuoted := part.(*syntax.DblQuoted)
		if !isQuoted {
			quoted = &syntax.DblQuoted{Parts: []syntax.WordPart{part}}
		}
		for _, inner := range quoted.Parts {
			switch inner.(type) {
			case *syntax.Lit, *syntax.SglQuoted:
			default:
				return "", false
			}
		}
	}
	fields, err := expand.Fields(&expand.Config{}, words[0])
	if err != nil || len(fields) != 1 {
		return "", false
	}
	return fields[0], true
}

// ShellScript returns the script passed to a shell, excluding positional
// arguments. Unlike shell text, argv already has quoting removed.
func ShellScript(argv []string) (string, bool) {
	if len(argv) >= 3 && (argv[1] == "-c" || argv[1] == "-lc") && looksLikeShell(argv[0]) {
		return argv[2], true
	}
	return "", false
}

func looksLikeShell(prefix string) bool {
	base := prefix
	if idx := strings.LastIndex(prefix, "/"); idx >= 0 {
		base = prefix[idx+1:]
	}
	switch base {
	case "sh", "bash", "zsh", "dash", "fish":
		return true
	default:
		return false
	}
}
