package domain

import (
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type CriterionStatus string

const (
	CriterionUnverified CriterionStatus = "unverified"
	CriterionVerified   CriterionStatus = "verified"
	CriterionStale      CriterionStatus = "stale"
)

func (s CriterionStatus) Valid() bool {
	return s == CriterionUnverified || s == CriterionVerified || s == CriterionStale
}

type ObjectiveCriterion struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

type CriterionState struct {
	Status      CriterionStatus `json:"status" enum:"unverified,verified,stale"`
	Environment string          `json:"environment,omitempty"`
	VerifiedAt  *time.Time      `json:"verifiedAt,omitempty"`
}

type SessionObjectiveCriterion struct {
	ID          string          `json:"id"`
	Text        string          `json:"text"`
	Owned       bool            `json:"owned"`
	Status      CriterionStatus `json:"status" enum:"unverified,verified,stale"`
	Environment string          `json:"environment,omitempty"`
	VerifiedAt  *time.Time      `json:"verifiedAt,omitempty"`
}

type ObjectiveVersionSummary struct {
	Version   int       `json:"version"`
	Title     string    `json:"title"`
	Rationale string    `json:"rationale,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

type SessionObjective struct {
	ObjectiveID   string                      `json:"objectiveId"`
	Title         string                      `json:"title"`
	Version       int                         `json:"version"`
	Criteria      []SessionObjectiveCriterion `json:"criteria"`
	Restrictions  string                      `json:"restrictions,omitempty"`
	Rationale     string                      `json:"rationale,omitempty"`
	VerifiedCount int                         `json:"verifiedCount"`
	TotalCount    int                         `json:"totalCount"`
	Versions      []ObjectiveVersionSummary   `json:"versions"`
	UpdatedAt     time.Time                   `json:"updatedAt"`
}

type SessionObjectiveInput struct {
	Title         string               `json:"title"`
	Criteria      []ObjectiveCriterion `json:"criteria"`
	Restrictions  string               `json:"restrictions,omitempty"`
	Rationale     string               `json:"rationale,omitempty"`
	OwnedCriteria []string             `json:"ownedCriteria,omitempty"`
}

func (in SessionObjectiveInput) Validate() error {
	if strings.TrimSpace(in.Title) == "" {
		return errors.New("objective title is required")
	}
	if len(in.Criteria) == 0 {
		return errors.New("at least one acceptance criterion is required")
	}
	for _, c := range in.Criteria {
		if strings.TrimSpace(c.Text) == "" {
			return errors.New("acceptance criterion text cannot be empty")
		}
	}
	return nil
}

type UpdateCriterionStateInput struct {
	Status      CriterionStatus `json:"status" enum:"unverified,verified,stale"`
	Environment string          `json:"environment,omitempty"`
}

func (in UpdateCriterionStateInput) Validate() error {
	if !in.Status.Valid() {
		return errors.Errorf("invalid criterion status %q", in.Status)
	}
	return nil
}
