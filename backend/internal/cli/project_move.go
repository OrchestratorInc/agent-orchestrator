package cli

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

type projectMoveStatus struct {
	State    string   `json:"state"`
	Moved    int      `json:"moved"`
	Total    int      `json:"total"`
	Current  string   `json:"current,omitempty"`
	Intake   string   `json:"intake,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
	Error    string   `json:"error,omitempty"`
	Code     string   `json:"code,omitempty"`
}

type projectMoveResponse struct {
	Move projectMoveStatus `json:"move"`
}

type startProjectMoveRequest struct {
	Destination     accountHost `json:"destination"`
	ProjectID       string      `json:"projectId"`
	CallerSessionID string      `json:"callerSessionId,omitempty"`
}

func newProjectMoveCommand(ctx *commandContext) *cobra.Command {
	var to, toProject string
	var noWait, status, asJSON bool
	cmd := &cobra.Command{
		Use:   "move <project> --to <machine>",
		Short: "Move a project's sessions to another of your machines",
		Long: "Move every live session of a project to another machine on your Orchestrator account, the orchestrator first, " +
			"and hand its issue intake over. --to takes a name or ID from `ao hosts`. This machine runs the move, so it finishes even if this command stops. " +
			"It stops at the first session that does not move, and issue intake runs here again.\n\n" +
			"Run from one of the project's own sessions, that session moves when its turn ends and the command returns at once: end your turn after it.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if ctx.host != "" {
				return usageError{errors.New("usage: ao project move runs on the machine the project is on; drop --host")}
			}
			project, out := args[0], cmd.OutOrStdout()
			if status {
				var res projectMoveResponse
				if err := ctx.getJSON(cmd.Context(), "projects/"+url.PathEscape(project)+"/move", &res); err != nil {
					return err
				}
				return reportProjectMove(out, project, res.Move, asJSON)
			}
			if to == "" {
				return usageError{errors.New("usage: ao project move <project> --to <machine>; `ao hosts` lists your machines")}
			}
			return ctx.moveProject(cmd.Context(), out, project, to, toProject, noWait, asJSON)
		},
	}
	cmd.Flags().StringVar(&to, "to", "", "Machine to move to, by name or ID from `ao hosts`")
	cmd.Flags().StringVar(&toProject, "to-project", "", "Project on that machine, when several have this repository")
	cmd.Flags().BoolVar(&noWait, "no-wait", false, "Return once the move starts")
	cmd.Flags().BoolVar(&status, "status", false, "Show where the last move of this project stands")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func (c *commandContext) moveProject(ctx context.Context, out io.Writer, project, to, toProject string, noWait, asJSON bool) error {
	dest, err := (&commandContext{deps: c.deps, host: to}).resolveHost(ctx, false)
	if err != nil {
		return err
	}
	if toProject == "" {
		if toProject, err = c.matchingProject(ctx, dest, project); err != nil {
			return err
		}
	}
	req := startProjectMoveRequest{Destination: dest, ProjectID: toProject}
	// A session of this project that asks moves after its turn, so this command must not wait for it.
	if caller := strings.TrimSpace(os.Getenv("AO_SESSION_ID")); caller != "" {
		var sess sessionResponse
		if c.getJSON(ctx, "sessions/"+url.PathEscape(caller), &sess) == nil && sess.Session.ProjectID == project {
			req.CallerSessionID, noWait = caller, true
		}
	}
	var res projectMoveResponse
	if err := c.postJSON(ctx, "projects/"+url.PathEscape(project)+"/move", req, &res); err != nil {
		return err
	}
	move := res.Move
	for !noWait && move.State == "moving" {
		time.Sleep(movePoll)
		if err := c.getJSON(ctx, "projects/"+url.PathEscape(project)+"/move", &res); err != nil {
			return err
		}
		move = res.Move
	}
	if move.State == "moving" && !asJSON {
		_, err := fmt.Fprintf(out, "moving %s to %s; `ao project move %s --status` shows where it stands\n", project, dest.Label, project)
		return err
	}
	return reportProjectMove(out, project, move, asJSON)
}

func reportProjectMove(out io.Writer, project string, move projectMoveStatus, asJSON bool) error {
	if asJSON {
		if err := writeJSON(out, move); err != nil {
			return err
		}
	} else if move.State != "failed" {
		line := fmt.Sprintf("%s: %s, %d of %d sessions moved", project, move.State, move.Moved, move.Total)
		switch move.Intake {
		case "moved":
			line += "; issue intake now runs there"
		case "failed":
			line += "; issue intake was not moved, check it in project settings on both machines"
		}
		if _, err := fmt.Fprintln(out, line); err != nil {
			return err
		}
	}
	if !asJSON {
		for _, warning := range move.Warnings {
			if _, err := fmt.Fprintln(out, "warning: "+warning); err != nil {
				return err
			}
		}
	}
	if move.State == "failed" {
		return errors.Errorf("%s did not finish moving: %s", project, move.Error)
	}
	return nil
}
