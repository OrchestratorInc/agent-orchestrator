package agentaccount

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// agy keeps the computer's own sign-in in the OS keyring (the Keychain,
// Credential Manager, the Secret Service): one login per computer, whatever
// folder agy runs with. agy.FileTokenEnv makes it keep the sign-in in this file
// of its --gemini_dir instead, the store agy already uses where no keyring
// exists, so each account folder holds a sign-in of its own.
const agyTokenFile = "antigravity-oauth-token" //nolint:gosec // a file name, not a credential

// agyUnifiedTokenFile is where agy 1.5.30 and later keep a file sign-in, with
// agyUnifiedSessionFile beside it. Older builds use agyTokenFile.
const (
	agyUnifiedTokenFile     = agyTokenFile + "-unified"
	agyUnifiedSessionFile   = agyUnifiedTokenFile + "-session"
	agyUnifiedSessionMarker = "antigravity-unified-session"
)

// agySignInFiles are every file a file sign-in leaves in a storage folder.
var agySignInFiles = []string{agyUnifiedTokenFile, agyUnifiedSessionFile, agyTokenFile}

// agyStorageDirs are where the terminal CLI and the ACP server keep their data.
// Each is a real folder of the account, because the sign-in file sits inside
// it; its shareable entries link to the computer's own.
var agyStorageDirs = []string{agy.CLIStorageDir, agy.ACPStorageDir}

// agyKnownShared are shared even before the computer's own folder has them, so
// a conversation started under one account resumes under every other.
var agyKnownShared = []string{"conversations", "brain", "annotations", "knowledge", "skills"}

// agySharedFiles are the storage folders' files that follow the computer: the
// user's settings, key bindings and prompt history. Any other file, such as a
// SQLite index whose journal could split between two folders, stays private.
var agySharedFiles = map[string]bool{"settings.json": true, "keybindings.json": true, "history.jsonl": true}

// agyPrivate stay inside the account's storage folders: its sign-in, caches
// (its plan's models and its first-run state), logs, crash reports, the
// presence of running instances and the updater's state.
var agyPrivate = map[string]bool{
	agyTokenFile: true, agyUnifiedTokenFile: true, agyUnifiedSessionFile: true, "cache": true, "log": true, "logs": true, "crashes": true,
	"presence": true, "updater": true, "tmp": true,
}

// agyTopPrivate are entries at the top of the computer's folder that name a
// login: the Google accounts Antigravity and the Gemini CLI signed in with.
var agyTopPrivate = map[string]bool{
	"google_accounts.json": true, "oauth_creds.json": true, agyUnifiedSessionMarker: true,
}

// agyCredentialName reports an entry whose name says it holds a credential,
// such as an MCP server's OAuth tokens. It is never shared.
func agyCredentialName(name string) bool {
	name = strings.ToLower(name)
	return strings.Contains(name, "oauth") || strings.Contains(name, "token") || strings.Contains(name, "cred")
}

// LaunchEnv points agy at home and keeps its sign-in in home's file.
func (*Agy) LaunchEnv(home string) map[string]string {
	if home == "" {
		return nil
	}
	return map[string]string{agy.GeminiHomeEnv: home, agy.FileTokenEnv: "true"}
}

// LoginArgv is agy itself: it asks for a Google sign-in when it has none.
func (a *Agy) LoginArgv(ctx context.Context) ([]string, error) {
	if a.Binary == nil {
		return nil, ports.ErrAgentBinaryNotFound
	}
	bin, err := a.Binary(ctx)
	if err != nil {
		return nil, err
	}
	return []string{bin}, nil
}

// HomeArgs names home on agy's command line. agy reads its folder from there
// only, so a sign-in in home passes it as well as LaunchEnv.
func (*Agy) HomeArgs(home string) []string {
	if home == "" {
		return nil
	}
	return []string{agy.GeminiDirFlag(home)}
}

// HarnessScoped is true: only agy launches run under an agy account. Other
// harnesses' sessions get none of its environment, so an `agy` run there keeps
// the computer's own login, and no account folder is set up for them.
func (*Agy) HarnessScoped() bool { return true }

// Logout removes home's file sign-in. agy signs out only from inside its own
// screen; the folder is AO's, and without the file agy is signed out there.
// The computer's own login is the user's to sign out in agy.
func (*Agy) Logout(_ context.Context, home string) error {
	if home == "" {
		return errors.New("sign out of agy's own login in agy")
	}
	info, err := os.Lstat(home)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.Errorf("agy account folder %q is not a real directory", home)
	}
	var errs []error
	for _, dir := range agyStorageDirs {
		dirPath := filepath.Join(home, dir)
		dirInfo, err := os.Lstat(dirPath)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
			errs = append(errs, errors.Errorf("agy storage folder %q is not a real directory", dirPath))
			continue
		}
		for _, name := range agySignInFiles {
			if err := os.Remove(filepath.Join(dirPath, name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
				errs = append(errs, err)
			}
		}
	}
	if err := os.Remove(filepath.Join(home, agyUnifiedSessionMarker)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// readAgySignIn reads the email agy records with a file sign-in in folder.
// found is false when folder has none. The token is only checked for presence.
func readAgySignIn(folder string) (identity domain.AgentAccountIdentityCheck, found bool, err error) {
	for _, dir := range agyStorageDirs {
		data, err := os.ReadFile(filepath.Join(folder, dir, agyUnifiedTokenFile))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return identity, true, errors.Errorf("read agy sign-in: %w", err)
		}
		return readAgyUnifiedSignIn(data), true, nil
	}
	for _, dir := range agyStorageDirs {
		data, err := os.ReadFile(filepath.Join(folder, dir, agyTokenFile))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return identity, true, errors.Errorf("read agy sign-in: %w", err)
		}
		var login struct {
			Token struct {
				AccessToken  string `json:"access_token"`
				RefreshToken string `json:"refresh_token"`
			} `json:"token"`
			IDToken      string `json:"id_token"`
			IDTokenEmail string `json:"id_token_email"`
		}
		// The parse error is not wrapped: its text could quote the file.
		if json.Unmarshal(data, &login) != nil {
			return identity, true, errors.New("read agy sign-in: the file is not agy's sign-in")
		}
		signedIn := login.Token.RefreshToken != "" || login.Token.AccessToken != ""
		email := login.IDTokenEmail
		if email == "" {
			email = jwtEmail(login.IDToken)
		}
		return domain.AgentAccountIdentityCheck{SignedIn: signedIn, LoggedIn: signedIn, Email: email}, true, nil
	}
	return identity, false, nil
}

// jwtEmail is the email claim of an ID token, unverified: it labels the
// account and is never trusted for anything else. Older agy versions record
// the ID token in place of id_token_email.
func jwtEmail(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) < 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return ""
	}
	var claims struct {
		Email string `json:"email"`
	}
	if json.Unmarshal(payload, &claims) != nil {
		return ""
	}
	return claims.Email
}

// Prepare shares the computer's own agy folder with home, except what names a
// login and the private parts of agy's storage folders. Conversations, brain
// files, skills, settings and MCP config follow every account, so a
// conversation resumes under any of them. Any failure is
// ErrAgentAccountUnshared: the folder would keep history of its own, so no
// launch runs there until a later Prepare links it.
func (a *Agy) Prepare(home string) error {
	if home == "" {
		return nil
	}
	err := a.prepare(filepath.Clean(home))
	if err == nil || errors.Is(err, ports.ErrAgentAccountUnshared) {
		return err
	}
	return errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, err)
}

func checkAgyPrivateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.Errorf("agy private folder %q is not a real directory", path)
	}
	return nil
}

func (a *Agy) prepare(home string) error {
	if a.DeviceHome == "" {
		return errors.Errorf("%w: the computer's own agy folder is unknown", ports.ErrAgentAccountUnshared)
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return err
	}
	if err := checkAgyPrivateDir(home); err != nil {
		return err
	}
	for _, dir := range agyStorageDirs {
		account := filepath.Join(home, dir)
		if err := os.MkdirAll(account, 0o700); err != nil {
			return err
		}
		if err := checkAgyPrivateDir(account); err != nil {
			return err
		}
		if err := checkAgyPrivateDir(filepath.Join(account, "cache")); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	errs := []error{
		unlinkSharedMarker(home),
		shareAgyEntries(home, a.DeviceHome, nil, func(name string, _ bool) bool {
			lower := strings.ToLower(name)
			return !slices.Contains(agyStorageDirs, lower) && !agyTopPrivate[lower] && !agyCredentialName(name) && !strings.HasSuffix(name, ".tmp")
		}),
	}
	for _, dir := range agyStorageDirs {
		account, device := filepath.Join(home, dir), filepath.Join(a.DeviceHome, dir)
		errs = append(errs, shareAgyEntries(account, device, agyKnownShared, func(name string, dir bool) bool {
			return !agyPrivate[strings.ToLower(name)] && !agyCredentialName(name) && (dir || agySharedFiles[name])
		}))
		carryOnboarding(device, account)
	}
	errs = append(errs, shareSignInWithACP(home))
	return errors.Join(errs...)
}

// shareAgyEntries links into account each known directory and each entry of
// device that share allows.
func shareAgyEntries(account, device string, known []string, share func(name string, dir bool) bool) error {
	names := map[string]bool{} // name -> whether it is a file
	for _, name := range known {
		names[name] = false
	}
	entries, err := os.ReadDir(device)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	for _, entry := range entries {
		if _, ok := names[entry.Name()]; !ok && share(entry.Name(), entry.IsDir()) {
			names[entry.Name()] = !entry.IsDir()
		}
	}
	pruneDangling(account, device, names)
	errs := make([]error, 0, len(names))
	for name, file := range names {
		errs = append(errs, linkShared(account, device, name, file, false))
	}
	return errors.Join(errs...)
}

// carryOnboarding marks agy's first-run screens done in account when they are
// done on the computer. The choices made there live with the Google account;
// the file only records that they were shown. Without it, agy opens a moved
// conversation on its theme picker.
func carryOnboarding(device, account string) {
	done := func(path string) ([]byte, bool) {
		var state struct {
			OnboardingComplete bool `json:"onboardingComplete"`
		}
		data, err := os.ReadFile(path)
		return data, err == nil && json.Unmarshal(data, &state) == nil && state.OnboardingComplete
	}
	data, ok := done(filepath.Join(device, "cache", "onboarding.json"))
	dst := filepath.Join(account, "cache", "onboarding.json")
	if _, already := done(dst); !ok || already {
		return
	}
	if os.MkdirAll(filepath.Dir(dst), 0o700) == nil {
		_ = writeIfChanged(dst, data)
	}
}

// shareSignInWithACP links the ACP server's sign-in files to the terminal
// CLI's within the account, so a Chat session on the account finds the
// sign-in made in its terminal whichever storage folder agy reads it from.
// A file the terminal has not written is skipped; a link that cannot be made
// is returned, so the folder is not reported ready without it.
func shareSignInWithACP(home string) error {
	var errs []error
	for _, name := range agySignInFiles {
		cli := filepath.Join(home, agy.CLIStorageDir, name)
		acp := filepath.Join(home, agy.ACPStorageDir, name)
		if _, err := os.Stat(cli); err != nil {
			continue
		}
		if _, err := os.Lstat(acp); errors.Is(err, fs.ErrNotExist) {
			// Another launch preparing the account may have made it first.
			err := os.Symlink(cli, acp)
			switch {
			case err == nil, errors.Is(err, fs.ErrExist):
			case needsDeveloperMode(err):
				errs = append(errs, errors.Errorf("link %s: %w: %w", name, ports.ErrAgentAccountNeedsDeveloperMode, err))
			default:
				errs = append(errs, errors.Errorf("link %s: %w", name, err))
			}
		}
	}
	return errors.Join(errs...)
}

// readAgyUnifiedSignIn reads agy 1.5.30's sign-in file. Its format is not
// documented, so a non-empty file counts as a sign-in (agy writes it only
// once the token exchange succeeds), and the email is read when the file
// uses the older file's JSON shape.
func readAgyUnifiedSignIn(data []byte) domain.AgentAccountIdentityCheck {
	signedIn := len(bytes.TrimSpace(data)) > 0
	var login struct {
		IDToken      string `json:"id_token"`
		IDTokenEmail string `json:"id_token_email"`
	}
	if json.Unmarshal(data, &login) != nil {
		return domain.AgentAccountIdentityCheck{SignedIn: signedIn, LoggedIn: signedIn}
	}
	email := login.IDTokenEmail
	if email == "" {
		email = jwtEmail(login.IDToken)
	}
	return domain.AgentAccountIdentityCheck{SignedIn: signedIn, LoggedIn: signedIn, Email: email}
}

func unlinkSharedMarker(home string) error {
	link := filepath.Join(home, agyUnifiedSessionMarker)
	info, err := os.Lstat(link)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return nil
	}
	if err := os.Remove(link); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
