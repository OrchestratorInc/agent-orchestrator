package agy

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var _ ports.AgentAuthChecker = (*Plugin)(nil)

// adcAuthEnv selects Agy's Application Default Credentials sign-in. Agy reads
// it from its process environment at startup; its own logout guidance is
// "run `unset AGY_ADC_AUTH` ... and restart the CLI".
const adcAuthEnv = "AGY_ADC_AUTH"

const (
	// Agy saves its Google account sign-in in the OS keyring under service
	// "gemini" and account "antigravity-unified" (1.6.1+) or legacy
	// "antigravity" (Credential Manager target "gemini:<account>" on Windows).
	keychainService        = "gemini"
	keychainUnifiedAccount = "antigravity-unified"
	keychainAccount        = "antigravity"
	// macOSSecurityExitItemNotFound is `security`'s errSecItemNotFound exit.
	macOSSecurityExitItemNotFound = 44
	keychainProbeTimeout          = 3 * time.Second
)

var keychainAccounts = []string{keychainUnifiedAccount, keychainAccount}

// Test seams for the local auth probe.
var (
	authGetenv         = os.Getenv
	authUserHomeDir    = os.UserHomeDir
	authGOOS           = runtime.GOOS
	keychainItemExists = keyringItemExists
	agyLoginStatusOK   = runAgyLoginStatus
)

// loginStatusProbeTimeout bounds `agy login --status`, which starts Agy's
// runtime before it answers (about a second). It stays well under the
// readiness check's 10s auth budget so a hung probe still leaves time for the
// Keychain fallback (keychainProbeTimeout) on the caller's context.
const loginStatusProbeTimeout = 5 * time.Second

// AuthStatus returns the plugin's local authentication status. Before 1.5.28
// Agy had no non-interactive status command, so the probe also reads the
// evidence each sign-in method leaves behind:
//
//   - ADC (AGY_ADC_AUTH inherited by the daemon, so every Agy launch uses
//     it): authorized when an ADC credentials file exists. Unauthorized only
//     when GOOGLE_APPLICATION_CREDENTIALS names a file that is missing or
//     empty, which ADC uses without falling back. Without either file it
//     stays unknown, because ADC can still come from the metadata server of
//     a Google Cloud host (Compute Engine, GKE, Cloud Run, Workstations).
//   - Google sign-in on macOS and Windows (Google account or Google Cloud
//     project): authorized when `agy login --status` (Agy 1.5.28+) exits 0.
//     Agy 1.5.30 moved its Keychain entry to the OS user's name, so its own
//     answer is asked first. Otherwise (an older Agy, or a signed-out or
//     failed check) authorized when Agy's
//     Keychain or Credential Manager entry exists. A missing entry stays
//     unknown because Agy falls back to
//     undocumented file-based token storage when the keyring is locked or
//     unavailable, and an unauthorized verdict would block agent switching
//     and reviewer launches.
//   - Elsewhere no local sign-in evidence is known, so an installed binary
//     counts as authorized and launch stays authoritative, as before.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	return localAuthStatus(ctx, binary)
}

func localAuthStatus(ctx context.Context, binary string) (ports.AgentAuthStatus, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if strings.TrimSpace(authGetenv(adcAuthEnv)) != "" {
		return adcAuthStatus(), nil
	}
	if authGOOS != "darwin" && authGOOS != "windows" {
		return ports.AgentAuthStatusAuthorized, nil
	}
	if binary != "" && agyLoginStatusOK(ctx, binary) {
		return ports.AgentAuthStatusAuthorized, nil
	}
	keyringCtx, cancel := context.WithTimeout(ctx, keychainProbeTimeout)
	defer cancel()
	for _, account := range keychainAccounts {
		found, err := keychainItemExists(keyringCtx, keychainService, account)
		if err != nil && ctx.Err() != nil {
			return ports.AgentAuthStatusUnknown, ctx.Err()
		}
		if err == nil && found {
			return ports.AgentAuthStatusAuthorized, nil
		}
		if keyringCtx.Err() != nil {
			break
		}
	}
	return ports.AgentAuthStatusUnknown, nil
}

// adcAuthStatus follows Google's Application Default Credentials lookup
// order: GOOGLE_APPLICATION_CREDENTIALS, gcloud's well-known file, then the
// metadata server. The metadata server is not probed, so an absent file is
// not proof of a missing sign-in.
func adcAuthStatus() ports.AgentAuthStatus {
	if path := strings.TrimSpace(authGetenv("GOOGLE_APPLICATION_CREDENTIALS")); path != "" {
		if nonEmptyRegularFile(path) {
			return ports.AgentAuthStatusAuthorized
		}
		return ports.AgentAuthStatusUnauthorized
	}
	if path := gcloudADCPath(); path != "" && nonEmptyRegularFile(path) {
		return ports.AgentAuthStatusAuthorized
	}
	return ports.AgentAuthStatusUnknown
}

func gcloudADCPath() string {
	const name = "application_default_credentials.json"
	if configDir := strings.TrimSpace(authGetenv("CLOUDSDK_CONFIG")); configDir != "" {
		return filepath.Join(configDir, name)
	}
	if authGOOS == "windows" {
		if appData := strings.TrimSpace(authGetenv("APPDATA")); appData != "" {
			return filepath.Join(appData, "gcloud", name)
		}
		return ""
	}
	home, err := authUserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".config", "gcloud", name)
}

func nonEmptyRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

// runAgyLoginStatus reports whether `agy login --status` says Agy is signed
// in: it exits 0 then and 1 when signed out. An older Agy without the command
// exits otherwise, which, like a timeout, is not proof either way.
func runAgyLoginStatus(ctx context.Context, binary string) bool {
	ctx, cancel := context.WithTimeout(ctx, loginStatusProbeTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, binary, "login", "--status") //nolint:gosec // fixed argv on the resolved Agy binary.
	return cmd.Run() == nil
}

// keyringItemExists looks up Agy's keyring entry in the platform's store.
func keyringItemExists(ctx context.Context, service, account string) (bool, error) {
	if authGOOS == "windows" {
		return windowsCredentialExists(ctx, service+":"+account)
	}
	return macOSKeychainItemExists(ctx, service, account)
}

// macOSKeychainItemExists checks for a generic-password item by attributes
// only. Without -g/-w, `security` never reads the secret, so the lookup does
// not trigger a Keychain access prompt.
func macOSKeychainItemExists(ctx context.Context, service, account string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, keychainProbeTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, "/usr/bin/security", "find-generic-password", "-s", service, "-a", account) //nolint:gosec // fixed argv; no user input.
	err := cmd.Run()
	if err == nil {
		return true, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == macOSSecurityExitItemNotFound {
		return false, nil
	}
	return false, err
}

// windowsCredentialExists checks Credential Manager for a generic credential
// by target name. `cmdkey /list` prints names and users only, never the
// secret, and exits 0 whether or not the target exists, so the listing itself
// decides.
func windowsCredentialExists(ctx context.Context, target string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, keychainProbeTimeout)
	defer cancel()
	root := strings.TrimSpace(authGetenv("SystemRoot"))
	if root == "" {
		root = `C:\Windows`
	}
	cmd := aoprocess.CommandContext(ctx, filepath.Join(root, "System32", "cmdkey.exe"), "/list:"+target) //nolint:gosec // fixed argv; target is a package constant.
	out, err := cmd.Output()
	if err != nil {
		return false, err
	}
	return cmdkeyListsTarget(string(out), target), nil
}

// cmdkeyListsTarget reports whether a `cmdkey /list:<target>` listing holds
// target. Labels are localized, so it matches a line whose last field is the
// target name itself ("Target: gemini:antigravity", or the
// "LegacyGeneric:target=" form of an unfiltered listing). The first line
// repeats the filter ("... for gemini:antigravity:") and is skipped.
func cmdkeyListsTarget(out, target string) bool {
	header := true
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if header {
			header = false
			continue
		}
		name := fields[len(fields)-1]
		if i := strings.LastIndex(strings.ToLower(name), "target="); i >= 0 {
			name = name[i+len("target="):]
		}
		if strings.EqualFold(name, target) {
			return true
		}
	}
	return false
}
