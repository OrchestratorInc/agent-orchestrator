package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/timestamps"
)

// ---- sessions ----

// CreateSession assigns a per-project identity or a global standalone identity
// and inserts the record. The next-num read and insert share writeMu, so two
// concurrent creates cannot collide.
func (s *Store) CreateSession(ctx context.Context, rec domain.SessionRecord) (domain.SessionRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	created, _, err := s.createFiledSessionLocked(ctx, rec)
	return created, err
}

// CreateClientRequestSession atomically decides which session owns a request
// key. The caller launches only when fresh is true.
func (s *Store) CreateClientRequestSession(ctx context.Context, rec domain.SessionRecord) (domain.SessionRecord, bool, error) {
	if rec.ClientRequestID == "" || rec.ClientRequestHash == "" {
		return domain.SessionRecord{}, false, errors.Errorf("client request id and hash are required")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.createFiledSessionLocked(ctx, rec)
}

// createFiledSessionLocked inserts the session and files it in rec.FileIn in one transaction.
func (s *Store) createFiledSessionLocked(ctx context.Context, rec domain.SessionRecord) (domain.SessionRecord, bool, error) {
	if rec.FileIn == nil {
		return s.createSessionLocked(ctx, s.qw, rec)
	}
	var created domain.SessionRecord
	var fresh bool
	err := s.inTx(ctx, "create filed session", func(q *gen.Queries) error {
		var err error
		created, fresh, err = s.createSessionLocked(ctx, q, rec)
		if err != nil || !fresh {
			return err
		}
		return fileNewSession(ctx, q, created.ID, *rec.FileIn)
	})
	return created, fresh, err
}

// GetSessionByClientRequestID finds the session created for a retryable request.
func (s *Store) GetSessionByClientRequestID(ctx context.Context, key string) (domain.SessionRecord, bool, error) {
	return s.getSessionByClientRequestID(ctx, s.qr, key)
}

func (s *Store) getSessionByClientRequestID(ctx context.Context, q *gen.Queries, key string) (domain.SessionRecord, bool, error) {
	row, err := q.GetClientRequestSession(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionRecord{}, false, nil
	}
	if err != nil {
		return domain.SessionRecord{}, false, errors.Errorf("find client request %s: %w", key, err)
	}
	session, err := q.GetSession(ctx, row.ID)
	if err != nil {
		return domain.SessionRecord{}, false, errors.Errorf("load client request session %s: %w", row.ID, err)
	}
	rec := rowToRecord(session)
	rec.ClientRequestID = key
	rec.ClientRequestHash = row.ClientRequestHash
	rec.ClientRequestCommitted = row.ClientRequestCommitted
	return rec, true, nil
}

// CommitClientRequestSession marks a successfully launched session replayable.
func (s *Store) CommitClientRequestSession(ctx context.Context, id domain.SessionID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.CommitClientRequestSession(ctx, id)
	if err != nil {
		return errors.Errorf("commit client request session %s: %w", id, err)
	}
	if rows != 1 {
		return errors.Errorf("client request session %s is missing", id)
	}
	return nil
}

// CreateAutomationSession reports whether it inserted the seed. Callers must
// not continue launching when fresh=false unless the returned row carries the
// durable launch-complete marker.
func (s *Store) CreateAutomationSession(ctx context.Context, rec domain.SessionRecord) (domain.SessionRecord, bool, error) {
	if rec.AutomationRunID == nil {
		return domain.SessionRecord{}, false, errors.Errorf("automation run id is required")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if rec.OwnerID == "" {
		return s.createSessionLocked(ctx, s.qw, rec)
	}
	var created domain.SessionRecord
	var fresh bool
	err := s.inTx(ctx, "create owned automation session", func(q *gen.Queries) error {
		var err error
		created, fresh, err = s.createSessionLocked(ctx, q, rec)
		if err != nil || !fresh {
			return err
		}
		rows, err := q.SetSessionOwner(ctx, gen.SetSessionOwnerParams{ID: created.ID, OwnerID: rec.OwnerID, OwnerName: rec.OwnerName, UpdatedAt: created.UpdatedAt})
		if err != nil {
			return err
		}
		if rows != 1 {
			return errors.Errorf("set automation session owner: session %s is missing", created.ID)
		}
		return nil
	})
	return created, fresh, err
}

// sessionWorkspaceLayout reads the project's kind in the inserting transaction,
// so a session records the shape its project had when the row was written.
func sessionWorkspaceLayout(ctx context.Context, q *gen.Queries, rec domain.SessionRecord) (domain.SessionWorkspaceLayout, error) {
	if rec.ProjectID == "" {
		return domain.SessionWorkspaceLayoutScratch, nil
	}
	project, err := q.GetProject(ctx, rec.ProjectID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errors.Errorf("read project %s for session layout: %w", rec.ProjectID, err)
	}
	return domain.ProjectKind(project.Kind).WorkspaceLayout(), nil
}

func (s *Store) createSessionLocked(ctx context.Context, q *gen.Queries, rec domain.SessionRecord) (domain.SessionRecord, bool, error) {
	if rec.ClientRequestID != "" {
		existing, found, err := s.getSessionByClientRequestID(ctx, q, rec.ClientRequestID)
		if err != nil || found {
			return existing, false, err
		}
	}
	if rec.AutomationRunID != nil {
		existing, err := q.GetSessionByAutomationRunID(ctx, rec.AutomationRunID)
		if err == nil {
			return rowToRecord(gen.GetSessionRow(existing)), false, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return domain.SessionRecord{}, false, errors.Errorf("find session for automation run %s: %w", *rec.AutomationRunID, err)
		}
	}

	var num int64
	var err error
	prefix := string(rec.ProjectID)
	if rec.ProjectID == "" {
		num, err = q.NextStandaloneSessionNum(ctx)
		prefix = standaloneSessionIDPrefix
	} else {
		num, err = q.NextSessionNum(ctx, optionalProjectID(rec.ProjectID))
	}
	if err != nil {
		return domain.SessionRecord{}, false, errors.Errorf("next session num for %s: %w", rec.ProjectID, err)
	}
	// A deleted session's number is never handed out again.
	floor, err := q.GetSessionNumFloor(ctx, prefix)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return domain.SessionRecord{}, false, errors.Errorf("session num floor for %s: %w", rec.ProjectID, err)
	}
	if num <= floor {
		num = floor + 1
	}
	for {
		rec.ID = domain.SessionID(fmt.Sprintf("%s-%d", prefix, num))
		exists, err := q.SessionIDExists(ctx, rec.ID)
		if err != nil {
			return domain.SessionRecord{}, false, errors.Errorf("check session id %s: %w", rec.ID, err)
		}
		if !exists {
			break
		}
		num++
	}
	if rec.WorkspaceLayout == "" {
		layout, err := sessionWorkspaceLayout(ctx, q, rec)
		if err != nil {
			return domain.SessionRecord{}, false, err
		}
		rec.WorkspaceLayout = layout
	}
	if err := q.InsertSession(ctx, recordToInsert(rec, num)); err != nil {
		if rec.ClientRequestID != "" {
			existing, found, reloadErr := s.getSessionByClientRequestID(ctx, q, rec.ClientRequestID)
			if reloadErr == nil && found {
				return existing, false, nil
			}
		}
		if rec.AutomationRunID != nil {
			existing, reloadErr := q.GetSessionByAutomationRunID(ctx, rec.AutomationRunID)
			if reloadErr == nil {
				return rowToRecord(gen.GetSessionRow(existing)), false, nil
			}
		}
		return domain.SessionRecord{}, false, errors.Errorf("insert session %s: %w", rec.ID, err)
	}
	return rec, true, nil
}

// SetSessionProvisionedWorkspace records the worktree as soon as it exists,
// ahead of the controller commit that writes the rest of the row.
func (s *Store) SetSessionProvisionedWorkspace(
	ctx context.Context,
	id domain.SessionID,
	branch, workspacePath, workspaceRepoPath string,
	now time.Time,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionProvisionedWorkspace(ctx, gen.SetSessionProvisionedWorkspaceParams{
		Branch:            branch,
		WorkspacePath:     workspacePath,
		WorkspaceRepoPath: workspaceRepoPath,
		UpdatedAt:         now,
		ID:                id,
	})
	if err != nil {
		return false, errors.Errorf("record provisioned workspace for %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionTaskBranch records a background task branch rename on the session
// and its repository rows together. repoBranches maps each repository row to
// the branch its checkout holds, which after a failed undo can differ.
func (s *Store) SetSessionTaskBranch(ctx context.Context, id domain.SessionID, expectedBranch, branch string, repoBranches map[string]string, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows int64
	err := s.inTx(ctx, fmt.Sprintf("record task branch for %s", id), func(q *gen.Queries) error {
		var err error
		rows, err = q.SetSessionTaskBranch(ctx, gen.SetSessionTaskBranchParams{
			ID: id, ExpectedBranch: expectedBranch, Branch: branch, UpdatedAt: now,
		})
		for repo, repoBranch := range repoBranches {
			if err != nil || rows == 0 {
				return err
			}
			err = q.SetSessionWorktreeBranch(ctx, gen.SetSessionWorktreeBranchParams{SessionID: id, RepoName: repo, Branch: repoBranch})
		}
		return err
	})
	return err == nil && rows > 0, err
}

// SetSessionBranchNaming marks whether a task's generated branch name is still
// on the way.
func (s *Store) SetSessionBranchNaming(ctx context.Context, id domain.SessionID, naming bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetSessionBranchNaming(ctx, gen.SetSessionBranchNamingParams{ID: id, BranchNaming: naming}); err != nil {
		return errors.Errorf("record branch naming for %s: %w", id, err)
	}
	return nil
}

// ClearSessionBranchNaming ends every branch naming a restart interrupted.
func (s *Store) ClearSessionBranchNaming(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.ClearSessionBranchNaming(ctx); err != nil {
		return errors.Errorf("clear interrupted branch naming: %w", err)
	}
	return nil
}

// SetTaskPreparationBase records the immutable base only while the row is hidden.
func (s *Store) SetTaskPreparationBase(ctx context.Context, id domain.SessionID, baseSHA, baseRef string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetTaskPreparationBase(ctx, gen.SetTaskPreparationBaseParams{
		DiffBaseSha: baseSHA,
		DiffBaseRef: baseRef,
		ID:          id,
	})
	if err != nil {
		return false, errors.Errorf("record task preparation base for %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionProvisionState publishes an asynchronous Chat spawn's progress. It
// writes only these two fields: the background start races the controller
// commit, which owns the rest of the row.
func (s *Store) SetSessionProvisionState(
	ctx context.Context,
	id domain.SessionID,
	state domain.SessionProvisionState,
	provisionError string,
	now time.Time,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionProvisionState(ctx, gen.SetSessionProvisionStateParams{
		ProvisionState: state.WithDefault(),
		ProvisionError: provisionError,
		UpdatedAt:      now,
		ID:             id,
	})
	if err != nil {
		return false, errors.Errorf("set provision state for %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionProvisionSteps publishes start progress and the pre-launch setup
// checkpoint. Like SetSessionProvisionState it writes only its own column.
func (s *Store) SetSessionProvisionSteps(
	ctx context.Context,
	id domain.SessionID,
	steps []domain.SessionProvisionStep,
	now time.Time,
) error {
	raw, err := json.Marshal(steps)
	if err != nil {
		return errors.Errorf("encode provision steps for %s: %w", id, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.qw.SetSessionProvisionSteps(ctx, gen.SetSessionProvisionStepsParams{
		ProvisionSteps: string(raw),
		UpdatedAt:      now,
		ID:             id,
	}); err != nil {
		return errors.Errorf("set provision steps for %s: %w", id, err)
	}
	return nil
}

// SetSessionBranchState records the branch-state reconcile's latest facts. It writes
// only its own column, so a stale session read cannot replay other fields.
func (s *Store) SetSessionBranchState(ctx context.Context, id domain.SessionID, state domain.SessionBranchState) (bool, error) {
	raw, err := json.Marshal(state)
	if err != nil {
		return false, errors.Errorf("encode branch state for %s: %w", id, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionBranchState(ctx, gen.SetSessionBranchStateParams{
		BranchState: string(raw),
		ID:          id,
	})
	if err != nil {
		return false, errors.Errorf("set branch state for %s: %w", id, err)
	}
	return rows > 0, nil
}

// PromoteTaskPreparation makes a hidden speculative row visible without
// touching workspace facts that may be published by the preparation goroutine.
func (s *Store) PromoteTaskPreparation(ctx context.Context, id domain.SessionID, rec domain.SessionRecord) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	activity := normalActivity(rec.Activity, rec.UpdatedAt)
	params := gen.PromoteTaskPreparationParams{
		IssueID:             rec.IssueID,
		Kind:                rec.Kind,
		Harness:             rec.Harness,
		AutoReviewEnabled:   rec.AutoReviewEnabled,
		DisplayName:         rec.DisplayName,
		DisplayNameExplicit: rec.DisplayNameExplicit,
		ActivityState:       activity.State,
		ActivityLastAt:      activity.LastActivityAt,
		SessionMode:         domain.NormalizeSessionMode(rec.Mode),
		Model:               rec.Metadata.Model,
		Effort:              rec.Metadata.Effort,
		SessionPermissions:  string(rec.Metadata.Permissions),
		RequestedOutput:     string(rec.RequestedOutput),
		ArtifactDir:         rec.Metadata.ArtifactDir,
		SessionOutputType:   string(normalizeSessionOutputType(rec.OutputType)),
		Prompt:              rec.Metadata.Prompt,
		BranchNaming:        rec.BranchNaming,
		CreatedAt:           rec.CreatedAt,
		UpdatedAt:           rec.UpdatedAt,
		AutoInjectReview:    rec.AutoInjectReview,
		AutoInjectCI:        rec.AutoInjectCI,
		AutoInjectConflicts: rec.AutoInjectConflicts,
		TerminateOnPRMerge:  rec.TerminateOnPRMerge,
		ProvisionState:      rec.ProvisionState.WithDefault(),
		ClientRequestID:     rec.ClientRequestID,
		ClientRequestHash:   rec.ClientRequestHash,
		StartedByUser:       boolInt(rec.StartedByUser),
		ID:                  id,
	}
	var rows int64
	err := s.inTx(ctx, fmt.Sprintf("promote task preparation %s", id), func(q *gen.Queries) error {
		var err error
		rows, err = q.PromoteTaskPreparation(ctx, params)
		if err != nil || rows == 0 || rec.FileIn == nil {
			return err
		}
		return fileNewSession(ctx, q, id, *rec.FileIn)
	})
	if err != nil {
		return false, err
	}
	return rows > 0, nil
}

// DeleteTaskPreparation removes only a row that has not been claimed.
func (s *Store) DeleteTaskPreparation(ctx context.Context, id domain.SessionID) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return false, errors.Errorf("begin delete task preparation %s: %w", id, err)
	}
	defer func() { _ = tx.Rollback() }()
	// Before the change log cleanup: clearing the chat fires the change trigger.
	if err := clearTaskPreparationChat(ctx, tx, id); err != nil {
		return false, errors.Errorf("delete task preparation %s chat: %w", id, err)
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM change_log
WHERE session_id = ?
  AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND is_task_preparation = 1)`, id, id); err != nil {
		return false, errors.Errorf("delete task preparation %s change log: %w", id, err)
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE id = ? AND is_task_preparation = 1`, id)
	if err != nil {
		return false, errors.Errorf("delete task preparation %s: %w", id, err)
	}
	rows, err := res.RowsAffected()
	if err != nil {
		return false, errors.Errorf("delete task preparation %s rows affected: %w", id, err)
	}
	if err := tx.Commit(); err != nil {
		return false, errors.Errorf("commit delete task preparation %s: %w", id, err)
	}
	return rows > 0, nil
}

// ClearTaskPreparationChat removes the conversation and provider identity an
// early agent left on an unclaimed row.
func (s *Store) ClearTaskPreparationChat(ctx context.Context, id domain.SessionID) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return errors.Errorf("begin clear task preparation %s chat: %w", id, err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := clearTaskPreparationChat(ctx, tx, id); err != nil {
		return errors.Errorf("clear task preparation %s chat: %w", id, err)
	}
	return tx.Commit()
}

func clearTaskPreparationChat(ctx context.Context, tx *sql.Tx, id domain.SessionID) error {
	if _, err := tx.ExecContext(ctx, `
DELETE FROM conversations
WHERE current_session_id = ?
  AND scope = 'session'
  AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND is_task_preparation = 1)`, id, id); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `
UPDATE sessions
SET provider_conversation_id = '', controller_generation = '', agent_session_id = '', browser_capability_verifier = ''
WHERE id = ? AND is_task_preparation = 1`, id)
	return err
}

// UpdateSession writes the general mutable state of an existing session. The
// provisioning state is owned by SetSessionProvisionState so stale lifecycle
// snapshots cannot overwrite asynchronous start progress.
func (s *Store) UpdateSession(ctx context.Context, rec domain.SessionRecord) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if source := rec.Metadata.ImportSource; source == nil || !source.Adopted {
		return s.qw.UpdateSession(ctx, recordToUpdate(rec))
	}
	return s.inTx(ctx, "update session", func(q *gen.Queries) error { return updateSessionRow(ctx, q, rec) })
}

// updateSessionRow writes the general session state plus, once, an import's
// adoption. Other import facts change only through SetSessionImportWorkspace.
func updateSessionRow(ctx context.Context, q *gen.Queries, rec domain.SessionRecord) error {
	if err := q.UpdateSession(ctx, recordToUpdate(rec)); err != nil {
		return err
	}
	if source := rec.Metadata.ImportSource; source != nil && source.Adopted {
		return q.AdoptSessionImport(ctx, gen.AdoptSessionImportParams{ID: rec.ID, ImportSource: marshalImportSource(source)})
	}
	return nil
}

// SetSessionHibernated changes only the durable sleep marker if the caller's
// session snapshot is still current. Passing nil clears the marker on wake.
func (s *Store) SetSessionHibernated(ctx context.Context, id domain.SessionID, expectedRevision int64, at *time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionHibernated(ctx, gen.SetSessionHibernatedParams{
		HibernatedAt:     timePtrToNullTime(at),
		ID:               id,
		ExpectedRevision: expectedRevision,
	})
	if err != nil {
		return false, errors.Errorf("set session hibernation for %s: %w", id, err)
	}
	return rows > 0, nil
}

// MarkHarnessSessionsStale marks the live launches of harness as running a
// release that version replaced, and returns how many it marked.
func (s *Store) MarkHarnessSessionsStale(ctx context.Context, harness domain.AgentHarness, version string, at time.Time) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.MarkHarnessSessionsStale(ctx, gen.MarkHarnessSessionsStaleParams{
		Since: sql.NullTime{Time: at, Valid: true}, Version: version, Harness: harness,
	})
	if err != nil {
		return 0, errors.Errorf("mark %s sessions stale: %w", harness, err)
	}
	return rows, nil
}

// SetSessionVersionSwitchFailed records that moving the session's current
// launch to version failed.
func (s *Store) SetSessionVersionSwitchFailed(ctx context.Context, id domain.SessionID, version string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.qw.SetSessionVersionSwitchFailed(ctx, gen.SetSessionVersionSwitchFailedParams{
		FailedAt: sql.NullTime{Time: at, Valid: true}, Version: version, ID: id,
	}); err != nil {
		return errors.Errorf("record version switch failure for %s: %w", id, err)
	}
	return nil
}

// ListVersionRefreshChatCandidates lists idle Chat sessions, quiet since
// idleBefore, whose current launch runs a replaced harness release.
func (s *Store) ListVersionRefreshChatCandidates(ctx context.Context, idleBefore time.Time) ([]domain.SessionID, error) {
	ids, err := s.qr.ListVersionRefreshChatCandidates(ctx, idleBefore)
	if err != nil {
		return nil, errors.Errorf("list chats for version refresh: %w", err)
	}
	return ids, nil
}

// ListVersionRefreshTerminalCandidates lists idle, natively resumable terminal
// sessions, quiet since idleBefore, whose current launch runs a replaced release.
func (s *Store) ListVersionRefreshTerminalCandidates(ctx context.Context, idleBefore time.Time) ([]domain.SessionID, error) {
	ids, err := s.qr.ListVersionRefreshTerminalCandidates(ctx, idleBefore)
	if err != nil {
		return nil, errors.Errorf("list terminals for version refresh: %w", err)
	}
	return ids, nil
}

// CountStaleBinarySessions counts live launches still on a replaced release, per harness.
func (s *Store) CountStaleBinarySessions(ctx context.Context) (map[domain.AgentHarness]int64, error) {
	rows, err := s.qr.CountStaleBinarySessions(ctx)
	if err != nil {
		return nil, errors.Errorf("count stale-binary sessions: %w", err)
	}
	out := make(map[domain.AgentHarness]int64, len(rows))
	for _, row := range rows {
		out[row.Harness] = row.Sessions
	}
	return out, nil
}

// SetSessionRuntimeReleased records that AO destroys launchID's terminal on
// purpose, keeping the session. It writes nothing unless launchID is still the
// session's current launch.
func (s *Store) SetSessionRuntimeReleased(ctx context.Context, id domain.SessionID, launchID string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionRuntimeReleased(ctx, gen.SetSessionRuntimeReleasedParams{ID: id, LaunchID: launchID})
	if err != nil {
		return false, errors.Errorf("set session runtime release for %s: %w", id, err)
	}
	return rows > 0, nil
}

// UpdateSessionModel changes only the selected model, leaving concurrent
// lifecycle and controller ownership updates intact.
func (s *Store) UpdateSessionModel(ctx context.Context, id domain.SessionID, model string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.UpdateSessionModel(ctx, gen.UpdateSessionModelParams{
		ID:    id,
		Model: model,
	})
	if err != nil {
		return false, errors.Errorf("update session model for %s: %w", id, err)
	}
	return rows > 0, nil
}

// UpdateSessionEffort changes only the selected effort, leaving concurrent
// lifecycle and controller ownership updates intact.
func (s *Store) UpdateSessionEffort(ctx context.Context, id domain.SessionID, effort string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.UpdateSessionEffort(ctx, gen.UpdateSessionEffortParams{
		ID: id, Effort: effort,
	})
	if err != nil {
		return false, errors.Errorf("update session effort for %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionRoleAgent records the agent the project named for the session's
// role when the session's agent was chosen. Only this and the insert write it.
func (s *Store) SetSessionRoleAgent(ctx context.Context, id domain.SessionID, agent domain.AgentHarness) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionRoleAgent(ctx, gen.SetSessionRoleAgentParams{
		ID:        id,
		RoleAgent: string(agent),
	})
	if err != nil {
		return false, errors.Errorf("set session role agent for %s: %w", id, err)
	}
	return rows > 0, nil
}

// UpdateSessionArtifactOutput changes only artifact_dir and
// session_output_type, leaving concurrent lifecycle/controller/activity
// writes intact. lifecycle.Manager.ReconcileSessionOutputType uses this
// instead of a read-modify-write UpdateSession so a stale in-memory
// SessionRecord read before a concurrent termination (or other update) can
// never replay is_terminated, activity, runtime identity, or preview state
// backwards over that newer write.
func (s *Store) UpdateSessionArtifactOutput(ctx context.Context, id domain.SessionID, artifactDir string, outputType domain.SessionOutputType) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.UpdateSessionArtifactOutput(ctx, gen.UpdateSessionArtifactOutputParams{
		ID:                id,
		ArtifactDir:       artifactDir,
		SessionOutputType: string(outputType),
	})
	if err != nil {
		return false, errors.Errorf("update session artifact output for %s: %w", id, err)
	}
	return rows > 0, nil
}

// UpdateBrowserCapabilityVerifier rotates only the verifier when the caller's
// controller-owner snapshot is still current. It deliberately leaves every
// other mutable session field, including user-visible recency, untouched.
func (s *Store) UpdateBrowserCapabilityVerifier(
	ctx context.Context,
	id domain.SessionID,
	expected domain.SessionControllerOwner,
	verifier string,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.UpdateBrowserCapabilityVerifier(ctx, gen.UpdateBrowserCapabilityVerifierParams{
		BrowserCapabilityVerifier:      verifier,
		ID:                             id,
		ExpectedHarness:                expected.Harness,
		ExpectedSessionMode:            domain.NormalizeSessionMode(expected.Mode),
		ExpectedIsTerminated:           expected.IsTerminated,
		ExpectedRuntimeLaunchID:        expected.RuntimeLaunchID,
		ExpectedAgentSessionID:         expected.AgentSessionID,
		ExpectedAgentSessionIDLaunchID: expected.AgentSessionIDLaunchID,
		ExpectedProviderConversationID: expected.ProviderConversationID,
		ExpectedControllerGeneration:   expected.ControllerGeneration,
	})
	if err != nil {
		return false, errors.Errorf("update browser capability verifier for %s: %w", id, err)
	}
	return rows > 0, nil
}

// UpdateSessionFromActivitySignal projects activity-derived session metadata
// only when the signal still belongs to the session's active harness launch.
func (s *Store) UpdateSessionFromActivitySignal(
	ctx context.Context,
	rec domain.SessionRecord,
	expectedRevision int64,
) (bool, error) {
	return s.updateSessionFromActivitySignal(ctx, rec.ID, activitySignalProjectionParams(rec, expectedRevision))
}

// UpdateSessionFromActivitySignalAndAcceptSemanticDelivery is
// UpdateSessionFromActivitySignal that also records deliveryID as accepted by
// the session's runtime launch. It is one fenced write, so acceptance lands
// only with a projection that still owns that launch.
func (s *Store) UpdateSessionFromActivitySignalAndAcceptSemanticDelivery(
	ctx context.Context,
	rec domain.SessionRecord,
	expectedRevision int64,
	deliveryID string,
) (bool, error) {
	if deliveryID == "" || strings.ContainsRune(deliveryID, ' ') {
		return false, errors.Errorf("semantic delivery id %q is invalid", deliveryID)
	}
	params := activitySignalProjectionParams(rec, expectedRevision)
	params.AcceptedDeliveryID = deliveryID
	return s.updateSessionFromActivitySignal(ctx, rec.ID, params)
}

func (s *Store) updateSessionFromActivitySignal(ctx context.Context, id domain.SessionID, params gen.UpdateSessionFromActivitySignalParams) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.UpdateSessionFromActivitySignal(ctx, params)
	if err != nil {
		return false, errors.Errorf("update session %s from activity signal: %w", id, err)
	}
	return rows > 0, nil
}

// SemanticDeliveryAccepted reports whether runtimeLaunchID of session id
// accepted deliveryID, even if later prompts replaced the conversation
// checkpoint.
func (s *Store) SemanticDeliveryAccepted(ctx context.Context, id domain.SessionID, runtimeLaunchID, deliveryID string) (bool, error) {
	if runtimeLaunchID == "" || deliveryID == "" || strings.ContainsRune(deliveryID, ' ') {
		return false, nil
	}
	accepted, err := s.qr.SessionAcceptedDelivery(ctx, gen.SessionAcceptedDeliveryParams{
		ID: id, DeliveryID: deliveryID, RuntimeLaunchID: runtimeLaunchID,
	})
	if err != nil {
		return false, errors.Errorf("read accepted delivery %s for session %s: %w", deliveryID, id, err)
	}
	return accepted, nil
}

func activitySignalProjectionParams(rec domain.SessionRecord, expectedRevision int64) gen.UpdateSessionFromActivitySignalParams {
	activity := normalActivity(rec.Activity, rec.UpdatedAt)
	return gen.UpdateSessionFromActivitySignalParams{
		ActivityState:                    activity.State,
		ActivityLastAt:                   activity.LastActivityAt,
		FirstSignalAt:                    timeToNullTime(rec.FirstSignalAt),
		AgentSessionID:                   rec.Metadata.AgentSessionID,
		AgentSessionIDLaunchID:           rec.Metadata.AgentSessionIDLaunchID,
		NativeIdentityObservedAt:         timeToNullTime(rec.Metadata.NativeIdentityObservedAt),
		LatestUserPrompt:                 rec.Metadata.LatestUserPrompt,
		LatestUserPromptAt:               timeToNullTime(rec.Metadata.LatestUserPromptAt),
		LatestAssistantUpdate:            rec.Metadata.LatestAssistantUpdate,
		LatestAssistantUpdateAt:          timeToNullTime(rec.Metadata.LatestAssistantUpdateAt),
		ConversationCheckpointState:      normalizedConversationCheckpointState(rec.Metadata),
		ConversationCheckpointGeneration: rec.Metadata.ConversationCheckpointGeneration,
		ConversationCheckpointNativeID:   rec.Metadata.ConversationCheckpointNativeID,
		ConversationCheckpointTurnID:     rec.Metadata.ConversationCheckpointTurnID,
		NativeCheckpointEvidence:         rec.Metadata.NativeCheckpointEvidence,
		ConversationCheckpointUnsettled:  rec.Metadata.ConversationCheckpointUnsettled,
		NativeTranscriptPath:             rec.Metadata.NativeTranscriptPath,
		ClaudeActivityFacts:              rec.Metadata.ClaudeActivityFacts,
		CodexActivityFacts:               rec.Metadata.CodexActivityFacts,
		UpdatedAt:                        rec.UpdatedAt,
		ID:                               rec.ID,
		ExpectedRevision:                 expectedRevision,
		ExpectedHarness:                  rec.Harness,
		ExpectedSessionMode:              domain.NormalizeSessionMode(rec.Mode),
		ExpectedRuntimeLaunchID:          rec.Metadata.RuntimeLaunchID,
		ExpectedControllerGeneration:     rec.Metadata.ControllerGeneration,
	}
}

// RecordSessionLatestUserPrompt persists pane-delivered user direction without
// rewriting lifecycle ownership. Because the provider hook may be lost, the
// same atomic write clears any prior assistant pairing and trusted checkpoint
// provenance. An unresolved Stop boundary remains until a canonical main-turn
// hook supplies the missing boundary evidence.
func (s *Store) RecordSessionLatestUserPrompt(ctx context.Context, id domain.SessionID, prompt string, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows int64
	err := s.inTxDB(ctx, "record latest user prompt", func(q *gen.Queries, db gen.DBTX) error {
		if err := normalizeSessionGuardTimes(ctx, db, id); err != nil {
			return err
		}
		var err error
		rows, err = q.RecordSessionLatestUserPrompt(ctx, gen.RecordSessionLatestUserPromptParams{LatestUserPrompt: prompt, UpdatedAt: timeToNullTime(updatedAt), ID: id})
		return err
	})
	if err != nil {
		return false, errors.Errorf("record latest user prompt for session %s: %w", id, err)
	}
	return rows > 0, nil
}

// ClaimChatControllerGeneration makes generation the only Chat controller that
// may project provider events for this session. The narrow update avoids writing
// a stale full SessionRecord over lifecycle facts changed by another goroutine.
func (s *Store) ClaimChatControllerGeneration(
	ctx context.Context,
	id domain.SessionID,
	generation string,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.ClaimChatControllerGeneration(ctx, gen.ClaimChatControllerGenerationParams{
		ControllerGeneration: generation,
		ID:                   id,
	})
	if err != nil {
		return errors.Errorf("claim chat controller generation for %s: %w", id, err)
	}
	if rows == 0 {
		return errors.Errorf("claim chat controller generation for %s: chat session not found", id)
	}
	return nil
}

// RenameSession updates only the user-facing display name for an existing
// session. It returns ok=false when the session id does not exist. The
// sessions_cdc_update trigger fans out a session_updated CDC event when the
// display name actually changes.
func (s *Store) RenameSession(ctx context.Context, id domain.SessionID, displayName string, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.RenameSession(ctx, gen.RenameSessionParams{
		ID:          id,
		DisplayName: displayName,
		UpdatedAt:   updatedAt,
	})
	if err != nil {
		return false, errors.Errorf("rename session %s: %w", id, err)
	}
	return rows > 0, nil
}

// RenameSessionIfDisplayName applies a generated title only while the session
// still carries AO's provisional name, so a concurrent human rename wins.
func (s *Store) RenameSessionIfDisplayName(
	ctx context.Context,
	id domain.SessionID,
	currentDisplayName, displayName string,
	updatedAt time.Time,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.RenameSessionIfDisplayName(ctx, gen.RenameSessionIfDisplayNameParams{
		ID:                 id,
		CurrentDisplayName: currentDisplayName,
		DisplayName:        displayName,
		UpdatedAt:          updatedAt,
	})
	if err != nil {
		return false, errors.Errorf("rename session %s if unchanged: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionPinned updates the pinned status of a session.
func (s *Store) SetSessionPinned(ctx context.Context, id domain.SessionID, isPinned bool, pinnedAt *time.Time, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionPinned(ctx, gen.SetSessionPinnedParams{
		ID:        id,
		IsPinned:  isPinned,
		PinnedAt:  timePtrToNullTime(pinnedAt),
		UpdatedAt: updatedAt,
	})
	if err != nil {
		return false, errors.Errorf("set session pinned %s: %w", id, err)
	}
	return rows > 0, nil
}

// MarkSessionMoved records the AO Cloud session a session moved to and ends
// its move in progress, in one write that holds only while move_started still
// names move.MoveID and the agent is stopped. It returns ok=false otherwise,
// such as for a session the user resumed here after the move pushed it.
func (s *Store) MarkSessionMoved(ctx context.Context, id domain.SessionID, move domain.SessionMove, updatedAt time.Time) (bool, error) {
	data, err := json.Marshal(move)
	if err != nil {
		return false, errors.Errorf("encode session move %s: %w", id, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.MarkSessionMoved(ctx, gen.MarkSessionMovedParams{ID: id, MovedTo: string(data), UpdatedAt: updatedAt, MoveStarted: move.MoveID})
	if err != nil {
		return false, errors.Errorf("mark session %s moved: %w", id, err)
	}
	return rows > 0, nil
}

// EndSessionMoveStarted clears a session's move in progress unless it has
// been marked moved. It returns ok=false when it was, or the id does not exist.
func (s *Store) EndSessionMoveStarted(ctx context.Context, id domain.SessionID, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.EndSessionMoveStarted(ctx, gen.EndSessionMoveStartedParams{UpdatedAt: updatedAt, ID: id})
	if err != nil {
		return false, errors.Errorf("end session move %s: %w", id, err)
	}
	return rows > 0, nil
}

// EndSessionMoveStartedFor clears a session's move in progress in one
// conditional write that holds only while move_started still names moveID
// and the session is not marked moved. It returns ok=false otherwise, such as
// when a later move has since been recorded.
func (s *Store) EndSessionMoveStartedFor(ctx context.Context, id domain.SessionID, moveID string, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.EndSessionMoveStartedFor(ctx, gen.EndSessionMoveStartedForParams{UpdatedAt: updatedAt, ID: id, MoveStarted: moveID})
	if err != nil {
		return false, errors.Errorf("end session move %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionMoveConversationPlaced records that a session moved here placed
// its whole conversation. It returns ok=false when the session id does not exist.
func (s *Store) SetSessionMoveConversationPlaced(ctx context.Context, id domain.SessionID, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionMoveConversationPlaced(ctx, gen.SetSessionMoveConversationPlacedParams{UpdatedAt: updatedAt, ID: id})
	if err != nil {
		return false, errors.Errorf("set session move conversation placed %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionMoveStarted records, or with an empty moveID clears, a move to AO
// Cloud in progress. It returns ok=false when the session id does not exist,
// or the move was cancelled.
func (s *Store) SetSessionMoveStarted(ctx context.Context, id domain.SessionID, moveID string, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionMoveStarted(ctx, gen.SetSessionMoveStartedParams{MoveStarted: moveID, UpdatedAt: updatedAt, ID: id})
	if err != nil {
		return false, errors.Errorf("set session move started %s: %w", id, err)
	}
	return rows > 0, nil
}

// sessionMoveFromJSON reads the moved_to column. An empty or unreadable value is no move.
func sessionMoveFromJSON(raw string) *domain.SessionMove {
	if raw == "" {
		return nil
	}
	var move domain.SessionMove
	if err := json.Unmarshal([]byte(raw), &move); err != nil {
		return nil
	}
	return &move
}

// SetSessionPreviewURL updates only the browser preview URL for an existing
// session. It returns ok=false when the session id does not exist. The
// sessions_cdc_update trigger fans out a session_updated CDC event when the
// preview URL actually changes.
func (s *Store) SetSessionPreviewURL(ctx context.Context, id domain.SessionID, previewURL string, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionPreviewURL(ctx, gen.SetSessionPreviewURLParams{
		ID:         id,
		PreviewURL: previewURL,
		UpdatedAt:  updatedAt,
	})
	if err != nil {
		return false, errors.Errorf("set preview url for session %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionOwner records the outside bot that owns a session; empty values
// clear it. It returns ok=false when the session id does not exist.
func (s *Store) SetSessionOwner(ctx context.Context, id domain.SessionID, ownerID, ownerName string, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionOwner(ctx, gen.SetSessionOwnerParams{ID: id, OwnerID: ownerID, OwnerName: ownerName, UpdatedAt: updatedAt})
	if err != nil {
		return false, errors.Errorf("set owner for session %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionTerminateOnPRMerge updates the user's merge-completion lifecycle
// policy. It returns ok=false when the session id does not exist.
func (s *Store) SetSessionTerminateOnPRMerge(ctx context.Context, id domain.SessionID, terminate bool, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionTerminateOnPRMerge(ctx, gen.SetSessionTerminateOnPRMergeParams{
		ID:                 id,
		TerminateOnPRMerge: terminate,
		UpdatedAt:          updatedAt,
	})
	if err != nil {
		return false, errors.Errorf("set terminate-on-pr-merge for session %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionAutoInjectReview persists a session's automatic review-injection policy.
func (s *Store) SetSessionAutoInjectReview(ctx context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionAutoInjectReview(ctx, gen.SetSessionAutoInjectReviewParams{
		ID:               id,
		AutoInjectReview: autoInject,
		UpdatedAt:        updatedAt,
	})
	if err != nil {
		return false, errors.Errorf("set auto-inject review for session %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionAutoInjectCI persists the CI-failure and merge-conflict policies
// together, as clients that predate the merge-conflict switch expect.
func (s *Store) SetSessionAutoInjectCI(ctx context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error) {
	return s.SetSessionAutoFix(ctx, id, domain.AutoFixSwitches{CI: &autoInject, Conflicts: &autoInject}, updatedAt)
}

// SetSessionAutoFix persists the named automatic fixing switches in one
// transaction, for the session and every PR currently owned by it. Future PRs
// inherit the values from the session row when first observed.
func (s *Store) SetSessionAutoFix(ctx context.Context, id domain.SessionID, switches domain.AutoFixSwitches, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	ci, review, conflicts := optionalBool(switches.CI), optionalBool(switches.Review), optionalBool(switches.Conflicts)
	var updated bool
	err := s.inTx(ctx, fmt.Sprintf("set automatic fixing for session %s", id), func(q *gen.Queries) error {
		rows, err := q.SetSessionAutoFix(ctx, gen.SetSessionAutoFixParams{
			ID:                  id,
			AutoInjectCI:        ci,
			AutoInjectReview:    review,
			AutoInjectConflicts: conflicts,
			UpdatedAt:           updatedAt,
		})
		if err != nil || rows == 0 {
			return err
		}
		updated = true
		return q.SetPRAutoFixBySession(ctx, gen.SetPRAutoFixBySessionParams{
			AutoInjectCI:        ci,
			AutoInjectConflicts: conflicts,
			SessionID:           id,
		})
	})
	if err != nil {
		return false, err
	}
	return updated, nil
}

func optionalBool(value *bool) sql.NullBool {
	if value == nil {
		return sql.NullBool{}
	}
	return sql.NullBool{Bool: *value, Valid: true}
}

// SetSessionReviewerConfig persists the reviewer preference for one session.
func (s *Store) SetSessionReviewerConfig(
	ctx context.Context,
	id domain.SessionID,
	harness domain.ReviewerHarness,
	config domain.AgentConfig,
	updatedAt time.Time,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	encoded, err := marshalAgentConfig(config)
	if err != nil {
		return false, errors.Errorf("set reviewer config for %s: %w", id, err)
	}
	rows, err := s.qw.SetSessionReviewerConfig(ctx, gen.SetSessionReviewerConfigParams{
		ReviewerHarness:     harness,
		ReviewerAgentConfig: encoded,
		UpdatedAt:           updatedAt,
		ID:                  id,
	})
	if err != nil {
		return false, errors.Errorf("set reviewer config for %s: %w", id, err)
	}
	return rows > 0, nil
}

// SetSessionAutoReview persists the daemon-side review automation toggle.
func (s *Store) SetSessionAutoReview(ctx context.Context, id domain.SessionID, enabled bool, updatedAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.SetSessionAutoReview(ctx, gen.SetSessionAutoReviewParams{
		AutoReviewEnabled: enabled,
		UpdatedAt:         updatedAt,
		ID:                id,
	})
	if err != nil {
		return false, errors.Errorf("set auto review for %s: %w", id, err)
	}
	return rows > 0, nil
}

// DeleteSession removes a session row, but only if it is still in seed state
// (no workspace, no runtime handle, no agent session id, no prompt, no handoff
// metadata, and not already terminated). Rows that have observable spawn output are immutable
// to preserve the no-resurrection guarantee — for those, callers fall back to
// MarkTerminated (lifecycle.Manager) instead.
//
// The deletion runs in a transaction. It first probes seed state with
// SessionIsSeed; only if that returns true does it clear the session's
// change_log rows (required because change_log FKs sessions(id) without
// ON DELETE CASCADE) and then delete the session row. For live or absent
// sessions the transaction commits with no rows touched — critically, the
// session_created / session_updated CDC events for live sessions are NOT
// destroyed when callers (e.g. RollbackSpawn's delete-then-kill fallback)
// invoke DeleteSession on a fully-spawned row.
//
// Returns deleted=true when a seed row was removed; deleted=false when the
// session id did not match a seed row (either it never existed, or it had
// already progressed past seed state). The latter case is benign — the caller
// should fall back to MarkTerminated.
func (s *Store) DeleteSession(ctx context.Context, id domain.SessionID) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return false, errors.Errorf("begin delete seed session: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)

	isSeed, err := q.SessionIsSeed(ctx, id)
	if err != nil {
		return false, errors.Errorf("delete seed session: probe seed state for %s: %w", id, err)
	}
	if !isSeed {
		// Commit the empty tx so we don't leak a transaction. Critically, do
		// NOT touch change_log here — for a live session that contains real
		// session_created / session_updated CDC events.
		if err := tx.Commit(); err != nil {
			return false, errors.Errorf("delete seed session: commit no-op: %w", err)
		}
		return false, nil
	}

	// Drop change_log rows for this session id first so the FK doesn't reject
	// the session DELETE. We do not touch project-level events (session_id IS
	// NULL) — those belong to the project, not this session. Both this DELETE
	// and the session DELETE below run via raw ExecContext to sidestep sqlc
	// 1.31's SQLite-parser bug, which strips trailing `?` placeholders and
	// string literals from DELETE statements (see queries/changelog.sql and
	// queries/sessions.sql for the documented workaround context).
	if _, err := tx.ExecContext(ctx, `DELETE FROM change_log WHERE session_id = ?`, id); err != nil {
		return false, errors.Errorf("delete seed session: clear change log for %s: %w", id, err)
	}
	res, err := tx.ExecContext(ctx, `
DELETE FROM sessions
WHERE id = ?
  AND is_terminated = 0
  AND workspace_path = ''
  AND runtime_handle_id = ''
  AND agent_session_id = ''
  AND prompt = ''
  AND latest_user_prompt = ''
  AND latest_user_prompt_at IS NULL
  AND latest_assistant_update = ''
  AND native_transcript_path = ''`, id)
	if err != nil {
		return false, errors.Errorf("delete seed session %s: %w", id, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, errors.Errorf("delete seed session %s: rows affected: %w", id, err)
	}
	if err := tx.Commit(); err != nil {
		return false, errors.Errorf("delete seed session: commit: %w", err)
	}
	return n > 0, nil
}

// standaloneSessionIDPrefix is the id prefix of sessions with no project.
const standaloneSessionIDPrefix = "standalone"

const sessionDeleteBatch = 1000

// sessionCascadedConversations selects the conversations that cascade away
// with session ?1: its own and its reviewers'. A reviewer's turns name the
// worker session, though its conversation has no session_id, so only turns and
// heads in any other conversation are shared history.
const sessionCascadedConversations = `SELECT id FROM conversations WHERE session_id = ?1
UNION SELECT c.id FROM conversations c JOIN review r ON r.id = c.review_id WHERE r.session_id = ?1`

var sessionDeleteDrains = []string{
	`DELETE FROM conversation_provider_events WHERE id IN (
    SELECT id FROM conversation_provider_events WHERE session_id = ?1 LIMIT ?2
) AND EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND is_terminated = 1)`,
	`DELETE FROM conversation_activities WHERE id IN (
    SELECT a.id FROM conversation_activities a
    JOIN conversations c ON c.id = a.conversation_id
    WHERE c.session_id = ?1 LIMIT ?2
) AND EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND is_terminated = 1)`,
}

// DeleteTerminatedSession removes a terminated session's row; its own
// conversations, cleanup facts, PR facts and the other per-session rows go with
// it through ON DELETE CASCADE. Callers decide whether the session's workspace
// is released first; this only refuses live sessions and, with
// domain.ErrSessionHistoryShared, shared conversation history. The final
// transaction checks both again, so a concurrent restore cannot slip between
// the checks and the delete.
//
// The session's number is recorded in session_num_floors so the next spawn
// never reuses its id (or its branch name). Its usage events cascade away with
// their usage_bindings, so their spend is first folded into
// deleted_session_account_usage, which keeps it in the agent account usage
// view. Its change_log rows are dropped
// because change_log references sessions without ON DELETE CASCADE; the
// sessions_cdc_delete trigger adds one project-level session_updated event in
// their place so every client refetches the list the session left.
//
// Returns deleted=false when id does not name a terminated session.
func (s *Store) DeleteTerminatedSession(ctx context.Context, id domain.SessionID) (bool, error) {
	if _, _, ok, err := deletableTerminatedSession(ctx, s.readDB, id); err != nil || !ok {
		return false, err
	}
	for _, query := range sessionDeleteDrains {
		if err := s.drainSessionRows(ctx, query, id); err != nil {
			return false, errors.Errorf("delete session %s: clear history: %w", id, err)
		}
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return false, errors.Errorf("delete session %s: begin: %w", id, err)
	}
	defer func() { _ = tx.Rollback() }()

	projectID, num, ok, err := deletableTerminatedSession(ctx, tx, id)
	if err != nil || !ok {
		return false, err
	}
	prefix := standaloneSessionIDPrefix
	if projectID.Valid && projectID.String != "" {
		prefix = projectID.String
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO session_num_floors (id_prefix, max_num) VALUES (?, ?)
ON CONFLICT (id_prefix) DO UPDATE SET max_num = MAX(max_num, excluded.max_num)`, prefix, num); err != nil {
		return false, errors.Errorf("delete session %s: record number floor: %w", id, err)
	}
	if err := foldDeletedSessionAccountUsage(ctx, s.txQueries(tx), id); err != nil {
		return false, errors.Errorf("delete session %s: keep account usage: %w", id, err)
	}
	// Retries and branches point at earlier turns and branches with ON DELETE
	// RESTRICT, which SQLite enforces even when the cascade below removes the
	// pointing row too. Those links stay inside one conversation, and the
	// session's own conversations and its reviewers' all go with it, so unlink
	// them first.
	if _, err := tx.ExecContext(ctx, `
UPDATE conversation_branches
SET parent_branch_id = NULL, fork_after_turn_id = NULL, replaced_turn_id = NULL
WHERE conversation_id IN (`+sessionCascadedConversations+`)
  AND (parent_branch_id IS NOT NULL OR fork_after_turn_id IS NOT NULL OR replaced_turn_id IS NOT NULL)`, id); err != nil {
		return false, errors.Errorf("delete session %s: unlink branches: %w", id, err)
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE conversation_turns SET retry_of_turn_id = NULL
WHERE conversation_id IN (`+sessionCascadedConversations+`)
  AND retry_of_turn_id IS NOT NULL`, id); err != nil {
		return false, errors.Errorf("delete session %s: unlink retries: %w", id, err)
	}
	// Raw ExecContext for the same sqlc DELETE-parsing reason as DeleteSession.
	if _, err := tx.ExecContext(ctx, `DELETE FROM change_log WHERE session_id = ?`, id); err != nil {
		return false, errors.Errorf("delete session %s: clear change log: %w", id, err)
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE id = ? AND is_terminated = 1`, id)
	if err != nil {
		return false, errors.Errorf("delete session %s: %w", id, err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return false, errors.Errorf("delete session %s: rows affected: %w", id, err)
	} else if n == 0 {
		return false, nil
	}
	if err := tx.Commit(); err != nil {
		return false, errors.Errorf("delete session %s: commit: %w", id, err)
	}
	return true, nil
}

type rowQueryer interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func deletableTerminatedSession(ctx context.Context, q rowQueryer, id domain.SessionID) (sql.NullString, int64, bool, error) {
	var projectID sql.NullString
	var num int64
	err := q.QueryRowContext(ctx, `SELECT project_id, num FROM sessions WHERE id = ? AND is_terminated = 1`, id).Scan(&projectID, &num)
	if errors.Is(err, sql.ErrNoRows) {
		return projectID, 0, false, nil
	}
	if err != nil {
		return projectID, 0, false, errors.Errorf("delete session %s: read: %w", id, err)
	}
	var shared bool
	if err := q.QueryRowContext(ctx, `
SELECT EXISTS (
    SELECT 1 FROM conversation_turns
    WHERE handled_by_session_id = ?1 AND conversation_id NOT IN (`+sessionCascadedConversations+`)
) OR EXISTS (
    SELECT 1 FROM conversations
    WHERE current_session_id = ?1 AND id NOT IN (`+sessionCascadedConversations+`)
)`, id).Scan(&shared); err != nil {
		return projectID, 0, false, errors.Errorf("delete session %s: check shared history: %w", id, err)
	}
	if shared {
		return projectID, 0, false, errors.Errorf("delete session %s: %w", id, domain.ErrSessionHistoryShared)
	}
	return projectID, num, true, nil
}

func (s *Store) drainSessionRows(ctx context.Context, query string, id domain.SessionID) error {
	for {
		if err := s.writeMu.LockContext(ctx); err != nil {
			return err
		}
		res, err := s.writeDB.ExecContext(ctx, query, id, sessionDeleteBatch)
		s.writeMu.Unlock()
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil || n < sessionDeleteBatch {
			return err
		}
	}
}

// GetSession returns the full record for a session, or ok=false if absent.
func (s *Store) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	row, err := s.qr.GetSession(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionRecord{}, false, nil
	}
	if err != nil {
		return domain.SessionRecord{}, false, errors.Errorf("get session %s: %w", id, err)
	}
	return getSessionRowToRecord(row), true, nil
}

// GetSessionByAutomationRunID returns the unique session spawned for a durable
// automation occurrence, if one exists.
func (s *Store) GetSessionByAutomationRunID(ctx context.Context, id domain.AutomationRunID) (domain.SessionRecord, bool, error) {
	row, err := s.qr.GetSessionByAutomationRunID(ctx, &id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionRecord{}, false, nil
	}
	if err != nil {
		return domain.SessionRecord{}, false, errors.Errorf("get automation session %s: %w", id, err)
	}
	return rowToRecord(gen.GetSessionRow(row)), true, nil
}

// ListSessions returns every session in a project, ordered by num.
func (s *Store) ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error) {
	if err := s.acquireArchiveScan(ctx); err != nil {
		return nil, err
	}
	rows, err := s.qr.ListSessionsByProject(ctx, optionalProjectID(project))
	s.archiveScan.Release(1)
	if err != nil {
		return nil, errors.Errorf("list sessions for %s: %w", project, err)
	}
	return mapListSessionsByProjectRows(rows), nil
}

// ListHarnessSessionUsage includes terminated sessions, as long as they are retained.
func (s *Store) ListHarnessSessionUsage(ctx context.Context, harnesses []domain.AgentHarness) (map[domain.AgentHarness]domain.HarnessSessionUsage, error) {
	rows, err := s.qr.ListHarnessSessionUsage(ctx, harnesses)
	if err != nil {
		return nil, errors.Errorf("list harness session usage: %w", err)
	}
	out := make(map[domain.AgentHarness]domain.HarnessSessionUsage, len(rows))
	for _, row := range rows {
		at, ok := timestamps.ParseLegacy(row.LastUsedAt)
		if !ok {
			return nil, errors.Errorf("invalid session creation time for %s", row.Harness)
		}
		out[row.Harness] = domain.HarnessSessionUsage{Count: int(row.SessionCount), LastUsedAt: at}
	}
	return out, nil
}

// ListAllSessions returns every session across all projects.
func (s *Store) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	if err := s.acquireArchiveScan(ctx); err != nil {
		return nil, err
	}
	rows, err := s.qr.ListAllSessions(ctx)
	s.archiveScan.Release(1)
	if err != nil {
		return nil, errors.Errorf("list all sessions: %w", err)
	}
	return mapListAllSessionsRows(rows), nil
}

// ListLiveSessions returns every session that is not terminated, in ListAllSessions order.
func (s *Store) ListLiveSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	rows, err := s.qr.ListLiveSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("list live sessions: %w", err)
	}
	out := make([]domain.SessionRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, rowToRecord(gen.GetSessionRow(r)))
	}
	return out, nil
}

// ListOrchestratorSessions returns active and archived orchestrators in ListAllSessions order.
func (s *Store) ListOrchestratorSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	rows, err := s.qr.ListOrchestratorSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("list orchestrator sessions: %w", err)
	}
	out := make([]domain.SessionRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, rowToRecord(gen.GetSessionRow(r)))
	}
	return out, nil
}

// ListRunningHarnesses returns the harnesses of live sessions whose agent has not exited.
func (s *Store) ListRunningHarnesses(ctx context.Context) ([]domain.AgentHarness, error) {
	harnesses, err := s.qr.ListRunningHarnesses(ctx)
	if err != nil {
		return nil, errors.Errorf("list running harnesses: %w", err)
	}
	return harnesses, nil
}

// HasClaimingSession reports whether any non-preparation session claims the install's first-session slot.
func (s *Store) HasClaimingSession(ctx context.Context) (bool, error) {
	var exists int
	err := s.readDB.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM sessions WHERE is_task_preparation = 0 AND COALESCE(requested_output, '') NOT IN (?, ?))`,
		string(domain.RequestedOutputLegacyOnboarding),
		string(domain.RequestedOutputRoutine),
	).Scan(&exists)
	if err != nil {
		return false, errors.Errorf("has claiming session: %w", err)
	}
	return exists != 0, nil
}

// ListPreviewSessions avoids allocating full session records four times a second.
func (s *Store) ListPreviewSessions(ctx context.Context) ([]domain.PreviewSession, error) {
	rows, err := s.qr.ListPreviewSessions(ctx)
	if err != nil {
		return nil, errors.Errorf("list preview sessions: %w", err)
	}
	out := make([]domain.PreviewSession, len(rows))
	for i, r := range rows {
		out[i] = domain.PreviewSession{
			ID: r.ID, Kind: domain.KindWorker, WorkspacePath: r.WorkspacePath,
			PreviewURL: r.PreviewURL, PreviewRevision: r.PreviewRevision,
		}
	}
	return out, nil
}

// ListChatHibernationCandidates avoids decoding inactive sessions and activity JSON.
func (s *Store) ListChatHibernationCandidates(ctx context.Context) ([]domain.SessionID, error) {
	ids, err := s.qr.ListChatHibernationCandidates(ctx)
	if err != nil {
		return nil, errors.Errorf("list chat hibernation candidates: %w", err)
	}
	return ids, nil
}

// ListSubagentSessions returns every subagent parent started, terminated ones included.
func (s *Store) ListSubagentSessions(ctx context.Context, parent domain.SessionID) ([]domain.SessionRecord, error) {
	rows, err := s.qr.ListSubagentSessions(ctx, &parent)
	if err != nil {
		return nil, errors.Errorf("list subagents of %s: %w", parent, err)
	}
	out := make([]domain.SessionRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, rowToRecord(gen.GetSessionRow(r)))
	}
	return out, nil
}

// ListLiveSubagents returns every unarchived subagent, without the chats a user opened in a tab.
func (s *Store) ListLiveSubagents(ctx context.Context) ([]domain.LiveSubagent, error) {
	rows, err := s.qr.ListLiveSubagents(ctx)
	if err != nil {
		return nil, errors.Errorf("list live subagents: %w", err)
	}
	out := make([]domain.LiveSubagent, 0, len(rows))
	for _, row := range rows {
		if row.ParentSessionID != nil {
			out = append(out, domain.LiveSubagent{ID: row.ID, ParentSessionID: *row.ParentSessionID, Activity: row.ActivityState, ProvisionState: row.ProvisionState})
		}
	}
	return out, nil
}

// ListReleasedArchivedSessions returns the archived sessions retention may
// delete, each with when it was archived.
func (s *Store) ListReleasedArchivedSessions(ctx context.Context) ([]domain.ArchivedSession, error) {
	if err := s.acquireArchiveScan(ctx); err != nil {
		return nil, err
	}
	rows, err := s.qr.ListReleasedArchivedSessions(ctx)
	s.archiveScan.Release(1)
	if err != nil {
		return nil, errors.Errorf("list released archived sessions: %w", err)
	}
	out := make([]domain.ArchivedSession, 0, len(rows))
	for _, row := range rows {
		archivedAt := row.UpdatedAt
		if row.TerminatedAt.Valid {
			archivedAt = row.TerminatedAt.Time
		}
		out = append(out, domain.ArchivedSession{ID: row.ID, ArchivedAt: archivedAt})
	}
	return out, nil
}

// ListTurnFailureCandidates returns the harness's live terminal sessions that
// are in a turn and have a native transcript path, reading only the columns
// the failed-turn observer needs.
func (s *Store) ListTurnFailureCandidates(ctx context.Context, harness domain.AgentHarness) ([]domain.TurnFailureCandidate, error) {
	rows, err := s.qr.ListTurnFailureCandidates(ctx, harness)
	if err != nil {
		return nil, errors.Errorf("list turn failure candidates: %w", err)
	}
	out := make([]domain.TurnFailureCandidate, 0, len(rows))
	for _, r := range rows {
		out = append(out, domain.TurnFailureCandidate{
			ID:                   r.ID,
			Harness:              r.Harness,
			Activity:             domain.Activity{State: r.ActivityState, LastActivityAt: r.ActivityLastAt},
			LatestUserPromptAt:   nullTimeToTime(r.LatestUserPromptAt),
			Revision:             r.Revision,
			RuntimeLaunchID:      r.RuntimeLaunchID,
			NativeTranscriptPath: r.NativeTranscriptPath,
		})
	}
	return out, nil
}

func mapListSessionsByProjectRows(rows []gen.ListSessionsByProjectRow) []domain.SessionRecord {
	out := make([]domain.SessionRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, listSessionsByProjectRowToRecord(r))
	}
	return out
}

func mapListAllSessionsRows(rows []gen.ListAllSessionsRow) []domain.SessionRecord {
	out := make([]domain.SessionRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, listAllSessionsRowToRecord(r))
	}
	return out
}

func cloudOriginText(origin *domain.CloudOrigin) string {
	if origin == nil {
		return ""
	}
	text, _ := json.Marshal(origin)
	return string(text)
}

func cloudOriginValue(text string) *domain.CloudOrigin {
	var origin domain.CloudOrigin
	if text == "" || json.Unmarshal([]byte(text), &origin) != nil {
		return nil
	}
	return &origin
}

func rowToRecord(row gen.GetSessionRow) domain.SessionRecord {
	return domain.SessionRecord{
		Revision:                  row.Revision,
		ID:                        row.ID,
		ClientRequestID:           row.ClientRequestID,
		ClientRequestHash:         row.ClientRequestHash,
		ClientRequestCommitted:    row.ClientRequestCommitted,
		ProjectID:                 projectIDValue(row.ProjectID),
		AutomationRunID:           row.AutomationRunID,
		ParentSessionID:           idValue(row.ParentSessionID),
		StartedByUser:             row.StartedByUser != 0,
		CloudOrigin:               cloudOriginValue(row.CloudOrigin),
		BrowserTemporary:          row.BrowserTemporary != 0,
		OwnerID:                   row.OwnerID,
		OwnerName:                 row.OwnerName,
		WorkspaceLayout:           domain.SessionWorkspaceLayout(row.WorkspaceLayout),
		IdentityRevisionTold:      row.IdentityRevisionTold,
		AutomationLaunchCompleted: row.AutomationLaunchCompleted,
		IssueID:                   row.IssueID,
		Kind:                      row.Kind,
		Harness:                   row.Harness,
		ReviewerHarness:           row.ReviewerHarness,
		ReviewerConfig:            unmarshalAgentConfig(row.ReviewerAgentConfig),
		AutoReviewEnabled:         row.AutoReviewEnabled,
		DisplayName:               row.DisplayName,
		DisplayNameExplicit:       row.DisplayNameExplicit,
		Mode:                      domain.NormalizeSessionMode(row.SessionMode),
		Activity: domain.Activity{
			State:          row.ActivityState,
			LastActivityAt: row.ActivityLastAt,
		},
		FirstSignalAt:          nullTimeToTime(row.FirstSignalAt),
		IsTerminated:           row.IsTerminated,
		HibernatedAt:           nullTimeToTimePtr(row.HibernatedAt),
		MovedTo:                sessionMoveFromJSON(row.MovedTo),
		MoveConversationPlaced: row.MoveConversationPlaced != 0,
		MoveStarted:            row.MoveStarted,
		StaleBinary:            staleBinaryFromRow(row),
		IsPinned:               row.IsPinned,
		PinnedAt:               nullTimeToTimePtr(row.PinnedAt),
		TerminateOnPRMerge:     row.TerminateOnPRMerge,
		AutoInjectReview:       row.AutoInjectReview,
		AutoInjectCI:           row.AutoInjectCI,
		AutoInjectConflicts:    row.AutoInjectConflicts,
		OutputType:             normalizeSessionOutputType(domain.SessionOutputType(row.SessionOutputType)),
		Metadata: domain.SessionMetadata{
			ImportSource:                     unmarshalImportSource(row.ImportSource),
			Branch:                           row.Branch,
			WorkspacePath:                    row.WorkspacePath,
			WorkspaceRepoPath:                row.WorkspaceRepoPath,
			DiffBaseSHA:                      row.DiffBaseSha,
			DiffBaseRef:                      row.DiffBaseRef,
			RuntimeHandleID:                  row.RuntimeHandleID,
			RuntimeLaunchID:                  row.RuntimeLaunchID,
			RuntimeReleasedLaunchID:          row.RuntimeReleasedLaunchID,
			AgentSessionID:                   row.AgentSessionID,
			AgentSessionIDLaunchID:           row.AgentSessionIDLaunchID,
			NativeIdentityObservedAt:         nullTimeToTime(row.NativeIdentityObservedAt),
			Prompt:                           row.Prompt,
			LatestUserPrompt:                 row.LatestUserPrompt,
			LatestUserPromptAt:               nullTimeToTime(row.LatestUserPromptAt),
			LatestInteractionAt:              nullTimeToTime(row.LatestInteractionAt),
			EngagedAt:                        nullTimeToTime(row.EngagedAt),
			LatestAssistantUpdate:            row.LatestAssistantUpdate,
			LatestAssistantUpdateAt:          nullTimeToTime(row.LatestAssistantUpdateAt),
			ConversationCheckpointState:      row.ConversationCheckpointState,
			ConversationCheckpointGeneration: row.ConversationCheckpointGeneration,
			ConversationCheckpointNativeID:   row.ConversationCheckpointNativeID,
			ConversationCheckpointTurnID:     row.ConversationCheckpointTurnID,
			NativeCheckpointEvidence:         row.NativeCheckpointEvidence,
			ConversationCheckpointUnsettled:  row.ConversationCheckpointUnsettled,
			NativeTranscriptPath:             row.NativeTranscriptPath,
			ClaudeActivityFacts:              row.ClaudeActivityFacts,
			CodexActivityFacts:               row.CodexActivityFacts,
			PreviewURL:                       row.PreviewURL,
			PreviewRevision:                  row.PreviewRevision,
			ArtifactDir:                      row.ArtifactDir,
			BrowserCapabilityVerifier:        row.BrowserCapabilityVerifier,
			ProviderConversationID:           row.ProviderConversationID,
			ControllerGeneration:             row.ControllerGeneration,
			Model:                            row.Model,
			Effort:                           row.Effort,
			Permissions:                      domain.PermissionMode(row.SessionPermissions),
			RoleAgent:                        domain.AgentHarness(row.RoleAgent),
		},
		RequestedOutput:   domain.RequestedOutput(row.RequestedOutput),
		CleanupGeneration: row.CleanupGeneration,
		CreatedAt:         row.CreatedAt,
		UpdatedAt:         row.UpdatedAt,
		ProvisionState:    row.ProvisionState.WithDefault(),
		ProvisionError:    row.ProvisionError,
		ProvisionSteps:    decodeProvisionSteps(row.ProvisionSteps),
		BranchState:       decodeBranchState(row.BranchState),
		BranchNaming:      row.BranchNaming,
		TemporaryBranch:   row.TemporaryBranch,
		IsTaskPreparation: row.IsTaskPreparation,
	}
}

// staleBinaryFromRow reports a stale-binary mark only for the launch it was
// taken on: the Chat controller generation or the terminal launch id.
func staleBinaryFromRow(row gen.GetSessionRow) *domain.SessionStaleBinary {
	if !row.StaleBinarySince.Valid {
		return nil
	}
	current := row.RuntimeLaunchID
	if domain.NormalizeSessionMode(row.SessionMode) == domain.SessionModeChat {
		current = row.ControllerGeneration
	}
	if row.StaleBinaryLaunch != current {
		return nil
	}
	return &domain.SessionStaleBinary{
		Version:        row.StaleBinaryVersion,
		Since:          row.StaleBinarySince.Time,
		SwitchFailedAt: nullTimeToTimePtr(row.StaleBinarySwitchFailedAt),
	}
}

// decodeProvisionSteps reads the start-up checklist. A malformed value reads as
// no checklist. Missing setup evidence never authorizes interrupted-request
// cleanup, and ProvisionState stays the start's authoritative outcome.
func decodeProvisionSteps(raw string) []domain.SessionProvisionStep {
	if raw == "" {
		return nil
	}
	var steps []domain.SessionProvisionStep
	if err := json.Unmarshal([]byte(raw), &steps); err != nil {
		return nil
	}
	return steps
}

// decodeBranchState reads the observed branch facts. A missing or malformed
// value reads as not yet observed, never as a branch with no commits.
func decodeBranchState(raw string) *domain.SessionBranchState {
	if raw == "" {
		return nil
	}
	var state domain.SessionBranchState
	if err := json.Unmarshal([]byte(raw), &state); err != nil {
		return nil
	}
	return &state
}

func getSessionRowToRecord(row gen.GetSessionRow) domain.SessionRecord {
	return rowToRecord(row)
}

func listSessionsByProjectRowToRecord(row gen.ListSessionsByProjectRow) domain.SessionRecord {
	return rowToRecord(gen.GetSessionRow(row))
}

func listAllSessionsRowToRecord(row gen.ListAllSessionsRow) domain.SessionRecord {
	return rowToRecord(gen.GetSessionRow(row))
}

func recordToInsert(rec domain.SessionRecord, num int64) gen.InsertSessionParams {
	activity := normalActivity(rec.Activity, rec.CreatedAt)
	return gen.InsertSessionParams{
		ImportSource:                     marshalImportSource(rec.Metadata.ImportSource),
		ID:                               rec.ID,
		ProjectID:                        optionalProjectID(rec.ProjectID),
		Num:                              num,
		IssueID:                          rec.IssueID,
		Kind:                             rec.Kind,
		Harness:                          rec.Harness,
		ReviewerHarness:                  rec.ReviewerHarness,
		ReviewerAgentConfig:              mustMarshalAgentConfig(rec.ReviewerConfig),
		AutoReviewEnabled:                rec.AutoReviewEnabled,
		DisplayName:                      rec.DisplayName,
		DisplayNameExplicit:              rec.DisplayNameExplicit,
		ActivityState:                    activity.State,
		ActivityLastAt:                   activity.LastActivityAt,
		FirstSignalAt:                    timeToNullTime(rec.FirstSignalAt),
		IsTerminated:                     rec.IsTerminated,
		IsPinned:                         rec.IsPinned,
		PinnedAt:                         timePtrToNullTime(rec.PinnedAt),
		Branch:                           rec.Metadata.Branch,
		WorkspacePath:                    rec.Metadata.WorkspacePath,
		WorkspaceRepoPath:                rec.Metadata.WorkspaceRepoPath,
		DiffBaseSha:                      rec.Metadata.DiffBaseSHA,
		DiffBaseRef:                      rec.Metadata.DiffBaseRef,
		RuntimeHandleID:                  rec.Metadata.RuntimeHandleID,
		RuntimeLaunchID:                  rec.Metadata.RuntimeLaunchID,
		AgentSessionID:                   rec.Metadata.AgentSessionID,
		AgentSessionIDLaunchID:           rec.Metadata.AgentSessionIDLaunchID,
		NativeIdentityObservedAt:         timeToNullTime(rec.Metadata.NativeIdentityObservedAt),
		Prompt:                           rec.Metadata.Prompt,
		LatestUserPrompt:                 rec.Metadata.LatestUserPrompt,
		LatestUserPromptAt:               timeToNullTime(rec.Metadata.LatestUserPromptAt),
		LatestAssistantUpdate:            rec.Metadata.LatestAssistantUpdate,
		LatestAssistantUpdateAt:          timeToNullTime(rec.Metadata.LatestAssistantUpdateAt),
		ConversationCheckpointState:      normalizedConversationCheckpointState(rec.Metadata),
		ConversationCheckpointGeneration: rec.Metadata.ConversationCheckpointGeneration,
		ConversationCheckpointNativeID:   rec.Metadata.ConversationCheckpointNativeID,
		ConversationCheckpointTurnID:     rec.Metadata.ConversationCheckpointTurnID,
		NativeCheckpointEvidence:         rec.Metadata.NativeCheckpointEvidence,
		ConversationCheckpointUnsettled:  rec.Metadata.ConversationCheckpointUnsettled,
		NativeTranscriptPath:             rec.Metadata.NativeTranscriptPath,
		PreviewURL:                       rec.Metadata.PreviewURL,
		PreviewRevision:                  rec.Metadata.PreviewRevision,
		TerminateOnPRMerge:               rec.TerminateOnPRMerge,
		AutoInjectReview:                 rec.AutoInjectReview,
		AutoInjectCI:                     rec.AutoInjectCI,
		AutoInjectConflicts:              rec.AutoInjectConflicts,
		CleanupGeneration:                rec.CleanupGeneration,
		BrowserCapabilityVerifier:        rec.Metadata.BrowserCapabilityVerifier,
		ArtifactDir:                      rec.Metadata.ArtifactDir,
		SessionOutputType:                string(normalizeSessionOutputType(rec.OutputType)),
		SessionMode:                      domain.NormalizeSessionMode(rec.Mode),
		ProviderConversationID:           rec.Metadata.ProviderConversationID,
		ControllerGeneration:             rec.Metadata.ControllerGeneration,
		Model:                            rec.Metadata.Model,
		Effort:                           rec.Metadata.Effort,
		SessionPermissions:               string(rec.Metadata.Permissions),
		RequestedOutput:                  string(rec.RequestedOutput),
		CreatedAt:                        rec.CreatedAt,
		UpdatedAt:                        rec.UpdatedAt,
		ProvisionState:                   rec.ProvisionState.WithDefault(),
		ProvisionError:                   rec.ProvisionError,
		IsTaskPreparation:                rec.IsTaskPreparation,
		AutomationRunID:                  rec.AutomationRunID,
		ParentSessionID:                  optionalID(rec.ParentSessionID),
		StartedByUser:                    boolInt(rec.StartedByUser),
		CloudOrigin:                      cloudOriginText(rec.CloudOrigin),
		BrowserTemporary:                 boolInt(rec.BrowserTemporary),
		WorkspaceLayout:                  string(rec.WorkspaceLayout),
		AutomationLaunchCompleted:        rec.AutomationLaunchCompleted,
		ClientRequestID:                  rec.ClientRequestID,
		ClientRequestHash:                rec.ClientRequestHash,
		RoleAgent:                        string(rec.Metadata.RoleAgent),
	}
}

// Permissions are immutable after insertion (or the focused legacy pin), so
// generic session updates cannot overwrite them with a stale record.
func recordToUpdate(rec domain.SessionRecord) gen.UpdateSessionParams {
	activity := normalActivity(rec.Activity, rec.UpdatedAt)
	return gen.UpdateSessionParams{
		ID:                               rec.ID,
		IssueID:                          rec.IssueID,
		Kind:                             rec.Kind,
		Harness:                          rec.Harness,
		ReviewerHarness:                  rec.ReviewerHarness,
		ReviewerAgentConfig:              mustMarshalAgentConfig(rec.ReviewerConfig),
		AutoReviewEnabled:                rec.AutoReviewEnabled,
		ActivityState:                    activity.State,
		ActivityLastAt:                   activity.LastActivityAt,
		FirstSignalAt:                    timeToNullTime(rec.FirstSignalAt),
		IsTerminated:                     rec.IsTerminated,
		IsPinned:                         rec.IsPinned,
		PinnedAt:                         timePtrToNullTime(rec.PinnedAt),
		TemporaryBranch:                  rec.Metadata.Branch,
		Branch:                           rec.Metadata.Branch,
		WorkspacePath:                    rec.Metadata.WorkspacePath,
		WorkspaceRepoPath:                rec.Metadata.WorkspaceRepoPath,
		DiffBaseSha:                      rec.Metadata.DiffBaseSHA,
		DiffBaseRef:                      rec.Metadata.DiffBaseRef,
		RuntimeHandleID:                  rec.Metadata.RuntimeHandleID,
		RuntimeLaunchID:                  rec.Metadata.RuntimeLaunchID,
		AgentSessionID:                   rec.Metadata.AgentSessionID,
		AgentSessionIDLaunchID:           rec.Metadata.AgentSessionIDLaunchID,
		NativeIdentityObservedAt:         timeToNullTime(rec.Metadata.NativeIdentityObservedAt),
		Prompt:                           rec.Metadata.Prompt,
		LatestUserPrompt:                 rec.Metadata.LatestUserPrompt,
		LatestUserPromptAt:               timeToNullTime(rec.Metadata.LatestUserPromptAt),
		LatestAssistantUpdate:            rec.Metadata.LatestAssistantUpdate,
		LatestAssistantUpdateAt:          timeToNullTime(rec.Metadata.LatestAssistantUpdateAt),
		ConversationCheckpointState:      normalizedConversationCheckpointState(rec.Metadata),
		ConversationCheckpointGeneration: rec.Metadata.ConversationCheckpointGeneration,
		ConversationCheckpointNativeID:   rec.Metadata.ConversationCheckpointNativeID,
		ConversationCheckpointTurnID:     rec.Metadata.ConversationCheckpointTurnID,
		NativeCheckpointEvidence:         rec.Metadata.NativeCheckpointEvidence,
		ConversationCheckpointUnsettled:  rec.Metadata.ConversationCheckpointUnsettled,
		NativeTranscriptPath:             rec.Metadata.NativeTranscriptPath,
		PreviewURL:                       rec.Metadata.PreviewURL,
		PreviewRevision:                  rec.Metadata.PreviewRevision,
		TerminateOnPRMerge:               rec.TerminateOnPRMerge,
		AutoInjectReview:                 rec.AutoInjectReview,
		AutoInjectCI:                     rec.AutoInjectCI,
		AutoInjectConflicts:              rec.AutoInjectConflicts,
		CleanupGeneration:                rec.CleanupGeneration,
		BrowserCapabilityVerifier:        rec.Metadata.BrowserCapabilityVerifier,
		ProviderConversationID:           rec.Metadata.ProviderConversationID,
		ControllerGeneration:             rec.Metadata.ControllerGeneration,
		Model:                            rec.Metadata.Model,
		Effort:                           rec.Metadata.Effort,
		UpdatedAt:                        rec.UpdatedAt,
		AutomationLaunchCompleted:        rec.AutomationLaunchCompleted,
	}
}

func marshalAgentConfig(cfg domain.AgentConfig) (string, error) {
	if cfg.IsZero() {
		return "", nil
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		return "", errors.Errorf("marshal agent config: %w", err)
	}
	return string(data), nil
}

func mustMarshalAgentConfig(cfg domain.AgentConfig) string {
	data, err := marshalAgentConfig(cfg)
	if err != nil {
		panic(err)
	}
	return data
}

func unmarshalAgentConfig(data string) domain.AgentConfig {
	if data == "" {
		return domain.AgentConfig{}
	}
	var cfg domain.AgentConfig
	if err := json.Unmarshal([]byte(data), &cfg); err != nil {
		return domain.AgentConfig{}
	}
	return cfg
}

func normalizedConversationCheckpointState(metadata domain.SessionMetadata) domain.ConversationCheckpointState {
	if metadata.ConversationCheckpointState != "" {
		return metadata.ConversationCheckpointState
	}
	if metadata.LatestUserPrompt != "" || metadata.LatestAssistantUpdate != "" {
		return domain.ConversationCheckpointLegacy
	}
	return domain.ConversationCheckpointEmpty
}

func normalizeSessionOutputType(v domain.SessionOutputType) domain.SessionOutputType {
	if v == "" {
		return domain.SessionOutputNone
	}
	return v
}

// nullTimeToTime / timeToNullTime bridge the nullable first_signal_at column
// to the domain's zero-time convention (zero = no signal received yet).
func nullTimeToTime(t sql.NullTime) time.Time {
	if !t.Valid {
		return time.Time{}
	}
	return t.Time
}

func timeToNullTime(t time.Time) sql.NullTime {
	if t.IsZero() {
		return sql.NullTime{}
	}
	// Also used by handwritten SQL that does not go through utcTimes.
	return sql.NullTime{Time: t.UTC(), Valid: true}
}

func nullTimeToTimePtr(t sql.NullTime) *time.Time {
	if !t.Valid {
		return nil
	}
	return &t.Time
}

func timePtrToNullTime(t *time.Time) sql.NullTime {
	if t == nil {
		return sql.NullTime{}
	}
	return sql.NullTime{Time: *t, Valid: true}
}

func normalActivity(a domain.Activity, fallback time.Time) domain.Activity {
	if a.State == "" {
		a.State = domain.ActivityIdle
	}
	if a.LastActivityAt.IsZero() {
		a.LastActivityAt = fallback
	}
	if a.LastActivityAt.IsZero() {
		a.LastActivityAt = time.Now().UTC()
	}
	// The driver stores a time.Time by its String() form, so the zone and any
	// monotonic reading survive into the column. Rows written from a local-zone
	// clock ("… +0700 +07 m=+995.1") then stop comparing as timestamps against
	// UTC rows, and activity_last_at is compared directly in SQL — the
	// activity predicates are one such comparison, and a mismatched row silently
	// matches zero rows there. Normalize every writer's value here
	// rather than trusting each caller's clock.
	a.LastActivityAt = a.LastActivityAt.UTC()
	return a
}

func marshalImportSource(source *domain.SessionImportSource) string {
	if source == nil {
		return ""
	}
	b, _ := json.Marshal(source)
	return string(b)
}

func unmarshalImportSource(raw string) *domain.SessionImportSource {
	if raw == "" {
		return nil
	}
	var source domain.SessionImportSource
	if json.Unmarshal([]byte(raw), &source) != nil {
		return nil
	}
	return &source
}
