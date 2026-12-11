package cli

import (
	"bytes"
	"slices"
	"strings"
	"testing"
)

func TestErrorHintsAndSuggestions(t *testing.T) {
	setConfigEnv(t)
	cases := []struct {
		args        []string
		wantErr     string
		suggestion  string
		hint        string
		code        int
		wantNoError bool
	}{
		{args: []string{"sesion", "ls"}, wantErr: `unknown command "sesion" for "ao"`, suggestion: "session", hint: "`ao --help`", code: 1},
		{args: []string{"session", "lst", "--json"}, wantErr: `unknown command "lst" for "ao session"`, suggestion: "ls", hint: "`ao session --help`", code: 1},
		{args: []string{"session", "ls", "--jsno"}, wantErr: "unknown flag: --jsno", suggestion: "--json", hint: "`ao session ls --help`", code: 2},
		{args: []string{"help", "session"}, wantNoError: true},
		{args: []string{"session"}, wantNoError: true},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			_, _, err := executeCLIRoot(t, Deps{}, tc.args...)
			if tc.wantNoError {
				if err != nil {
					t.Fatalf("err = %v, want none", err)
				}
				return
			}
			if err == nil || err.Error() != tc.wantErr {
				t.Fatalf("err = %v, want %q", err, tc.wantErr)
			}
			if !slices.Contains(ErrorSuggestions(err), tc.suggestion) {
				t.Errorf("suggestions = %v, want %q", ErrorSuggestions(err), tc.suggestion)
			}
			if !strings.Contains(ErrorHint(err), tc.hint) {
				t.Errorf("hint = %q, want %q", ErrorHint(err), tc.hint)
			}
			if got := ExitCode(err); got != tc.code {
				t.Errorf("exit = %d, want %d", got, tc.code)
			}
		})
	}
}

func TestWriteErrorPrintsHintForDaemonCode(t *testing.T) {
	var out bytes.Buffer
	WriteError(&out, apiResponseError{StatusCode: 404, ErrorBody: apiError{Message: "Unknown session", Code: "SESSION_NOT_FOUND"}})
	want := "Unknown session (SESSION_NOT_FOUND)\nhint: list session ids with `ao session ls`\n"
	if out.String() != want {
		t.Fatalf("output = %q, want %q", out.String(), want)
	}
}
