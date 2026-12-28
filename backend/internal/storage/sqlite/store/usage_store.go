package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"maps"
	"sort"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// UpsertUsageBinding records or refreshes the association between an AO
// session and a native root session/thread.
func (s *Store) UpsertUsageBinding(ctx context.Context, rec domain.UsageBindingRecord) (domain.UsageBindingRecord, error) {
	if !rec.Harness.IsKnown() {
		return domain.UsageBindingRecord{}, errors.Errorf("upsert usage binding: unknown harness %q", rec.Harness)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.UpsertUsageBinding(ctx, gen.UpsertUsageBindingParams{
		SessionID:      rec.SessionID,
		Harness:        rec.Harness,
		NativeRootID:   rec.NativeRootID,
		InitialModelID: strings.TrimSpace(rec.InitialModelID),
		ProviderHint:   strings.TrimSpace(rec.ProviderHint),
		State:          usageBindingStateOrDefault(rec.State),
		LastErrorCode:  rec.LastErrorCode,
		UpdatedAt:      timeOrNow(rec.UpdatedAt),
	})
	if err != nil {
		return domain.UsageBindingRecord{}, errors.Errorf("upsert usage binding for session %s root %q: %w", rec.SessionID, rec.NativeRootID, err)
	}
	return usageBindingFromGen(row), nil
}

// UpsertUsageBindingForChatGeneration atomically upserts a chat usage binding while the session still matches expectedGeneration.
func (s *Store) UpsertUsageBindingForChatGeneration(
	ctx context.Context,
	rec domain.UsageBindingRecord,
	expectedGeneration string,
) (domain.UsageBindingRecord, bool, bool, error) {
	if !rec.Harness.IsKnown() {
		return domain.UsageBindingRecord{}, false, false, errors.Errorf("upsert usage binding: unknown harness %q", rec.Harness)
	}
	if err := s.writeMu.LockContext(ctx); err != nil {
		return domain.UsageBindingRecord{}, false, false, err
	}
	defer s.writeMu.Unlock()
	var (
		previous domain.UsageBindingRecord
		existed  bool
		applied  bool
	)
	err := s.inTx(ctx, "upsert chat usage binding", func(q *gen.Queries) error {
		sessionRow, err := q.GetSession(ctx, rec.SessionID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		session := getSessionRowToRecord(sessionRow)
		if session.IsTerminated || session.Harness != rec.Harness || domain.NormalizeSessionMode(session.Mode) != domain.SessionModeChat {
			return nil
		}
		if strings.TrimSpace(session.Metadata.ControllerGeneration) != strings.TrimSpace(expectedGeneration) {
			return nil
		}
		if native := strings.TrimSpace(session.Metadata.ProviderConversationID); native != "" && native != rec.NativeRootID {
			return nil
		}
		existingRow, err := q.GetUsageBindingBySessionHarnessRoot(ctx, gen.GetUsageBindingBySessionHarnessRootParams{
			SessionID:    rec.SessionID,
			Harness:      rec.Harness,
			NativeRootID: rec.NativeRootID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		state := usageBindingStateOrDefault(rec.State)
		lastErrorCode := rec.LastErrorCode
		initialModelID := strings.TrimSpace(rec.InitialModelID)
		if err == nil {
			previous = usageBindingFromGen(existingRow)
			existed = true
			state = previous.State
			lastErrorCode = previous.LastErrorCode
			if initialModelID == "" {
				initialModelID = previous.InitialModelID
			}
		}
		if _, err := q.UpsertUsageBinding(ctx, gen.UpsertUsageBindingParams{
			SessionID:      rec.SessionID,
			Harness:        rec.Harness,
			NativeRootID:   rec.NativeRootID,
			InitialModelID: initialModelID,
			ProviderHint:   strings.TrimSpace(rec.ProviderHint),
			State:          state,
			LastErrorCode:  lastErrorCode,
			UpdatedAt:      timeOrNow(rec.UpdatedAt),
		}); err != nil {
			return err
		}
		applied = true
		return nil
	})
	if err != nil {
		return domain.UsageBindingRecord{}, false, false, errors.Errorf("upsert chat usage binding for session %s root %q: %w", rec.SessionID, rec.NativeRootID, err)
	}
	return previous, existed, applied, nil
}

// GetUsageBinding returns one binding, or ok=false when absent.
func (s *Store) GetUsageBinding(ctx context.Context, sessionID domain.SessionID, harness domain.AgentHarness, nativeRootID string) (domain.UsageBindingRecord, bool, error) {
	row, err := s.qr.GetUsageBindingBySessionHarnessRoot(ctx, gen.GetUsageBindingBySessionHarnessRootParams{
		SessionID:    sessionID,
		Harness:      harness,
		NativeRootID: nativeRootID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.UsageBindingRecord{}, false, nil
	}
	if err != nil {
		return domain.UsageBindingRecord{}, false, errors.Errorf("get usage binding for session %s root %q: %w", sessionID, nativeRootID, err)
	}
	return usageBindingFromGen(row), true, nil
}

// ListUsageBindingsForSession returns every native usage binding for a session.
func (s *Store) ListUsageBindingsForSession(ctx context.Context, sessionID domain.SessionID) ([]domain.UsageBindingRecord, error) {
	rows, err := s.qr.ListUsageBindingsForSession(ctx, sessionID)
	if err != nil {
		return nil, errors.Errorf("list usage bindings for session %s: %w", sessionID, err)
	}
	out := make([]domain.UsageBindingRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageBindingFromGen(row))
	}
	return out, nil
}

// FinalizeUsageBindingsForSessionLaunch atomically moves a live session's
// bindings into finalization only while its durable runtime generation and
// session revision match the lifecycle observation.
func (s *Store) FinalizeUsageBindingsForSessionLaunch(
	ctx context.Context,
	sessionID domain.SessionID,
	expectedRuntimeLaunchID string,
	expectedSessionRevision int64,
	at time.Time,
) ([]domain.UsageBindingRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.FinalizeUsageBindingsForSessionLaunch(ctx, gen.FinalizeUsageBindingsForSessionLaunchParams{
		SessionID:               sessionID,
		ExpectedRuntimeLaunchID: expectedRuntimeLaunchID,
		ExpectedSessionRevision: expectedSessionRevision,
		FinalizedAt:             timeOrNow(at),
	})
	if err != nil {
		return nil, errors.Errorf("finalize usage bindings for session %s launch %q: %w", sessionID, expectedRuntimeLaunchID, err)
	}
	out := make([]domain.UsageBindingRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageBindingFromGen(row))
	}
	return out, nil
}

// UpdateUsageBindingState updates only the binding lifecycle/error state.
func (s *Store) UpdateUsageBindingState(ctx context.Context, id int64, state domain.UsageBindingState, lastErrorCode string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateUsageBinding(ctx, gen.UpdateUsageBindingParams{
		ID:            id,
		State:         usageBindingStateOrDefault(state),
		LastErrorCode: lastErrorCode,
		UpdatedAt:     timeOrNow(at),
	})
	if err != nil {
		return false, errors.Errorf("update usage binding %d: %w", id, err)
	}
	return n > 0, nil
}

// UpdateUsageBindingErrorCode refreshes binding diagnostics without changing
// lifecycle state chosen by a concurrent finalization or ingestion pass.
func (s *Store) UpdateUsageBindingErrorCode(ctx context.Context, id int64, lastErrorCode string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateUsageBinding(ctx, gen.UpdateUsageBindingParams{
		ID:            id,
		State:         "",
		LastErrorCode: lastErrorCode,
		UpdatedAt:     timeOrNow(at),
	})
	if err != nil {
		return false, errors.Errorf("update usage binding %d error code: %w", id, err)
	}
	return n > 0, nil
}

// CompleteUsageBindingIfSettled atomically completes a finalizing binding only
// when every registered source generation is complete.
func (s *Store) CompleteUsageBindingIfSettled(ctx context.Context, bindingID int64, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.CompleteUsageBindingIfSettled(ctx, gen.CompleteUsageBindingIfSettledParams{
		UsageBindingID: bindingID,
		UpdatedAt:      timeOrNow(at),
	})
	if err != nil {
		return false, errors.Errorf("complete settled usage binding %d: %w", bindingID, err)
	}
	return n > 0, nil
}

// InsertUsageSource records a physical JSONL source generation. Repeated calls
// for the same binding/path/generation return the existing row.
func (s *Store) InsertUsageSource(ctx context.Context, rec domain.UsageSourceRecord) (domain.UsageSourceRecord, error) {
	if err := validateParserStateObject(rec.ParserStateJSON); err != nil {
		return domain.UsageSourceRecord{}, err
	}
	if err := validateUsageSourceKind(rec.Kind); err != nil {
		return domain.UsageSourceRecord{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var inserted domain.UsageSourceRecord
	err := s.inTx(ctx, "insert usage source", func(q *gen.Queries) error {
		row, err := q.InsertUsageSource(ctx, usageSourceInsertParams(rec))
		if err != nil {
			return err
		}
		if _, err := q.RetainDisposableUsageSourcesByPath(ctx, gen.RetainDisposableUsageSourcesByPathParams{
			UpdatedAt:    timeOrNow(rec.UpdatedAt),
			ArtifactPath: rec.ArtifactPath,
		}); err != nil {
			return err
		}
		if err := q.InsertUsageDisposableRetainedPath(ctx, gen.InsertUsageDisposableRetainedPathParams{
			ArtifactPath: rec.ArtifactPath,
			UpdatedAt:    timeOrNow(rec.UpdatedAt),
		}); err != nil {
			return err
		}
		inserted = usageSourceFromGen(row)
		return nil
	})
	if err != nil {
		return domain.UsageSourceRecord{}, errors.Errorf("insert usage source for binding %d generation %d: %w", rec.BindingID, rec.Generation, err)
	}
	return inserted, nil
}

// InsertDisposableUsageSource atomically registers a new source eligible for
// post-ingestion cleanup in usage_disposable_sources without altering parser_state_json.
func (s *Store) InsertDisposableUsageSource(ctx context.Context, rec domain.UsageSourceRecord, at time.Time) (domain.UsageSourceRecord, error) {
	if err := validateParserStateObject(rec.ParserStateJSON); err != nil {
		return domain.UsageSourceRecord{}, err
	}
	if err := validateUsageSourceKind(rec.Kind); err != nil {
		return domain.UsageSourceRecord{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var inserted domain.UsageSourceRecord
	err := s.inTx(ctx, "insert disposable usage source", func(q *gen.Queries) error {
		row, err := q.InsertUsageSource(ctx, usageSourceInsertParams(rec))
		if err != nil {
			return err
		}
		blocked, err := q.IsDisposableUsageBlocked(ctx, gen.IsDisposableUsageBlockedParams{
			ArtifactPath:    rec.ArtifactPath,
			Harness:         string(domain.HarnessClaudeCode),
			NativeSessionID: rec.NativeSessionID,
			SourceID:        row.ID,
		})
		if err != nil {
			return err
		}
		if blocked == 0 {
			if err := q.InsertUsageDisposableSource(ctx, gen.InsertUsageDisposableSourceParams{
				SourceID:  row.ID,
				UpdatedAt: timeOrNow(at),
			}); err != nil {
				return err
			}
		}
		inserted = usageSourceFromGen(row)
		return nil
	})
	if err != nil {
		return domain.UsageSourceRecord{}, errors.Errorf("insert disposable usage source for binding %d generation %d: %w", rec.BindingID, rec.Generation, err)
	}
	return inserted, nil
}

// GetUsageDisposableSource reads the cleanup record for one source, if any.
func (s *Store) GetUsageDisposableSource(ctx context.Context, sourceID int64) (domain.UsageDisposableSource, bool, error) {
	row, err := s.qr.GetUsageDisposableSource(ctx, sourceID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.UsageDisposableSource{}, false, nil
	}
	if err != nil {
		return domain.UsageDisposableSource{}, false, errors.Errorf("get disposable usage source %d: %w", sourceID, err)
	}
	return domain.UsageDisposableSource{
		SourceID:     row.SourceID,
		HadConflict:  row.HadConflict != 0,
		CleanupState: domain.UsageDisposableCleanupState(row.CleanupState),
		UpdatedAt:    row.UpdatedAt,
	}, true, nil
}

// MarkUsageDisposableSourceConflict permanently retains a disposable source after a conflict.
func (s *Store) MarkUsageDisposableSourceConflict(ctx context.Context, sourceID int64, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.qw.MarkUsageDisposableSourceConflict(ctx, gen.MarkUsageDisposableSourceConflictParams{
		UpdatedAt: timeOrNow(at),
		SourceID:  sourceID,
	})
	if err != nil {
		return errors.Errorf("mark disposable usage source %d conflict: %w", sourceID, err)
	}
	return nil
}

// UpdateUsageDisposableSourceState updates cleanup state unless a conflict permanently retained it.
func (s *Store) UpdateUsageDisposableSourceState(ctx context.Context, sourceID int64, state domain.UsageDisposableCleanupState, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.qw.UpdateUsageDisposableSourceState(ctx, gen.UpdateUsageDisposableSourceStateParams{
		CleanupState: string(state),
		UpdatedAt:    timeOrNow(at),
		SourceID:     sourceID,
	})
	if err != nil {
		return errors.Errorf("update disposable usage source %d state %q: %w", sourceID, state, err)
	}
	return nil
}

// RestoreUsageSourceComplete restores a deleted disposable source to complete after rollback recovery.
func (s *Store) RestoreUsageSourceComplete(ctx context.Context, sourceID int64, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.qw.RestoreUsageSourceComplete(ctx, gen.RestoreUsageSourceCompleteParams{
		UpdatedAt: timeOrNow(at),
		ID:        sourceID,
	})
	if err != nil {
		return errors.Errorf("restore usage source %d complete: %w", sourceID, err)
	}
	return nil
}

// RetainDisposableUsageSourcesByPath revokes pending cleanup permission and
// reserves artifactPath against future disposable registration.
func (s *Store) RetainDisposableUsageSourcesByPath(ctx context.Context, artifactPath string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	ts := timeOrNow(at)
	err := s.inTx(ctx, "retain disposable usage sources by path", func(q *gen.Queries) error {
		if _, err := q.RetainDisposableUsageSourcesByPath(ctx, gen.RetainDisposableUsageSourcesByPathParams{
			UpdatedAt:    ts,
			ArtifactPath: artifactPath,
		}); err != nil {
			return err
		}
		return q.InsertUsageDisposableRetainedPath(ctx, gen.InsertUsageDisposableRetainedPathParams{
			ArtifactPath: artifactPath,
			UpdatedAt:    ts,
		})
	})
	if err != nil {
		return errors.Errorf("retain disposable usage sources by path: %w", err)
	}
	return nil
}

// RetainDisposableUsageSourcesByNativeID revokes pending cleanup permission and
// reserves harness/nativeSessionID against future disposable registration.
func (s *Store) RetainDisposableUsageSourcesByNativeID(ctx context.Context, harness domain.AgentHarness, nativeSessionID string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	ts := timeOrNow(at)
	err := s.inTx(ctx, "retain disposable usage sources by native id", func(q *gen.Queries) error {
		if _, err := q.RetainDisposableUsageSourcesByNativeID(ctx, gen.RetainDisposableUsageSourcesByNativeIDParams{
			UpdatedAt:       ts,
			Harness:         harness,
			NativeSessionID: nativeSessionID,
		}); err != nil {
			return err
		}
		return q.InsertUsageDisposableRetainedNativeID(ctx, gen.InsertUsageDisposableRetainedNativeIDParams{
			Harness:         string(harness),
			NativeSessionID: nativeSessionID,
			UpdatedAt:       ts,
		})
	})
	if err != nil {
		return errors.Errorf("retain disposable usage sources by native id: %w", err)
	}
	return nil
}

// DeleteVerifiedDisposableSource serializes the final ownership check and file
// removal against source registration and revocation on the same store.
func (s *Store) DeleteVerifiedDisposableSource(ctx context.Context, sourceID int64, artifactPath string, deleteFn func() error) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	canDelete, err := s.qw.CanDeleteUsageDisposableSource(ctx, gen.CanDeleteUsageDisposableSourceParams{
		SourceID:     sourceID,
		ArtifactPath: artifactPath,
	})
	if err != nil {
		return false, errors.Errorf("check disposable usage source %d before delete: %w", sourceID, err)
	}
	if canDelete == 0 {
		return false, nil
	}
	if err := deleteFn(); err != nil {
		return false, err
	}
	return true, nil
}

// ReplaceUsageSource atomically retires one source generation and inserts its
// replacement so startup or watcher reconciliation can never observe a gap.
func (s *Store) ReplaceUsageSource(
	ctx context.Context,
	oldSourceID int64,
	oldErrorCode string,
	rec domain.UsageSourceRecord,
	at time.Time,
) (domain.UsageSourceRecord, error) {
	if err := validateParserStateObject(rec.ParserStateJSON); err != nil {
		return domain.UsageSourceRecord{}, err
	}
	if err := validateUsageSourceKind(rec.Kind); err != nil {
		return domain.UsageSourceRecord{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var replaced domain.UsageSourceRecord
	err := s.inTx(ctx, "replace usage source", func(q *gen.Queries) error {
		n, err := q.UpdateUsageSourceLifecycle(ctx, gen.UpdateUsageSourceLifecycleParams{
			ID:            oldSourceID,
			State:         domain.UsageSourceComplete,
			FailureCount:  sql.NullInt64{},
			LastErrorCode: oldErrorCode,
			NextRetryAt:   sql.NullTime{},
			UpdatedAt:     timeOrNow(at),
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return errors.Errorf("usage source %d not found", oldSourceID)
		}
		if _, err := q.UpdateUsageDisposableSourceState(ctx, gen.UpdateUsageDisposableSourceStateParams{
			CleanupState: string(domain.UsageDisposableRetained),
			UpdatedAt:    timeOrNow(at),
			SourceID:     oldSourceID,
		}); err != nil {
			return err
		}
		if _, err := q.RetainDisposableUsageSourcesByPath(ctx, gen.RetainDisposableUsageSourcesByPathParams{
			UpdatedAt:    timeOrNow(at),
			ArtifactPath: rec.ArtifactPath,
		}); err != nil {
			return err
		}
		if err := q.InsertUsageDisposableRetainedPath(ctx, gen.InsertUsageDisposableRetainedPathParams{
			ArtifactPath: rec.ArtifactPath,
			UpdatedAt:    timeOrNow(at),
		}); err != nil {
			return err
		}
		row, err := q.InsertUsageSource(ctx, usageSourceInsertParams(rec))
		if err != nil {
			return err
		}
		replaced = usageSourceFromGen(row)
		return nil
	})
	if err != nil {
		return domain.UsageSourceRecord{}, errors.Errorf("replace usage source %d: %w", oldSourceID, err)
	}
	return replaced, nil
}

// ListUsageSourcesForBinding returns all source generations for one native
// session binding.
func (s *Store) ListUsageSourcesForBinding(ctx context.Context, bindingID int64) ([]domain.UsageSourceRecord, error) {
	rows, err := s.qr.ListUsageSourcesForBinding(ctx, bindingID)
	if err != nil {
		return nil, errors.Errorf("list usage sources for binding %d: %w", bindingID, err)
	}
	out := make([]domain.UsageSourceRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageSourceFromGen(row))
	}
	return out, nil
}

// ListWatchableUsageSources returns the latest source generation for every
// provider artifact attached to a resumable session. Watch registrations are
// rebuilt from this durable inventory after daemon and watcher restarts.
func (s *Store) ListWatchableUsageSources(ctx context.Context) ([]domain.UsageSourceRecord, error) {
	rows, err := s.qr.ListWatchableUsageSources(ctx)
	if err != nil {
		return nil, errors.Errorf("list watchable usage sources: %w", err)
	}
	out := make([]domain.UsageSourceRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageSourceFromGen(row))
	}
	return out, nil
}

// ListFinalizingUsageSourceIDs returns the sources of ended sessions that still need a final read.
func (s *Store) ListFinalizingUsageSourceIDs(ctx context.Context) ([]int64, error) {
	ids, err := s.qr.ListFinalizingUsageSourceIDs(ctx)
	if err != nil {
		return nil, errors.Errorf("list finalizing usage sources: %w", err)
	}
	return ids, nil
}

// HasPendingUsageDiscovery reports whether a live binding has a durable reason
// to retry source discovery. Healthy active bindings are excluded unless their
// provider has a dynamic child inventory, such as Kimi agents.
func (s *Store) HasPendingUsageDiscovery(ctx context.Context) (bool, error) {
	pending, err := s.qr.HasPendingUsageDiscovery(ctx)
	if err != nil {
		return false, errors.Errorf("check pending usage discovery: %w", err)
	}
	return pending != 0, nil
}

// HasUsageSourceByPath reports whether any binding already registers a source
// at this exact artifact path, so one physical transcript cannot be bound to a
// second session and counted twice.
func (s *Store) HasUsageSourceByPath(ctx context.Context, artifactPath string) (bool, error) {
	exists, err := s.qr.ExistsUsageSourceByArtifactPath(ctx, artifactPath)
	if err != nil {
		return false, errors.Errorf("check usage source by path: %w", err)
	}
	return exists != 0, nil
}

// ListLatestRetiredCodexReplacementClaimsByPath returns durable replacement
// claims for one exact provider artifact path on resumable bindings.
func (s *Store) ListLatestRetiredCodexReplacementClaimsByPath(
	ctx context.Context,
	artifactPath string,
) ([]domain.UsageSourceRecord, error) {
	rows, err := s.qr.ListLatestRetiredCodexReplacementClaimsByPath(ctx, artifactPath)
	if err != nil {
		return nil, errors.Errorf("list retired Codex replacement claims: %w", err)
	}
	out := make([]domain.UsageSourceRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageSourceFromGen(row))
	}
	return out, nil
}

// ListUsageDiscoveryBindings returns live-session bindings that may need a
// main source, a relocated source, or newly-created subagent sources, in id
// order starting after afterID.
func (s *Store) ListUsageDiscoveryBindings(ctx context.Context, afterID, limit int64) ([]domain.UsageBindingRecord, error) {
	rows, err := s.qr.ListUsageDiscoveryBindings(ctx, gen.ListUsageDiscoveryBindingsParams{AfterID: afterID, RowLimit: limit})
	if err != nil {
		return nil, errors.Errorf("list usage discovery bindings: %w", err)
	}
	out := make([]domain.UsageBindingRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageBindingFromGen(row))
	}
	return out, nil
}

// ListUsageBindingsForCodexParent returns live bindings whose latest source
// matches one exact Codex parent native session. The collector validates the
// child edge from that source's parser state before registration.
func (s *Store) ListUsageBindingsForCodexParent(ctx context.Context, parentNativeSessionID string) ([]domain.UsageBindingRecord, error) {
	rows, err := s.qr.ListUsageBindingsForCodexParent(ctx, parentNativeSessionID)
	if err != nil {
		return nil, errors.Errorf("list usage bindings for Codex parent: %w", err)
	}
	out := make([]domain.UsageBindingRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageBindingFromGen(row))
	}
	return out, nil
}

// GetUsageSourceForIngestion returns a source plus immutable binding/session
// facts needed by the ingestor.
func (s *Store) GetUsageSourceForIngestion(ctx context.Context, id int64) (domain.UsageSourceContext, bool, error) {
	row, err := s.qr.GetUsageSourceWithBindingAndSession(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.UsageSourceContext{}, false, nil
	}
	if err != nil {
		return domain.UsageSourceContext{}, false, errors.Errorf("get usage source %d: %w", id, err)
	}
	return usageSourceContextFromGen(row), true, nil
}

// MarkUsageSourceState updates only the source lifecycle/error state.
func (s *Store) MarkUsageSourceState(ctx context.Context, id int64, state domain.UsageSourceState, lastErrorCode string, nextRetryAt *time.Time, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateUsageSourceLifecycle(ctx, gen.UpdateUsageSourceLifecycleParams{
		ID:            id,
		State:         usageSourceStateOrDefault(state),
		FailureCount:  sql.NullInt64{},
		LastErrorCode: lastErrorCode,
		NextRetryAt:   ptrTimeToNullTime(nextRetryAt),
		UpdatedAt:     timeOrNow(updatedAt),
	})
	if err != nil {
		return false, errors.Errorf("mark usage source %d: %w", id, err)
	}
	return n > 0, nil
}

// ReactivateUsageSource makes a completed or failed source eligible for
// immediate resumed-session ingestion and clears transient retry state.
func (s *Store) ReactivateUsageSource(ctx context.Context, id int64, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateUsageSourceLifecycle(ctx, gen.UpdateUsageSourceLifecycleParams{
		ID:            id,
		State:         domain.UsageSourceActive,
		FailureCount:  sql.NullInt64{Int64: 0, Valid: true},
		LastErrorCode: "",
		NextRetryAt:   sql.NullTime{},
		UpdatedAt:     timeOrNow(updatedAt),
	})
	if err != nil {
		return false, errors.Errorf("reactivate usage source %d: %w", id, err)
	}
	return n > 0, nil
}

// MarkUsageSourceFailure records a failed ingestion attempt and its bounded
// retry schedule.
func (s *Store) MarkUsageSourceFailure(ctx context.Context, id, failureCount int64, lastErrorCode string, nextRetryAt, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateUsageSourceLifecycle(ctx, gen.UpdateUsageSourceLifecycleParams{
		ID:            id,
		State:         domain.UsageSourceError,
		FailureCount:  sql.NullInt64{Int64: failureCount, Valid: true},
		LastErrorCode: lastErrorCode,
		NextRetryAt:   sql.NullTime{Time: nextRetryAt.UTC(), Valid: true},
		UpdatedAt:     timeOrNow(updatedAt),
	})
	if err != nil {
		return false, errors.Errorf("mark usage source %d failure: %w", id, err)
	}
	return n > 0, nil
}

// ApplyUsageChunk atomically writes parsed usage events and advances the source
// cursor/baselines. The cursor never moves unless all event writes commit.
func (s *Store) ApplyUsageChunk(
	ctx context.Context,
	sourceID, expectedOffset int64,
	expectedRevision time.Time,
	nextState domain.SourceCursorState,
	events []domain.ModelUsageEvent,
) error {
	if nextState.ParserStateJSON != "" {
		if err := validateParserStateObject(nextState.ParserStateJSON); err != nil {
			return err
		}
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	err := s.inTx(ctx, "apply usage chunk", func(q *gen.Queries) error {
		source, err := q.GetUsageSourceWithBindingAndSession(ctx, sourceID)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("usage source %d not found", sourceID)
		}
		if err != nil {
			return err
		}
		if source.ByteOffset != expectedOffset {
			return errors.Errorf("%w: source %d has offset %d, expected %d", domain.ErrUsageSourceOffsetConflict, sourceID, source.ByteOffset, expectedOffset)
		}
		if !source.SourceUpdatedAt.Equal(expectedRevision) ||
			(source.SourceState == domain.UsageSourceComplete && source.SourceLastErrorCode == domain.UsageErrorArtifactReplaced) {
			return errors.Errorf("%w: source %d changed while its chunk was being read", domain.ErrUsageSourceRevisionConflict, sourceID)
		}
		insertedEvent := false
		for _, ev := range events {
			ev.ModelID = strings.TrimSpace(ev.ModelID)
			ev.BillingProviderID = strings.TrimSpace(ev.BillingProviderID)
			if err := validateUsageEvent(source.Harness, ev); err != nil {
				return err
			}
			existing, err := q.GetModelUsageEventByKey(ctx, gen.GetModelUsageEventByKeyParams{
				BindingID:      source.BindingID,
				SourceEventKey: ev.SourceEventKey,
			})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if err == nil {
				matches, promoteAttribution := usageEventReplayDisposition(source.Harness, existing, ev)
				if !matches {
					return errors.Errorf("%w: binding %d event %q", domain.ErrUsageSourceEventConflict, source.BindingID, ev.SourceEventKey)
				}
				// A replaced transcript re-emits the same logical event under
				// the same stable key, so this dedup hit can be a row still
				// pointing at the retired generation. Repair skips that
				// generation, so leaving it there strands the attribution.
				if existing.UsageSourceID != sourceID {
					if _, err := q.RehomeOpenUsageEventToReplacementSource(
						ctx,
						gen.RehomeOpenUsageEventToReplacementSourceParams{
							UsageSourceID:         sourceID,
							ID:                    existing.ID,
							ExpectedUsageSourceID: existing.UsageSourceID,
						},
					); err != nil {
						return err
					}
				}
				if promoteAttribution {
					rows, err := q.PromoteInferredUsageEventToObserved(ctx, gen.PromoteInferredUsageEventToObservedParams{
						BillingProviderID:         stringOrNull(ev.BillingProviderID),
						ServiceTier:               stringOrNull(ev.ServiceTier),
						InputCostNanos:            ptrInt64ToNull(ev.Costs.InputCostNanos),
						CachedInputCostNanos:      ptrInt64ToNull(ev.Costs.CachedInputCostNanos),
						OutputCostNanos:           ptrInt64ToNull(ev.Costs.OutputCostNanos),
						EstimatedCostNanos:        ptrInt64ToNull(ev.Costs.EstimatedCostNanos),
						PricingVersion:            ev.Costs.PricingVersion,
						ID:                        existing.ID,
						ExpectedUsageSourceID:     sourceID,
						ExpectedBillingProviderID: existing.BillingProviderID,
					})
					if err != nil {
						return err
					}
					if rows != 1 {
						return errors.Errorf("%w: binding %d event %q attribution changed", domain.ErrUsageSourceEventConflict, source.BindingID, ev.SourceEventKey)
					}
					insertedEvent = true
				}
				if existing.ProviderUsageJson.Valid || ev.ProviderUsageJSON == "" {
					continue
				}
				rows, err := q.EnrichModelUsageEventProviderUsage(ctx, gen.EnrichModelUsageEventProviderUsageParams{
					ProviderUsageJson: stringOrNull(ev.ProviderUsageJSON),
					ID:                existing.ID,
				})
				if err != nil {
					return err
				}
				if rows > 0 {
					insertedEvent = true
				}
				continue
			}
			_, err = q.InsertModelUsageEvent(ctx, usageEventInsertParams(source, ev))
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			insertedEvent = true
		}
		if err := q.UpdateUsageSourceCursor(ctx, gen.UpdateUsageSourceCursorParams{
			ID:              sourceID,
			ByteOffset:      nextState.ByteOffset,
			ParserStateJson: stringOrDefault(nextState.ParserStateJSON, source.ParserStateJson),
			State:           usageSourceStateOrDefault(nextState.State),
			FailureCount:    nextState.FailureCount,
			AnomalyCount:    nextState.AnomalyCount,
			NextRetryAt:     ptrTimeToNullTime(nextState.NextRetryAt),
			LastErrorCode:   nextState.LastErrorCode,
			UpdatedAt:       timeOrNow(nextState.UpdatedAt),
		}); err != nil {
			return err
		}
		if insertedEvent {
			return q.TouchUsageBinding(ctx, gen.TouchUsageBindingParams{
				UpdatedAt: timeOrNow(nextState.UpdatedAt),
				ID:        source.BindingID,
			})
		}
		return nil
	})
	if err != nil {
		return err
	}
	return nil
}

// ListUsageCostCandidates returns the next stable bounded page of total-null
// events whose exact canonical provider has not been attempted at version.
func (s *Store) ListUsageCostCandidates(
	ctx context.Context,
	billingProviderID, version string,
	afterID int64,
) ([]domain.UsageCostCandidate, error) {
	rows, err := s.qr.ListUsageCostCandidates(ctx, gen.ListUsageCostCandidatesParams{
		BillingProviderID: sql.NullString{String: billingProviderID, Valid: true},
		PricingVersion:    version,
		AfterID:           afterID,
	})
	if err != nil {
		return nil, errors.Errorf("list %s usage cost candidates: %w", billingProviderID, err)
	}
	out := make([]domain.UsageCostCandidate, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.UsageCostCandidate{
			ID:                row.ID,
			BindingID:         row.BindingID,
			ProviderID:        domain.UsageProviderID(row.ProviderID),
			BillingProviderID: row.BillingProviderID.String,
			ModelID:           row.ModelID,
			MeasurementKind:   domain.UsageMeasurementKind(row.UsageMeasurementKind),
			Tokens: storedUsageTokens(
				row.InputTokens, row.CachedInputTokens,
				row.UncachedInputTokens, row.OutputTokens,
			),
			ProviderUsageJSON: row.ProviderUsageJson.String,
			ServiceTier:       row.ServiceTier.String,
			PricingVersion:    row.PricingVersion,
			SourceEventKey:    row.SourceEventKey,
		})
	}
	return out, nil
}

// ListUsagePricedVersions lists the catalog versions that priced a provider's stored events, so a newer version can find the rows an older one priced.
func (s *Store) ListUsagePricedVersions(ctx context.Context, providerID string) ([]string, error) {
	prefix := "ao-catalog:" + providerID + ":"
	versions, err := s.qr.ListUsagePricedVersions(ctx, gen.ListUsagePricedVersionsParams{
		VersionFrom: prefix,
		VersionTo:   "ao-catalog:" + providerID + ";",
	})
	if err != nil {
		return nil, errors.Errorf("list %s priced usage versions: %w", providerID, err)
	}
	return versions, nil
}

// ListUsageRepriceCandidates returns the next page of events priced at version.
func (s *Store) ListUsageRepriceCandidates(ctx context.Context, version string, afterID int64) ([]domain.UsageCostCandidate, error) {
	rows, err := s.qr.ListUsageRepriceCandidates(ctx, gen.ListUsageRepriceCandidatesParams{PricingVersion: version, AfterID: afterID})
	if err != nil {
		return nil, errors.Errorf("list usage reprice candidates at %s: %w", version, err)
	}
	out := make([]domain.UsageCostCandidate, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageCostCandidate(row.ModelUsageEvent))
	}
	return out, nil
}

// ListUsageModelCostCandidates returns the next page of one model's events that AO prices itself, leaving agent-reported costs out.
func (s *Store) ListUsageModelCostCandidates(ctx context.Context, modelID string, afterID int64) ([]domain.UsageCostCandidate, error) {
	rows, err := s.qr.ListUsageModelCostCandidates(ctx, gen.ListUsageModelCostCandidatesParams{ModelID: modelID, AfterID: afterID})
	if err != nil {
		return nil, errors.Errorf("list %s usage cost candidates: %w", modelID, err)
	}
	out := make([]domain.UsageCostCandidate, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageCostCandidate(row.ModelUsageEvent))
	}
	return out, nil
}

func usageCostCandidate(row gen.ModelUsageEvent) domain.UsageCostCandidate {
	return domain.UsageCostCandidate{
		ID:                 row.ID,
		BindingID:          row.BindingID,
		ProviderID:         domain.UsageProviderID(row.ProviderID),
		BillingProviderID:  row.BillingProviderID.String,
		ModelID:            row.ModelID,
		MeasurementKind:    domain.UsageMeasurementKind(row.UsageMeasurementKind),
		Tokens:             storedUsageTokens(row.InputTokens, row.CachedInputTokens, row.UncachedInputTokens, row.OutputTokens),
		ProviderUsageJSON:  row.ProviderUsageJson.String,
		ServiceTier:        row.ServiceTier.String,
		PricingVersion:     row.PricingVersion,
		SourceEventKey:     row.SourceEventKey,
		EstimatedCostNanos: nullInt64Ptr(row.EstimatedCostNanos),
	}
}

// storedUsageTokens rebuilds the canonical token vector from one durable row. A
// NULL column is an uncollected metric; a stored zero is a known zero.
func storedUsageTokens(input, cached, uncached, output sql.NullInt64) domain.UsageTokenMetrics {
	return domain.UsageTokenMetrics{
		InputTokens:         nullInt64Ptr(input),
		CachedInputTokens:   nullInt64Ptr(cached),
		UncachedInputTokens: nullInt64Ptr(uncached),
		OutputTokens:        nullInt64Ptr(output),
	}
}

// ApplyUsageCostUpdates applies one bounded candidate page atomically. Stale
// candidates are ignored, and every binding with at least one winning CAS is
// touched exactly once so the existing trigger publishes one CDC invalidation.
func (s *Store) ApplyUsageCostUpdates(
	ctx context.Context,
	updates []domain.UsageCostUpdate,
	at time.Time,
) (int, error) {
	if len(updates) == 0 {
		return 0, nil
	}
	if len(updates) > 256 {
		return 0, errors.Errorf("usage cost update batch has %d rows, maximum is 256", len(updates))
	}
	if err := s.writeMu.LockContext(ctx); err != nil {
		return 0, err
	}
	defer s.writeMu.Unlock()
	applied := 0
	err := s.inTx(ctx, "apply usage cost updates", func(q *gen.Queries) error {
		affectedBindings := make(map[int64]struct{})
		for _, update := range updates {
			candidate := update.Candidate
			bindingID, err := q.UpdateUsageCostCandidate(ctx, gen.UpdateUsageCostCandidateParams{
				InputCostNanos:               ptrInt64ToNull(update.Costs.InputCostNanos),
				CachedInputCostNanos:         ptrInt64ToNull(update.Costs.CachedInputCostNanos),
				OutputCostNanos:              ptrInt64ToNull(update.Costs.OutputCostNanos),
				EstimatedCostNanos:           ptrInt64ToNull(update.Costs.EstimatedCostNanos),
				AttemptedPricingVersion:      update.Costs.PricingVersion,
				ID:                           candidate.ID,
				BindingID:                    candidate.BindingID,
				ExpectedBillingProviderID:    stringOrNull(candidate.BillingProviderID),
				ExpectedModelID:              candidate.ModelID,
				ExpectedUsageMeasurementKind: string(candidate.MeasurementKind),
				ExpectedInputTokens:          ptrInt64ToNull(candidate.Tokens.InputTokens),
				ExpectedCachedInputTokens:    ptrInt64ToNull(candidate.Tokens.CachedInputTokens),
				ExpectedUncachedInputTokens:  ptrInt64ToNull(candidate.Tokens.UncachedInputTokens),
				ExpectedOutputTokens:         ptrInt64ToNull(candidate.Tokens.OutputTokens),
				ExpectedProviderUsageJson:    stringOrNull(candidate.ProviderUsageJSON),
				ExpectedServiceTier:          stringOrNull(candidate.ServiceTier),
				ExpectedSourceEventKey:       candidate.SourceEventKey,
				ExpectedPricingVersion:       candidate.PricingVersion,
				ExpectedEstimatedCostNanos:   ptrInt64ToNull(candidate.EstimatedCostNanos),
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			applied++
			affectedBindings[bindingID] = struct{}{}
		}
		bindingIDs := make([]int64, 0, len(affectedBindings))
		for bindingID := range affectedBindings {
			bindingIDs = append(bindingIDs, bindingID)
		}
		sort.Slice(bindingIDs, func(left, right int) bool { return bindingIDs[left] < bindingIDs[right] })
		for _, bindingID := range bindingIDs {
			if err := q.TouchUsageBinding(ctx, gen.TouchUsageBindingParams{
				UpdatedAt: timeOrNow(at),
				ID:        bindingID,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return applied, nil
}

// ListLegacyUsageSources returns source contexts that still own provider-null,
// total-null events. The repairer validates each durable artifact before use.
func (s *Store) ListLegacyUsageSources(ctx context.Context) ([]domain.UsageSourceContext, error) {
	ids, err := s.qr.ListLegacyUsageSourceIDs(ctx)
	if err != nil {
		return nil, errors.Errorf("list legacy usage sources: %w", err)
	}
	out := make([]domain.UsageSourceContext, 0, len(ids))
	for _, id := range ids {
		row, err := s.qr.GetUsageSourceWithBindingAndSession(ctx, id)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, errors.Errorf("get legacy usage source %d: %w", id, err)
		}
		out = append(out, usageSourceContextFromGen(row))
	}
	return out, nil
}

// ListUsageSourcesWithUntimedEvents returns the sources that still hold events with no created_at, which the usage report cannot place in any period.
func (s *Store) ListUsageSourcesWithUntimedEvents(ctx context.Context) ([]domain.UsageSourceContext, error) {
	ids, err := s.qr.ListUntimedUsageSourceIDs(ctx)
	if err != nil {
		return nil, errors.Errorf("list untimed usage sources: %w", err)
	}
	out := make([]domain.UsageSourceContext, 0, len(ids))
	for _, id := range ids {
		row, err := s.qr.GetUsageSourceWithBindingAndSession(ctx, id)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, errors.Errorf("get untimed usage source %d: %w", id, err)
		}
		out = append(out, usageSourceContextFromGen(row))
	}
	return out, nil
}

// SetUsageEventTimes fills created_at on a binding's events, by source event key.
func (s *Store) SetUsageEventTimes(ctx context.Context, bindingID int64, times map[string]time.Time) (int, error) {
	if len(times) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	filled := 0
	err := s.inTx(ctx, "set usage event times", func(q *gen.Queries) error {
		for key, at := range times {
			if at.IsZero() {
				continue
			}
			n, err := q.SetUntimedUsageEventTime(ctx, gen.SetUntimedUsageEventTimeParams{
				CreatedAt:      sql.NullTime{Time: at.UTC(), Valid: true},
				BindingID:      bindingID,
				SourceEventKey: key,
			})
			if err != nil {
				return err
			}
			filled += int(n)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return filled, nil
}

// ListUsageTierRepairSources returns the sources still queued for one reread to fill the service tier their older events were stored without.
func (s *Store) ListUsageTierRepairSources(ctx context.Context) ([]domain.UsageSourceContext, error) {
	ids, err := s.qr.ListUsageTierRepairSourceIDs(ctx)
	if err != nil {
		return nil, errors.Errorf("list usage tier repair sources: %w", err)
	}
	out := make([]domain.UsageSourceContext, 0, len(ids))
	for _, id := range ids {
		row, err := s.qr.GetUsageSourceWithBindingAndSession(ctx, id)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, errors.Errorf("get usage tier repair source %d: %w", id, err)
		}
		out = append(out, usageSourceContextFromGen(row))
	}
	return out, nil
}

// CompleteUsageTierRepair fills the tiers a source's reread found, by source event key, and takes the source off the queue in the same transaction.
func (s *Store) CompleteUsageTierRepair(ctx context.Context, sourceID, bindingID int64, tiers map[string]string) (int, error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return 0, err
	}
	defer s.writeMu.Unlock()
	filled := 0
	err := s.inTx(ctx, "complete usage tier repair", func(q *gen.Queries) error {
		for key, tier := range tiers {
			if tier == "" {
				continue
			}
			n, err := q.SetUntieredUsageEventTier(ctx, gen.SetUntieredUsageEventTierParams{
				ServiceTier:    sql.NullString{String: tier, Valid: true},
				BindingID:      bindingID,
				SourceEventKey: key,
			})
			if err != nil {
				return err
			}
			filled += int(n)
		}
		if filled > 0 {
			if err := q.TouchUsageBinding(ctx, gen.TouchUsageBindingParams{UpdatedAt: time.Now().UTC(), ID: bindingID}); err != nil {
				return err
			}
		}
		return q.DeleteUsageTierRepair(ctx, sourceID)
	})
	if err != nil {
		return 0, err
	}
	return filled, nil
}

// ListUsagePriceOverrides returns the user's model prices, by model ID.
func (s *Store) ListUsagePriceOverrides(ctx context.Context) ([]domain.UsagePriceOverride, error) {
	rows, err := s.qr.ListUsagePriceOverrides(ctx)
	if err != nil {
		return nil, errors.Errorf("list usage price overrides: %w", err)
	}
	out := make([]domain.UsagePriceOverride, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.UsagePriceOverride{
			ModelID: row.ModelID, Input: row.InputUsdPerMtok.String, Output: row.OutputUsdPerMtok.String,
			CacheRead: row.CacheReadUsdPerMtok.String, CacheWrite: row.CacheWriteUsdPerMtok.String, PriceAs: row.PriceAs.String,
		})
	}
	return out, nil
}

// ReplaceUsagePriceOverrides makes overrides the whole set of model prices.
func (s *Store) ReplaceUsagePriceOverrides(ctx context.Context, overrides []domain.UsagePriceOverride, now time.Time) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "replace usage price overrides", func(q *gen.Queries) error {
		if err := q.DeleteUsagePriceOverrides(ctx); err != nil {
			return err
		}
		for _, override := range overrides {
			if err := q.InsertUsagePriceOverride(ctx, gen.InsertUsagePriceOverrideParams{
				ModelID: override.ModelID, InputUsdPerMtok: stringOrNull(override.Input), OutputUsdPerMtok: stringOrNull(override.Output),
				CacheReadUsdPerMtok: stringOrNull(override.CacheRead), CacheWriteUsdPerMtok: stringOrNull(override.CacheWrite),
				PriceAs: stringOrNull(override.PriceAs), UpdatedAt: now.UTC(),
			}); err != nil {
				return err
			}
		}
		return nil
	})
}

// ListLegacyUsageEvents returns the immutable generic facts that transcript
// attribution must match before provider and split repair is eligible.
func (s *Store) ListLegacyUsageEvents(ctx context.Context, sourceID int64) ([]domain.LegacyUsageEvent, error) {
	rows, err := s.qr.ListLegacyUsageEvents(ctx, sourceID)
	if err != nil {
		return nil, errors.Errorf("list legacy usage events for source %d: %w", sourceID, err)
	}
	out := make([]domain.LegacyUsageEvent, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.LegacyUsageEvent{
			ID:                    row.ID,
			BindingID:             row.BindingID,
			UsageSourceID:         row.UsageSourceID,
			ProviderID:            domain.UsageProviderID(row.ProviderID),
			BillingProviderID:     row.BillingProviderID.String,
			BillingProviderSource: domain.UsageBillingProviderSource(row.BillingProviderSource.String),
			ModelID:               row.ModelID,
			MeasurementKind:       domain.UsageMeasurementKind(row.UsageMeasurementKind),
			Tokens: storedUsageTokens(
				row.InputTokens, row.CachedInputTokens,
				row.UncachedInputTokens, row.OutputTokens,
			),
			ProviderUsageJSON: row.ProviderUsageJson.String,
			PricingVersion:    row.PricingVersion,
			SourceEventKey:    row.SourceEventKey,
		})
	}
	return out, nil
}

// ApplyLegacyUsageRepairs atomically CAS-updates one bounded replay result and
// touches each winning binding once. It never writes usage source cursor state.
func (s *Store) ApplyLegacyUsageRepairs(
	ctx context.Context,
	repairs []domain.LegacyUsageRepair,
	at time.Time,
) (int, error) {
	if len(repairs) == 0 {
		return 0, nil
	}
	if len(repairs) > 256 {
		return 0, errors.Errorf("legacy usage repair batch has %d rows, maximum is 256", len(repairs))
	}
	if err := s.writeMu.LockContext(ctx); err != nil {
		return 0, err
	}
	defer s.writeMu.Unlock()
	applied := 0
	err := s.inTx(ctx, "apply legacy usage repairs", func(q *gen.Queries) error {
		affectedBindings := make(map[int64]struct{})
		for _, repair := range repairs {
			billingProviderID := strings.TrimSpace(repair.BillingProviderID)
			if billingProviderID == "" {
				return errors.New("legacy usage repair billing provider must be nonempty")
			}
			switch repair.BillingProviderSource {
			case domain.UsageBillingProviderObserved, domain.UsageBillingProviderInferred:
			default:
				return errors.Errorf("invalid usage billing provider source %q", repair.BillingProviderSource)
			}
			candidate := repair.Candidate
			bindingID, err := q.UpdateLegacyUsageEvent(ctx, gen.UpdateLegacyUsageEventParams{
				RepairedModelID:               stringOrNull(repair.RepairedModelID),
				BillingProviderID:             sql.NullString{String: billingProviderID, Valid: true},
				BillingProviderSource:         stringOrNull(string(repair.BillingProviderSource)),
				ProviderUsageJson:             stringOrNull(repair.ProviderUsageJSON),
				ServiceTier:                   stringOrNull(repair.ServiceTier),
				InputCostNanos:                ptrInt64ToNull(repair.Costs.InputCostNanos),
				CachedInputCostNanos:          ptrInt64ToNull(repair.Costs.CachedInputCostNanos),
				OutputCostNanos:               ptrInt64ToNull(repair.Costs.OutputCostNanos),
				EstimatedCostNanos:            ptrInt64ToNull(repair.Costs.EstimatedCostNanos),
				PricingVersion:                repair.Costs.PricingVersion,
				ID:                            candidate.ID,
				BindingID:                     candidate.BindingID,
				UsageSourceID:                 candidate.UsageSourceID,
				ExpectedBillingProviderID:     stringOrNull(candidate.BillingProviderID),
				ExpectedBillingProviderSource: stringOrNull(string(candidate.BillingProviderSource)),
				ExpectedProviderID:            string(candidate.ProviderID),
				ExpectedModelID:               candidate.ModelID,
				ExpectedUsageMeasurementKind:  string(candidate.MeasurementKind),
				ExpectedInputTokens:           ptrInt64ToNull(candidate.Tokens.InputTokens),
				ExpectedCachedInputTokens:     ptrInt64ToNull(candidate.Tokens.CachedInputTokens),
				ExpectedUncachedInputTokens:   ptrInt64ToNull(candidate.Tokens.UncachedInputTokens),
				ExpectedOutputTokens:          ptrInt64ToNull(candidate.Tokens.OutputTokens),
				ExpectedProviderUsageJson:     stringOrNull(candidate.ProviderUsageJSON),
				ExpectedSourceEventKey:        candidate.SourceEventKey,
				ExpectedPricingVersion:        candidate.PricingVersion,
				ExpectedFileIdentity:          repair.ExpectedFileIdentity,
				ExpectedByteOffset:            repair.ExpectedByteOffset,
				ExpectedParserStateJson:       repair.ExpectedParserStateJSON,
				ExpectedSourceUpdatedAt:       repair.ExpectedSourceUpdatedAt,
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			applied++
			affectedBindings[bindingID] = struct{}{}
		}
		bindingIDs := make([]int64, 0, len(affectedBindings))
		for bindingID := range affectedBindings {
			bindingIDs = append(bindingIDs, bindingID)
		}
		sort.Slice(bindingIDs, func(left, right int) bool { return bindingIDs[left] < bindingIDs[right] })
		for _, bindingID := range bindingIDs {
			if err := q.TouchUsageBinding(ctx, gen.TouchUsageBindingParams{
				UpdatedAt: timeOrNow(at), ID: bindingID,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return applied, nil
}

// ListUsageModelAggregates returns model-level aggregate rows for a session.
func (s *Store) ListUsageModelAggregates(ctx context.Context, sessionID domain.SessionID) ([]domain.UsageModelAggregate, error) {
	rows, err := s.qr.AggregateUsageBySessionHarnessModel(ctx, sessionID)
	if err != nil {
		return nil, errors.Errorf("aggregate usage for session %s: %w", sessionID, err)
	}
	out := make([]domain.UsageModelAggregate, 0, len(rows))
	for _, row := range rows {
		out = append(out, usageAggregateFromGen(row))
	}
	return out, nil
}

// ListCompactSessionUsageAggregates returns sessions with observed usage in
// one grouped read. projectID optionally limits the rows to one dashboard board.
func (s *Store) ListCompactSessionUsageAggregates(ctx context.Context, projectID domain.ProjectID) ([]domain.CompactSessionUsageAggregate, error) {
	rows, err := s.qr.ListCompactSessionUsage(ctx, projectID)
	if err != nil {
		return nil, errors.Errorf("list compact session usage for project %s: %w", projectID, err)
	}
	out := make([]domain.CompactSessionUsageAggregate, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.CompactSessionUsageAggregate{
			SessionID:       row.SessionID,
			ProcessedTokens: int64PtrWhen(row.ProcessedTokens, row.ProcessedTokensKnown != 0),
			Incomplete:      row.Incomplete != 0,
			Cost: domain.UsageCostAggregate{
				EventCount: row.EventCount, PricedEventCount: row.PricedEventCount, PricedTotalNanos: row.PricedTotalNanos,
				ObservedCostEventCount: row.ObservedCostEventCount, InferredCostEventCount: row.InferredCostEventCount,
				KnownInputCount: row.KnownInputCount, KnownInputNanos: row.KnownInputNanos,
				UnpricedKnownInputNanos: row.UnpricedKnownInputNanos,
				KnownCachedInputCount:   row.KnownCachedInputCount, KnownCachedInputNanos: row.KnownCachedInputNanos,
				UnpricedKnownCachedInputNanos: row.UnpricedKnownCachedInputNanos,
				KnownOutputCount:              row.KnownOutputCount, KnownOutputNanos: row.KnownOutputNanos,
				UnpricedKnownOutputNanos: row.UnpricedKnownOutputNanos,
			},
		})
	}
	return out, nil
}

func usageBindingFromGen(row gen.UsageBinding) domain.UsageBindingRecord {
	return domain.UsageBindingRecord{
		ID:             row.ID,
		SessionID:      row.SessionID,
		Harness:        row.Harness,
		NativeRootID:   row.NativeRootID,
		InitialModelID: row.InitialModelID,
		ProviderHint:   row.ProviderHint,
		State:          row.State,
		LastErrorCode:  row.LastErrorCode,
		UpdatedAt:      row.UpdatedAt,
	}
}

func usageSourceFromGen(row gen.UsageSource) domain.UsageSourceRecord {
	return domain.UsageSourceRecord{
		ID:              row.ID,
		BindingID:       row.BindingID,
		Kind:            row.Kind,
		NativeSessionID: row.NativeSessionID,
		SubagentID:      row.SubagentID,
		ArtifactPath:    row.ArtifactPath,
		FileIdentity:    row.FileIdentity,
		Generation:      row.Generation,
		ByteOffset:      row.ByteOffset,
		ParserStateJSON: row.ParserStateJson,
		State:           row.State,
		FailureCount:    row.FailureCount,
		AnomalyCount:    row.AnomalyCount,
		NextRetryAt:     nullTimePtr(row.NextRetryAt),
		LastErrorCode:   row.LastErrorCode,
		UpdatedAt:       row.UpdatedAt,
	}
}

func usageSourceContextFromGen(row gen.GetUsageSourceWithBindingAndSessionRow) domain.UsageSourceContext {
	return domain.UsageSourceContext{
		Source: domain.UsageSourceRecord{
			ID:              row.SourceID,
			BindingID:       row.BindingID,
			Kind:            row.Kind,
			NativeSessionID: row.NativeSessionID,
			SubagentID:      row.SubagentID,
			ArtifactPath:    row.ArtifactPath,
			FileIdentity:    row.FileIdentity,
			Generation:      row.Generation,
			ByteOffset:      row.ByteOffset,
			ParserStateJSON: row.ParserStateJson,
			State:           row.SourceState,
			FailureCount:    row.FailureCount,
			AnomalyCount:    row.AnomalyCount,
			NextRetryAt:     nullTimePtr(row.NextRetryAt),
			LastErrorCode:   row.SourceLastErrorCode,
			UpdatedAt:       row.SourceUpdatedAt,
		},
		SessionID:      row.SessionID,
		NativeRootID:   row.NativeRootID,
		InitialModelID: row.InitialModelID,
		ProviderHint:   row.ProviderHint,
		BindingState:   row.BindingState,
	}
}

func validateUsageSourceKind(kind domain.UsageSourceKind) error {
	if !kind.IsKnown() {
		return errors.Errorf("unknown usage source kind %q", kind)
	}
	return nil
}

func usageSourceInsertParams(rec domain.UsageSourceRecord) gen.InsertUsageSourceParams {
	return gen.InsertUsageSourceParams{
		BindingID:       rec.BindingID,
		Kind:            rec.Kind,
		NativeSessionID: rec.NativeSessionID,
		SubagentID:      rec.SubagentID,
		ArtifactPath:    rec.ArtifactPath,
		FileIdentity:    rec.FileIdentity,
		Generation:      rec.Generation,
		ByteOffset:      rec.ByteOffset,
		ParserStateJson: stringOrDefault(rec.ParserStateJSON, "{}"),
		State:           usageSourceStateOrDefault(rec.State),
		FailureCount:    rec.FailureCount,
		AnomalyCount:    rec.AnomalyCount,
		NextRetryAt:     ptrTimeToNullTime(rec.NextRetryAt),
		LastErrorCode:   rec.LastErrorCode,
		UpdatedAt:       timeOrNow(rec.UpdatedAt),
	}
}

func usageEventInsertParams(source gen.GetUsageSourceWithBindingAndSessionRow, ev domain.ModelUsageEvent) gen.InsertModelUsageEventParams {
	return gen.InsertModelUsageEventParams{
		BindingID:             source.BindingID,
		UsageSourceID:         source.SourceID,
		ProviderID:            string(ev.ProviderID),
		BillingProviderID:     stringOrNull(ev.BillingProviderID),
		BillingProviderSource: stringOrNull(string(ev.BillingProviderSource)),
		ModelID:               ev.ModelID,
		UsageMeasurementKind:  string(ev.MeasurementKind),
		InputTokens:           ptrInt64ToNull(ev.Tokens.InputTokens),
		CachedInputTokens:     ptrInt64ToNull(ev.Tokens.CachedInputTokens),
		UncachedInputTokens:   ptrInt64ToNull(ev.Tokens.UncachedInputTokens),
		OutputTokens:          ptrInt64ToNull(ev.Tokens.OutputTokens),
		ProviderUsageJson:     stringOrNull(ev.ProviderUsageJSON),
		ServiceTier:           stringOrNull(ev.ServiceTier),
		ProviderMessageID:     stringOrNull(ev.ProviderMessageID),
		InputCostNanos:        ptrInt64ToNull(ev.Costs.InputCostNanos),
		CachedInputCostNanos:  ptrInt64ToNull(ev.Costs.CachedInputCostNanos),
		OutputCostNanos:       ptrInt64ToNull(ev.Costs.OutputCostNanos),
		EstimatedCostNanos:    ptrInt64ToNull(ev.Costs.EstimatedCostNanos),
		PricingVersion:        ev.Costs.PricingVersion,
		SourceEventKey:        ev.SourceEventKey,
		CreatedAt:             sql.NullTime{Time: ev.CreatedAt.UTC(), Valid: !ev.CreatedAt.IsZero()},
	}
}

// stringOrNull maps the empty attribution sentinel to SQL NULL so unattributed
// events stay selectable by the legacy repairer.
func stringOrNull(value string) sql.NullString {
	if value == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: value, Valid: true}
}

// HasOpenUsageAttribution reports whether a source still owns an event whose
// billing attribution a repair pass could finish.
func (s *Store) HasOpenUsageAttribution(ctx context.Context, sourceID int64) (bool, error) {
	open, err := s.qr.HasOpenUsageAttribution(ctx, sourceID)
	if err != nil {
		return false, errors.Errorf("check open usage attribution for source %d: %w", sourceID, err)
	}
	return open != 0, nil
}

func usageEventReplayDisposition(harness domain.AgentHarness, existing gen.GetModelUsageEventByKeyRow, event domain.ModelUsageEvent) (matches, promoteAttribution bool) {
	genericMatches := existing.ProviderID == string(event.ProviderID) &&
		existing.UsageMeasurementKind == string(event.MeasurementKind) &&
		existing.InputTokens == ptrInt64ToNull(event.Tokens.InputTokens) &&
		existing.CachedInputTokens == ptrInt64ToNull(event.Tokens.CachedInputTokens) &&
		existing.UncachedInputTokens == ptrInt64ToNull(event.Tokens.UncachedInputTokens) &&
		existing.OutputTokens == ptrInt64ToNull(event.Tokens.OutputTokens)
	if !genericMatches {
		return false, false
	}
	genericMatches = existing.ModelID == event.ModelID && (!existing.ProviderUsageJson.Valid ||
		event.ProviderUsageJSON == "" || existing.ProviderUsageJson.String == event.ProviderUsageJSON)
	if !genericMatches && harness == domain.HarnessAgy {
		return agyReplayMatches(existing, event), false
	}
	// A stored row with no billing attribution predates this feature. Keep it
	// token-only comparable so replay never rejects it; the legacy repairer owns
	// filling that column in.
	if !genericMatches || !existing.BillingProviderID.Valid {
		return genericMatches, false
	}
	// An inference is intentionally replaceable by the first observation. That
	// observation also replaces every cost derived from the inferred provider.
	if existing.BillingProviderSource.String == string(domain.UsageBillingProviderInferred) &&
		event.BillingProviderSource == domain.UsageBillingProviderObserved {
		return true, true
	}
	return existing.BillingProviderID.String == event.BillingProviderID, false
}

func agyReplayMatches(existing gen.GetModelUsageEventByKeyRow, event domain.ModelUsageEvent) bool {
	var stored, replay map[string]json.RawMessage
	if json.Unmarshal([]byte(existing.ProviderUsageJson.String), &stored) != nil ||
		json.Unmarshal([]byte(event.ProviderUsageJSON), &replay) != nil {
		return false
	}
	var enum *uint64
	if json.Unmarshal(stored["modelEnum"], &enum) != nil || enum == nil {
		return false
	}
	if *enum == 0 && (existing.BillingProviderSource.String != string(domain.UsageBillingProviderObserved) ||
		existing.ModelID == "agy-model-0" || event.ModelID != "agy-model-0" || event.BillingProviderID != "" ||
		string(replay["model"]) != `""`) {
		return false
	}
	delete(stored, "model")
	delete(replay, "model")
	return maps.EqualFunc(stored, replay, func(a, b json.RawMessage) bool { return bytes.Equal(a, b) })
}

func usageAggregateFromGen(row gen.AggregateUsageBySessionHarnessModelRow) domain.UsageModelAggregate {
	return domain.UsageModelAggregate{
		Harness: row.Harness,
		ModelID: row.ModelID,
		// A summed metric is only meaningful when every event in the group
		// carried it; one uncollected counter makes the whole sum unknown.
		Tokens: domain.UsageTokenMetrics{
			InputTokens:         int64PtrWhen(row.InputTokens, row.KnownInputTokenCount == row.EventCount),
			CachedInputTokens:   int64PtrWhen(row.CachedInputTokens, row.KnownCachedInputTokenCount == row.EventCount),
			UncachedInputTokens: int64PtrWhen(row.UncachedInputTokens, row.KnownUncachedInputTokenCount == row.EventCount),
			OutputTokens:        int64PtrWhen(row.OutputTokens, row.KnownOutputTokenCount == row.EventCount),
		},
		Cost: domain.UsageCostAggregate{
			EventCount: row.EventCount, PricedEventCount: row.PricedEventCount, PricedTotalNanos: row.PricedTotalNanos,
			ObservedCostEventCount: row.ObservedCostEventCount, InferredCostEventCount: row.InferredCostEventCount,
			KnownInputCount: row.KnownInputCount, KnownInputNanos: row.KnownInputNanos,
			UnpricedKnownInputNanos: row.UnpricedKnownInputNanos,
			KnownCachedInputCount:   row.KnownCachedInputCount, KnownCachedInputNanos: row.KnownCachedInputNanos,
			UnpricedKnownCachedInputNanos: row.UnpricedKnownCachedInputNanos,
			KnownOutputCount:              row.KnownOutputCount, KnownOutputNanos: row.KnownOutputNanos,
			UnpricedKnownOutputNanos: row.UnpricedKnownOutputNanos,
		},
	}
}

func validateUsageEvent(harness domain.AgentHarness, event domain.ModelUsageEvent) error {
	expectedProvider := domain.UsageProviderAnthropic
	if harness == domain.HarnessCodex || harness == domain.HarnessQwen {
		expectedProvider = domain.UsageProviderOpenAI
	}
	validProvider := event.ProviderID == expectedProvider
	if harness == domain.HarnessPi || harness == domain.HarnessOMP || harness == domain.HarnessKimchi ||
		harness == domain.HarnessPrimeAgent ||
		harness == domain.HarnessGoose || harness == domain.HarnessOpenCode || harness == domain.HarnessKilocode ||
		harness == domain.HarnessGrok || harness == domain.HarnessDeepSeek || harness == domain.HarnessAgy {
		validProvider = event.ProviderID == domain.UsageProviderOpenAI ||
			event.ProviderID == domain.UsageProviderAnthropic
	}
	if !validProvider || event.ModelID == "" || event.SourceEventKey == "" {
		return errors.Errorf("invalid usage event identity for %s", harness)
	}
	switch event.MeasurementKind {
	case domain.UsageMeasurementNativeReported, domain.UsageMeasurementAOEstimated,
		domain.UsageMeasurementMixed, domain.UsageMeasurementUnknown:
	default:
		return errors.Errorf("invalid usage measurement kind %q", event.MeasurementKind)
	}
	metrics := event.Tokens
	for _, value := range []*int64{
		metrics.InputTokens, metrics.CachedInputTokens, metrics.UncachedInputTokens, metrics.OutputTokens,
	} {
		if value != nil && *value < 0 {
			return errors.New("usage event tokens must be nonnegative")
		}
	}
	if metrics.InputTokens != nil && metrics.CachedInputTokens != nil && metrics.UncachedInputTokens != nil &&
		*metrics.InputTokens != *metrics.CachedInputTokens+*metrics.UncachedInputTokens {
		return errors.New("usage input does not equal cached plus uncached input")
	}
	// ALTER TABLE cannot add a CHECK that reads another column, so the pairing
	// the schema comment describes is enforced here: a provider without a source
	// would be an attribution nobody can tell apart from an inference, and a
	// source without a provider names nothing.
	switch event.BillingProviderSource {
	case domain.UsageBillingProviderObserved, domain.UsageBillingProviderInferred:
		if event.BillingProviderID == "" {
			return errors.New("usage event billing provider source requires a billing provider")
		}
	case "":
		if event.BillingProviderID != "" {
			return errors.New("usage event billing provider requires a source")
		}
	default:
		return errors.Errorf("invalid usage billing provider source %q", event.BillingProviderSource)
	}
	if event.ProviderUsageJSON != "" {
		var object map[string]json.RawMessage
		if err := json.Unmarshal([]byte(event.ProviderUsageJSON), &object); err != nil {
			return errors.Errorf("provider usage must be a JSON object: %w", err)
		}
	}
	return nil
}

func usageBindingStateOrDefault(state domain.UsageBindingState) domain.UsageBindingState {
	if state == "" {
		return domain.UsageBindingDiscovering
	}
	return state
}

func usageSourceStateOrDefault(state domain.UsageSourceState) domain.UsageSourceState {
	if state == "" {
		return domain.UsageSourcePending
	}
	return state
}

func stringOrDefault(v, fallback string) string {
	if v != "" {
		return v
	}
	return fallback
}

func validateParserStateObject(raw string) error {
	if raw == "" {
		raw = "{}"
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &object); err != nil || object == nil {
		return errors.New("usage parser state must be a JSON object")
	}
	return nil
}

func timeOrNow(t time.Time) time.Time {
	if t.IsZero() {
		return time.Now().UTC()
	}
	return t.UTC()
}

func ptrTimeToNullTime(t *time.Time) sql.NullTime {
	if t == nil || t.IsZero() {
		return sql.NullTime{}
	}
	return sql.NullTime{Time: t.UTC(), Valid: true}
}

func nullTimePtr(t sql.NullTime) *time.Time {
	if !t.Valid {
		return nil
	}
	out := t.Time
	return &out
}

func ptrInt64ToNull(v *int64) sql.NullInt64 {
	if v == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *v, Valid: true}
}

func nullInt64Ptr(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	value := v.Int64
	return &value
}

func int64PtrWhen(v int64, ok bool) *int64 {
	if !ok {
		return nil
	}
	return &v
}

// ListUsageReportEvents reads every timestamped usage event in [since, until).
func (s *Store) ListUsageReportEvents(ctx context.Context, since, until time.Time) ([]domain.UsageReportEvent, error) {
	rows, err := s.qr.ListUsageReportEvents(ctx, gen.ListUsageReportEventsParams{
		SinceUtc: sql.NullTime{Time: since.UTC(), Valid: true},
		UntilUtc: sql.NullTime{Time: until.UTC(), Valid: true},
	})
	if err != nil {
		return nil, err
	}
	reported := func(value int64) *int64 {
		if value < 0 {
			return nil
		}
		return &value
	}
	out := make([]domain.UsageReportEvent, 0, len(rows))
	for _, row := range rows {
		event := domain.UsageReportEvent{
			CreatedAt:         row.CreatedAt.Time,
			ProviderID:        domain.UsageProviderID(row.ProviderID),
			BillingProviderID: row.BillingProviderID.String,
			ModelID:           row.ModelID,
			ServiceTier:       row.ServiceTier.String,
			Tokens: domain.UsageTokenMetrics{
				CachedInputTokens:   nullInt64Ptr(row.CachedInputTokens),
				UncachedInputTokens: nullInt64Ptr(row.UncachedInputTokens),
				OutputTokens:        nullInt64Ptr(row.OutputTokens),
			},
			CacheWriteTokens:   reported(row.CacheWriteTokens),
			CacheWrite1hTokens: reported(row.CacheWrite1hTokens),
			Costs: domain.UsageEventCosts{
				InputCostNanos:       nullInt64Ptr(row.InputCostNanos),
				CachedInputCostNanos: nullInt64Ptr(row.CachedInputCostNanos),
				OutputCostNanos:      nullInt64Ptr(row.OutputCostNanos),
				EstimatedCostNanos:   nullInt64Ptr(row.EstimatedCostNanos),
			},
			Harness:      row.Harness,
			SessionID:    row.SessionID,
			SessionTitle: row.SessionTitle,
		}
		if row.ProjectID != nil {
			event.ProjectID = *row.ProjectID
		}
		out = append(out, event)
	}
	return out, nil
}
