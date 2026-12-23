package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

const cloudBillingWithin = 15 * time.Second

func newBudgetCommand(ctx *commandContext) *cobra.Command {
	var project string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "budget",
		Short: "Show what is left of your agent and Cloud limits, what uses them, and what you could do",
		Long: `Show what is left of each agent login and of your Orchestrator Cloud plan, when
it resets, which sessions used it in the last 24 hours, and which quiet workers
could be stopped. It only reads: it stops nothing and spends nothing.

The Cloud plan comes from your ao login, or else from what the desktop app last
read. A value that is not known is shown as unknown, never as 0.

You can run it anywhere. Inside a session, only an Orchestrator V2 orchestrator
can, and it sees its own sessions unless it names another project.`,
		Example: `  ao budget
  ao budget --orchestrator my-app --json`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			budget, err := ctx.budget(cmd.Context(), project)
			if err != nil {
				return err
			}
			if asJSON {
				_, err = cmd.OutOrStdout().Write(budget.JSON())
			} else {
				_, err = fmt.Fprint(cmd.OutOrStdout(), budget.Text(orchestratorv2.Local, time.Local))
			}
			return err
		},
	}
	addSessionProjectFlag(cmd.Flags(), &project, "Only this project's sessions")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func (c *commandContext) budget(ctx context.Context, project string) (orchestratorbudget.Budget, error) {
	var out orchestratorbudget.Budget
	billing, problem, err := c.cloudBilling(ctx)
	if err != nil {
		return out, err
	}
	err = c.postJSON(ctx, "budget", domain.BudgetRequest{ProjectID: domain.ProjectID(project), CloudBilling: billing, CloudBillingProblem: problem}, &out)
	return out, err
}

// cloudBilling reads the plan with the CLI's own sign-in, when there is one,
// or says why it could not.
func (c *commandContext) cloudBilling(ctx context.Context) (*domain.CloudBilling, string, error) {
	ctx, cancel := context.WithTimeout(ctx, cloudBillingWithin)
	defer cancel()
	var summary json.RawMessage
	err := c.cloudCall(ctx, http.MethodGet, "/billing", nil, "", &summary)
	var misuse usageError
	var refused apiResponseError
	switch {
	case errors.Is(err, errNotSignedIn):
		return nil, "", nil
	case errors.As(err, &misuse):
		return nil, "", err
	case errors.Is(err, errSignInExpired), errors.As(err, &refused) && refused.StatusCode == http.StatusUnauthorized:
		return nil, orchestratorbudget.ProblemSignInExpired, nil
	case err != nil:
		return nil, orchestratorbudget.ProblemUnreachable, nil
	}
	billing := &domain.CloudBilling{ReadAt: c.deps.Now(), Summary: summary}
	sessions, err := cloudPages[cloudSessionWire](ctx, c, "/sessions", url.Values{})
	if err != nil || c.cloud.userID == "" {
		return billing, "", nil
	}
	billing.MachinesRead = true
	for _, s := range sessions {
		if s.CreatedByUserID == c.cloud.userID && s.Kind == string(domain.KindWorker) && s.ObservedState == "running" && s.dto("").Activity.State == string(domain.ActivityIdle) {
			billing.Machines = append(billing.Machines, domain.CloudMachine{SessionID: s.ID, Title: s.DisplayName, Harness: s.Harness, IdleSince: s.UpdatedAt})
		}
	}
	return billing, "", nil
}
