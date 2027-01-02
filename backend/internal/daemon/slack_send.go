package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

// slackSendTimeout outlasts the 20 seconds AO Cloud gives Slack.
const slackSendTimeout = 30 * time.Second

func newSlackSendClient() *http.Client {
	client := newHostClient()
	client.Timeout = slackSendTimeout
	return client
}

func slackUnconfirmed() error {
	return apierr.Conflict("SLACK_UNCONFIRMED", "AO Cloud did not confirm the message, so it may be in Slack already. Have the user check before sending it again.", nil)
}

// slackOffer keeps in path the control plane that last said it offers Slack
// bots, for prompts built before this computer hears from AO Cloud again.
// changed runs when it says otherwise.
type slackOffer struct {
	path, controlPlaneURL string
	changed               func()
}

func (o slackOffer) offered() bool {
	saved, err := os.ReadFile(o.path)
	return err == nil && o.controlPlaneURL != "" && string(saved) == o.controlPlaneURL
}

func (o slackOffer) note(offered bool) error {
	if offered == o.offered() {
		return nil
	}
	err := os.Remove(o.path)
	if offered {
		err = os.WriteFile(o.path, []byte(o.controlPlaneURL), 0o600)
	}
	if err == nil {
		o.changed()
	}
	return err
}

// sendSlackMessage has AO Cloud post message with the project's Slack bot, and
// returns where it went.
func sendSlackMessage(ctx context.Context, client *http.Client, controlPlaneURL, hostID, statePath string, projectID domain.ProjectID, message domain.SlackSent) (string, error) {
	if controlPlaneURL == "" {
		return "", apierr.Unavailable("SLACK_SEND_UNAVAILABLE", "Not sent: this computer is set to work without AO Cloud, which posts in Slack.")
	}
	state, err := mobilebridge.Load(statePath)
	if err != nil {
		return "", err
	}
	notLinked := apierr.Conflict("SLACK_COMPUTER_NOT_LINKED", "Not sent: this computer is not linked to an AO account, which its orchestrators' Slack bots need.", nil)
	if state.AccountTokenHash == "" {
		return "", notLinked
	}
	target, err := mobilebridge.ControlPlaneTarget(controlPlaneURL, "/api/cloud/v1/remote-hosts/"+url.PathEscape(hostID)+"/slack-messages")
	if err != nil {
		return "", err
	}
	body, err := json.Marshal(map[string]string{"id": message.ID, "projectId": string(projectID), "to": message.To, "text": message.Text})
	if err != nil {
		return "", errors.Errorf("encode Slack message: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return "", errors.Errorf("ask AO Cloud to send in Slack: %w", err)
	}
	response, err := mobilebridge.DoHostRequest(client, req, body, state.AccountTokenHash, statePath)
	if err != nil {
		var dial *net.OpError
		if errors.As(err, &dial) && dial.Op == "dial" {
			return "", apierr.Unavailable("SLACK_CLOUD_UNREACHABLE", "Not sent: AO Cloud, which posts in Slack, cannot be reached.")
		}
		return "", slackUnconfirmed()
	}
	defer func() { _ = response.Body.Close() }()
	var answer struct {
		To      string `json:"to"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&answer)
	switch {
	case response.StatusCode == http.StatusOK && decodeErr == nil && answer.To != "":
		return answer.To, nil
	case strings.HasPrefix(answer.Code, "SLACK_") && answer.Message != "":
		return "", apierr.Conflict(answer.Code, answer.Message, nil)
	case response.StatusCode == http.StatusUnauthorized && answer.Code == "unauthorized":
		return "", notLinked
	case response.StatusCode == http.StatusNotFound:
		return "", apierr.Unavailable("SLACK_SEND_UNAVAILABLE", "Not sent: AO Cloud cannot send in Slack yet.")
	case response.StatusCode >= 400 && response.StatusCode < 500:
		return "", apierr.Unavailable("SLACK_SEND_REFUSED", "Not sent: AO Cloud refused the message.")
	default:
		return "", slackUnconfirmed()
	}
}
