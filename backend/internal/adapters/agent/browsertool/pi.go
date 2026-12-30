package browsertool

import (
	_ "embed"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// PiExtension is also discovered in the workspace by pi-acp, which has no
// --extension flag. In that case the file must contain no session data.
//
//go:embed pi.ts
var PiExtension string

// AppendPiExtension gives Pi and OMP a session-private extension on launch
// and restore. Quote the executable as a JS string, never a shell command.
func AppendPiExtension(args *[]string, dataDir, sessionID, exe string) error {
	if exe == "" {
		return nil
	}
	if !filepath.IsAbs(dataDir) || !filepath.IsLocal(sessionID) || filepath.Base(sessionID) != sessionID || sessionID == "." {
		return errors.New("missing browser extension session directory")
	}
	dir := filepath.Join(dataDir, "prompts", sessionID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "browser-run.ts")
	quoted, _ := json.Marshal(exe)
	source := strings.Replace(PiExtension, "process.env."+config.EnvBrowserRunCommand, string(quoted), 1)
	if err := hookutil.AtomicWriteFile(path, []byte(source), 0o600); err != nil {
		return err
	}
	*args = append(*args, "--extension", path)
	return nil
}
