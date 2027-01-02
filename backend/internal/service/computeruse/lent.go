package computeruse

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

// Lender runs this computer's screen steps on a lending Mac while its screen
// row is on.
type Lender interface {
	Serving(kind string) (mac string, on bool)
	MacHostID() string
	OnScreen(fn func())
	Execute(ctx context.Context, sessionID domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error)
}

// UseLender routes computer use to a lending Mac while its screen row is on.
func (s *Service) UseLender(l Lender) {
	s.mu.Lock()
	s.lender = l
	s.mu.Unlock()
	l.OnScreen(s.dropStoredTarget)
}

// SetHostID names this computer's Orchestrator host to the Macs it uses.
func (s *Service) SetHostID(id string) {
	s.mu.Lock()
	s.hostID = id
	s.mu.Unlock()
}

func (s *Service) ownHostID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hostID
}

func (s *Service) lentTarget() (hostID, mac string, on bool) {
	mac, on = s.lentScreen()
	if !on {
		return "", "", false
	}
	s.mu.Lock()
	l := s.lender
	s.mu.Unlock()
	return l.MacHostID(), mac, true
}

func (s *Service) lentScreen() (string, bool) {
	s.mu.Lock()
	l := s.lender
	s.mu.Unlock()
	if l == nil {
		return "", false
	}
	return l.Serving("screen")
}

func (s *Service) runsOn() string {
	if mac, on := s.lentScreen(); on {
		return mac
	}
	if state, err := s.remoteState(); err == nil && state.Target != nil {
		return state.Target.Label
	}
	return ""
}

func (s *Service) dropStoredTarget() {
	if state, err := s.remoteState(); err != nil || state.Target == nil {
		return
	}
	_, _ = s.ClearRemoteTarget(context.Background())
}

// ClearRemoteTarget forgets the other computer this one's agents ran
// computer use on, and its credential, so they run it here again.
func (s *Service) ClearRemoteTarget(context.Context) (RemoteSettings, error) {
	return s.updateRemote(func(state *remoteState) error {
		state.Target, state.Credential = nil, ""
		return nil
	})
}

// UpdateRemoteTarget gives the stored target a new absolute http(s) address
// and credential when it names hostID, after the user changed them for that
// host.
func (s *Service) UpdateRemoteTarget(_ context.Context, hostID, address, credential string) (RemoteSettings, error) {
	parsed, err := url.Parse(strings.TrimSpace(address))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return RemoteSettings{}, apierr.Invalid("COMPUTER_USE_REMOTE_INVALID", "The address must be an http or https URL without a user name or password.", nil)
	}
	return s.updateRemote(func(state *remoteState) error {
		if state.Target == nil || state.Target.HostID != hostID {
			return nil
		}
		state.Target.URL = parsed.String()
		state.Credential = credential
		return nil
	})
}

func (s *Service) lentRequest(ctx context.Context, sessionID, action string, args map[string]interface{}, out any) error {
	s.mu.Lock()
	l := s.lender
	s.mu.Unlock()
	result, err := l.Execute(ctx, domain.SessionID(sessionID), action, args)
	if err != nil {
		var commandErr browserruntime.CommandError
		if errors.As(err, &commandErr) {
			return apierr.Unavailable(commandErr.Code, commandErr.Message)
		}
		return err
	}
	encoded, err := json.Marshal(result.Value)
	if err == nil {
		err = json.Unmarshal(encoded, out)
	}
	if err != nil {
		return apierr.Unavailable("COMPUTER_USE_REMOTE_INVALID_RESPONSE", "The lending Mac sent an answer this computer could not read.")
	}
	return nil
}

func (s *Service) lentAgentTools(ctx context.Context) ([]AgentTool, error) {
	s.dropStoredTarget()
	ctx, cancel := context.WithTimeout(ctx, remoteReadTimeout)
	defer cancel()
	tools := []AgentTool{}
	if err := s.lentRequest(ctx, "", "__computer-use-tools", nil, &tools); err != nil {
		return nil, err
	}
	return tools, nil
}

func (s *Service) callLent(ctx context.Context, mac string, request CallRequest) (CallResult, error) {
	s.dropStoredTarget()
	scope, err := s.images.scope(request.SessionID)
	if err != nil {
		return CallResult{}, err
	}
	tool := strings.TrimSpace(request.Tool)
	args := map[string]interface{}{"tool": tool, "sessionId": request.SessionID}
	if request.Arguments != nil {
		args["arguments"] = request.Arguments
	}
	ctx, cancel := context.WithTimeout(ctx, remoteCallTimeout)
	defer cancel()
	var response RemoteCallResult
	if err := s.lentRequest(ctx, request.SessionID, "__computer-use-call", args, &response); err != nil {
		s.recordCallOn(scope, mac, tool, request.Arguments, nil, err)
		return CallResult{}, err
	}
	return s.saveRemoteResult(scope, mac, tool, request.Arguments, response), nil
}

// RefreshRemoteTarget asks a stored #8810 target for its tools once, so a Mac
// that turned this computer's row off is forgotten here.
func (s *Service) RefreshRemoteTarget(ctx context.Context) {
	to, err := s.forwarding("")
	if err != nil || to.target == nil {
		return
	}
	_, _ = s.remoteAgentTools(ctx, *to.target, to.credential)
}

func (s *Service) screenStopped(target RemoteTarget, err error) error {
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "COMPUTER_USE_REMOTE_OFF" {
		return err
	}
	s.dropStoredTarget()
	return apierr.Forbidden("COMPUTER_USE_REMOTE_OFF", target.Label+" stopped sharing its screen with this computer.")
}
