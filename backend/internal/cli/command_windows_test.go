//go:build windows

package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIBatchArguments(t *testing.T) {
	for _, ext := range []string{".cmd", ".bat"} {
		t.Run(ext, func(t *testing.T) {
			dir := t.TempDir()
			shim := filepath.Join(dir, "%PATH% agent tool"+ext)
			// Forward exactly as npm's shims do.
			script := "@echo off\r\n\"" + os.Args[0] + "\" -test.run=TestCLIBatchArgHelper -- %*\r\n"
			if err := os.WriteFile(shim, []byte(script), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("AO_CLI_BATCH_HELPER", "1")
			// Batch shims cannot forward newlines, so the launcher passes a one-line prompt pointer.
			args := []string{"space in argument", "%PATH%", `quoted "text" & data`}
			var out bytes.Buffer
			if err := runInteractiveCommand(t.Context(), shim, dir, args, bytes.NewReader(nil), &out, &out); err != nil {
				t.Fatal(err, out.String())
			}
			var got []string
			if err := json.Unmarshal(out.Bytes(), &got); err != nil || !reflect.DeepEqual(got, args) {
				t.Fatalf("%v: got %q, want %q", err, out.String(), args)
			}
		})
	}
}

func TestSetupCommandSurvivesPowerShellAndCommandPrompt(t *testing.T) {
	dir := t.TempDir()
	launcher := "@echo off\r\n\"" + os.Args[0] + "\" -test.run=TestCLIBatchArgHelper -- %*\r\n"
	if err := os.WriteFile(filepath.Join(dir, "ao.cmd"), []byte(launcher), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLI_BATCH_HELPER", "1")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, tc := range []struct{ path, start string }{
		{`C:\work\my repo`, "Fix the user's login"},
		{`C:\Work\Pat's repo`, "Fix a & echo x>pwned"},
		{`C:\work\(v2), a; b = c`, `Fix C:\my dir\`},
		{`C:\a&echo x>pwned`, "a\" & echo x>pwned & \""},
		{`C:\a|echo^ x>pwned`, "a %CMDCMDLINE:~-1%& echo x>pwned"},
		{`C:\$(echo x>pwned)`, "one\necho x>pwned\n"},
		{"C:\\a `\"; echo x>pwned", "a” ; echo x>pwned ; “"},
	} {
		want := []string{"setup", "--path", tc.path}
		if !setupCanQuote("windows", tc.path) {
			want[2] = strings.Trim(setupRetypeValue, `"`)
		}
		if setupCanQuote("windows", tc.start) {
			want = append(want, "--start", tc.start)
		}
		line := setupApplyCommand(&setupResult{}, setupOptions{path: tc.path, start: tc.start})
		prompt := exec.CommandContext(t.Context(), "cmd.exe", "/d", "/q")
		prompt.Stdin = strings.NewReader(line + "\r\n")
		for name, cmd := range map[string]*exec.Cmd{
			"Command Prompt": prompt,
			"PowerShell":     exec.CommandContext(t.Context(), "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", line),
		} {
			cmd.Dir = dir
			out, err := cmd.CombinedOutput()
			var got []string
			for _, l := range strings.Split(string(out), "\n") {
				if i := strings.Index(l, `["setup"`); i >= 0 {
					_ = json.Unmarshal([]byte(l[i:]), &got)
				}
			}
			for i := range got {
				// Windows PowerShell may pass a doubled trailing backslash on as is.
				if strings.HasSuffix(got[i], `\\`) {
					got[i] = strings.TrimSuffix(got[i], `\`)
				}
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s ran %s (%v): got %q, want %q\n%s", name, line, err, got, want, out)
			}
			if _, err := os.Stat(filepath.Join(dir, "pwned")); err == nil {
				t.Fatalf("%s ran part of a value: %s", name, line)
			}
		}
	}
}

func TestCLIBatchArgHelper(t *testing.T) {
	if os.Getenv("AO_CLI_BATCH_HELPER") != "1" {
		return
	}
	for i, arg := range os.Args {
		if arg == "--" {
			_ = json.NewEncoder(os.Stdout).Encode(os.Args[i+1:])
			os.Exit(0)
		}
	}
	os.Exit(1)
}
