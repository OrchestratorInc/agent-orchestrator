package orchestratorevent

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

type subscriptionLister interface {
	ListOrchestratorSubscriptions(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorSubscription, error)
}

// checkObjectives wakes each orchestrator whose objective changed since it was last told, so it sets itself up for the new one.
// The first look at a project after a start only remembers its objective.
func (h *HealthLoop) checkObjectives(ctx context.Context, t *tickState) error {
	var errs []error
	for _, project := range t.projects {
		projectID := domain.ProjectID(project.ID)
		objective := ""
		if project.Config.Identity != nil {
			objective = strings.TrimSpace(project.Config.Identity.Objective)
		}
		told, seen := h.objectives[projectID]
		if !seen {
			h.objectives[projectID] = objective
			continue
		}
		if told == objective || t.skip[projectID] || !t.orchestrated[projectID] {
			continue
		}
		payload := domain.ObjectiveChangedPayload{Previous: told, Objective: objective, ObjectiveID: domain.ObjectiveID(objective)}
		if lister, ok := h.store.(subscriptionLister); ok {
			subs, err := lister.ListOrchestratorSubscriptions(ctx, projectID)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			for _, sub := range subs {
				if sub.Open() && sub.ObjectiveID != payload.ObjectiveID {
					payload.Earlier = append(payload.Earlier, domain.ObjectiveSubscription{ID: sub.ID, Connector: sub.Connector, Target: sub.Target})
				}
			}
		}
		if err := h.handle(ctx, domain.ObjectiveChangedEvent(projectID, payload, t.now)); err != nil {
			errs = append(errs, errors.Errorf("project %s objective wake: %w", projectID, err))
			continue
		}
		h.objectives[projectID] = objective
	}
	return errors.Join(errs...)
}

func objectiveTrigger(event domain.OrchestratorEvent) reportsvc.WakeTrigger {
	var p domain.ObjectiveChangedPayload
	_ = json.Unmarshal(event.Payload, &p)
	return reportsvc.WakeTrigger{Kind: domain.WakeTriggerObjective, Ref: p.ObjectiveID, Why: "The user changed your objective.", Text: objectiveText(p)}
}

// objectiveText tells the orchestrator its new objective and asks it to bring its setup in line with it.
func objectiveText(p domain.ObjectiveChangedPayload) string {
	var b strings.Builder
	b.WriteString("Your objective changed.\n\nBefore: ")
	b.WriteString(orNoObjective(p.Previous))
	b.WriteString("\n\nNow: ")
	b.WriteString(orNoObjective(p.Objective))
	b.WriteString("\n\nBring your setup in line with it before other work:\n")
	b.WriteString("- Check what you have: `ao subscribe ls`, `ao follow-up list` and `ao orchestrator routine list`.\n")
	b.WriteString("- Cancel subscriptions, watches and routines the new objective no longer needs.\n")
	b.WriteString("- Set up what it does need: `ao subscribe connectors` shows what you can subscribe to, then `ao subscribe`, `ao follow-up watch` and `ao orchestrator routine add`.\n")
	b.WriteString("- Your rules are the user's. If one of them conflicts with the new objective, tell the user and suggest the change; do not work around it.\n")
	if len(p.Earlier) > 0 {
		b.WriteString("\nSubscriptions you set up for an earlier objective:\n")
		for _, s := range p.Earlier {
			fmt.Fprintf(&b, "- %s: %s %q\n", s.ID, s.Connector, s.Target)
		}
	}
	if p.Objective == "" {
		b.WriteString("\nWith no objective, cancel what you set up for the old one unless the user still wants it.")
	}
	return strings.TrimRight(b.String(), "\n")
}

func orNoObjective(objective string) string {
	if strings.TrimSpace(objective) == "" {
		return "(none)"
	}
	return objective
}
