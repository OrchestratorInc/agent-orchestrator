package browser

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// ExecuteEngine runs one command in agent-browser's own syntax on the
// session's Browser panel, behind the same approval gate as the host's remote
// agent browser (remotePreflight). The panel validates the command first, so
// the user is never asked about one it would refuse.
func (s *Service) ExecuteEngine(ctx context.Context, sessionID domain.SessionID, capability string, args []string) (RemoteResponse, error) {
	if err := s.authorize(ctx, sessionID, capability); err != nil {
		return RemoteResponse{}, err
	}
	if s.targetFor(sessionID) == TargetChrome {
		return RemoteResponse{}, apierr.Invalid("BROWSER_ENGINE_CHROME_UNSUPPORTED",
			"Commands in agent-browser's own syntax run only in the Orchestrator Browser panel for now; switch with `ao browser target panel`", nil)
	}
	panel := panelEngine{rt: s.runtime, sessionID: sessionID}
	if _, err := panel.run(ctx, args, map[string]interface{}{"check": true}); err != nil {
		return RemoteResponse{}, err
	}
	gateCtx := withEngine(ctx, panelEngine{rt: s.runtime, sessionID: sessionID, internal: true})
	if err := s.remotePreflight(gateCtx, sessionID, args); err != nil {
		return RemoteResponse{}, err
	}
	output, err := panel.run(ctx, args, nil)
	if err != nil {
		return RemoteResponse{}, err
	}
	return RemoteResponse{Output: output}, nil
}

// panelEngine runs agent-browser commands on one session's Browser panel.
// internal marks the approval gate's own reads of the page.
type panelEngine struct {
	rt        runtime
	sessionID domain.SessionID
	internal  bool
}

func (p panelEngine) run(ctx context.Context, args []string, extra map[string]interface{}) (string, error) {
	in := map[string]interface{}{"argv": args}
	if p.internal {
		in["internal"] = true
	}
	for key, value := range extra {
		in[key] = value
	}
	result, err := p.rt.Execute(ctx, p.sessionID, "engine", in)
	if err != nil {
		return "", err
	}
	value, _ := result.Value.(map[string]interface{})
	output, _ := value["output"].(string)
	return output, nil
}

// Forward lets the approval gate read the panel's page the way it reads the
// remote service's.
func (p panelEngine) Forward(ctx context.Context, args []string, _ map[string]string) (RemoteResponse, error) {
	output, err := p.run(ctx, args, nil)
	if err != nil {
		return RemoteResponse{Error: err.Error()}, nil
	}
	return RemoteResponse{Output: output}, nil
}

type engineKey struct{}

// withEngine sends the approval gate's page reads to engine instead of the
// host's remote service.
func withEngine(ctx context.Context, engine RemoteBrowser) context.Context {
	return context.WithValue(ctx, engineKey{}, engine)
}

// engineFor is the browser the approval gate reads: the one withEngine set,
// or the host's remote service.
func (s *Service) engineFor(ctx context.Context) RemoteBrowser {
	if engine, ok := ctx.Value(engineKey{}).(RemoteBrowser); ok {
		return engine
	}
	return s.remote
}
