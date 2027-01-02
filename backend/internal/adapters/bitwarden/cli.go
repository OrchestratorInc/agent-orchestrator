package bitwarden

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

type CLI struct {
	path    string
	session string
}

func New(session string) *CLI {
	path, err := exec.LookPath("bw")
	if err != nil || !filepath.IsAbs(path) {
		path = ""
	}
	return &CLI{path: path, session: session}
}

func (c *CLI) ReadItem(ctx context.Context, id string) ([]byte, error) {
	if c.path == "" || c.session == "" {
		return nil, errors.New("Bitwarden requires the bw CLI and an unlocked session")
	}
	cmd := process.CommandContext(ctx, c.path, "get", "item", id, "--nointeraction")
	cmd.Env = providerkeys.EnvList(os.Environ(), map[string]string{"BW_SESSION": c.session})
	cmd.WaitDelay = time.Second
	data, err := cmd.Output()
	if err != nil {
		return nil, errors.New("Bitwarden item unavailable or vault locked")
	}
	return data, nil
}
