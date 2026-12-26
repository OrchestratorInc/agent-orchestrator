// Package onepassword reads secrets through 1Password's op command-line tool.
package onepassword

import (
	"context"
	"crypto/rand"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	binary      = "op"
	readTimeout = 45 * time.Second
)

// Reader implements ports.SecretReader. Values and op's own output are never logged.
type Reader struct {
	log *slog.Logger
}

var _ ports.SecretReader = Reader{}

// New creates a reader that runs op from the daemon's PATH.
func New(log *slog.Logger) Reader { return Reader{log: log} }

// ReadSecrets reads every reference with one op call, so the user approves
// once, and falls back to one call each when op refuses the batch.
func (r Reader) ReadSecrets(ctx context.Context, account string, references []string) ([]string, error) {
	path, err := exec.LookPath(binary)
	if err != nil {
		return nil, ports.ErrSecretReaderMissing
	}
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	if len(references) > 1 {
		if values, ok := r.inject(ctx, path, account, references); ok {
			return values, nil
		}
	}
	values := make([]string, len(references))
	for i, reference := range references {
		if value, ok := r.run(ctx, path, "read", "--account="+account, "--no-newline", reference); ok {
			values[i] = present(value)
		}
	}
	return values, nil
}

func (r Reader) inject(ctx context.Context, path, account string, references []string) ([]string, bool) {
	separator := "__ao-secret-" + rand.Text() + "__"
	var template strings.Builder
	for _, reference := range references {
		template.WriteString("{{ " + reference + " }}" + separator)
	}
	// op ignores a template piped to its stdin.
	file, err := os.CreateTemp("", "ao-op-inject-*")
	if err != nil {
		return nil, false
	}
	defer func() { _ = os.Remove(file.Name()) }()
	_, err = file.WriteString(template.String())
	if err = errors.Join(err, file.Close()); err != nil {
		return nil, false
	}
	output, ok := r.run(ctx, path, "inject", "--account="+account, "-i", file.Name())
	if !ok {
		return nil, false
	}
	parts := strings.Split(output, separator)
	if len(parts) != len(references)+1 || strings.TrimSpace(parts[len(references)]) != "" {
		return nil, false
	}
	values := parts[:len(references)]
	for i := range values {
		values[i] = present(values[i])
	}
	return values, true
}

// run passes --cache=false because the op daemon hangs on prompts that a
// background process cannot show.
func (r Reader) run(ctx context.Context, path, command string, args ...string) (string, bool) {
	cmd := aoprocess.CommandContext(ctx, path, append([]string{"--cache=false", command}, args...)...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 5 * time.Second
	output, err := cmd.Output()
	if err != nil {
		r.log.Warn("1Password read failed", "command", command, "exit_code", cmd.ProcessState.ExitCode(), "timed_out", ctx.Err() != nil)
		return "", false
	}
	return string(output), true
}

func present(value string) string {
	if strings.TrimSpace(value) == "" {
		return ""
	}
	return value
}
