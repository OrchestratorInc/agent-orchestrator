package store

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// AskCloudAccess records that a Cloud session wants to use this computer and returns the owner's answer so far.
func (s *Store) AskCloudAccess(ctx context.Context, ask domain.CloudAccessRequest) (domain.CloudAccessState, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.AskCloudSessionAccess(ctx, gen.AskCloudSessionAccessParams{
		CloudSessionID: ask.SessionID, OrgID: ask.OrgID, Name: ask.Name, ProjectName: ask.ProjectName, Request: ask.Request, OutsideFeedback: ask.OutsideFeedback, AskedAt: ask.AskedAt,
	}); err != nil {
		return "", errors.Errorf("ask Cloud session access: %w", err)
	}
	state, err := s.qw.GetCloudSessionAccessState(ctx, ask.SessionID)
	if err != nil {
		return "", errors.Errorf("read Cloud session access: %w", err)
	}
	return domain.CloudAccessState(state), nil
}

// WaitingCloudAccess lists the Cloud sessions the owner has not answered, oldest first.
func (s *Store) WaitingCloudAccess(ctx context.Context) ([]domain.CloudAccessRequest, error) {
	rows, err := s.qr.ListWaitingCloudSessionAccess(ctx)
	if err != nil {
		return nil, errors.Errorf("list Cloud session access: %w", err)
	}
	asks := make([]domain.CloudAccessRequest, len(rows))
	for i, row := range rows {
		asks[i] = domain.CloudAccessRequest{SessionID: row.CloudSessionID, OrgID: row.OrgID, Name: row.Name, ProjectName: row.ProjectName, Request: row.Request, AskedAt: row.AskedAt, OutsideFeedback: row.OutsideFeedback}
	}
	return asks, nil
}

// AnswerCloudAccess records the owner's answer to the request they saw, reporting false when it no longer waits or feedback arrived since.
func (s *Store) AnswerCloudAccess(ctx context.Context, sessionID, outsideFeedback string, state domain.CloudAccessState) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.AnswerCloudSessionAccess(ctx, gen.AnswerCloudSessionAccessParams{State: string(state), CloudSessionID: sessionID, OutsideFeedback: outsideFeedback})
	if err != nil {
		return false, errors.Errorf("answer Cloud session access: %w", err)
	}
	return rows == 1, nil
}

// UseCloudTaskApproval spends an approval. first is whether this call spent it; same is whether it was spent on this very request.
func (s *Store) UseCloudTaskApproval(ctx context.Context, approval domain.CloudTaskApproval, now time.Time) (first, same bool, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.PruneCloudTaskApprovals(ctx, now.Add(-24*time.Hour)); err != nil {
		return false, false, errors.Errorf("prune Cloud task approvals: %w", err)
	}
	rows, err := s.qw.UseCloudTaskApproval(ctx, gen.UseCloudTaskApprovalParams{
		ID: approval.ID, Digest: approval.Digest, RequestID: approval.RequestID, ExpiresAt: approval.ExpiresAt.UTC(),
	})
	if err != nil {
		return false, false, errors.Errorf("use Cloud task approval: %w", err)
	}
	if rows == 1 {
		return true, true, nil
	}
	used, err := s.qw.GetCloudTaskApproval(ctx, approval.ID)
	if err != nil {
		return false, false, errors.Errorf("read Cloud task approval: %w", err)
	}
	return false, used.Digest == approval.Digest && used.RequestID == approval.RequestID, nil
}
