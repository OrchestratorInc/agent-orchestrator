package chat

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

const (
	// reviewUseWindow is how far back pull requests count, and more than reviewUsePercent of them must have been reviewed.
	reviewUseWindow  = 14 * 24 * time.Hour
	reviewUsePercent = 50

	reviewOfferMetaKey = "ao/review"
)

// ErrReviewQuestionInvalid means a review question names no pull request the asking session may offer to review.
var ErrReviewQuestionInvalid = errors.New("invalid review question")

// ReviewUse is what the store knows of the user's pull requests and their reviews.
type ReviewUse interface {
	GetPR(ctx context.Context, url string) (domain.PullRequest, bool, error)
	ListReviewRunsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReviewRun, error)
	CountRecentPRReviewUse(ctx context.Context, since time.Time, except string) (prs, reviewed int, err error)
}

// reviewOffer tells the question card which pull request to review and what to show of it, in which worker's session, and
// that session's own reviewer, which the card starts from.
type reviewOffer struct {
	SessionID       domain.SessionID       `json:"sessionId"`
	ProjectID       domain.ProjectID       `json:"projectId"`
	PRURL           string                 `json:"prUrl"`
	PRNumber        int                    `json:"prNumber"`
	PRTitle         string                 `json:"prTitle"`
	PRDraft         bool                   `json:"prDraft"`
	Additions       int                    `json:"additions"`
	Deletions       int                    `json:"deletions"`
	Harness         domain.AgentHarness    `json:"harness"`
	ReviewerHarness domain.ReviewerHarness `json:"reviewerHarness,omitempty"`
	ReviewerConfig  domain.AgentConfig     `json:"reviewerConfig"`
}

// offerReview decides whether caller may ask the user about a review. Nil means not to ask.
func (s *Service) offerReview(ctx context.Context, caller domain.SessionRecord, question askuser.Question) (*reviewOffer, error) {
	if s.reviews == nil {
		return nil, nil
	}
	pr, found, err := s.reviews.GetPR(ctx, question.ReviewPR)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errors.Errorf("%w: no session has the pull request %s", ErrReviewQuestionInvalid, question.ReviewPR)
	}
	owner, found, err := s.sessions.GetSession(ctx, pr.SessionID)
	if err != nil {
		return nil, err
	}
	if !found || owner.Kind != domain.KindWorker || (owner.ID != caller.ID && (caller.Kind != domain.KindOrchestrator || owner.ProjectID != caller.ProjectID)) {
		return nil, errors.Errorf("%w: %s is not a pull request of yours or your workers", ErrReviewQuestionInvalid, question.ReviewPR)
	}
	if pr.Merged || pr.Closed {
		return nil, nil
	}
	if !question.ReviewAsked {
		if owner.AutoReviewEnabled {
			return nil, nil
		}
		runs, err := s.reviews.ListReviewRunsBySession(ctx, owner.ID)
		if err != nil {
			return nil, err
		}
		for _, run := range runs {
			if run.PRURL == pr.URL && run.TargetSHA == pr.HeadSHA && run.Status != domain.ReviewRunFailed && run.Status != domain.ReviewRunCancelled {
				return nil, nil
			}
		}
		prs, reviewed, err := s.reviews.CountRecentPRReviewUse(ctx, s.now().Add(-reviewUseWindow), pr.URL)
		if err != nil {
			return nil, err
		}
		if reviewed*100 <= prs*reviewUsePercent {
			return nil, nil
		}
	}
	return &reviewOffer{
		SessionID: owner.ID, ProjectID: owner.ProjectID, PRURL: pr.URL, PRNumber: pr.Number, PRTitle: pr.Title, PRDraft: pr.Draft, Additions: pr.Additions, Deletions: pr.Deletions,
		Harness: owner.Harness, ReviewerHarness: owner.ReviewerHarness, ReviewerConfig: owner.ReviewerConfig,
	}, nil
}
