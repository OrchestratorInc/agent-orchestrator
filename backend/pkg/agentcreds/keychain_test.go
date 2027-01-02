package agentcreds

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"
)

func TestKeychainUsesAccountConfigDirectory(t *testing.T) {
	for _, tc := range []struct {
		name      string
		env       map[string]string
		configDir string
		service   string
	}{
		{"config environment", map[string]string{"CLAUDE_CONFIG_DIR": "/accounts/team"}, "", "Claude Code-credentials-542298b1"},
		{"config override", nil, "/accounts/team", "Claude Code-credentials-542298b1"},
		{"secure storage override", map[string]string{"CLAUDE_CONFIG_DIR": "/accounts/team", "CLAUDE_SECURESTORAGE_CONFIG_DIR": "/accounts/max"}, "", "Claude Code-credentials-793ccf24"},
		{"exact path text", map[string]string{"CLAUDE_SECURESTORAGE_CONFIG_DIR": "/accounts/team/../team"}, "", "Claude Code-credentials-f1da4ba3"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cred, fingerprint, found := ResolveLocalWithFingerprint(context.Background(), ProviderFirstParty, ResolveOptions{
				Env: envFrom(tc.env), ConfigDir: tc.configDir, GOOS: "darwin", AllowKeychain: true,
				Runner: func(_ context.Context, _ string, args ...string) ([]byte, error) {
					if args[2] == tc.service {
						return []byte(`{"claudeAiOauth":{"accessToken":"account-token"}}`), nil
					}
					return nil, errors.New("item not found")
				},
			})
			if !found || cred.Secret != "" || fingerprint != planFingerprint("account-token") || cred.Source != "keychain" {
				t.Fatalf("account credential resolved = %v, source = %q", found, cred.Source)
			}
		})
	}
}

func TestAccountKeychainDoesNotFallBackToComputerLogin(t *testing.T) {
	_, found := ResolveLocal(context.Background(), ProviderFirstParty, ResolveOptions{
		Env: envFrom(map[string]string{"CLAUDE_CONFIG_DIR": "/accounts/team"}), GOOS: "darwin", AllowKeychain: true,
		Runner: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			if args[2] == "Claude Code-credentials" || args[2] == "Claude Code" {
				t.Error("account lookup read the computer's credential")
				return []byte(`{"accessToken":"computer-token"}`), nil
			}
			return nil, errors.New("item not found")
		},
	})
	if found {
		t.Fatal("a missing account login must not resolve another account's token")
	}
}

// securityExit is a `security` failure with its exit status.
type securityExit int

func (e securityExit) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e securityExit) ExitCode() int { return int(e) }

// fakeKeychain answers like `security`: items are listed least recently written
// first, a lookup without -a returns the first one for the service, and a miss
// exits 44.
func fakeKeychain(items ...[3]string) commandRunner {
	return func(_ context.Context, _ string, args ...string) ([]byte, error) {
		service := args[slices.Index(args, "-s")+1]
		account := ""
		if at := slices.Index(args, "-a"); at >= 0 {
			account = args[at+1]
		}
		for _, item := range items {
			if item[0] == service && (account == "" || item[1] == account) {
				return []byte(item[2]), nil
			}
		}
		return nil, securityExit(keychainExitItemNotFound)
	}
}

func TestKeychainPrefersClaudeCodeAccountOverOlderItem(t *testing.T) {
	const service = "Claude Code-credentials"
	current := [3]string{service, "someone", `{"claudeAiOauth":{"accessToken":"current-token"}}`}
	for _, tc := range []struct {
		name  string
		stale string
	}{
		{"stale item holds no token", `{"mcpOAuth":{"server":{"clientId":"id"}}}`},
		{"stale item holds an old token", `{"claudeAiOauth":{"accessToken":"stale-token"}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cred, fingerprint, found := ResolveLocalWithFingerprint(context.Background(), ProviderFirstParty, ResolveOptions{
				Env: envFrom(map[string]string{"USER": "someone"}), GOOS: "darwin", AllowKeychain: true,
				Runner: fakeKeychain([3]string{service, "unknown", tc.stale}, current),
			})
			if !found || cred.Secret != "" || fingerprint != planFingerprint("current-token") {
				t.Fatalf("credential resolved = %v, secret = %q", found, cred.Secret)
			}
		})
	}
}

func TestKeychainStillReadsItemFiledUnderAnotherAccount(t *testing.T) {
	cred, fingerprint, found := ResolveLocalWithFingerprint(context.Background(), ProviderFirstParty, ResolveOptions{
		Env: envFrom(map[string]string{"USER": "someone"}), GOOS: "darwin", AllowKeychain: true,
		Runner: fakeKeychain([3]string{"Claude Code-credentials", "unknown", `{"claudeAiOauth":{"accessToken":"only-token"}}`}),
	})
	if !found || cred.Secret != "" || fingerprint != planFingerprint("only-token") {
		t.Fatalf("credential resolved = %v, secret = %q", found, cred.Secret)
	}
}

// A signed-out account item is Claude Code's answer; another account's token
// must not stand in for it.
func TestKeychainDoesNotReplaceAccountItemWithAnotherAccounts(t *testing.T) {
	_, found := ResolveLocal(context.Background(), ProviderFirstParty, ResolveOptions{
		Env: envFrom(map[string]string{"USER": "someone"}), GOOS: "darwin", AllowKeychain: true,
		Runner: fakeKeychain(
			[3]string{"Claude Code-credentials", "unknown", `{"claudeAiOauth":{"accessToken":"stale-token"}}`},
			[3]string{"Claude Code-credentials", "someone", `{"mcpOAuth":{}}`},
		),
	})
	if found {
		t.Fatal("resolved another account's credential over the account's own item")
	}
}

func TestKeychainAccountFollowsClaudeCodeRule(t *testing.T) {
	for _, tc := range []struct{ user, want string }{
		{"someone", "someone"},
		{"first.last-1_x", "first.last-1_x"},
		{"has space", keychainFallbackAccount},
	} {
		if got := keychainAccount(ResolveOptions{Env: envFrom(map[string]string{"USER": tc.user})}); got != tc.want {
			t.Errorf("USER=%q account = %q, want %q", tc.user, got, tc.want)
		}
	}
}

// Only a missing item may widen the lookup. Asking again after a read that
// failed could prompt a second time or return the stale item.
func TestKeychainDoesNotWidenLookupAfterAccountReadFails(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"prompt denied", securityExit(51)},
		{"not an exit status", errors.New("security could not start")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stale := fakeKeychain([3]string{"Claude Code-credentials", "unknown", `{"claudeAiOauth":{"accessToken":"stale-token"}}`})
			var unscoped []string
			_, found := ResolveLocal(context.Background(), ProviderFirstParty, ResolveOptions{
				Env: envFrom(map[string]string{"USER": "someone"}), GOOS: "darwin", AllowKeychain: true,
				Runner: func(ctx context.Context, name string, args ...string) ([]byte, error) {
					if slices.Contains(args, "-a") {
						return nil, tc.err
					}
					unscoped = append(unscoped, args[2])
					return stale(ctx, name, args...)
				},
			})
			if found || len(unscoped) != 0 {
				t.Fatalf("found = %v, lookups without an account = %v", found, unscoped)
			}
		})
	}
}

// The real runner reports a miss through *exec.ExitError, not the test double.
func TestKeychainItemMissingRecognizesARealExitStatus(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	for _, tc := range []struct {
		script string
		want   bool
	}{{"exit 44", true}, {"exit 51", false}} {
		err := exec.Command("sh", "-c", tc.script).Run()
		if got := keychainItemMissing(err); got != tc.want {
			t.Errorf("%s: missing = %v, want %v (err = %v)", tc.script, got, tc.want, err)
		}
	}
	if keychainItemMissing(nil) {
		t.Error("no error reported as a missing item")
	}
}

// `security -w` prints a value as hex when it is not plain printable text, and
// a value that is not a credential must never be sent anywhere.
func TestKeychainValueFormats(t *testing.T) {
	const pretty = "{\n  \"claudeAiOauth\": {\n    \"accessToken\": \"sk-ant-oat01-access\",\n    \"refreshToken\": \"sk-ant-ort01-refresh\"\n  }\n}"
	for _, tc := range []struct {
		name, service, value, wantSecret string
		wantKind                         Kind
	}{
		{"compact JSON", "Claude Code-credentials", `{"claudeAiOauth":{"accessToken":"sk-ant-oat01-access"}}`, "sk-ant-oat01-access", KindOAuthToken},
		{"pretty JSON printed as hex", "Claude Code-credentials", hex.EncodeToString([]byte(pretty)) + "\n", "sk-ant-oat01-access", KindOAuthToken},
		{"bare token", "Claude Code-credentials", "sk-ant-oat01-bare\n", "sk-ant-oat01-bare", KindOAuthToken},
		{"bare token printed as hex", "Claude Code-credentials", hex.EncodeToString([]byte("sk-ant-oat01-bare\n")), "sk-ant-oat01-bare", KindOAuthToken},
		{"managed key", "Claude Code", "sk-ant-api03-managed", "sk-ant-api03-managed", KindAPIKey},
		{"API key in credentials item", "Claude Code-credentials", "sk-ant-api03-managed", "sk-ant-api03-managed", KindAPIKey},
		{"unrecognised value", "Claude Code-credentials", "not-a-credential", "", ""},
		{"unrecognised managed value", "Claude Code", "not-a-credential", "", ""},
		{"multi-line token printed as hex", "Claude Code-credentials", hex.EncodeToString([]byte("sk-ant-oat01-x\nrefresh: sk-ant-ort01-y")), "", ""},
		{"token with trailing text", "Claude Code-credentials", "sk-ant-oat01-x extra junk with spaces", "", ""},
		{"managed key with trailing text", "Claude Code", "sk-ant-api03-x\tnote", "", ""},
		{"JSON without a token", "Claude Code-credentials", hex.EncodeToString([]byte("{\n}")), "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cred, fingerprint, found := ResolveLocalWithFingerprint(context.Background(), ProviderFirstParty, ResolveOptions{
				// HOME is pinned so a miss cannot fall through to this machine's credentials file.
				Env:  envFrom(map[string]string{"USER": "someone", "HOME": t.TempDir()}),
				GOOS: "darwin", AllowKeychain: true,
				Runner: fakeKeychain([3]string{tc.service, "someone", tc.value}),
			})
			if tc.wantSecret == "" {
				if found {
					t.Fatalf("resolved %q from an unrecognised value", cred.Secret)
				}
				return
			}
			if tc.wantKind == KindOAuthToken {
				if !found || cred.Kind != KindOAuthToken || cred.Secret != "" || fingerprint != planFingerprint(tc.wantSecret) {
					t.Fatal("expected only a login fingerprint")
				}
				return
			}
			if !found || cred.Secret != tc.wantSecret || cred.Kind != tc.wantKind {
				t.Fatalf("resolved = %v, secret = %q, kind = %q", found, cred.Secret, cred.Kind)
			}
		})
	}
}

func TestClaudeRenewalCheckHonorsKeychainBeforeExpiredFile(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(`{"accessToken":"old","refreshToken":"refresh","expiresAt":1000}`), 0o600); err != nil {
		t.Fatal(err)
	}
	opts := ResolveOptions{GOOS: "darwin", AllowKeychain: true, Env: envFrom(map[string]string{"USER": "someone", "HOME": home}), Runner: fakeKeychain()}
	if !ClaudeRenewalPending(t.Context(), opts, time.Now()) {
		t.Fatal("missing keychain item should use expired file")
	}
	for _, service := range []string{keychainServiceCredentials, keychainServiceManagedKey} {
		for _, value := range []string{"sk-ant-api-fixture", `{"accessToken":"current"}`} {
			opts.Runner = fakeKeychain([3]string{service, "someone", value})
			if ClaudeRenewalPending(t.Context(), opts, time.Now()) {
				t.Errorf("stale file shadowed %s", service)
			}
		}
	}
}
