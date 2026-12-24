package sessionmove

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestScanLocalFiles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("paths in the transcript are POSIX")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	wt := filepath.Join(root, "wt")
	data := filepath.Join(home, ".ao")
	write := func(p, content string) string {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	spec := write(filepath.Join(home, "notes", "spec.md"), "spec")
	other := write(filepath.Join(root, "other-repo", "main.go"), "package main")
	out := write(filepath.Join(root, "out", "result.json"), "{}")
	task := write(filepath.Join(home, "task.txt"), "task")
	write(filepath.Join(wt, "inside.go"), "package x")
	write(filepath.Join(home, ".ssh", "config"), "Host x")
	write(filepath.Join(home, "proj", ".env"), "A=1")
	write(filepath.Join(home, "github-token.txt"), "ghp_x")
	write(filepath.Join(home, "certs", "ca.pem"), "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n")
	write(filepath.Join(home, "certs", "server.key"), fakePrivateKey("PRIVATE KEY"))
	write(filepath.Join(home, ".claude", "settings.json"), "{}")
	write(filepath.Join(data, "state.json"), "{}")
	write(filepath.Join(home, "seen-only-in-output.txt"), "x")
	big := filepath.Join(home, "big.bin")
	if err := os.WriteFile(big, make([]byte, LocalFileMaxBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(home, "link.md")
	if err := os.Symlink(spec, link); err != nil {
		t.Fatal(err)
	}

	transcript := strings.Join([]string{
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/ao-moved/home/notes/spec.md"}}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"` + other + `"}}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"jq . ` + out + ` > /dev/null && cat ~/.ssh/config ~/proj/.env"}}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/ao-moved/cwd/inside.go"}}]}}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","content":"` + filepath.Join(home, "seen-only-in-output.txt") + `"}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"See ~/github-token.txt, ~/certs/ca.pem, ~/certs/server.key, ~/big.bin, ~/link.md, ~/.claude/settings.json and ` + filepath.Join(data, "state.json") + `."}]}}`,
		`{"type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":[\"cat\",\"` + spec + `\"]}"}}`,
		`not json`,
	}, "\n")
	got := ScanLocalFiles(LocalFileScan{
		Worktree: wt, Home: home, DataDir: data,
		Aliases:    map[string]string{"/ao-moved/home": home, "/ao-moved/cwd": wt},
		Texts:      []string{"Summarise ~/task.txt and ../other-repo/main.go"},
		Transcript: []byte(transcript),
	})
	byPath := map[string]LocalFile{}
	for _, f := range got.Files {
		byPath[f.Path] = f
	}
	check := func(p string, use LocalFileUse, excluded, artifact string) {
		t.Helper()
		f, ok := byPath[p]
		if !ok {
			t.Fatalf("%s not listed; got %+v", p, got.Files)
		}
		if f.Use != use || f.Excluded != excluded || (artifact != "" && f.ArtifactPath != artifact) {
			t.Errorf("%s = %+v, want use %s excluded %q artifact %q", p, f, use, excluded, artifact)
		}
	}
	check(spec, LocalFileEdited, "", "local-files/home/notes/spec.md")
	check(other, LocalFileRead, "", "local-files/root/"+strings.TrimPrefix(filepath.ToSlash(other), "/"))
	check(out, LocalFileCommand, "", "")
	check(task, LocalFileMentioned, "", "local-files/home/task.txt")
	check(filepath.Join(home, ".ssh", "config"), LocalFileCommand, LocalFileSecret, "")
	check(filepath.Join(home, "proj", ".env"), LocalFileCommand, LocalFileSecret, "")
	check(filepath.Join(home, "github-token.txt"), LocalFileMentioned, LocalFileSecret, "")
	check(filepath.Join(home, "certs", "ca.pem"), LocalFileMentioned, "", "")
	check(filepath.Join(home, "certs", "server.key"), LocalFileMentioned, LocalFileSecret, "")
	check(big, LocalFileMentioned, LocalFileTooLarge, "")
	check(link, LocalFileMentioned, "", "local-files/home/link.md")
	if byPath[spec].DisplayPath != "~/notes/spec.md" {
		t.Errorf("display = %q", byPath[spec].DisplayPath)
	}
	for _, p := range []string{filepath.Join(wt, "inside.go"), filepath.Join(home, ".claude", "settings.json"), filepath.Join(data, "state.json"), filepath.Join(home, "seen-only-in-output.txt")} {
		if _, ok := byPath[p]; ok {
			t.Errorf("%s listed, want it left out", p)
		}
	}
	if got.Files[0].Use != LocalFileEdited {
		t.Errorf("first = %+v, want the edited file first", got.Files[0])
	}
}

func TestIsSecretLocalFile(t *testing.T) {
	for p, want := range map[string]bool{
		"/h/.env": true, "/h/.env.local": true, "/h/.env.example": false, "/h/.aws/config": true, "/h/.config/gh/hosts.yml": true,
		"/h/.config/app/settings.json": false, "/h/keys/id_ed25519": true, "/h/id_ed25519.pub": false, "/h/store.p12": true,
		"/h/client_secret_123.json": true, "/h/my-secrets.yaml": true, "/h/notes/spec.md": false, "/h/.netrc": true, "/h/.kube/config": true,
	} {
		if got := IsSecretLocalFile(p); got != want {
			t.Errorf("IsSecretLocalFile(%q) = %v, want %v", p, got, want)
		}
	}
}

func TestContentHoldsSecret(t *testing.T) {
	for _, tc := range []struct {
		name, content string
		want          bool
	}{
		{".npmrc", "registry=https://r\n//r/:_authToken=${NPM_TOKEN}\n", false},
		{".npmrc", "//r/:_authToken=abc123\n", true},
		{"ca.pem", "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\nsubject=CN=x\n", false},
		{"a.key", fakePrivateKey("RSA PRIVATE KEY"), true},
		{"a.key", "c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0QUJD\n", true},
		{"b.pem", "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\napi_key=zzz\n", true},
	} {
		if got := ContentHoldsSecret(tc.name, []byte(tc.content)); got != tc.want {
			t.Errorf("ContentHoldsSecret(%s, %q) = %v, want %v", tc.name, tc.content, got, tc.want)
		}
	}
}

// fakePrivateKey is a PEM block with a placeholder body, its header built so
// the secret scanner does not read the test source as a key.
func fakePrivateKey(kind string) string {
	return "-----BEGIN " + kind + "-----\nFAKE_TEST_VALUE\n-----END " + kind + "-----\n"
}
