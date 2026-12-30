package browsertool

import (
	_ "embed"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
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
	source := strings.Replace(PiExtension, "process.env."+config.EnvBrowserRunCommand, quoteExecutable(exe), 1)
	return appendExtension(args, SessionDir(dataDir, sessionID), "browser-run.ts", source)
}
