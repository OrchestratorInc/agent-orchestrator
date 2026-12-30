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

// SessionDir is the private prompt directory removed on session teardown.
func SessionDir(dataDir, sessionID string) string {
	if !filepath.IsAbs(dataDir) || !filepath.IsLocal(sessionID) || filepath.Base(sessionID) != sessionID || sessionID == "." {
		return ""
	}
	return filepath.Join(dataDir, "prompts", sessionID)
}

//go:embed tau.py
var tauExtension string

// AppendTauExtension uses the same Python extension for the TUI and the
// bridge's print-mode process. Only the executable path is embedded.
func AppendTauExtension(args *[]string, dir, exe string) error {
	if exe == "" {
		return nil
	}
	source := strings.Replace(tauExtension, `os.environ.get("`+config.EnvBrowserRunCommand+`")`, quoteExecutable(exe), 1)
	return appendExtension(args, dir, "browser_run.py", source)
}

func quoteExecutable(exe string) string {
	quoted, _ := json.Marshal(exe)
	return string(quoted)
}

func appendExtension(args *[]string, dir, name, source string) error {
	if !filepath.IsAbs(dir) {
		return errors.New("missing browser extension session directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, name)
	if err := hookutil.AtomicWriteFile(path, []byte(source), 0o600); err != nil {
		return err
	}
	*args = append(*args, "--extension", path)
	return nil
}
