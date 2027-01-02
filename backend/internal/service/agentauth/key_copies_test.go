package agentauth

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

func keyCopyHomes(t *testing.T) (continueDir, geminiDir string) {
	t.Helper()
	home := t.TempDir()
	previousContinue, previousGemini := continueConfigHome, geminiConfigHome
	continueConfigHome = func() (string, error) { return home, nil }
	geminiConfigHome = func() (string, error) { return home, nil }
	t.Cleanup(func() { continueConfigHome, geminiConfigHome = previousContinue, previousGemini })
	t.Setenv("CONTINUE_GLOBAL_DIR", "")
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("GEMINI_API_KEY", "")
	return filepath.Join(home, ".continue"), filepath.Join(home, ".gemini")
}

func writeKeyFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func wantFile(t *testing.T, path, want string) {
	t.Helper()
	if data, err := os.ReadFile(path); err != nil || string(data) != want {
		t.Fatalf("%s = %q, %v\nwant %q", filepath.Base(path), data, err, want)
	}
}

func TestRemoveProviderKeyClearsContinueCopiesAndCanBeRetried(t *testing.T) {
	stubDeviceEnvironment(t)
	dir, _ := keyCopyHomes(t)
	store := t.TempDir()
	svc := NewWithAgentResolver(foundExecutable("cn"), nil, nil, store)
	if _, err := svc.StartLoginWithModel(t.Context(), "continue", "env_ANTHROPIC_API_KEY", "app-key", "claude-new"); err != nil {
		t.Fatal(err)
	}
	config, env := filepath.Join(dir, "config.yaml"), filepath.Join(dir, ".env")
	const original = "# mine\r\nOTHER=app-key\nexport ANTHROPIC_API_KEY = 'app-key' # note\nANTHROPIC_API_KEY=user-key\n"
	writeKeyFile(t, env, original)
	writeKeyFile(t, config, "models: [app-key\n")
	if _, err := svc.RemoveProviderKey(t.Context(), "ANTHROPIC_API_KEY", ""); err == nil {
		t.Fatal("reported a key as removed while its copy could not be cleared")
	}
	if keys, err := providerkeys.Load(store); err != nil || keys["ANTHROPIC_API_KEY"] != "app-key" {
		t.Fatalf("a failed removal lost the key needed to retry: %v, %v", keys, err)
	}
	wantFile(t, env, original)

	writeKeyFile(t, config, "# mine\nmodels:\n  - {name: é app-key, apiKey: &k app-key}   # app-key\n  - name: b\n    apiKey: \"app-key\"\n  - apiKey: *k\n  - apiKey: user-key\n  - apiKey: app-key-2\n")
	if err := os.Chmod(config, 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RemoveProviderKey(t.Context(), "ANTHROPIC_API_KEY", ""); err != nil {
		t.Fatal(err)
	}
	wantFile(t, env, "# mine\r\nOTHER=app-key\nANTHROPIC_API_KEY=user-key\n")
	wantFile(t, config, "# mine\nmodels:\n  - {name: é app-key, apiKey: &k \"${{ secrets.ANTHROPIC_API_KEY }}\"}   # app-key\n  - name: b\n    apiKey: \"${{ secrets.ANTHROPIC_API_KEY }}\"\n  - apiKey: *k\n  - apiKey: user-key\n  - apiKey: app-key-2\n")
	if info, err := os.Stat(config); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o640) {
		t.Fatalf("config permissions = %v, %v", info.Mode(), err)
	}
	if keys, err := providerkeys.Load(store); err != nil || len(keys) != 0 {
		t.Fatalf("keys after removal = %v, %v", keys, err)
	}
}

func TestRemoveProviderKeyClearsGeminiCopy(t *testing.T) {
	stubDeviceEnvironment(t)
	_, dir := keyCopyHomes(t)
	env := filepath.Join(dir, ".env")
	writeKeyFile(t, env, "# mine\nPROJECT=demo\n")
	svc := NewWithAgentResolver(foundExecutable("gemini"), nil, nil, t.TempDir())
	if _, err := svc.StartLogin(t.Context(), "gemini", "gemini_api_key", "app-key"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RemoveProviderKey(t.Context(), "GEMINI_API_KEY", ""); err != nil {
		t.Fatal(err)
	}
	wantFile(t, env, "# mine\nPROJECT=demo\n")
}

func TestRemoveProviderKeyLeavesFilesItsOwnPanelNeverWrote(t *testing.T) {
	stubDeviceEnvironment(t)
	continueDir, geminiDir := keyCopyHomes(t)
	if err := os.MkdirAll(filepath.Join(continueDir, "config.yaml"), 0o700); err != nil {
		t.Fatal(err)
	}
	svc := NewWithAgentResolver(nil, nil, nil, t.TempDir())
	for name, path := range map[string]string{"ANTHROPIC_API_KEY": filepath.Join(continueDir, ".env"), "GEMINI_API_KEY": filepath.Join(geminiDir, ".env")} {
		writeKeyFile(t, path, name+"=same-key\n")
		if _, err := svc.SaveProviderKey(context.Background(), name, "same-key", false); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.RemoveProviderKey(context.Background(), name, ""); err != nil {
			t.Fatal(err)
		}
		wantFile(t, path, name+"=same-key\n")
	}
}

func TestRemoveProviderKeyLeavesFilesForContinuesOwnKey(t *testing.T) {
	stubDeviceEnvironment(t)
	dir, _ := keyCopyHomes(t)
	t.Setenv("CONTINUE_API_KEY", "")
	env := filepath.Join(dir, ".env")
	writeKeyFile(t, env, "CONTINUE_API_KEY=app-key\n")
	if err := os.Mkdir(filepath.Join(dir, "config.yaml"), 0o700); err != nil {
		t.Fatal(err)
	}
	svc := NewWithAgentResolver(foundExecutable("cn"), nil, nil, t.TempDir())
	if _, err := svc.StartLogin(t.Context(), "continue", "env_CONTINUE_API_KEY", "app-key"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RemoveProviderKey(t.Context(), "CONTINUE_API_KEY", ""); err != nil {
		t.Fatal(err)
	}
	wantFile(t, env, "CONTINUE_API_KEY=app-key\n")
}

func TestContinueConfigWithoutKeyEditsOnlyTheKeyOrRefuses(t *testing.T) {
	const ref = "${{ secrets.K }}"
	long := strings.Repeat("x", 48)
	for name, tt := range map[string]struct{ before, want string }{
		"alias to an earlier model": {"models: [{apiKey: &k app-key}, {apiKey: app-key}, {apiKey: *k}] # app-key\n", "models: [{apiKey: &k \"" + ref + "\"}, {apiKey: \"" + ref + "\"}, {apiKey: *k}] # app-key\n"},
		"alias to another field":    {"models: [{name: &k app-key, apiKey: *k}]\n", ""},
		"merged defaults":           {"base: &b {apiKey: app-key}\nmodels: [{name: m, <<: *b}]\n", "base: &b {apiKey: \"" + ref + "\"}\nmodels: [{name: m, <<: *b}]\n"},
		"long key after an alias":   {"models: [{apiKey: &k " + long + "}, {apiKey: " + long + "}, {apiKey: *k}]\n", "models: [{apiKey: &k \"" + ref + "\"}, {apiKey: \"" + ref + "\"}, {apiKey: *k}]\n"},
		"before Continue 1.5.47":    {"models:\n  - uses: anthropic/m\n    with:\n      K: app-key # mine\n      OTHER: user-key\n", "models:\n  - uses: anthropic/m\n    with:\n      K: \"" + ref + "\" # mine\n      OTHER: user-key\n"},
		"NaN elsewhere":             {"custom: .nan\nmodels: [{apiKey: app-key}]\n", "custom: .nan\nmodels: [{apiKey: \"" + ref + "\"}]\n"},
		"wide characters":           {"models: [{name: éééééééé app-key, apiKey: app-key}]\n", "models: [{name: éééééééé app-key, apiKey: \"" + ref + "\"}]\n"},
		"escaped":                   {"models:\n  - apiKey: \"app\\x2dkey\"\n", ""},
		"unusual line breaks":       {"# a\u2028# b\u2028# c\nmodels:\n  - apiKey: app-key\n", ""},
		"broken without the key":    {"models: [\n", "models: [\n"},
		"broken with the key":       {"models: [{apiKey: app-key}\n", ""},
	} {
		got, err := continueConfigWithoutKey([]byte(tt.before), "K", func(v string) bool { return v == "app-key" || v == long })
		if (err != nil) != (tt.want == "") || string(got) != tt.want {
			t.Errorf("%s: got %q, %v; want %q", name, got, err, tt.want)
		}
	}
}

func TestRemoveProviderKeyClearsCopiesAOWroteEarlier(t *testing.T) {
	stubDeviceEnvironment(t)
	continueDir, geminiDir := keyCopyHomes(t)
	store := t.TempDir()
	svc := NewWithAgentResolver(foundExecutable("cn"), nil, nil, store)
	if _, err := svc.StartLoginWithModel(t.Context(), "continue", "env_ANTHROPIC_API_KEY", "old-key", "claude-new"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveProviderKey(t.Context(), "ANTHROPIC_API_KEY", "new-key", false); err != nil {
		t.Fatal(err)
	}
	const own = "ANTHROPIC_API_KEY=new-key\n"
	writeKeyFile(t, filepath.Join(continueDir, ".env"), "ANTHROPIC_API_KEY=old-key\n"+own)
	gemini := NewWithAgentResolver(foundExecutable("gemini"), nil, nil, store)
	if _, err := gemini.StartLogin(t.Context(), "gemini", "gemini_api_key", "app-key"); err != nil {
		t.Fatal(err)
	}
	if released, err := gemini.RecordSignIn(t.Context(), "gemini"); err != nil || released != "GEMINI_API_KEY" {
		t.Fatalf("RecordSignIn = %q, %v", released, err)
	}
	for name, file := range map[string]struct{ harness, path, left string }{"ANTHROPIC_API_KEY": {"continue", filepath.Join(continueDir, ".env"), own}, "GEMINI_API_KEY": {"gemini", filepath.Join(geminiDir, ".env"), ""}} {
		if _, err := svc.RemoveProviderKey(t.Context(), name, ""); err != nil {
			t.Fatal(err)
		}
		wantFile(t, file.path, file.left)
		if noted, err := providerkeys.NotedCopies(store, name, file.harness); err != nil || noted != nil {
			t.Fatalf("a removed key is still noted: %v", err)
		}
	}
}

func TestFailedPanelSaveDoesNotClaimTheUsersOwnCopy(t *testing.T) {
	stubDeviceEnvironment(t)
	continueDir, geminiDir := keyCopyHomes(t)
	writeKeyFile(t, filepath.Join(continueDir, "config.json"), "{}")
	writeKeyFile(t, filepath.Join(geminiDir, "settings.json"), "not json")
	store := t.TempDir()
	svc := NewWithAgentResolver(foundExecutable("cn"), nil, nil, store)
	if _, err := svc.StartLoginWithModel(t.Context(), "continue", "env_ANTHROPIC_API_KEY", "same-key", "claude-new"); err == nil {
		t.Fatal("saved into a legacy Continue setup")
	}
	gemini := NewWithAgentResolver(foundExecutable("gemini"), nil, nil, store)
	if _, err := gemini.StartLogin(t.Context(), "gemini", "gemini_api_key", "same-key"); err == nil {
		t.Fatal("saved beside invalid Gemini settings")
	}
	for name, path := range map[string]string{"ANTHROPIC_API_KEY": filepath.Join(continueDir, ".env"), "GEMINI_API_KEY": filepath.Join(geminiDir, ".env")} {
		writeKeyFile(t, path, name+"=same-key\n")
		if _, err := svc.SaveProviderKey(t.Context(), name, "same-key", false); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.RemoveProviderKey(t.Context(), name, ""); err != nil {
			t.Fatal(err)
		}
		wantFile(t, path, name+"=same-key\n")
	}
}
