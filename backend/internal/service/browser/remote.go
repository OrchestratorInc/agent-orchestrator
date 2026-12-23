package browser

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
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
	if _, on := s.lent(); on {
		return s.executeLentRaw(ctx, sessionID, args)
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

func (s *Service) executeLentRaw(ctx context.Context, sessionID domain.SessionID, args []string) (RemoteResponse, error) {
	result, err := s.lender.Execute(ctx, sessionID, "__raw-args", map[string]interface{}{"argv": args})
	if err != nil {
		return RemoteResponse{}, err
	}
	var out RemoteResponse
	encoded, err := json.Marshal(result.Value)
	if err == nil {
		err = json.Unmarshal(encoded, &out)
	}
	if err == nil && len(out.Files) > 0 {
		capture, ok := lentCapture(args)
		if _, sent := out.Files[capture]; !ok || !sent || len(out.Files) != 1 {
			err = errors.New("unrequested files")
		}
	}
	if err != nil {
		return RemoteResponse{}, apierr.Unavailable("BROWSER_RUNTIME_PROTOCOL_ERROR", "The lending Mac returned an invalid result")
	}
	return out, nil
}

var lentScreenshotValueFlags = map[string]struct{}{"--threshold": {}, "--screenshot-quality": {}, "--screenshot-format": {}}

// lentCapture names the one file a lent command may return: a screenshot's
// output path as the agent wrote it, or "screenshot.png" when it gave none.
func lentCapture(args []string) (string, bool) {
	if len(args) == 0 || !strings.EqualFold(args[0], "screenshot") {
		return "", false
	}
	var positionals []string
	for i := 1; i < len(args); i++ {
		arg := args[i]
		if !strings.HasPrefix(arg, "-") {
			positionals = append(positionals, arg)
			continue
		}
		if _, ok := lentScreenshotValueFlags[strings.ToLower(arg)]; ok {
			i++
		}
	}
	switch {
	case len(positionals) == 2:
		return positionals[1], true
	case len(positionals) == 1 && lentPathLike(positionals[0]):
		return positionals[0], true
	}
	return "screenshot.png", true
}

func lentPathLike(arg string) bool {
	lower := strings.ToLower(arg)
	return strings.ContainsAny(arg, `/\`) || strings.HasPrefix(arg, "~") ||
		strings.HasSuffix(lower, ".png") || strings.HasSuffix(lower, ".jpg") || strings.HasSuffix(lower, ".jpeg") || strings.HasSuffix(lower, ".webp")
}
