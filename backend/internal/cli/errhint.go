package cli

import (
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

type hintedError struct {
	err  error
	hint string
}

func (e hintedError) Error() string     { return e.err.Error() }
func (e hintedError) Unwrap() error     { return e.err }
func (e hintedError) errorHint() string { return e.hint }

type unknownNameError struct {
	err         error
	hint        string
	suggestions []string
}

func (e unknownNameError) Error() string     { return e.err.Error() }
func (e unknownNameError) Unwrap() error     { return e.err }
func (e unknownNameError) errorHint() string { return e.hint }

func hintFor(err error) string {
	hint, _ := findHint(err)
	return hint
}

type errorHinter interface {
	error
	errorHint() string
}

// findHint returns the first non-empty hint in err's chain, and whether the
// error carrying it came from the daemon. A link with an empty hint is skipped.
func findHint(err error) (hint string, fromDaemon bool) {
	var h errorHinter
	for err != nil && errors.As(err, &h) {
		if hint := h.errorHint(); hint != "" {
			_, own := h.(hintedError)
			return hint, !own && errors.As(h, new(apiResponseError))
		}
		err = errors.Unwrap(h)
	}
	return "", false
}

func suggestionsFor(err error) []string {
	var u unknownNameError
	if errors.As(err, &u) {
		return u.suggestions
	}
	return nil
}

// WriteError prints err for a person: the message, then any suggestions and hint.
func WriteError(w io.Writer, err error) {
	var b strings.Builder
	b.WriteString(err.Error())
	if s := suggestionsFor(err); len(s) > 0 {
		b.WriteString("\n\nDid you mean this?\n")
		for _, name := range s {
			b.WriteString("\t" + name + "\n")
		}
	}
	if h := hintFor(err); h != "" {
		b.WriteString("\nhint: " + h)
	}
	_, _ = fmt.Fprintln(w, strings.TrimRight(b.String(), "\n"))
}

func findUnknownCommand(root *cobra.Command, args []string) error {
	if len(args) > 0 && (args[0] == cobra.ShellCompRequestCmd || args[0] == cobra.ShellCompNoDescRequestCmd) {
		return nil
	}
	root.InitDefaultHelpCmd()
	if cmd, rest, _ := root.Find(args); cmd.Runnable() || !cmd.HasSubCommands() || len(rest) == 0 {
		return nil
	}
	fresh := NewRootCommand(Deps{})
	fresh.InitDefaultHelpCmd()
	cmd, rest, _ := fresh.Find(args)
	cmd.FParseErrWhitelist.UnknownFlags = !cmd.HasParent() || movedCommands[cmd.CommandPath()+" "+rest[0]] != ""
	if cmd.ParseFlags(rest) == nil && cmd.Flags().NArg() > 0 && cmd.Flags().Arg(0) != "help" {
		if !cmd.HasParent() {
			return unknownSubcommand(cmd, cmd.Flags().Arg(0))
		}
		return usageError{unknownSubcommand(cmd, cmd.Flags().Arg(0))}
	}
	return nil
}

var movedCommands = map[string]string{
	"ao list":            "session ls",
	"ao kill":            "session kill",
	"ao archive":         "session kill",
	"ao delete":          "session delete",
	"ao claim-pr":        "session claim-pr",
	"ao pr-create":       "gh pr create",
	"ao session pending": "session answer",
	"ao session respond": "session answer",
}

func unknownSubcommand(cmd *cobra.Command, typed string) error {
	cmd.SuggestionsMinimumDistance = 2
	suggestions := cmd.SuggestionsFor(typed)
	if moved, ok := movedCommands[cmd.CommandPath()+" "+typed]; ok {
		suggestions = []string{moved}
	}
	return unknownNameError{
		err:         fmt.Errorf("unknown command %q for %q", typed, cmd.CommandPath()),
		hint:        fmt.Sprintf("run `%s --help` to see the commands", cmd.CommandPath()),
		suggestions: suggestions,
	}
}

func unknownFlagError(cmd *cobra.Command, err error) error {
	var missing *pflag.NotExistError
	if !errors.As(err, &missing) {
		return err
	}
	typed := missing.GetSpecifiedName()
	var suggestions []string
	if len(typed) > 1 {
		cmd.Flags().VisitAll(func(f *pflag.Flag) {
			if !f.Hidden && (editDistance(typed, f.Name) <= 2 || strings.HasPrefix(f.Name, typed)) {
				suggestions = append(suggestions, "--"+f.Name)
			}
		})
	}
	return unknownNameError{err: err, hint: fmt.Sprintf("run `%s --help` to see the flags", cmd.CommandPath()), suggestions: suggestions}
}

func editDistance(a, b string) int {
	prev := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		cur := make([]int, len(b)+1)
		cur[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			cur[j] = min(prev[j]+1, cur[j-1]+1, prev[j-1]+cost)
		}
		prev = cur
	}
	return prev[len(b)]
}
