package agy

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// The storage roots under GEMINI_HOME where the ACP server and the terminal
// CLI keep their conversations, settings, and brain files.
const (
	ACPStorageDir = "antigravity-acp"
	CLIStorageDir = "antigravity-cli"
)

// GeminiHomeEnv names agy's folder in a launch's environment. agy itself
// reads its folder only from its flag, so AO passes this variable as that flag
// (GeminiDirFlag, or `agy acp --gemini-dir`).
const GeminiHomeEnv = "GEMINI_HOME"

// FileTokenEnv makes agy keep its sign-in in a file of its folder instead of
// the OS keyring, so each folder can hold a sign-in of its own.
const FileTokenEnv = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" //nolint:gosec // a variable name, not a credential

// SignInFile is agy's sign-in where it has no OS keyring to use. It sits in
// the storage folder agy runs with. UnifiedSignInFile replaces it in agy
// 1.5.30 and later, with UnifiedSignInSessionFile beside it.
const (
	SignInFile               = "antigravity-oauth-token" //nolint:gosec // a file name, not a credential
	UnifiedSignInFile        = SignInFile + "-unified"
	UnifiedSignInSessionFile = UnifiedSignInFile + "-session"
)

// SignInFiles are every file a file sign-in leaves in a storage folder.
var SignInFiles = []string{UnifiedSignInFile, UnifiedSignInSessionFile, SignInFile}

// ShareSignInWithACP links the ACP folder's sign-in files to the terminal
// CLI's, and removes those links once the terminal is signed out.
//
// agy renews a sign-in by renaming a new file over the link, but leaves the
// session file's link, so a sign-in file beside that link is a renewed copy.
// Any other session file means a sign-in made in the ACP folder: leave it alone.
// agy ignores a unified sign-in without a session file, and reads SignInFile
// only where there is no complete unified one.
func ShareSignInWithACP(geminiHome string) error {
	shareSignInMu.Lock()
	defer shareSignInMu.Unlock()
	geminiHome, err := filepath.Abs(geminiHome)
	if err != nil {
		return err
	}
	cliDir, acpDir := filepath.Join(geminiHome, CLIStorageDir), filepath.Join(geminiHome, ACPStorageDir)
	share := func(name string, signedIn, replaceCopy bool) error {
		if err := shareSignInFile(filepath.Join(cliDir, name), filepath.Join(acpDir, name), signedIn, replaceCopy); err != nil {
			return errors.Errorf("link %s: %w", name, err)
		}
		return nil
	}
	var errs []error
	if signedIn, err := fileExists(filepath.Join(cliDir, SignInFile)); err == nil {
		errs = append(errs, share(SignInFile, signedIn, false))
	}

	signedIn, err := fileExists(filepath.Join(cliDir, UnifiedSignInFile))
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	hasSession, err := fileExists(filepath.Join(cliDir, UnifiedSignInSessionFile))
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	session := filepath.Join(acpDir, UnifiedSignInSessionFile)
	shared := linksTo(session, filepath.Join(cliDir, UnifiedSignInSessionFile))
	if _, err := os.Lstat(session); err == nil && !shared {
		return errors.Join(errs...)
	}
	// The session file's link goes last: it is what marks a copy as one.
	if err := share(UnifiedSignInFile, signedIn, shared || signedIn && hasSession); err != nil {
		return errors.Join(append(errs, err)...)
	}
	return errors.Join(append(errs, share(UnifiedSignInSessionFile, signedIn && hasSession, false))...)
}

var shareSignInMu sync.Mutex

// shareSignInFile replaces or removes a regular file at acp only if replaceCopy.
func shareSignInFile(cli, acp string, signedIn, replaceCopy bool) error {
	info, err := os.Lstat(acp)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err == nil {
		linked := linksTo(acp, cli)
		terminal, err := os.Stat(cli)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		isCopy := replaceCopy && info.Mode().IsRegular() && (err != nil || !os.SameFile(terminal, info))
		if !linked && !isCopy || linked && signedIn {
			return nil
		}
		if !signedIn {
			return os.Remove(acp)
		}
		if err == nil && !terminal.Mode().IsRegular() {
			return errors.Errorf("%s is not a regular file", cli)
		}
		// Stat also succeeds on a file this user may not read.
		file, err := os.Open(cli)
		if err != nil {
			return err
		}
		_ = file.Close()
	}
	if !signedIn {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(acp), 0o700); err != nil {
		return err
	}
	link := acp + ".ao-link"
	if err := os.Remove(link); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.Symlink(cli, link); err != nil {
		return err
	}
	if err := os.Rename(link, acp); err != nil {
		_ = os.Remove(link)
		return err
	}
	return nil
}

// linksTo also accepts another name of path's folder, and a path that is gone.
func linksTo(link, path string) bool {
	target, err := os.Readlink(link)
	if err != nil || filepath.Base(target) != filepath.Base(path) {
		return false
	}
	if target == path {
		return true
	}
	targetDir, targetErr := os.Stat(filepath.Dir(target))
	pathDir, pathErr := os.Stat(filepath.Dir(path))
	return targetErr == nil && pathErr == nil && os.SameFile(targetDir, pathDir)
}

func fileExists(path string) (bool, error) {
	_, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// GeminiHome resolves Antigravity's storage directory (~/.gemini or $GEMINI_HOME).
func GeminiHome(env map[string]string) (string, error) {
	if dir := strings.TrimSpace(env[GeminiHomeEnv]); dir != "" {
		return dir, nil
	}
	if dir := strings.TrimSpace(os.Getenv(GeminiHomeEnv)); dir != "" {
		return dir, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", errors.Errorf("resolve user home directory: %w", err)
	}
	return filepath.Join(home, ".gemini"), nil
}

// BridgeConversationToCLI ensures Antigravity conversation files created in
// antigravity-acp are accessible to antigravity-cli under geminiHome.
func BridgeConversationToCLI(geminiHome, conversationID string) error {
	id := strings.TrimSpace(conversationID)
	if id == "" {
		return nil
	}
	srcDir := filepath.Join(geminiHome, ACPStorageDir)
	dstDir := filepath.Join(geminiHome, CLIStorageDir)
	return bridgeConversation(srcDir, dstDir, id)
}

// BridgeConversationToACP ensures Antigravity conversation files created in
// antigravity-cli are accessible to antigravity-acp under geminiHome.
func BridgeConversationToACP(geminiHome, conversationID string) error {
	id := strings.TrimSpace(conversationID)
	if id == "" {
		return nil
	}
	srcDir := filepath.Join(geminiHome, CLIStorageDir)
	dstDir := filepath.Join(geminiHome, ACPStorageDir)
	return bridgeConversation(srcDir, dstDir, id)
}

func validConversationID(id string) bool {
	return id != "" && id != "." && id != ".." && filepath.Base(id) == id && !strings.ContainsAny(id, `/\\`)
}

func bridgeConversation(srcDir, dstDir, conversationID string) error {
	if !validConversationID(conversationID) {
		return errors.Errorf("invalid Antigravity conversation id %q", conversationID)
	}
	// The caller must invoke this only after the source process is stopped. Copy
	// SQLite's database and sidecars together; hardlinks would let later writes
	// from one interface silently mutate the other interface's database.
	srcDB := filepath.Join(srcDir, "conversations", conversationID+".db")
	if _, err := os.Stat(srcDB); err != nil {
		return errors.Errorf("find source conversation database %s: %w", conversationID, err)
	}
	for _, suffix := range []string{".db", ".db-wal", ".db-shm", ".db-journal", ".meta"} {
		src := filepath.Join(srcDir, "conversations", conversationID+suffix)
		dst := filepath.Join(dstDir, "conversations", conversationID+suffix)
		if err := copyIfPresent(src, dst); err != nil {
			return errors.Errorf("bridge conversation file %s: %w", filepath.Base(src), err)
		}
	}
	srcBrain := filepath.Join(srcDir, "brain", conversationID)
	dstBrain := filepath.Join(dstDir, "brain", conversationID)
	if info, err := os.Stat(srcBrain); err == nil && info.IsDir() {
		if err := syncBrainDir(srcBrain, dstBrain); err != nil {
			return errors.Errorf("bridge conversation brain %s: %w", conversationID, err)
		}
	} else if os.IsNotExist(err) {
		if err := removeBrainDir(dstBrain); err != nil {
			return errors.Errorf("clean destination conversation brain %s: %w", conversationID, err)
		}
	} else if err != nil {
		return errors.Errorf("inspect conversation brain %s: %w", conversationID, err)
	} else {
		return errors.Errorf("source conversation brain %s is not a directory", conversationID)
	}

	return nil
}

func copyIfPresent(src, dst string) error {
	srcInfo, err := os.Stat(src)
	if err != nil {
		if os.IsNotExist(err) {
			removeErr := os.Remove(dst)
			if os.IsNotExist(removeErr) {
				return nil
			}
			return removeErr
		}
		return err
	}
	if !srcInfo.Mode().IsRegular() {
		return errors.Errorf("source is not a regular file")
	}

	return copyFile(src, dst)
}

func copyFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	in, err := os.Open(src) //nolint:gosec // path built from a validated conversation id
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()

	tmp := fmt.Sprintf("%s.tmp.%d", dst, os.Getpid())
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dst)
}

func removeBrainDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return os.Remove(dir)
	}
	return os.RemoveAll(dir)
}

func syncBrainDir(src, dst string) error {
	parent := filepath.Dir(dst)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return err
	}

	tmp := fmt.Sprintf("%s.tmp.%d", dst, os.Getpid())
	_ = removeBrainDir(tmp)
	if err := os.MkdirAll(tmp, 0o700); err != nil {
		return err
	}
	defer func() { _ = removeBrainDir(tmp) }()

	if err := copyDir(src, tmp); err != nil {
		return err
	}

	if err := removeBrainDir(dst); err != nil {
		return err
	}

	return os.Rename(tmp, dst)
}

func copyDir(src, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		return copyFile(path, target)
	})
}
