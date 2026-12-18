package sessionmanager

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type sessionObjectiveStore interface {
	GetSessionObjective(ctx context.Context, sessionID domain.SessionID) (domain.SessionObjective, bool, error)
	InheritSessionObjective(ctx context.Context, parentSessionID, childSessionID domain.SessionID, ownedCriteria []string, now time.Time) (bool, error)
}

func sessionObjectivePrompt(obj domain.SessionObjective) string {
	var b strings.Builder
	fmt.Fprintf(&b, "## Objective (v%d): %s\n\n", obj.Version, obj.Title)
	if obj.Restrictions != "" {
		fmt.Fprintf(&b, "Restrictions: %s\n\n", obj.Restrictions)
	}
	var owned, parentScope []domain.SessionObjectiveCriterion
	for _, c := range obj.Criteria {
		if c.Owned {
			owned = append(owned, c)
		} else {
			parentScope = append(parentScope, c)
		}
	}
	if len(owned) > 0 {
		b.WriteString("Owned acceptance criteria:\n")
		for _, c := range owned {
			fmt.Fprintf(&b, "- [%s] %s\n", criterionMark(c.Status), c.Text)
		}
	}
	if len(parentScope) > 0 {
		if len(owned) > 0 {
			b.WriteString("\n")
		}
		b.WriteString("Parent-scope criteria (outside this slice — do not mark the parent objective complete while these remain unverified):\n")
		for _, c := range parentScope {
			fmt.Fprintf(&b, "- [%s] %s\n", criterionMark(c.Status), c.Text)
		}
	}
	return strings.TrimSpace(b.String())
}

func criterionMark(status domain.CriterionStatus) string {
	switch status {
	case domain.CriterionVerified:
		return "x"
	case domain.CriterionStale:
		return "!"
	default:
		return " "
	}
}
