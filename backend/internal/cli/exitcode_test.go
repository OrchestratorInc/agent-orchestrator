package cli

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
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
		{args: []string{"kill", "s1"}, wantErr: `unknown command "kill" for "ao"`, suggestion: "session kill", hint: "`ao --help`", code: 1},
		{args: []string{"list"}, wantErr: `unknown command "list" for "ao"`, suggestion: "session ls", hint: "`ao --help`", code: 1},
		{args: []string{"session", "respond", "s1", "r1", "--decision", "yes"}, wantErr: `unknown command "respond" for "ao session"`, suggestion: "session answer", hint: "`ao session --help`", code: 2},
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
	rejected := deleteBlocked("w1", fmt.Errorf("closing links: %w", apiResponseError{StatusCode: 401}), signInToCloseLink, nil)
	if hint, fromDaemon := findHint(rejected); fromDaemon || hint != signInToCloseLink {
		t.Fatalf("sign-in hint = %q (fromDaemon %v), want this computer's sign-in", hint, fromDaemon)
	}
}
