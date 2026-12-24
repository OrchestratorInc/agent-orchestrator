package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func TestExitCode(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want int
	}{
		{"nil is success", nil, 0},
		{"runtime error is 1", errors.New("boom"), 1},
		{"usage error is 2", usageError{errors.New("bad flag")}, 2},
		{"wrapped usage error is still 2", fmt.Errorf("ctx: %w", usageError{errors.New("x")}), 2},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ExitCode(tc.err); got != tc.want {
				t.Errorf("ExitCode(%v) = %d, want %d", tc.err, got, tc.want)
			}
		})
	}
}

func TestMistypedCommandsAndFlagsSuggestAndHint(t *testing.T) {
	setConfigEnv(t)
	cases := []struct {
		args       []string
		wantErr    string
		suggestion string
		hint       string
		code       int
	}{
		{args: []string{"sesion", "ls"}, wantErr: `unknown command "sesion" for "ao"`, suggestion: "session", hint: "`ao --help`", code: 1},
		{args: []string{"session", "lst"}, wantErr: `unknown command "lst" for "ao session"`, suggestion: "ls", hint: "`ao session --help`", code: 2},
		{args: []string{"session", "ls", "--jsno"}, wantErr: "unknown flag: --jsno", suggestion: "--json", hint: "`ao session ls --help`", code: 2},
		{args: []string{"session", "-p", "x", "lst"}, wantErr: "unknown shorthand flag: 'p' in -p", hint: "`ao session --help`", code: 2},
		{args: []string{"help", "session"}},
		{args: []string{"session", "help"}},
		{args: []string{"session"}},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			_, _, err := executeCLIRoot(t, Deps{}, tc.args...)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("err = %v, want none", err)
				}
				return
			}
			if err == nil || err.Error() != tc.wantErr {
				t.Fatalf("err = %v, want %q", err, tc.wantErr)
			}
			if tc.suggestion != "" && !slices.Contains(suggestionsFor(err), tc.suggestion) {
				t.Errorf("suggestions = %v, want %q", suggestionsFor(err), tc.suggestion)
			}
			if !strings.Contains(hintFor(err), tc.hint) {
				t.Errorf("hint = %q, want %q", hintFor(err), tc.hint)
			}
			if got := ExitCode(err); got != tc.code {
				t.Errorf("exit = %d, want %d", got, tc.code)
			}
		})
	}
}

func TestOnlyDaemonHintsFollowTheHost(t *testing.T) {
	c := &commandContext{host: "build", hostID: "h_b"}
	hint, fromDaemon := findHint(fmt.Errorf("get: %w", apiResponseError{StatusCode: 404, ErrorBody: apiError{Code: "SESSION_NOT_FOUND"}}))
	if got := c.onHost(hint); !fromDaemon || got != "list session ids with `ao session ls --host h_b`" {
		t.Fatalf("daemon hint = %q (fromDaemon %v)", got, fromDaemon)
	}
	if hint, fromDaemon := findHint(errNotSignedIn); fromDaemon || hint != "run `ao login`" {
		t.Fatalf("local hint = %q (fromDaemon %v)", hint, fromDaemon)
	}
}

func writeExternal(t *testing.T, dir, name string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestExternalCommand(t *testing.T) {
	bin, cwd := t.TempDir(), t.TempDir()
	hello := writeExternal(t, bin, "ao-hello")
	writeExternal(t, bin, "ao-session")
	writeExternal(t, bin, "ao-version")
	writeExternal(t, bin, "ao-nosub")
	writeExternal(t, bin, "ao-help")
	writeExternal(t, bin, "ao-"+cobra.ShellCompRequestCmd)
	writeExternal(t, bin, "ao-"+cobra.ShellCompNoDescRequestCmd)
	writeExternal(t, cwd, "ao-hello")
	writeExternal(t, cwd, "ao-cwdonly")
	writeExternal(t, filepath.Join(cwd, "rel"), "ao-relonly")
	writeExternal(t, cwd, filepath.Join("ao-sub", "hello"))
	t.Chdir(cwd)
	t.Setenv("PATH", strings.Join([]string{".", "rel", bin}, string(os.PathListSeparator)))

	for _, tc := range []struct {
		args []string
		want []string
	}{
		{[]string{"hello"}, []string{}},
		{[]string{"hello", "a", "b c", "--flag"}, []string{"a", "b c", "--flag"}},
		{[]string{"hello", "--help"}, []string{"--help"}},
		{[]string{"--json", "hello", "x"}, []string{"--json", "x"}},
		{[]string{"--host", "hello", "hello", "x"}, []string{"--host", "hello", "x"}},
	} {
		path, rest, ok := externalCommand(NewRootCommand(Deps{}), tc.args)
		if !ok || path != hello || !slices.Equal(rest, tc.want) {
			t.Errorf("externalCommand(%q) = %q, %q, %v; want %q, %q", tc.args, path, rest, ok, hello, tc.want)
		}
	}

	for _, args := range [][]string{
		{},
		{"--help"},
		{"--json"},
		{"session"},
		{"session", "ls"},
		{"session", "nosub"},
		{"version"},
		{"help"},
		{"help", "hello"},
		{"nosuch"},
		{"cwdonly"},
		{"relonly"},
		{"sub/hello"},
		{"./ao-cwdonly"},
		{"--", "hello"},
		{cobra.ShellCompRequestCmd, "hello", ""},
		{cobra.ShellCompNoDescRequestCmd, "hello", ""},
	} {
		if path, _, ok := externalCommand(NewRootCommand(Deps{}), args); ok {
			t.Errorf("externalCommand(%q) ran %q, want no external command", args, path)
		}
	}
}
