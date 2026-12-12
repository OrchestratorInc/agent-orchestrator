package browser

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// RemoteResponse is a self-hosted agent-browser service's reply to one command.
type RemoteResponse struct {
	Output string            `json:"output"`
	Error  string            `json:"error,omitempty"`
	Files  map[string]string `json:"files,omitempty"`
}

// RemoteBrowser forwards raw agent-browser commands to the host's browser service.
type RemoteBrowser interface {
	Forward(ctx context.Context, args []string, files map[string]string) (RemoteResponse, error)
}

// UseRemoteBrowser configures the host's self-hosted remote browser forwarder.
func (s *Service) UseRemoteBrowser(remote RemoteBrowser) {
	s.remote = remote
}

// ExecuteRemote authorizes and forwards one agent-browser command to the host's browser service.
func (s *Service) ExecuteRemote(ctx context.Context, sessionID domain.SessionID, capability string, args []string, files map[string]string) (RemoteResponse, error) {
	if err := s.authorize(ctx, sessionID, capability); err != nil {
		return RemoteResponse{}, err
	}
	if s.remote == nil {
		return RemoteResponse{}, apierr.Unavailable("BROWSER_REMOTE_UNAVAILABLE", "This host has no agent browser service")
	}
	out, err := s.remote.Forward(ctx, args, files)
	if err != nil {
		return RemoteResponse{}, apierr.Unavailable("BROWSER_REMOTE_UNREACHABLE", err.Error())
	}
	return out, nil
}
