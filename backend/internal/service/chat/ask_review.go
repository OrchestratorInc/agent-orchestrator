package chat

import (
	"context"
	"slices"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/askuser"
)

const (
	// reviewUseWindow is how far back pull requests count, and more than reviewUsePercent of them must have been reviewed.
	reviewUseWindow  = 14 * 24 * time.Hour
	reviewUsePercent = 50
)

// ErrReviewQuestionInvalid means a review question names no pull request the asking session may offer to review.
var ErrReviewQuestionInvalid = errors.New("invalid review question")

// ErrReviewQuestionChanged means a pull request joined the question after the card the user answered was drawn.
var ErrReviewQuestionChanged = errors.New("another pull request joined this question; check the list and answer again")

// ErrReviewQuestionUserOnly means an agent tried to answer a question only the user's own answer settles.
var ErrReviewQuestionUserOnly = errors.New("only the user decides whether a pull request is reviewed: ask them to answer it in Orchestrator")

// ReviewUse is what the store knows of the user's pull requests and their reviews.
type ReviewUse interface {
	GetPR(ctx context.Context, url string) (domain.PullRequest, bool, error)
	ListPRsBySession(ctx context.Context, id domain.SessionID) ([]domain.PullRequest, error)
	ListReviewRunsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReviewRun, error)
	CountRecentPRReviewUse(ctx context.Context, since time.Time, except string) (prs, reviewed int, err error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	LastReviewAnswer(ctx context.Context, id domain.ProjectID) (reviewer domain.ReviewerConfig, answered bool, err error)
}

// reviewOffer tells the question card which pull requests to review and the reviewer it starts from. Remember makes it
// the question whether to do so for every pull request.
type reviewOffer struct {
	ProjectID       domain.ProjectID       `json:"projectId"`
	Remember        bool                   `json:"remember"`
	Harness         domain.AgentHarness    `json:"harness"`
	ReviewerHarness domain.ReviewerHarness `json:"reviewerHarness,omitempty"`
	ReviewerConfig  domain.AgentConfig     `json:"reviewerConfig"`
	PRs             []offeredPR            `json:"prs"`
}

type offeredPR struct {
	SessionID domain.SessionID `json:"sessionId"`
	URL       string           `json:"url"`
	Number    int              `json:"number"`
	Title     string           `json:"title"`
	Draft     bool             `json:"draft"`
	Additions int              `json:"additions"`
	Deletions int              `json:"deletions"`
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
	reviewer, answered, err := s.reviews.LastReviewAnswer(ctx, owner.ProjectID)
	if err != nil {
		return nil, err
	}
	remember := false
	if !question.ReviewAsked {
		project, found, err := s.reviews.GetProject(ctx, string(owner.ProjectID))
		if err != nil {
			return nil, err
		}
		if !found || project.Config.ReviewQuestionOff || project.Config.WorkersRequestReview || owner.AutoReviewEnabled || (!owner.AutoInjectCI && !owner.AutoInjectReview && !owner.AutoInjectConflicts) {
			return nil, nil
		}
		owned, err := s.reviews.ListPRsBySession(ctx, owner.ID)
		if err != nil {
			return nil, err
		}
		remember = answered && !project.Config.AutoReview && !slices.ContainsFunc(owned, func(other domain.PullRequest) bool {
			return other.URL != pr.URL && !other.Merged && !other.Closed
		})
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
	if reviewer.Harness == "" {
		reviewer = domain.ReviewerConfig{Harness: owner.ReviewerHarness, AgentConfig: owner.ReviewerConfig}
	}
	return &reviewOffer{
		ProjectID: owner.ProjectID, Remember: remember,
		Harness: owner.Harness, ReviewerHarness: reviewer.Harness, ReviewerConfig: reviewer.AgentConfig,
		PRs: []offeredPR{{SessionID: owner.ID, URL: pr.URL, Number: pr.Number, Title: pr.Title, Draft: pr.Draft, Additions: pr.Additions, Deletions: pr.Deletions}},
	}, nil
}

// joinReviewQuestion adds offer to the chat's open review question, so pull requests that are ready together share one
// card. It reports that question's request ID, or "" when there is none to join.
func (c *Controller) joinReviewQuestion(ctx context.Context, asked askuser.Question, offer *reviewOffer) (string, error) {
	c.mu.Lock()
	var requestID string
	var open *askQuestion
	for id, question := range c.askQuestions {
		if question.review != nil && question.review.ProjectID == offer.ProjectID && len(question.questions) == 1 {
			requestID, open = id, question
		}
	}
	if open == nil {
		c.mu.Unlock()
		return "", nil
	}
	merged, joined := open.questions[0], *open.review
	c.mu.Unlock()

	if slices.ContainsFunc(joined.PRs, func(pr offeredPR) bool { return pr.URL == offer.PRs[0].URL }) {
		return requestID, nil
	}
	merged.Question += "\n" + asked.Question
	merged.Options = asked.Options
	joined.PRs = append(slices.Clone(joined.PRs), offer.PRs...)
	joined.Remember = joined.Remember && offer.Remember
	input := reviewInput([]askuser.Question{merged}, &joined)
	updated, err := c.store.UpdatePendingInput(ctx, c.conversation.ID, requestID, input.Message, string(inputDetail(input)), c.now())
	if err != nil {
		return "", errors.Errorf("add to review question: %w", err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !updated || c.askQuestions[requestID] != open {
		return "", nil
	}
	open.questions, open.review = []askuser.Question{merged}, &joined
	return requestID, nil
}

// hasUnseenPR reports whether o holds a pull request that the card answered with content did not list.
func (o *reviewOffer) hasUnseenPR(content map[string]any) bool {
	offered, ok := content["offered"].([]any)
	return o != nil && ok && slices.ContainsFunc(o.PRs, func(pr offeredPR) bool { return !slices.Contains(offered, any(pr.URL)) })
}

func reviewInput(questions []askuser.Question, offer *reviewOffer) *ports.ChatInputRequest {
	message, schema := askuser.Form(questions)
	if offer != nil {
		schema["_meta"] = map[string]any{domain.ReviewQuestionMetaKey: offer}
	}
	return &ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: message, Schema: schema}
}
