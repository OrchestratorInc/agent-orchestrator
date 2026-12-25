package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// maxProjectSyncAnswer bounds an answer: cards of a few linked projects.
const maxProjectSyncAnswer = 16 << 20

// cloudProjects calls AO Cloud's project routes for this machine.
type cloudProjects struct {
	client          *http.Client
	controlPlaneURL string
	hostID          string
	statePath       string
}

func (c cloudProjects) Account() (string, bool) {
	state, err := mobilebridge.Load(c.statePath)
	if err != nil {
		return "unreadable", false
	}
	return state.AccountTokenHash, (state.Enabled || state.ProjectSync) && c.controlPlaneURL != "" && c.hostID != ""
}

func (c cloudProjects) Connected() bool {
	state, err := mobilebridge.Load(c.statePath)
	return err == nil && state.ProjectSync
}

func (c cloudProjects) Sync(ctx context.Context, in linkedproject.SyncInput) (linkedproject.SyncAnswer, error) {
	var out linkedproject.SyncAnswer
	err := c.post(ctx, "sync", in, &out)
	if refusal := (*apierr.Error)(nil); errors.As(err, &refusal) {
		switch {
		case refusal.Kind == apierr.KindNotFound:
			return out, linkedproject.ErrUnsupported
		case refusal.Code == signInRefused:
			return out, errors.Join(linkedproject.ErrNotListed, err)
		}
	}
	return out, err
}

func (c cloudProjects) Send(ctx context.Context, in linkedproject.MessageInput) (linkedproject.MessageReceipt, error) {
	var out linkedproject.MessageReceipt
	err := c.post(ctx, "messages", in, &out)
	return out, err
}

func (c cloudProjects) post(ctx context.Context, route string, in, out any) error {
	state, err := mobilebridge.Load(c.statePath)
	if err != nil {
		return err
	}
	if state.AccountTokenHash == "" || (!state.Enabled && !state.ProjectSync) {
		return apierr.Conflict("REMOTE_ACCESS_OFF", "This computer is not connected to AO Cloud. Sign in with `ao login` and turn on remote access.", nil)
	}
	target, err := mobilebridge.ControlPlaneTarget(c.controlPlaneURL, "/api/cloud/v1/remote-hosts/"+url.PathEscape(c.hostID)+"/projects/"+route)
	if err != nil {
		return err
	}
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return err
	}
	response, err := mobilebridge.DoHostRequest(c.client, req, body, state.AccountTokenHash, c.statePath)
	if err != nil {
		return err
	}
	defer func() { _ = response.Body.Close() }()
	answer := io.LimitReader(response.Body, maxProjectSyncAnswer)
	if response.StatusCode/100 == 2 {
		return json.NewDecoder(answer).Decode(out)
	}
	var refusal struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	_ = json.NewDecoder(answer).Decode(&refusal)
	return cloudRefusal(response.StatusCode, refusal.Code, domain.SanitizeControlChars(refusal.Message))
}

// signInRefused is AO Cloud's own refusal of this computer, never a proxy's.
const signInRefused = "COMPUTER_SIGN_IN_REFUSED"

// cloudRefusal is AO Cloud's answer to a request it did not take. Anything but
// an *apierr.Error may succeed when it is sent again.
func cloudRefusal(status int, code, message string) error {
	if status/100 != 4 || status == http.StatusRequestTimeout {
		return errors.Errorf("control plane returned %d %s", status, code)
	}
	kind := apierr.KindConflict
	switch status {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		kind = apierr.KindInvalid
	case http.StatusForbidden:
		kind = apierr.KindForbidden
	case http.StatusNotFound:
		kind = apierr.KindNotFound
	case http.StatusTooManyRequests:
		kind = apierr.KindTooManyRequests
	}
	switch {
	case status == http.StatusUnauthorized && code == "unauthorized":
		code, message = signInRefused, "AO Cloud does not accept this computer's sign-in any more. Sign in again with `ao login`."
	case code != "":
	case status == http.StatusNotFound:
		code, message = "PROJECT_COMPUTERS_DISABLED", "AO Cloud does not link projects to computers yet."
	case status == http.StatusRequestEntityTooLarge:
		code, message = "REQUEST_TOO_LARGE", "This is too large for AO Cloud."
	default:
		code, message = "CLOUD_REFUSED", fmt.Sprintf("AO Cloud refused the request (HTTP %d).", status)
	}
	return apierr.New(kind, code, message, nil)
}

type placeMessageSender interface {
	SendFrom(ctx context.Context, id domain.SessionID, sender, message, clientMessageID string) error
	RestartPending(id domain.SessionID) bool
	StartForMessage(ctx context.Context, id domain.SessionID) error
}

// deliverPlaceMessage gives a session a message from another place under an id,
// so that the same message never starts two turns. An agent that stopped with
// this computer is started for it.
func deliverPlaceMessage(sessions placeMessageSender) func(context.Context, domain.SessionID, string, string, string) error {
	return func(ctx context.Context, id domain.SessionID, sender, text, messageID string) error {
		send := func() error {
			err := sessions.SendFrom(ctx, id, sender, text, messageID)
			for _, before := range placeMessageRefusals {
				if errors.Is(err, before.err) {
					return errors.Join(before.means, err)
				}
			}
			return err
		}
		restarts := sessions.RestartPending(id)
		err := send()
		if !errors.Is(err, linkedproject.ErrAgentExited) {
			return err
		}
		if restarts {
			return errors.Join(linkedproject.ErrNotYet, errors.New("the agent starts again"))
		}
		switch startErr := sessions.StartForMessage(ctx, id); {
		case startErr == nil:
			return send()
		case errors.Is(startErr, sessionmanager.ErrAgentExited):
			return errors.Join(err, startErr)
		default:
			return errors.Join(linkedproject.ErrNotYet, startErr)
		}
	}
}

// placeMessageRefusals are the errors that come before a session is given
// anything.
var placeMessageRefusals = []struct{ err, means error }{
	{sessionmanager.ErrNotFound, linkedproject.ErrSessionEnded},
	{sessionmanager.ErrTerminated, linkedproject.ErrSessionEnded},
	{sessionmanager.ErrAgentExited, linkedproject.ErrAgentExited},
	{chatsvc.ErrNoController, linkedproject.ErrAgentExited},
	{chatsvc.ErrNotProvisioning, linkedproject.ErrAgentExited},
	{sessionmanager.ErrAwaitingDecision, linkedproject.ErrNotYet},
	{sessionmanager.ErrComposerBusy, linkedproject.ErrNotYet},
	{sessionmanager.ErrStartupPending, linkedproject.ErrNotYet},
	{sessionmanager.ErrOperationInProgress, linkedproject.ErrNotYet},
	{sessionmanager.ErrInterfaceTransitionInProgress, linkedproject.ErrNotYet},
	{chatsvc.ErrControllerHandoff, linkedproject.ErrNotYet},
}
