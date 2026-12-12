package store

import (
	"context"
	"database/sql"
	"slices"
	"time"

	moderncsqlite "modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/contract"
)

// CreateNotification inserts one unread notification. It returns created=false
// when the open dedupe index already has a matching row — open meaning unseen
// or still unresolved, so a notification the user has already looked at is not
// re-raised while its underlying issue is unchanged.
func (s *Store) CreateNotification(ctx context.Context, rec domain.NotificationRecord) (domain.NotificationRecord, bool, error) {
	if err := rec.Validate(); err != nil {
		return domain.NotificationRecord{}, false, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if existing, ok, err := s.getNotificationByDedupe(ctx, rec); err != nil {
		return domain.NotificationRecord{}, false, err
	} else if ok {
		return existing, false, nil
	}
	row, err := s.qw.CreateNotification(ctx, gen.CreateNotificationParams{
		ID:        rec.ID,
		SessionID: rec.SessionID,
		ProjectID: optionalProjectID(rec.ProjectID),
		PRURL:     rec.PRURL,
		Type:      rec.Type,
		Title:     rec.Title,
		Body:      rec.Body,
		Status:    rec.Status,
		CreatedAt: rec.CreatedAt,
		SourceKey: rec.SourceKey,
	})
	if err != nil {
		if isSQLiteUnique(err) {
			if existing, ok, lookupErr := s.getNotificationByDedupe(ctx, rec); lookupErr != nil {
				return domain.NotificationRecord{}, false, lookupErr
			} else if ok {
				return existing, false, nil
			}
		}
		return domain.NotificationRecord{}, false, errors.Errorf("create notification %s: %w", rec.ID, err)
	}
	return notificationFromGen(row), true, nil
}

func (s *Store) getNotificationByDedupe(ctx context.Context, rec domain.NotificationRecord) (domain.NotificationRecord, bool, error) {
	if rec.SourceKey != "" {
		row, err := s.qw.GetNotificationBySourceKey(ctx, rec.SourceKey)
		if errors.Is(err, sql.ErrNoRows) {
			return domain.NotificationRecord{}, false, nil
		}
		if err != nil {
			return domain.NotificationRecord{}, false, errors.Errorf("lookup notification source dedupe: %w", err)
		}
		return notificationFromGen(row), true, nil
	}
	return s.getOpenNotificationByDedupe(ctx, rec)
}

// ListNotifications returns one stable newest-first page of notifications.
func (s *Store) ListNotifications(
	ctx context.Context,
	status domain.NotificationListStatus,
	beforeCreatedAt time.Time,
	beforeID string,
	limit int,
) ([]domain.NotificationRecord, error) {
	var (
		rows []gen.Notification
		err  error
	)
	switch status {
	case domain.NotificationListUnread:
		rows, err = s.qr.ListUnreadNotificationsPage(ctx, gen.ListUnreadNotificationsPageParams{
			BeforeID:        beforeID,
			BeforeCreatedAt: beforeCreatedAt,
			PageLimit:       int64(limit),
		})
	case domain.NotificationListUnresolved:
		rows, err = s.qr.ListUnresolvedNotificationsPage(ctx, gen.ListUnresolvedNotificationsPageParams{
			BeforeID:        beforeID,
			BeforeCreatedAt: beforeCreatedAt,
			PageLimit:       int64(limit),
		})
	default:
		rows, err = s.qr.ListNotificationsPage(ctx, gen.ListNotificationsPageParams{
			BeforeID:        beforeID,
			BeforeCreatedAt: beforeCreatedAt,
			PageLimit:       int64(limit),
		})
	}
	if err != nil {
		return nil, errors.Errorf("list notifications: %w", err)
	}
	return notificationsFromGen(rows), nil
}

// CountUnreadNotifications returns the exact unread badge count independently
// from the bounded history page.
func (s *Store) CountUnreadNotifications(ctx context.Context) (int64, error) {
	count, err := s.qr.CountUnreadNotifications(ctx)
	if err != nil {
		return 0, errors.Errorf("count unread notifications: %w", err)
	}
	return count, nil
}

// CountUnresolvedNotifications returns how many notifications still have an
// open underlying issue, independently from the bounded history page.
func (s *Store) CountUnresolvedNotifications(ctx context.Context) (int64, error) {
	count, err := s.qr.CountUnresolvedNotifications(ctx)
	if err != nil {
		return 0, errors.Errorf("count unresolved notifications: %w", err)
	}
	return count, nil
}

// ResolveSessionNotifications marks every open notification of one type on a
// session resolved and returns the rows it changed.
func (s *Store) ResolveSessionNotifications(
	ctx context.Context,
	id domain.SessionID,
	typ domain.NotificationType,
	at time.Time,
) ([]domain.NotificationRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows []gen.Notification
	err := s.inTx(ctx, "resolve session notifications", func(q *gen.Queries) error {
		if typ == domain.NotificationNeedsInput {
			answered, err := q.ListAnsweredNeedsInputSessions(ctx)
			if err != nil || !slices.Contains(answered, id) {
				return err
			}
		}
		var err error
		rows, err = resolveSessionNotifications(ctx, q, id, typ, at)
		return err
	})
	if err != nil {
		return nil, errors.Errorf("resolve session notifications %s/%s: %w", id, typ, err)
	}
	return notificationsFromGen(rows), nil
}

func resolveSessionNotifications(ctx context.Context, q *gen.Queries, id domain.SessionID, typ domain.NotificationType, at time.Time) ([]gen.Notification, error) {
	rows, err := q.ResolveSessionNotificationsByType(ctx, gen.ResolveSessionNotificationsByTypeParams{
		ResolvedAt: nullTime(at),
		SessionID:  id,
		Type:       typ,
	})
	if err != nil {
		return nil, err
	}
	_, err = q.DeleteDismissedSessionNotificationsByType(ctx, gen.DeleteDismissedSessionNotificationsByTypeParams{
		SessionID: id,
		Type:      typ,
	})
	return rows, err
}

// ResolvePRNotifications marks every open notification of one type on a PR
// resolved and returns the rows it changed.
func (s *Store) ResolvePRNotifications(
	ctx context.Context,
	prURL string,
	typ domain.NotificationType,
	at time.Time,
) ([]domain.NotificationRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows []gen.Notification
	err := s.inTx(ctx, "resolve pr notifications", func(q *gen.Queries) error {
		var err error
		rows, err = q.ResolvePRNotificationsByType(ctx, gen.ResolvePRNotificationsByTypeParams{
			ResolvedAt: nullTime(at),
			PRURL:      prURL,
			Type:       typ,
		})
		if err != nil {
			return err
		}
		_, err = q.DeleteDismissedPRNotificationsByType(ctx, gen.DeleteDismissedPRNotificationsByTypeParams{
			PRURL: prURL,
			Type:  typ,
		})
		return err
	})
	if err != nil {
		return nil, errors.Errorf("resolve pr notifications %s/%s: %w", prURL, typ, err)
	}
	return notificationsFromGen(rows), nil
}

// ResolveNotificationBySourceKey marks the open notification with this source
// key resolved and returns the rows it changed (none when it already was).
func (s *Store) ResolveNotificationBySourceKey(ctx context.Context, sourceKey string, at time.Time) ([]domain.NotificationRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows []gen.Notification
	err := s.inTx(ctx, "resolve notification by source key", func(q *gen.Queries) error {
		var err error
		rows, err = q.ResolveNotificationBySourceKey(ctx, gen.ResolveNotificationBySourceKeyParams{
			ResolvedAt: nullTime(at),
			SourceKey:  sourceKey,
		})
		if err != nil {
			return err
		}
		_, err = q.DeleteDismissedNotificationBySourceKey(ctx, sourceKey)
		return err
	})
	if err != nil {
		return nil, errors.Errorf("resolve notification %s: %w", sourceKey, err)
	}
	return notificationsFromGen(rows), nil
}

// ReconcileResolvedNotifications closes open notifications whose resolving
// transition happened while the daemon was down, by re-reading the durable
// session and PR facts. Without it a restart can strand a needs-input row in
// the unresolved list forever. Browser approvals never outlive the daemon, so
// every one still open is closed.
//
// Ready-to-merge is judged in Go rather than SQL: readiness is more than
// open/closed, and the SCM observer persists PR facts before it asks lifecycle
// to resolve, so a crash in that window leaves an open PR whose CI already went
// red. Both paths run domain.MergeReadiness so they cannot disagree.
func (s *Store) ReconcileResolvedNotifications(ctx context.Context, at time.Time) ([]domain.NotificationRecord, error) {
	candidates, err := s.qr.ListOpenReadyToMergeNotifications(ctx)
	if err != nil {
		return nil, errors.Errorf("list open ready-to-merge notifications: %w", err)
	}
	seen := map[string]bool{}
	stalePRs := make([]string, 0, len(candidates))
	for _, row := range candidates {
		if row.PRURL == "" || seen[row.PRURL] {
			continue
		}
		seen[row.PRURL] = true
		pr, ok, err := s.GetPR(ctx, row.PRURL)
		if err != nil {
			return nil, errors.Errorf("reconcile read pr %s: %w", row.PRURL, err)
		}
		if !ok {
			// No durable PR facts to judge against. Leave it for the next SCM
			// observation rather than guessing.
			continue
		}
		comments, err := s.ListPRComments(ctx, row.PRURL)
		if err != nil {
			return nil, errors.Errorf("reconcile read pr comments %s: %w", row.PRURL, err)
		}
		unresolved := false
		for _, c := range comments {
			if contract.IsActionableReviewComment(c.Resolved, c.IsBot, c.File, c.Line) {
				unresolved = true
				break
			}
		}
		if !domain.MergeReadinessOf(pr, unresolved).ReadyToMerge() {
			stalePRs = append(stalePRs, row.PRURL)
		}
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var resolved []domain.NotificationRecord
	err = s.inTx(ctx, "reconcile resolved notifications", func(q *gen.Queries) error {
		answered, err := q.ListAnsweredNeedsInputSessions(ctx)
		if err != nil {
			return errors.Errorf("list answered needs-input notifications: %w", err)
		}
		for _, id := range answered {
			rows, err := resolveSessionNotifications(ctx, q, id, domain.NotificationNeedsInput, at)
			if err != nil {
				return errors.Errorf("reconcile needs-input notifications %s: %w", id, err)
			}
			resolved = append(resolved, notificationsFromGen(rows)...)
		}
		approvals, err := q.ResolveOpenBrowserApprovalNotifications(ctx, nullTime(at))
		if err != nil {
			return errors.Errorf("reconcile browser approval notifications: %w", err)
		}
		if _, err := q.DeleteOpenDismissedBrowserApprovalNotifications(ctx); err != nil {
			return errors.Errorf("delete dismissed browser approval notifications: %w", err)
		}
		resolved = append(resolved, notificationsFromGen(approvals)...)
		for _, prURL := range stalePRs {
			rows, err := q.ResolvePRNotificationsByType(ctx, gen.ResolvePRNotificationsByTypeParams{
				ResolvedAt: nullTime(at),
				PRURL:      prURL,
				Type:       domain.NotificationReadyToMerge,
			})
			if err != nil {
				return errors.Errorf("reconcile ready-to-merge notifications %s: %w", prURL, err)
			}
			if _, err := q.DeleteDismissedPRNotificationsByType(ctx, gen.DeleteDismissedPRNotificationsByTypeParams{
				PRURL: prURL,
				Type:  domain.NotificationReadyToMerge,
			}); err != nil {
				return errors.Errorf("delete dismissed ready-to-merge notifications %s: %w", prURL, err)
			}
			resolved = append(resolved, notificationsFromGen(rows)...)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return resolved, nil
}

// MarkNotificationsRead acknowledges exactly the notifications the panel
// rendered. Clearing every unread row instead would strand anything past the
// first page — the client never held a cursor for it, and terminal types are
// not reachable through the unresolved list.
func (s *Store) MarkNotificationsRead(ctx context.Context, ids []string) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var updated int64
	for _, id := range ids {
		if _, err := s.qw.MarkNotificationRead(ctx, id); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			return updated, errors.Errorf("mark notification read %s: %w", id, err)
		}
		updated++
	}
	return updated, nil
}

// MarkNotificationRead marks one unread notification read.
func (s *Store) MarkNotificationRead(ctx context.Context, id string) (domain.NotificationRecord, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.MarkNotificationRead(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.NotificationRecord{}, false, nil
	}
	if err != nil {
		return domain.NotificationRecord{}, false, errors.Errorf("mark notification read %s: %w", id, err)
	}
	return notificationFromGen(row), true, nil
}

// MarkAllNotificationsRead marks every unread notification read.
func (s *Store) MarkAllNotificationsRead(ctx context.Context) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	count, err := s.qw.MarkAllNotificationsRead(ctx)
	if err != nil {
		return 0, errors.Errorf("mark all notifications read: %w", err)
	}
	return count, nil
}

// ClearAllNotifications hides every visible notification while retaining open
// rows for dedupe until their underlying condition resolves.
func (s *Store) ClearAllNotifications(ctx context.Context) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var count int64
	err := s.inTx(ctx, "clear all notifications", func(q *gen.Queries) error {
		var err error
		count, err = q.ClearAllNotifications(ctx)
		if err != nil {
			return err
		}
		_, err = q.DeleteResolvedDismissedNotifications(ctx)
		return err
	})
	if err != nil {
		return 0, errors.Errorf("clear all notifications: %w", err)
	}
	return count, nil
}

// DeleteNotification hides one visible notification and returns its original
// row while retaining open dedupe state until the underlying condition resolves.
func (s *Store) DeleteNotification(ctx context.Context, id string) (domain.NotificationRecord, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.GetNotificationForDismissal(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.NotificationRecord{}, false, nil
	}
	if err != nil {
		return domain.NotificationRecord{}, false, errors.Errorf("read notification for delete %s: %w", id, err)
	}
	updated, err := s.qw.DismissNotification(ctx, id)
	if err != nil {
		return domain.NotificationRecord{}, false, errors.Errorf("delete notification %s: %w", id, err)
	}
	if updated != 1 {
		return domain.NotificationRecord{}, false, nil
	}
	return notificationFromGen(row), true, nil
}

func (s *Store) getOpenNotificationByDedupe(ctx context.Context, rec domain.NotificationRecord) (domain.NotificationRecord, bool, error) {
	row, err := s.qw.GetOpenNotificationByDedupe(ctx, gen.GetOpenNotificationByDedupeParams{
		SessionID: rec.SessionID,
		Type:      rec.Type,
		PRURL:     rec.PRURL,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.NotificationRecord{}, false, nil
	}
	if err != nil {
		return domain.NotificationRecord{}, false, errors.Errorf("lookup open notification dedupe: %w", err)
	}
	return notificationFromGen(row), true, nil
}

func isSQLiteUnique(err error) bool {
	var sqliteErr *moderncsqlite.Error
	return errors.As(err, &sqliteErr) && sqliteErr.Code() == sqlite3.SQLITE_CONSTRAINT_UNIQUE
}

func isSQLiteForeignKey(err error) bool {
	var sqliteErr *moderncsqlite.Error
	return errors.As(err, &sqliteErr) && sqliteErr.Code() == sqlite3.SQLITE_CONSTRAINT_FOREIGNKEY
}

func notificationFromGen(row gen.Notification) domain.NotificationRecord {
	return domain.NotificationRecord{
		ID:         row.ID,
		SessionID:  row.SessionID,
		ProjectID:  projectIDValue(row.ProjectID),
		PRURL:      row.PRURL,
		Type:       row.Type,
		Title:      row.Title,
		Body:       row.Body,
		Status:     row.Status,
		CreatedAt:  row.CreatedAt,
		ResolvedAt: timeFromNull(row.ResolvedAt),
		SourceKey:  row.SourceKey,
	}
}

func notificationsFromGen(rows []gen.Notification) []domain.NotificationRecord {
	out := make([]domain.NotificationRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, notificationFromGen(row))
	}
	return out
}
