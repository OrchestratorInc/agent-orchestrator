package systeminstall

import (
	"context"
	"strings"
	"testing"
)

// Pre-flight shows this command for the user to paste, so it must be a
// runnable line on every OS and never a downloaded-script placeholder.
func TestAgentInstallCommandPerOS(t *testing.T) {
	for _, goos := range []string{"darwin", "linux", "windows"} {
		t.Run(goos, func(t *testing.T) {
			s := newTestService(goos, "npm", "bash", "powershell.exe")
			s.installCapabilities = installCapabilitiesStub{prefix: "/Users/test/.npm", writable: true}
			hint, err := s.AgentInstallCommand(context.Background(), TargetCodex)
			if err != nil {
				t.Fatal(err)
			}
			command, docsURL := hint.Command, hint.DocsURL
			if !hint.Automatic {
				t.Fatalf("hint = %+v, want AO able to run the install", hint)
			}
			if !strings.Contains(command, "npm install") || !strings.Contains(command, "@openai/codex") {
				t.Fatalf("command = %q, want the npm install line", command)
			}
			if strings.Contains(command, "<downloaded from") {
				t.Fatalf("command = %q is a script placeholder", command)
			}
			if docsURL == "" {
				t.Fatal("docs URL is empty")
			}
		})
	}
}

func TestAgentInstallCommandWithoutRunnableMethodKeepsGuide(t *testing.T) {
	for _, goos := range []string{"darwin", "linux", "windows"} {
		t.Run(goos, func(t *testing.T) {
			s := newTestService(goos, "bash", "powershell.exe")
			hint, err := s.AgentInstallCommand(context.Background(), TargetGoose)
			if err != nil {
				t.Fatal(err)
			}
			command, docsURL := hint.Command, hint.DocsURL
			if strings.Contains(command, "<downloaded from") {
				t.Fatalf("command = %q is a script placeholder", command)
			}
			if docsURL == "" {
				t.Fatal("docs URL is empty")
			}
		})
	}
	if _, err := newTestService("linux").AgentInstallCommand(context.Background(), TargetTmux); err == nil {
		t.Fatal("tmux is not an agent target")
	}
}

// A copied command must keep a path with a space as one argument.
func TestCopyableCommandQuotesArguments(t *testing.T) {
	plan := Plan{Command: []string{"npm", "install", "-g", "--prefix", "/Users/Jane Doe/.ao/npm", "@openai/codex"}}
	for goos, want := range map[string]string{
		"darwin":  `npm install -g --prefix '/Users/Jane Doe/.ao/npm' @openai/codex`,
		"windows": `npm install -g --prefix "/Users/Jane Doe/.ao/npm" @openai/codex`,
	} {
		if got := copyableCommand(goos, plan); got != want {
			t.Errorf("%s: copyableCommand = %q, want %q", goos, got, want)
		}
	}
	if got := shellArg("linux", "it's"); got != `'it'\''s'` {
		t.Errorf("shellArg = %q", got)
	}
	if got := displayCommand(plan); got != strings.Join(plan.Command, " ") {
		t.Errorf("displayCommand changed: %q", got)
	}
}
