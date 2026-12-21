package report

import (
	"context"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Stuck-delivery detection thresholds and delivery log query bounds.
const (
	StuckAttemptThreshold            int64 = 10
	StuckAgeThreshold                      = time.Hour
	DefaultDeliverySummaryWindowDays       = 7
	DefaultDeliveryEventsLimit             = 100
	MaxDeliveryEventsLimit                 = 500
)

type deliveryDiagnosticsStore interface {
	ListStuckReportCandidates(ctx context.Context, attemptThreshold int64, overdueCutoff, ageCutoff time.Time) ([]domain.ReportRecord, error)
	GetReportDeliverySummary(ctx context.Context, since time.Time, windowDays int) (domain.ReportDeliverySummary, error)
	ListReportDeliveryEvents(ctx context.Context, filter domain.ReportDeliveryEventFilter) ([]domain.ReportDeliveryEvent, error)
}

type projectSessionsReader interface {
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
}

// ListStuckDeliveries returns grouped stuck or failed report deliveries and a rolling summary.
func (s *Service) ListStuckDeliveries(ctx context.Context) ([]domain.StuckReportDeliveryGroup, domain.ReportDeliverySummary, error) {
	if s == nil || s.store == nil {
		return nil, domain.ReportDeliverySummary{}, errors.New("report: store is required")
	}
	reader, ok := s.store.(deliveryDiagnosticsStore)
	if !ok {
		return nil, domain.ReportDeliverySummary{}, errors.New("report: delivery diagnostics reader is required")
	}
	now := s.now().UTC()
	cutoff := now.Add(-StuckAgeThreshold)
	rows, err := reader.ListStuckReportCandidates(ctx, StuckAttemptThreshold, cutoff, cutoff)
	if err != nil {
		return nil, domain.ReportDeliverySummary{}, err
	}
	summary, err := reader.GetReportDeliverySummary(ctx, now.AddDate(0, 0, -DefaultDeliverySummaryWindowDays), DefaultDeliverySummaryWindowDays)
	if err != nil {
		return nil, domain.ReportDeliverySummary{}, err
	}
	recipients, err := s.resolveProjectRecipients(ctx, rows)
	if err != nil {
		return nil, domain.ReportDeliverySummary{}, err
	}
	return GroupStuckDeliveries(rows, recipients, now), summary, nil
}

// ListDeliveryEvents returns chronological report delivery transition events matching filter.
func (s *Service) ListDeliveryEvents(ctx context.Context, filter domain.ReportDeliveryEventFilter) ([]domain.ReportDeliveryEvent, error) {
	if s == nil || s.store == nil {
		return nil, errors.New("report: store is required")
	}
	reader, ok := s.store.(deliveryDiagnosticsStore)
	if !ok {
		return nil, errors.New("report: delivery diagnostics reader is required")
	}
	if filter.Limit <= 0 {
		filter.Limit = DefaultDeliveryEventsLimit
	}
	if filter.Limit > MaxDeliveryEventsLimit {
		filter.Limit = MaxDeliveryEventsLimit
	}
	return reader.ListReportDeliveryEvents(ctx, filter)
}

func (s *Service) resolveProjectRecipients(ctx context.Context, rows []domain.ReportRecord) (map[domain.ProjectID]string, error) {
	recipients := map[domain.ProjectID]string{}
	sessionReader, ok := s.store.(projectSessionsReader)
	if !ok {
		return recipients, nil
	}
	seen := map[domain.ProjectID]bool{}
	for _, row := range rows {
		if row.TargetSessionID != "" || row.ProjectID == "" || seen[row.ProjectID] {
			continue
		}
		seen[row.ProjectID] = true
		sessions, err := sessionReader.ListSessions(ctx, row.ProjectID)
		if err != nil {
			return nil, errors.Errorf("list project %s sessions for delivery recipients: %w", row.ProjectID, err)
		}
		if orch, ok := newestOrchestrator(sessions); ok {
			recipients[row.ProjectID] = string(orch.ID)
		}
	}
	return recipients, nil
}

type stuckGroupKey struct {
	projectID  domain.ProjectID
	targetID   domain.SessionID
	causeClass string
	terminal   bool
}

// GroupStuckDeliveries aggregates stuck and failed reports by project, recipient, cause, and terminal state.
func GroupStuckDeliveries(rows []domain.ReportRecord, projectRecipients map[domain.ProjectID]string, now time.Time) []domain.StuckReportDeliveryGroup {
	if len(rows) == 0 {
		return []domain.StuckReportDeliveryGroup{}
	}
	byKey := map[stuckGroupKey]*domain.StuckReportDeliveryGroup{}
	for _, row := range rows {
		terminal := row.DeliveryState == domain.ReportFailed
		causeClass := ClassifyDeliveryCause(row)
		key := stuckGroupKey{
			projectID:  row.ProjectID,
			targetID:   row.TargetSessionID,
			causeClass: causeClass,
			terminal:   terminal,
		}
		recipient := string(row.TargetSessionID)
		if recipient == "" {
			recipient = projectRecipients[row.ProjectID]
			if recipient == "" {
				recipient = "no active orchestrator"
			}
		}
		age := max(now.Sub(row.CreatedAt), 0)
		group, exists := byKey[key]
		if !exists {
			byKey[key] = &domain.StuckReportDeliveryGroup{
				ProjectID:      row.ProjectID,
				SessionID:      row.SessionID,
				SessionIDs:     []domain.SessionID{row.SessionID},
				ReportID:       row.ID,
				Recipient:      recipient,
				CauseClass:     causeClass,
				Cause:          row.LastError,
				Attempts:       row.DeliveryAttempts,
				Age:            age,
				OldestReportAt: row.CreatedAt,
				Deliveries:     1,
				Terminal:       terminal,
			}
			continue
		}
		group.Deliveries++
		if !slices.Contains(group.SessionIDs, row.SessionID) {
			group.SessionIDs = append(group.SessionIDs, row.SessionID)
		}
		if row.DeliveryAttempts > group.Attempts {
			group.Attempts = row.DeliveryAttempts
		}
		if row.CreatedAt.Before(group.OldestReportAt) {
			group.OldestReportAt = row.CreatedAt
			group.Age = age
			group.SessionID = row.SessionID
			group.ReportID = row.ID
		}
		if group.Cause == "" && row.LastError != "" {
			group.Cause = row.LastError
		}
	}
	groups := make([]domain.StuckReportDeliveryGroup, 0, len(byKey))
	for _, group := range byKey {
		sort.Slice(group.SessionIDs, func(i, j int) bool { return group.SessionIDs[i] < group.SessionIDs[j] })
		groups = append(groups, *group)
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].Terminal != groups[j].Terminal {
			return !groups[i].Terminal
		}
		if groups[i].Age != groups[j].Age {
			return groups[i].Age > groups[j].Age
		}
		if groups[i].ProjectID != groups[j].ProjectID {
			return groups[i].ProjectID < groups[j].ProjectID
		}
		return groups[i].CauseClass < groups[j].CauseClass
	})
	return groups
}

// ClassifyDeliveryCause maps a report's last delivery error into a stable cause class.
func ClassifyDeliveryCause(row domain.ReportRecord) string {
	lower := strings.ToLower(strings.TrimSpace(row.LastError))
	switch {
	case strings.Contains(lower, "no active orchestrator"):
		return "no_active_orchestrator"
	case strings.Contains(lower, "orchestrator is busy") ||
		strings.Contains(lower, "orchestrator cannot take reports right now") ||
		strings.Contains(lower, "unsent draft") ||
		strings.Contains(lower, "busy"):
		return "orchestrator_busy"
	case strings.Contains(lower, "unacknowledged") || strings.Contains(lower, "not observed") || strings.Contains(lower, "message queue"):
		return "unacknowledged_delivery"
	case strings.Contains(lower, "delivery mode") || strings.Contains(lower, "unsupported"):
		return "unsupported_delivery_mode"
	case strings.Contains(lower, "interrupt window"):
		return "interrupt_throttled"
	case strings.Contains(lower, "daemon restart"):
		return "delivery_claim_recovered"
	case lower == "":
		if row.DeliveryState == domain.ReportClaimed {
			return "claim_in_progress"
		}
		return "delivery_overdue"
	default:
		return "delivery_error"
	}
}
