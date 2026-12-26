package ports

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ErrSecretReaderMissing reports that the password manager's command-line tool
// is not installed on this computer.
var ErrSecretReaderMissing = errors.New("the 1Password command-line tool is not installed")

// SecretReader reads secrets the user keeps in a password manager.
type SecretReader interface {
	// ReadSecrets returns one value per reference, "" for each it could not read.
	ReadSecrets(ctx context.Context, account string, references []string) ([]string, error)
}
