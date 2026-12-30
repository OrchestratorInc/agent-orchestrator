package cli

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type cloudMoveStatus struct {
	State     string   `json:"state"`
	Moved     int      `json:"moved"`
	Total     int      `json:"total"`
	Current   string   `json:"current,omitempty"`
	Intake    string   `json:"intake,omitempty"`
	ProjectID string   `json:"projectId,omitempty"`
	SessionID string   `json:"sessionId,omitempty"`
	Warnings  []string `json:"warnings,omitempty"`
	Error     string   `json:"error,omitempty"`
	Code      string   `json:"code,omitempty"`
	// URL opens the session that moved to this computer; set by the CLI.
	URL string `json:"url,omitempty"`
}

func (s cloudMoveStatus) active() bool { return s.State == "waiting" || s.State == "moving" }

type cloudMoveResponse struct {
	Move cloudMoveStatus `json:"move"`
}

type startCloudMoveRequest struct {
	CloudOrgID       string `json:"cloudOrgId,omitempty"`
	ProjectID        string `json:"projectId,omitempty"`
	WaitForSessionID string `json:"waitForSessionId,omitempty"`
}

// thisMachine calls this machine's daemon, whose desktop app runs moves to and from Orchestrator Cloud.
func (c *commandContext) thisMachine() *commandContext {
	return &commandContext{deps: c.deps, dryRun: c.dryRun}
}

func toCloud(to string) bool { return strings.EqualFold(strings.TrimSpace(to), "cloud") }

func cloudMovePath(kind, id string) string {
	return "desktop/cloud-moves/" + kind + "s/" + url.PathEscape(id)
}

// cloudMove is the last move of a session or project to or from Orchestrator Cloud that this machine ran.
func (c *commandContext) cloudMove(ctx context.Context, kind, id string) (cloudMoveStatus, bool, error) {
	var res cloudMoveResponse
	err := c.thisMachine().getJSON(ctx, cloudMovePath(kind, id), &res)
	var refused apiResponseError
	if errors.As(err, &refused) && refused.StatusCode == http.StatusNotFound {
		return cloudMoveStatus{}, false, nil
	}
	return res.Move, err == nil, err
}

// cloudMoveHere prepares a move from Orchestrator Cloud: only this machine's app can receive it.
func (c *commandContext) cloudMoveHere(ctx context.Context, to string) (startCloudMoveRequest, error) {
	if to != "" {
		dest, err := (&commandContext{deps: c.deps, host: to}).resolveHost(ctx, false)
		if err != nil {
			return startCloudMoveRequest{}, err
		}
		var here struct {
			HostID string `json:"hostId"`
		}
		if err := c.thisMachine().getJSON(ctx, "identity", &here); err != nil {
			return startCloudMoveRequest{}, err
		}
		if dest.HostID != here.HostID {
			return startCloudMoveRequest{}, usageError{errors.Errorf("usage: work in Orchestrator Cloud moves to the machine this runs on; run it on %s", dest.Label)}
		}
	}
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return startCloudMoveRequest{}, err
	}
	return startCloudMoveRequest{CloudOrgID: account.orgID}, nil
}

func (c *commandContext) startCloudMove(ctx context.Context, kind, id string, req startCloudMoveRequest, noWait bool) (cloudMoveStatus, error) {
	var res cloudMoveResponse
	if err := c.thisMachine().postJSON(ctx, cloudMovePath(kind, id), req, &res); err != nil {
		return cloudMoveStatus{}, err
	}
	if noWait {
		return res.Move, nil
	}
	return c.awaitCloudMove(ctx, kind, id, res.Move)
}

func (c *commandContext) awaitCloudMove(ctx context.Context, kind, id string, move cloudMoveStatus) (cloudMoveStatus, error) {
	var res cloudMoveResponse
	for move.active() {
		time.Sleep(movePoll)
		if err := c.thisMachine().getJSON(ctx, cloudMovePath(kind, id), &res); err != nil {
			return move, err
		}
		move = res.Move
	}
	return move, nil
}

// cancelCloudMove cancels a running move and says how it ended: a session already at its destination stays there.
func (c *commandContext) cancelCloudMove(ctx context.Context, out io.Writer, id string, move cloudMoveStatus) error {
	if err := c.thisMachine().deleteJSON(ctx, cloudMovePath("session", id), nil); err != nil {
		return err
	}
	move, err := c.awaitCloudMove(ctx, "session", id, move)
	if err != nil {
		return err
	}
	if move.State == "done" {
		return errors.Errorf("too late to cancel: %s already moved to %s as %s", id, c.cloudMoveDestination(), move.SessionID)
	}
	if move.Code != "MOVE_CANCELLED" {
		return errors.Errorf("%s did not move: %s", id, move.Error)
	}
	_, err = fmt.Fprintf(out, "cancelled the move of %s; it stays in place\n", id)
	return err
}

func (c *commandContext) cloudMoveDestination() string {
	if c.onCloud() {
		return "this computer"
	}
	return "Orchestrator Cloud"
}

func (c *commandContext) reportCloudMove(ctx context.Context, out io.Writer, id string, move cloudMoveStatus, asJSON bool) error {
	dest := c.cloudMoveDestination()
	if move.State == "done" && c.onCloud() {
		var sess sessionResponse
		if c.thisMachine().getJSON(ctx, "sessions/"+url.PathEscape(move.SessionID), &sess) == nil {
			move.URL = sess.Session.URL
		}
	}
	if asJSON {
		if err := writeJSON(out, move); err != nil {
			return err
		}
	} else {
		var lines []string
		switch move.State {
		case "waiting":
			lines = append(lines, fmt.Sprintf("%s moves to %s when its turn ends", id, dest))
		case "moving":
			lines = append(lines, fmt.Sprintf("moving %s to %s", id, dest))
		case "done":
			lines = append(lines, fmt.Sprintf("moved %s to %s as %s", id, dest, move.SessionID))
			if move.URL != "" {
				lines = append(lines, move.URL)
			}
		}
		for _, warning := range move.Warnings {
			lines = append(lines, "warning: "+warning)
		}
		for _, line := range lines {
			if _, err := fmt.Fprintln(out, line); err != nil {
				return err
			}
		}
	}
	if move.State == "failed" {
		return errors.Errorf("%s did not move: %s", id, move.Error)
	}
	return nil
}

func (s cloudMoveStatus) project() projectMoveStatus {
	state := s.State
	if state == "waiting" {
		state = "moving"
	}
	return projectMoveStatus{State: state, Moved: s.Moved, Total: s.Total, Current: s.Current, Intake: s.Intake, Warnings: s.Warnings, Error: s.Error, Code: s.Code}
}
