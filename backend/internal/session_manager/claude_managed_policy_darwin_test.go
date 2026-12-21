//go:build darwin

package sessionmanager

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/pricing"
)

func overrideClaudeManagedPlistPaths(t *testing.T, paths []string) {
	t.Helper()
	previous := claudeManagedPlistPaths
	claudeManagedPlistPaths = func() []string { return paths }
	t.Cleanup(func() { claudeManagedPlistPaths = previous })
}

func TestEffectiveClaudeManagedPlistDarwin(t *testing.T) {
	for _, tc := range []struct {
		name string
		want bool
	}{
		{name: "", want: false},
		{name: ".", want: false},
		{name: "..", want: false},
		{name: "alice/bob", want: false},
		{name: "alice\nbob", want: false},
		{name: "alice\x7fbob", want: false},
		{name: "alice", want: true},
	} {
		if got := isSafeManagedPrefUsername(tc.name); got != tc.want {
			t.Fatalf("isSafeManagedPrefUsername(%q) = %v, want %v", tc.name, got, tc.want)
		}
	}

	t.Run("missing plists return absent", func(t *testing.T) {
		dir := t.TempDir()
		overrideClaudeManagedPlistPaths(t, []string{
			filepath.Join(dir, "user", claudeManagedPlistFileName),
			filepath.Join(dir, claudeManagedPlistFileName),
		})
		admin, userPolicy := readOSClaudeManagedPolicy(context.Background())
		if admin.unreadable || admin.hasPolicyContent || len(admin.env) != 0 || userPolicy.unreadable || len(userPolicy.env) != 0 {
			t.Fatalf("missing plists = admin=%+v user=%+v, want empty", admin, userPolicy)
		}
	})

	t.Run("xml plist top-level env resolves gateway route", func(t *testing.T) {
		dir := t.TempDir()
		plistPath := filepath.Join(dir, claudeManagedPlistFileName)
		xml := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>env</key>
  <dict>
    <key>ANTHROPIC_BASE_URL</key>
    <string>https://api.z.ai/v1</string>
  </dict>
</dict></plist>`
		if err := os.WriteFile(plistPath, []byte(xml), 0o600); err != nil {
			t.Fatal(err)
		}
		overrideClaudeManagedSettingsDir(t, t.TempDir())
		overrideClaudeOSManagedPolicy(t, readOSClaudeManagedPolicy)
		overrideClaudeManagedPlistPaths(t, []string{plistPath})
		t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
		t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
		t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
		t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
		t.Setenv("ANTHROPIC_BASE_URL", "")

		if got := resolveClaudeChatBillingRoute(context.Background(), nil, t.TempDir()); got != "zai" {
			t.Fatalf("resolveClaudeChatBillingRoute = %q, want zai", got)
		}
	})

	t.Run("binary plist Settings JSON string resolves gateway route", func(t *testing.T) {
		dir := t.TempDir()
		plistPath := filepath.Join(dir, claudeManagedPlistFileName)
		xml := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Settings</key>
  <string>{"env":{"ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1"}}</string>
</dict></plist>`
		if err := os.WriteFile(plistPath, []byte(xml), 0o600); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command(claudePlutilPath, "-convert", "binary1", plistPath).CombinedOutput(); err != nil {
			t.Fatalf("plutil binary1: %v (%s)", err, out)
		}
		overrideClaudeManagedSettingsDir(t, t.TempDir())
		overrideClaudeOSManagedPolicy(t, readOSClaudeManagedPolicy)
		overrideClaudeManagedPlistPaths(t, []string{plistPath})
		t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
		t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
		t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
		t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
		t.Setenv("ANTHROPIC_BASE_URL", "")

		if got := resolveClaudeChatBillingRoute(context.Background(), nil, t.TempDir()); got != pricing.UnidentifiedBillingRoute {
			t.Fatalf("resolveClaudeChatBillingRoute = %q, want %q", got, pricing.UnidentifiedBillingRoute)
		}
	})

	t.Run("per-user plist precedence and empty fallthrough", func(t *testing.T) {
		dir := t.TempDir()
		userPlist := filepath.Join(dir, "user.plist")
		devicePlist := filepath.Join(dir, "device.plist")
		deviceXML := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>env</key>
  <dict><key>ANTHROPIC_BASE_URL</key><string>https://api.z.ai/v1</string></dict>
</dict></plist>`
		emptyXML := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict/></plist>`
		if err := os.WriteFile(userPlist, []byte(emptyXML), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(devicePlist, []byte(deviceXML), 0o600); err != nil {
			t.Fatal(err)
		}
		overrideClaudeManagedPlistPaths(t, []string{userPlist, devicePlist})
		admin, _ := readOSClaudeManagedPolicy(context.Background())
		if admin.unreadable || admin.env["ANTHROPIC_BASE_URL"] != "https://api.z.ai/v1" {
			t.Fatalf("empty per-user plist fallthrough = %+v, want device zai URL", admin)
		}

		userPolicyXML := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>disableTelemetry</key><true/>
</dict></plist>`
		if err := os.WriteFile(userPlist, []byte(userPolicyXML), 0o600); err != nil {
			t.Fatal(err)
		}
		admin, _ = readOSClaudeManagedPolicy(context.Background())
		if admin.unreadable || !admin.hasPolicyContent || len(admin.env) != 0 {
			t.Fatalf("non-empty per-user plist = %+v, want per-user policy shadowing device plist", admin)
		}
	})

	t.Run("unparseable or unconvertible plist resolves to unidentified", func(t *testing.T) {
		for _, tc := range []struct {
			name  string
			setup func(t *testing.T, dir string) string
		}{
			{
				name: "corrupt plist",
				setup: func(t *testing.T, dir string) string {
					p := filepath.Join(dir, "corrupt.plist")
					if err := os.WriteFile(p, []byte("not a plist"), 0o600); err != nil {
						t.Fatal(err)
					}
					return p
				},
			},
			{
				name: "unconvertible date value",
				setup: func(t *testing.T, dir string) string {
					p := filepath.Join(dir, "date.plist")
					xml := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>updatedAt</key><date>2026-01-01T00:00:00Z</date>
  <key>env</key><dict><key>ANTHROPIC_BASE_URL</key><string>https://gateway.corp.example/v1</string></dict>
</dict></plist>`
					if err := os.WriteFile(p, []byte(xml), 0o600); err != nil {
						t.Fatal(err)
					}
					return p
				},
			},
			{
				name: "directory instead of regular file",
				setup: func(t *testing.T, dir string) string {
					p := filepath.Join(dir, "dir.plist")
					if err := os.Mkdir(p, 0o755); err != nil {
						t.Fatal(err)
					}
					return p
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				plistPath := tc.setup(t, t.TempDir())
				overrideClaudeManagedSettingsDir(t, t.TempDir())
				overrideClaudeOSManagedPolicy(t, readOSClaudeManagedPolicy)
				overrideClaudeManagedPlistPaths(t, []string{plistPath})
				t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
				t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
				t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
				t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
				t.Setenv("ANTHROPIC_BASE_URL", "")

				if got := resolveClaudeChatBillingRoute(context.Background(), nil, t.TempDir()); got != pricing.UnidentifiedBillingRoute {
					t.Fatalf("resolveClaudeChatBillingRoute = %q, want %q", got, pricing.UnidentifiedBillingRoute)
				}
			})
		}
	})
}
