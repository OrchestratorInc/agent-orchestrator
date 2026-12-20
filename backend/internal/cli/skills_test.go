package cli

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSkillsInstallWritesTheSharedFolderAndClaudeWhenPresent(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	shared := filepath.Join(home, ".agents", "skills", "using-ao", "SKILL.md")
	claude := filepath.Join(home, ".claude", "skills", "using-ao", "SKILL.md")

	if _, _, err := executeCLI(t, Deps{}, "skills", "install"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(shared); err != nil {
		t.Fatalf("shared skill missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude")); err == nil {
		t.Fatal("install created ~/.claude for a user without Claude Code")
	}

	if err := os.Mkdir(filepath.Join(home, ".claude"), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLI(t, Deps{}, "skills", "install"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(claude); err != nil {
		t.Fatalf("claude skill missing: %v", err)
	}
}

func TestSkillsInstallDirWritesOnlyThere(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dir := filepath.Join(t.TempDir(), "skills")

	stdout, _, err := executeCLI(t, Deps{}, "skills", "install", "--dir", dir)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(dir, "using-ao")
	if stdout != "Installed "+want+"\n" {
		t.Fatalf("stdout = %q", stdout)
	}
	if _, err := os.Stat(filepath.Join(want, "SKILL.md")); err != nil {
		t.Fatalf("skill missing: %v", err)
	}
	if _, _, err := executeCLI(t, Deps{}, "skills", "install", "--dir", ""); err == nil {
		t.Fatal("an empty --dir was accepted")
	}
	if _, err := os.Stat(filepath.Join(home, ".agents")); err == nil {
		t.Fatal("--dir also wrote the default folder")
	}
}
