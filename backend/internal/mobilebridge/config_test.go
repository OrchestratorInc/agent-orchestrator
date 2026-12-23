package mobilebridge

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"testing"
)

func TestSaveLoadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	p := Path(dir)
	want := State{Enabled: true, Password: "abc", LastPort: 3011}
	if err := Save(p, want); err != nil {
		t.Fatalf("save: %v", err)
	}
	got, err := Load(p)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if got != want {
		t.Fatalf("round trip: got %+v want %+v", got, want)
	}
	info, _ := os.Stat(p)
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v want 0600", info.Mode().Perm())
	}
}

func TestLoadMissingIsZero(t *testing.T) {
	got, err := Load(filepath.Join(t.TempDir(), "mobile", "config.json"))
	if err != nil || got != (State{}) {
		t.Fatalf("missing file: got %+v err %v", got, err)
	}
}

func TestGeneratePasswordFormat(t *testing.T) {
	pw, err := GeneratePassword()
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^[A-Za-z0-9]{8}$`).MatchString(pw) {
		t.Fatalf("password %q not 8 alnum", pw)
	}
}

func TestPasswordMatches(t *testing.T) {
	pw, _ := GeneratePassword()
	h := HashPassword(pw)
	if !PasswordMatches(h, pw) {
		t.Fatal("expected match")
	}
	if PasswordMatches(h, pw+"x") {
		t.Fatal("expected mismatch")
	}
}

func TestRetiredPasswordStorage(t *testing.T) {
	const pw = "old-test"
	first, err := HashRetiredPassword(pw)
	if err != nil {
		t.Fatal(err)
	}
	second, err := HashRetiredPassword(pw)
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("each rotation needs its own salt")
	}
	retired := NewRetiredPassword(first)
	if retired.Matches("new-test") || NewRetiredPassword("malformed").Matches(pw) {
		t.Fatal("unexpected stale match")
	}
	if !retired.Matches(pw) || retired.hash != HashPassword(pw) {
		t.Fatal("verified stale password did not switch to a process-local digest")
	}
	if !retired.Matches(pw) || retired.Matches("new-test") {
		t.Fatal("cached match changed stale password classification")
	}
}

func TestTokenDigestCompatibility(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const stored = "a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e"
	if !TokenMatches(stored, token) || PasswordMatches(stored, token) {
		t.Fatal("a stored token digest must match only as a token")
	}
}
