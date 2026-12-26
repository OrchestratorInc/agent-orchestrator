package commanddetail

import "testing"

func TestUnwrapShell(t *testing.T) {
	tests := []struct {
		name    string
		command string
		want    string
	}{
		{name: "plain", command: "date -u", want: "date -u"},
		{name: "single quoted wrapper", command: "/bin/sh -c 'ls -la'", want: "ls -la"},
		{name: "double quoted wrapper", command: `/bin/bash -lc "git status"`, want: "git status"},
		{
			name:    "nested double quotes remain exact",
			command: `/bin/zsh -lc 'printf "%s" "hello world"'`,
			want:    `printf "%s" "hello world"`,
		},
		{
			name:    "nested single quotes remain exact",
			command: `/bin/zsh -lc "printf '%s' 'hello world'"`,
			want:    `printf '%s' 'hello world'`,
		},
		{name: "single quotes inside single quotes", command: `/bin/bash -lc 'echo '\''hi'\'' && ls'`, want: `echo 'hi' && ls`},
		{name: "escaped quotes", command: `/bin/zsh -lc "python3 -c \"print('x')\""`, want: `python3 -c "print('x')"`},
		{name: "escaped backslash", command: `/bin/zsh -lc "echo it\\'s"`, want: `echo it\'s`},
		{
			name:    "both quote kinds joined",
			command: `/bin/zsh -lc "echo it\\'s \""'$HOME" && echo '"'नमस्ते'"`,
			want:    `echo it\'s "$HOME" && echo 'नमस्ते'`,
		},
		{name: "script the outer shell expands", command: `/bin/sh -c "echo $HOME"`, want: `/bin/sh -c "echo $HOME"`},
		{name: "script with arguments", command: `/bin/sh -c "run" "now"`, want: `/bin/sh -c "run" "now"`},
		{name: "unquoted wrapper", command: "/bin/fish -c echo hello", want: "echo hello"},
		{name: "non shell c flag", command: "python -c print(1)", want: "python -c print(1)"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := UnwrapShell(tt.command); got != tt.want {
				t.Fatalf("UnwrapShell(%q) = %q, want %q", tt.command, got, tt.want)
			}
		})
	}
}
