package store

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// CreateSessionInterfaceTransition claims the one active transition slot for a
// session. created=false returns the winner of a concurrent request rather than
// leaking a SQLite constraint as an internal error.
func (s *Store) CreateSessionInterfaceTransition(
	ctx context.Context,
	rec domain.SessionInterfaceTransition,
) (domain.SessionInterfaceTransition, bool, error) {
	if !rec.HistoryPolicy.Valid() {
		return domain.SessionInterfaceTransition{}, false,
			errors.Errorf("create interface transition: history policy %q is invalid", rec.HistoryPolicy)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.InsertSessionInterfaceTransition(ctx, gen.InsertSessionInterfaceTransitionParams{
		ID:                   rec.ID,
		SessionID:            rec.SessionID,
		SourceMode:           rec.SourceMode,
		TargetMode:           rec.TargetMode,
		Policy:               rec.Policy,
		HistoryPolicy:        rec.HistoryPolicy,
		Phase:                rec.Phase,
		NativeConversationID: rec.NativeConversationID,
		DegradedKind:         rec.DegradedKind,
		CreatedAt:            rec.CreatedAt,
		UpdatedAt:            rec.UpdatedAt,
		SourceAccountID:      rec.SourceAccountID,
		TargetAccountID:      rec.TargetAccountID,
		ResumeTurnID:         rec.ResumeTurnID,
		ResumeHarness:        string(rec.ResumeHarness),
	})
	if err == nil {
		return transitionRowToDomain(row), true, nil
	}
	if !isSQLiteUnique(err) {
		return domain.SessionInterfaceTransition{}, false, errors.Errorf("create interface transition for %s: %w", rec.SessionID, err)
	}
	existing, lookupErr := s.qw.GetActiveSessionInterfaceTransition(ctx, rec.SessionID)
	if lookupErr != nil {
		return domain.SessionInterfaceTransition{}, false, errors.Errorf("read winning interface transition for %s: %w", rec.SessionID, lookupErr)
	}
	return transitionRowToDomain(existing), false, nil
}

// CreateSessionInterfaceTransitionAfter claims a provider-history recovery
// only while expectedPredecessorID is still the exact latest saga. The read and
// insert share the writer transaction and lock, closing the consent TOCTOU gap.
func (s *Store) CreateSessionInterfaceTransitionAfter(
	ctx context.Context,
	rec domain.SessionInterfaceTransition,
	expectedPredecessorID string,
) (transition domain.SessionInterfaceTransition, created, predecessorMatched bool, err error) {
	if !rec.HistoryPolicy.Valid() {
		return domain.SessionInterfaceTransition{}, false, false,
			errors.Errorf("create interface transition: history policy %q is invalid", rec.HistoryPolicy)
	}
	if expectedPredecessorID == "" {
		return domain.SessionInterfaceTransition{}, false, false,
			errors.Errorf("create interface transition: expected predecessor is empty")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "create interface transition after predecessor", func(q *gen.Queries) error {
		latest, lookupErr := q.GetLatestSessionInterfaceTransition(ctx, rec.SessionID)
		if errors.Is(lookupErr, sql.ErrNoRows) {
			return nil
		}
		if lookupErr != nil {
			return errors.Errorf("read latest interface transition for %s: %w", rec.SessionID, lookupErr)
		}
		if latest.ID != expectedPredecessorID {
			return nil
		}
		predecessorMatched = true
		row, insertErr := q.InsertSessionInterfaceTransition(ctx, gen.InsertSessionInterfaceTransitionParams{
			ID: rec.ID, SessionID: rec.SessionID, SourceMode: rec.SourceMode,
			TargetMode: rec.TargetMode, Policy: rec.Policy, HistoryPolicy: rec.HistoryPolicy,
			Phase: rec.Phase, NativeConversationID: rec.NativeConversationID,
			DegradedKind: rec.DegradedKind,
			CreatedAt:    rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
			SourceAccountID: rec.SourceAccountID, TargetAccountID: rec.TargetAccountID,
		})
		if insertErr == nil {
			transition, created = transitionRowToDomain(row), true
			return nil
		}
		if !isSQLiteUnique(insertErr) {
			return errors.Errorf("create interface transition for %s: %w", rec.SessionID, insertErr)
		}
		existing, activeErr := q.GetActiveSessionInterfaceTransition(ctx, rec.SessionID)
		if activeErr != nil {
			return errors.Errorf("read winning interface transition for %s: %w", rec.SessionID, activeErr)
		}
		transition = transitionRowToDomain(existing)
		return nil
	})
	return transition, created, predecessorMatched, err
}

// GetSessionInterfaceTransition reads one interface transition by id.
func (s *Store) GetSessionInterfaceTransition(
	ctx context.Context,
	id string,
) (domain.SessionInterfaceTransition, bool, error) {
	row, err := s.qr.GetSessionInterfaceTransition(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionInterfaceTransition{}, false, nil
	}
	if err != nil {
		return domain.SessionInterfaceTransition{}, false, errors.Errorf("get interface transition %s: %w", id, err)
	}
	return transitionRowToDomain(row), true, nil
}

// GetActiveSessionInterfaceTransition reads the active transition for a session.
func (s *Store) GetActiveSessionInterfaceTransition(
	ctx context.Context,
	id domain.SessionID,
) (domain.SessionInterfaceTransition, bool, error) {
	row, err := s.qr.GetActiveSessionInterfaceTransition(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionInterfaceTransition{}, false, nil
	}
	if err != nil {
		return domain.SessionInterfaceTransition{}, false, errors.Errorf("get active interface transition for %s: %w", id, err)
	}
	return transitionRowToDomain(row), true, nil
}

// GetLatestSessionInterfaceTransition reads the newest transition for a session.
func (s *Store) GetLatestSessionInterfaceTransition(
	ctx context.Context,
	id domain.SessionID,
) (domain.SessionInterfaceTransition, bool, error) {
	row, err := s.qr.GetLatestSessionInterfaceTransition(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionInterfaceTransition{}, false, nil
	}
	if err != nil {
		return domain.SessionInterfaceTransition{}, false, errors.Errorf("get latest interface transition for %s: %w", id, err)
	}
	return transitionRowToDomain(row), true, nil
}

// ListActiveSessionInterfaceTransitions lists transitions that have not reached a terminal phase.
func (s *Store) ListActiveSessionInterfaceTransitions(ctx context.Context) ([]domain.SessionInterfaceTransition, error) {
	rows, err := s.qr.ListActiveSessionInterfaceTransitions(ctx)
	if err != nil {
		return nil, errors.Errorf("list active interface transitions: %w", err)
	}
	out := make([]domain.SessionInterfaceTransition, 0, len(rows))
	for _, row := range rows {
		out = append(out, transitionRowToDomain(row))
	}
	return out, nil
}

// ListDeliverableSessionInterfaceTransitions returns terminal handoffs whose
// outbox still owns at least one message. Terminal rows are deliberately kept:
// they are the durable retry anchor after rollback, cancellation, or restart.
func (s *Store) ListDeliverableSessionInterfaceTransitions(ctx context.Context) ([]domain.SessionInterfaceTransition, error) {
	rows, err := s.qr.ListDeliverableSessionInterfaceTransitions(ctx)
	if err != nil {
		return nil, errors.Errorf("list deliverable interface transitions: %w", err)
	}
	out := make([]domain.SessionInterfaceTransition, 0, len(rows))
	for _, row := range rows {
		out = append(out, transitionRowToDomain(row))
	}
	return out, nil
}

// ListSessionInterfaceTransitionsAwaitingResume returns the account moves whose
// stopped request still has to be resumed.
func (s *Store) ListSessionInterfaceTransitionsAwaitingResume(ctx context.Context) ([]domain.SessionInterfaceTransition, error) {
	rows, err := s.qr.ListSessionInterfaceTransitionsAwaitingResume(ctx)
	if err != nil {
		return nil, errors.Errorf("list account moves awaiting a resume: %w", err)
	}
	out := make([]domain.SessionInterfaceTransition, 0, len(rows))
	for _, row := range rows {
		out = append(out, transitionRowToDomain(row))
	}
	return out, nil
}

// FinishSessionInterfaceTransitionResume records that nothing is left to resume for the move.
func (s *Store) FinishSessionInterfaceTransitionResume(ctx context.Context, id string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.FinishSessionInterfaceTransitionResume(ctx, id); err != nil {
		return errors.Errorf("finish the resume of interface transition %s: %w", id, err)
	}
	return nil
}

// AdvanceSessionInterfaceTransition compare-and-swaps one phase. A false result
// means another request (usually cancellation) won the race.
func (s *Store) AdvanceSessionInterfaceTransition(
	ctx context.Context,
	id string,
	expected, next domain.SessionInterfaceTransitionPhase,
	nativeID, errorCode, errorDetail string,
	now time.Time,
) (bool, error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return false, errors.Errorf("advance interface transition %s: %w", id, err)
	}
	defer s.writeMu.Unlock()
	var completed sql.NullTime
	if next.Terminal() {
		completed = sql.NullTime{Time: now, Valid: true}
	}
	rows, err := s.qw.AdvanceSessionInterfaceTransition(ctx, gen.AdvanceSessionInterfaceTransitionParams{
		Phase:                next,
		NativeConversationID: nativeID,
		ErrorCode:            errorCode,
		ErrorDetail:          errorDetail,
		UpdatedAt:            now,
		CompletedAt:          completed,
		ID:                   id,
		Phase_2:              expected,
	})
	if err != nil {
		return false, errors.Errorf("advance interface transition %s: %w", id, err)
	}
	return rows > 0, nil
}

// CompleteSessionInterfaceTransition commits a degraded handoff and its notice
// together, so every completed handoff has an outbox entry after a restart.
// A stale phase changes neither the transition nor the outbox.
func (s *Store) CompleteSessionInterfaceTransition(
	ctx context.Context,
	id string,
	expected domain.SessionInterfaceTransitionPhase,
	message string,
	now time.Time,
) (bool, error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return false, errors.Errorf("complete interface transition %s: %w", id, err)
	}
	defer s.writeMu.Unlock()
	var moved bool
	err := s.inTx(ctx, "complete interface transition with notice", func(q *gen.Queries) error {
		current, err := q.GetSessionInterfaceTransition(ctx, id)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if current.Phase != expected || current.Phase.Terminal() {
			return nil
		}
		rows, err := q.AdvanceSessionInterfaceTransition(ctx, gen.AdvanceSessionInterfaceTransitionParams{
			Phase:                domain.SessionInterfaceTransitionCompleted,
			NativeConversationID: current.NativeConversationID,
			UpdatedAt:            now,
			CompletedAt:          sql.NullTime{Time: now, Valid: true},
			ID:                   id,
			Phase_2:              expected,
		})
		if err != nil || rows == 0 {
			return err
		}
		if err := q.EnqueueSessionInterfaceTransitionMessage(ctx, gen.EnqueueSessionInterfaceTransitionMessageParams{
			TransitionID: id, ClientMessageID: domain.SessionInterfaceTransitionBoundaryMessageID(id),
			Message: message, CreatedAt: now,
		}); err != nil {
			return err
		}
		moved = true
		return nil
	})
	return moved && err == nil, err
}

// AcknowledgeSessionInterfaceTransitionNotice records that a user has seen a
// failed or recovered transition notice. The transition remains intact as an
// audit record, and COALESCE makes retries return the original timestamp.
func (s *Store) AcknowledgeSessionInterfaceTransitionNotice(
	ctx context.Context,
	sessionID domain.SessionID,
	transitionID string,
	now time.Time,
) (domain.SessionInterfaceTransition, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.AcknowledgeSessionInterfaceTransitionNotice(
		ctx,
		gen.AcknowledgeSessionInterfaceTransitionNoticeParams{
			NoticeAcknowledgedAt: sql.NullTime{Time: now, Valid: true},
			ID:                   transitionID,
			SessionID:            sessionID,
		},
	)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionInterfaceTransition{}, false, nil
	}
	if err != nil {
		return domain.SessionInterfaceTransition{}, false,
			errors.Errorf("acknowledge interface transition notice %s: %w", transitionID, err)
	}
	return transitionRowToDomain(row), true, nil
}

// CommitSessionControllerEpoch is the atomic persistence primitive used only by
// Lifecycle Manager. Keeping the CAS here prevents stale controller handoffs;
// keeping the decision in Lifecycle Manager preserves its ownership of session
// activity and controller facts.
func (s *Store) CommitSessionControllerEpoch(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeID string,
	now time.Time,
) (bool, error) {
	return s.commitSessionControllerEpoch(ctx, id, source, target, nativeID, false, false, now)
}

// CommitSessionControllerEpochArchivedChat commits a degraded identity-reset
// handoff into a fresh terminal. The source Chat may carry real messages: its
// conversation stays archived exactly as it is instead of having to prove its
// root untouched (upstream issue #7724). The CAS proof is unchanged.
func (s *Store) CommitSessionControllerEpochArchivedChat(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeID string,
	now time.Time,
) (bool, error) {
	return s.commitSessionControllerEpoch(ctx, id, source, target, nativeID, false, true, now)
}

// RestoreSessionControllerEpoch atomically restores the source interface after
// a failed or interrupted handoff. Unlike an accepted Chat-to-TUI handoff, a
// rollback must retain the checkpoint that caused target replay to fail so an
// ordinary retry cannot silently bypass it.
func (s *Store) RestoreSessionControllerEpoch(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeID string,
	now time.Time,
) (bool, error) {
	return s.commitSessionControllerEpoch(ctx, id, source, target, nativeID, true, false, now)
}

func (s *Store) commitSessionControllerEpoch(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeID string,
	restore, archivedChat bool,
	now time.Time,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return false, errors.Errorf("begin controller epoch for %s: %w", id, err)
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	previous, err := q.GetSession(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read controller owner for %s: %w", id, err)
	}
	var rows int64
	if restore {
		rows, err = q.RestoreSessionControllerEpoch(ctx, gen.RestoreSessionControllerEpochParams{
			TargetMode:             target,
			AgentSessionID:         nativeID,
			ProviderConversationID: nativeID,
			ActivityLastAt:         now,
			UpdatedAt:              now,
			ID:                     id,
			SourceMode:             source,
		})
	} else {
		rows, err = q.CommitSessionControllerEpoch(ctx, gen.CommitSessionControllerEpochParams{
			TargetMode:             target,
			AgentSessionID:         nativeID,
			ProviderConversationID: nativeID,
			ActivityLastAt:         now,
			UpdatedAt:              now,
			ID:                     id,
			SourceMode:             source,
		})
	}
	if err != nil {
		return false, errors.Errorf("commit controller epoch for %s: %w", id, err)
	}
	if rows == 0 {
		return false, nil
	}
	if chatID := previous.ProviderConversationID; !restore && source == domain.SessionModeChat && nativeID != "" && chatID != "" && chatID != nativeID {
		// Chat only resumes, and only avoids replaying, the id its branch holds.
		if err := q.ReplaceConversationBranchProvider(ctx, gen.ReplaceConversationBranchProviderParams{
			ProviderConversationID: nativeID, ExpectedProviderConversationID: chatID, SessionID: &id,
		}); err != nil {
			return false, errors.Errorf("rename Chat provider for %s: %w", id, err)
		}
	}
	if source == domain.SessionModeChat && target == domain.SessionModeTUI && nativeID == "" {
		// A fresh TUI will choose its own native identity. Release the unused
		// Chat reservation and event namespace in the same transaction, so a
		// later return can bind that identity without inventing inherited
		// history. The degraded archived-chat commit runs this release first
		// too: only a Chat whose conversation actually holds messages keeps
		// its binding archived (upstream issue #7724).
		released, err := q.ReleaseUntouchedConversationProvider(ctx, gen.ReleaseUntouchedConversationProviderParams{
			SessionID:       &id,
			ProviderScopeID: uuid.NewString(),
		})
		if err != nil {
			return false, errors.Errorf("release untouched Chat provider for %s: %w", id, err)
		}
		if released == 0 {
			// A Chat whose controller never started (its start failed, or it
			// was never opened) has no conversation row: the freshness proof
			// accepts that, and there is no reservation to release.
			if _, lookupErr := q.SelectConversationBySession(ctx, &id); errors.Is(lookupErr, sql.ErrNoRows) {
				released = 1
			} else if lookupErr != nil {
				return false, errors.Errorf("release untouched Chat provider for %s: %w", id, lookupErr)
			} else if archivedChat {
				// The proof refused, so the Chat conversation holds real
				// content (activity or turns). A degraded identity-reset
				// fresh TUI archives that messaged Chat exactly as it is,
				// provider binding included: its messages stay in Chat
				// instead of having to prove the root untouched (upstream
				// issue #7724). Without the degraded admission the commit
				// still fails below.
				released = 1
			}
		}
		if released != 1 {
			return false, errors.Errorf("release untouched Chat provider for %s: empty root proof changed", id)
		}
	}
	if err := tx.Commit(); err != nil {
		return false, errors.Errorf("commit controller epoch transaction for %s: %w", id, err)
	}
	return true, nil
}

// ReplaceUnpersistedChatProvider moves a Chat whose provider never persisted
// its reserved conversation onto the fresh conversation the provider started
// instead. The session and its untouched root branch move together; recorded
// history or a different current owner fails the swap and changes nothing.
func (s *Store) ReplaceUnpersistedChatProvider(
	ctx context.Context,
	id domain.SessionID,
	expectedProviderConversationID, providerConversationID string,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "replace unpersisted Chat provider for "+string(id), func(q *gen.Queries) error {
		moved, err := q.ReplaceUnpersistedChatProvider(ctx, gen.ReplaceUnpersistedChatProviderParams{
			ProviderConversationID:         providerConversationID,
			ID:                             id,
			ExpectedProviderConversationID: expectedProviderConversationID,
		})
		if err != nil {
			return errors.Errorf("move session provider: %w", err)
		}
		if moved != 1 {
			return errors.New("controller owner changed")
		}
		rebound, err := q.ReplaceUntouchedConversationProvider(ctx, gen.ReplaceUntouchedConversationProviderParams{
			ProviderConversationID:         providerConversationID,
			SessionID:                      &id,
			ExpectedProviderConversationID: expectedProviderConversationID,
		})
		if err != nil {
			return errors.Errorf("rebind root branch: %w", err)
		}
		if rebound != 1 {
			return errors.New("empty root proof changed")
		}
		return nil
	})
}

// MoveSessionHarness hands expected to target and renames its provider
// conversation from to to. A changed owner changes nothing.
func (s *Store) MoveSessionHarness(ctx context.Context, expected domain.SessionRecord, target domain.AgentHarness, from, to string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "move "+string(expected.ID)+" to "+string(target), func(q *gen.Queries) error {
		provider := expected.Metadata.ProviderConversationID
		if provider == from {
			provider = to
		}
		moved, err := q.MoveSessionHarness(ctx, gen.MoveSessionHarnessParams{
			Harness: target, ProviderConversationID: provider, ID: expected.ID,
			ExpectedHarness: expected.Harness, ExpectedAgentSessionID: expected.Metadata.AgentSessionID,
			ExpectedProviderConversationID: expected.Metadata.ProviderConversationID,
		})
		if err != nil {
			return err
		}
		if moved != 1 {
			return errors.New("session owner changed")
		}
		return q.ReplaceConversationBranchProvider(ctx, gen.ReplaceConversationBranchProviderParams{
			ProviderConversationID: to, ExpectedProviderConversationID: from, SessionID: &expected.ID,
		})
	})
}

// EnqueueSessionInterfaceTransitionMessage queues a user message while an interface transition is active.
func (s *Store) EnqueueSessionInterfaceTransitionMessage(
	ctx context.Context,
	transitionID, clientMessageID, message string,
	now time.Time,
	opts ports.MessageDeliveryOptions,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTxDB(ctx, "queue interface transition message", func(q *gen.Queries, db gen.DBTX) error {
		pending, err := q.ListPendingSessionInterfaceTransitionMessages(ctx, transitionID)
		if err != nil {
			return err
		}
		if clientMessageID != "" && slices.ContainsFunc(pending, func(row gen.ListPendingSessionInterfaceTransitionMessagesRow) bool {
			return row.ClientMessageID == clientMessageID
		}) {
			return nil
		}
		if err := q.EnqueueSessionInterfaceTransitionMessage(ctx, gen.EnqueueSessionInterfaceTransitionMessageParams{
			SenderSessionID: opts.SenderSessionID, SenderName: opts.SenderName, AuthoredByUser: opts.AuthoredByUser,
			SenderHostID: opts.SenderHost.HostID, SenderHostSessionID: opts.SenderHost.SessionID, SenderHostProjectID: opts.SenderHost.ProjectID,
			TransitionID: transitionID, ClientMessageID: clientMessageID, Message: message, CreatedAt: now,
		}); err != nil {
			return err
		}
		if opts.SenderSessionID == "" {
			return nil
		}
		transition, err := q.GetSessionInterfaceTransition(ctx, transitionID)
		if err != nil {
			return err
		}
		return s.recordSessionInteraction(ctx, q, db, transition.SessionID, opts.SenderSessionID, now)
	})
}

// ListPendingSessionInterfaceTransitionMessages lists queued transition messages awaiting delivery.
func (s *Store) ListPendingSessionInterfaceTransitionMessages(
	ctx context.Context,
	transitionID string,
) ([]domain.SessionInterfaceTransitionMessage, error) {
	rows, err := s.qr.ListPendingSessionInterfaceTransitionMessages(ctx, transitionID)
	if err != nil {
		return nil, errors.Errorf("list interface transition messages: %w", err)
	}
	out := make([]domain.SessionInterfaceTransitionMessage, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.SessionInterfaceTransitionMessage{
			ID: row.ID, TransitionID: row.TransitionID,
			SenderSessionID: row.SenderSessionID, SenderName: row.SenderName, AuthoredByUser: row.AuthoredByUser,
			SenderHost:      senderHostOf(row.SenderHostID, row.SenderHostSessionID, row.SenderHostProjectID),
			ClientMessageID: row.ClientMessageID, Message: row.Message,
			CreatedAt: row.CreatedAt, DeliveredAt: nullTimeToTime(row.DeliveredAt),
		})
	}
	return out, nil
}

// MarkSessionInterfaceTransitionMessageDelivered records successful delivery of a queued transition message.
func (s *Store) MarkSessionInterfaceTransitionMessageDelivered(
	ctx context.Context,
	id int64,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.qw.MarkSessionInterfaceTransitionMessageDelivered(ctx, gen.MarkSessionInterfaceTransitionMessageDeliveredParams{
		DeliveredAt: sql.NullTime{Time: now, Valid: true},
		ID:          id,
	})
	if err != nil {
		return errors.Errorf("mark interface transition message delivered: %w", err)
	}
	return nil
}

// transitionRowToDomain maps the projected columns of any transition query onto
// the domain record. Every sqlc Row for this table carries the same fields.
func transitionRowToDomain(row any) domain.SessionInterfaceTransition {
	switch r := row.(type) {
	case gen.InsertSessionInterfaceTransitionRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.GetSessionInterfaceTransitionRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.GetActiveSessionInterfaceTransitionRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.GetLatestSessionInterfaceTransitionRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.ListActiveSessionInterfaceTransitionsRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.ListDeliverableSessionInterfaceTransitionsRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.ListSessionInterfaceTransitionsAwaitingResumeRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	case gen.AcknowledgeSessionInterfaceTransitionNoticeRow:
		return transitionDomain(r.ID, r.SessionID, r.SourceMode, r.TargetMode, r.Policy,
			r.HistoryPolicy, r.Phase, r.NativeConversationID, r.DegradedKind,
			r.ErrorCode, r.ErrorDetail, r.CreatedAt, r.UpdatedAt, r.CompletedAt,
			r.NoticeAcknowledgedAt, r.SourceAccountID, r.TargetAccountID, r.ResumeTurnID, r.ResumeHarness)
	}
	panic("unrecognized session interface transition row")
}

func transitionDomain(
	id string, sessionID domain.SessionID,
	sourceMode, targetMode domain.SessionMode,
	policy domain.SessionInterfaceTransitionPolicy,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
	phase domain.SessionInterfaceTransitionPhase,
	nativeConversationID, degradedKind, errorCode, errorDetail string,
	createdAt, updatedAt time.Time, completedAt, noticeAcknowledgedAt sql.NullTime,
	sourceAccountID, targetAccountID, resumeTurnID, resumeHarness string,
) domain.SessionInterfaceTransition {
	return domain.SessionInterfaceTransition{
		ID: id, SessionID: sessionID,
		SourceMode: sourceMode, TargetMode: targetMode,
		Policy: policy, HistoryPolicy: historyPolicy, Phase: phase,
		NativeConversationID: nativeConversationID,
		DegradedKind:         degradedKind,
		SourceAccountID:      sourceAccountID, TargetAccountID: targetAccountID,
		ResumeTurnID: resumeTurnID, ResumeHarness: domain.AgentHarness(resumeHarness),
		ErrorCode: errorCode, ErrorDetail: errorDetail,
		CreatedAt: createdAt, UpdatedAt: updatedAt,
		CompletedAt:          nullTimeToTime(completedAt),
		NoticeAcknowledgedAt: nullTimeToTime(noticeAcknowledgedAt),
	}
}
