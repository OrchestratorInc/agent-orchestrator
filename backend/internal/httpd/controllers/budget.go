package controllers

import (
	"context"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

const maxBudgetBody = 64 << 10

// BudgetService says what is left of the person's limits and what uses them.
type BudgetService interface {
	Budget(ctx context.Context, req domain.BudgetRequest) (orchestratorbudget.Budget, error)
}

// BudgetController serves `ao budget`. It is a POST so the CLI can pass the
// Cloud billing it read with its own sign-in; it changes nothing.
type BudgetController struct{ Svc BudgetService }

// Register mounts the route.
func (c *BudgetController) Register(r chi.Router) {
	r.Post("/budget", c.budget)
}

func (c *BudgetController) budget(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/budget")
		return
	}
	var req domain.BudgetRequest
	if !decodeConversationBodyLimit(w, r, &req, maxBudgetBody) {
		return
	}
	if !slices.Contains([]string{"", orchestratorbudget.ProblemSignInExpired, orchestratorbudget.ProblemUnreachable}, req.CloudBillingProblem) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_BUDGET_REQUEST", "cloudBillingProblem must be sign_in_expired or unreachable", nil)
		return
	}
	grant := access.CallerFrom(r.Context()).Grant
	req.Caller = domain.SessionID(caller.From(r.Context()))
	req.ProjectOnly = grant != nil && len(grant.Projects) > 0
	budget, err := c.Svc.Budget(r.Context(), req)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "BUDGET_READ_FAILED", "Unable to read the budget")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, budget)
}
