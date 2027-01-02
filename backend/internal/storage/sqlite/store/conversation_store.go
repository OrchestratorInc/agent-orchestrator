package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/aoagents/agent-orchestrator/backend/pkg/quickreply"
)

// Conversation persistence for Chat sessions.
//
// Two invariants live here rather than in the caller:
//
//   - Sequence allocation and the row that uses it commit together. Every write
//     that mints a position runs inside one transaction that bumps
//     conversations.latest_sequence and inserts the row, so two concurrent
//     writers cannot land on the same position.
//   - A projection and the raw provider event that produced it are written in the
//     same transaction. If the process dies between them, neither survives — so
//     the archive can never disagree with the timeline it explains.

// ErrConversationNotFound reports a lookup for a session that has none. It
// aliases the domain sentinel so a service can recognize it without importing the
// storage layer.
var ErrConversationNotFound = domain.ErrNoConversation

// ReviewBodyDetailLimit is the maximum rune count for a failure detail stored
// on a review_run row. Long or multi-line provider errors (raw JSON, stack
// traces) are capped and folded to a single line before storage so they read
// cleanly in "ao review ls" and worker notice messages.
const ReviewBodyDetailLimit = 200

// ErrNoQueuedTurn reports an empty send queue. It is an ordinary outcome of
// draining, not a failure.
var ErrNoQueuedTurn = domain.ErrNoQueuedTurn

// ErrQueuedTurnNotAvailable is domain.ErrQueuedTurnNotAvailable.
var ErrQueuedTurnNotAvailable = domain.ErrQueuedTurnNotAvailable

type conversationCreateOptions struct {
	id            string
	scope         domain.ConversationScope
	project       domain.ProjectID
	session       domain.SessionID
	contextReset  *domain.ConversationActivity
	preserveOwner bool
	adoptQueue    bool
	now           time.Time
}

// CreateConversation opens a worker's session-scoped conversation or rebinds an
// orchestrator's project-scoped narrative to its current session. Returning the
// existing row makes controller restart and clean orchestrator replacement
// idempotent without splitting the project history.
func (s *Store) CreateConversation(
	ctx context.Context,
	id string,
	scope domain.ConversationScope,
	project domain.ProjectID,
	session domain.SessionID,
	now time.Time,
) (domain.ConversationRecord, error) {
	return s.createConversation(ctx, conversationCreateOptions{
		id:      id,
		scope:   scope,
		project: project,
		session: session,
		now:     now,
	})
}

// OpenNativeConversation opens the AO projection for an existing native
// conversation without adopting another session's project narrative. A first
// Terminal -> Chat handoff may create its root, but existing project ownership
// must match; only a prepared provider handoff can transfer that ownership.
func (s *Store) OpenNativeConversation(ctx context.Context, id string, scope domain.ConversationScope, project domain.ProjectID, session domain.SessionID, now time.Time) (domain.ConversationRecord, error) {
	return s.createConversation(ctx, conversationCreateOptions{
		id: id, scope: scope, project: project, session: session, now: now, preserveOwner: true,
	})
}

// CreateReviewConversation opens the durable narrative for one Chat reviewer.
// Reviewer identity, rather than the parent worker session, is the conversation
// owner; a worker can therefore retain its own Chat narrative at the same time.
func (s *Store) CreateReviewConversation(ctx context.Context, id, reviewID string, project domain.ProjectID, session domain.SessionID, now time.Time) (domain.ConversationRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var conversation domain.ConversationRecord
	rootBranchID := id + ":root"
	if err := s.inTx(ctx, "insert reviewer conversation", func(q *gen.Queries) error {
		review, err := q.GetReviewByID(ctx, reviewID)
		if err != nil {
			return errors.Errorf("select reviewer %s: %w", reviewID, err)
		}
		if review.SessionID != session || review.ProjectID != project {
			return errors.Errorf("reviewer %s is not the current chat owner", reviewID)
		}
		mode := string(domain.ReviewerInterfaceChat)
		if n, err := q.SetReviewInterfaceMode(ctx, gen.SetReviewInterfaceModeParams{InterfaceMode: mode, Column2: mode, Column3: mode, Column4: mode, UpdatedAt: now, ID: reviewID}); err != nil {
			return err
		} else if n != 1 {
			return errors.Errorf("reviewer %s is not the current chat owner", reviewID)
		}
		if existing, err := q.SelectConversationByReview(ctx, nullableString(reviewID)); err == nil {
			conversation = conversationToDomain(existing)
			return nil
		} else if !errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("select conversation for review %s: %w", reviewID, err)
		}
		if err := q.InsertReviewConversation(ctx, gen.InsertReviewConversationParams{
			ID: id, ProjectID: optionalProjectID(project), ReviewID: nullableString(reviewID), CurrentReviewID: nullableString(reviewID),
			ActiveBranchID: rootBranchID, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if err := q.InsertReviewConversationBranch(ctx, gen.InsertReviewConversationBranchParams{
			ID: rootBranchID, ConversationID: id, SessionID: nullableString(string(session)), ReviewID: nullableString(reviewID),
			ProviderConversationID: review.ProviderConversationID, CreatedAt: now,
		}); err != nil {
			return err
		}
		conversation = domain.ConversationRecord{ID: id, Scope: domain.ConversationScopeReview, ProjectID: project, ReviewID: reviewID, SessionID: session, ActiveBranchID: rootBranchID, CreatedAt: now, UpdatedAt: now}
		return nil
	}); err != nil {
		return domain.ConversationRecord{}, errors.Errorf("insert reviewer conversation %s: %w", reviewID, err)
	}
	return conversation, nil
}

// CreateProjectConversationWithContextReset rebinds an existing project
// conversation and records the fresh-context boundary in the same transaction.
// The boundary is written before provider startup so paged readers never expose
// the previous orchestrator's rows under the replacement session.
func (s *Store) CreateProjectConversationWithContextReset(
	ctx context.Context,
	id string,
	project domain.ProjectID,
	session domain.SessionID,
	reset domain.ConversationActivity,
	now time.Time,
) (domain.ConversationRecord, error) {
	return s.createConversation(ctx, conversationCreateOptions{
		id:           id,
		scope:        domain.ConversationScopeProject,
		project:      project,
		session:      session,
		contextReset: &reset,
		now:          now,
	})
}

// CreateProjectConversationAdoptingQueue opens the project conversation for an
// orchestrator's first controller like CreateProjectConversationWithContextReset,
// and in the same transaction moves everything the session queued in its
// provisioning-time session row into it (#6523). Doing both in one write means a
// prompt sent meanwhile lands either in the session row, and moves with the rest,
// or in the project row after them.
func (s *Store) CreateProjectConversationAdoptingQueue(
	ctx context.Context,
	id string,
	project domain.ProjectID,
	session domain.SessionID,
	reset domain.ConversationActivity,
	now time.Time,
) (domain.ConversationRecord, error) {
	return s.createConversation(ctx, conversationCreateOptions{
		id:           id,
		scope:        domain.ConversationScopeProject,
		project:      project,
		session:      session,
		contextReset: &reset,
		adoptQueue:   true,
		now:          now,
	})
}

func (s *Store) createConversation(
	ctx context.Context,
	options conversationCreateOptions,
) (domain.ConversationRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	scope := options.scope
	if scope == domain.ConversationScopeProject {
		if existing, err := s.qw.SelectProjectConversation(ctx, optionalProjectID(options.project)); err == nil {
			if options.preserveOwner {
				if existing.CurrentSessionID == nil || *existing.CurrentSessionID != options.session {
					return domain.ConversationRecord{}, errors.Errorf("project conversation %s is no longer owned by session %s", existing.ID, options.session)
				}
				return conversationToDomain(existing), nil
			}
			transactionName := "rebind project conversation"
			if options.contextReset != nil {
				transactionName += " with reset"
			}
			rebind := func(q *gen.Queries) error {
				if err := q.BindProjectConversationSession(ctx, gen.BindProjectConversationSessionParams{
					CurrentSessionID: &options.session,
					UpdatedAt:        options.now,
					ID:               existing.ID,
				}); err != nil {
					return errors.Errorf("bind project conversation %s to %s: %w", existing.ID, options.session, err)
				}
				if existing.CurrentSessionID == nil || *existing.CurrentSessionID != options.session {
					// The previous owner's reserved provider id dies with that owner.
					// While the conversation is untouched, release it so the new owner
					// starts on the same root instead of a child provider boundary.
					if _, err := q.ReleaseUntouchedConversationProvider(ctx, gen.ReleaseUntouchedConversationProviderParams{
						SessionID:       &options.session,
						ProviderScopeID: uuid.NewString(),
					}); err != nil {
						return errors.Errorf("release untouched provider of project conversation %s: %w", existing.ID, err)
					}
				}
				if options.contextReset == nil ||
					existing.LatestSequence <= 0 ||
					options.contextReset.ProviderItemID == "" {
					return nil
				}
				reset := options.contextReset
				detail := string(reset.Detail)
				_, lookupErr := q.SelectConversationActivityByProviderItem(ctx,
					gen.SelectConversationActivityByProviderItemParams{
						ConversationID: existing.ID,
						ProviderItemID: reset.ProviderItemID,
					})
				if lookupErr == nil {
					return q.SettleConversationActivity(ctx, gen.SettleConversationActivityParams{
						Status:         reset.Status,
						Summary:        reset.Summary,
						DetailJson:     detail,
						UpdatedAt:      options.now,
						ConversationID: existing.ID,
						ProviderItemID: reset.ProviderItemID,
					})
				}
				if !errors.Is(lookupErr, sql.ErrNoRows) {
					return errors.Errorf("lookup reset boundary %s: %w", reset.ProviderItemID, lookupErr)
				}
				sequence, seqErr := q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{
					UpdatedAt: options.now,
					ID:        existing.ID,
				})
				if seqErr != nil {
					return errors.Errorf("allocate reset boundary sequence: %w", seqErr)
				}
				existing.LatestSequence = sequence
				return q.InsertConversationActivity(ctx, gen.InsertConversationActivityParams{
					ID:             reset.ID,
					ConversationID: existing.ID,
					TurnID:         sql.NullString{},
					Sequence:       sequence,
					Kind:           reset.Kind,
					Status:         reset.Status,
					Summary:        reset.Summary,
					DetailJson:     detail,
					RequestID:      reset.RequestID,
					ProviderItemID: reset.ProviderItemID,
					CreatedAt:      options.now,
					UpdatedAt:      options.now,
				})
			}
			err = s.inTx(ctx, transactionName, func(q *gen.Queries) error {
				if err := rebind(q); err != nil {
					return err
				}
				if !options.adoptQueue {
					return nil
				}
				latest, err := adoptProvisioningQueue(ctx, q, options.session, existing.ID, options.now)
				if err != nil {
					return err
				}
				existing.LatestSequence = latest
				return nil
			})
			if err != nil {
				return domain.ConversationRecord{}, err
			}
			existing.CurrentSessionID = &options.session
			existing.UpdatedAt = options.now
			return conversationToDomain(existing), nil
		} else if !errors.Is(err, sql.ErrNoRows) {
			return domain.ConversationRecord{}, errors.Errorf("select project conversation for %s: %w", options.project, err)
		}
	} else {
		scope = domain.ConversationScopeSession
		if existing, err := s.qw.SelectConversationBySession(ctx, &options.session); err == nil {
			return conversationToDomain(existing), nil
		} else if !errors.Is(err, sql.ErrNoRows) {
			return domain.ConversationRecord{}, errors.Errorf("select conversation for %s: %w", options.session, err)
		}
	}

	var ownerSession *domain.SessionID
	if scope == domain.ConversationScopeSession {
		ownerSession = &options.session
	}
	rootBranchID := options.id + ":root"
	var latestSequence int64
	err := s.inTx(ctx, "insert conversation", func(q *gen.Queries) error {
		owner, getErr := q.GetSession(ctx, options.session)
		if getErr != nil {
			return errors.Errorf("select controller session %s: %w", options.session, getErr)
		}
		if insertErr := q.InsertConversation(ctx, gen.InsertConversationParams{
			ID:               options.id,
			Scope:            scope,
			ProjectID:        optionalProjectID(options.project),
			SessionID:        ownerSession,
			CurrentSessionID: &options.session,
			ActiveBranchID:   rootBranchID,
			CreatedAt:        options.now,
			UpdatedAt:        options.now,
		}); insertErr != nil {
			return insertErr
		}
		if err := q.InsertConversationBranch(ctx, gen.InsertConversationBranchParams{
			ID:                     rootBranchID,
			ConversationID:         options.id,
			SessionID:              nullableString(string(options.session)),
			ProviderConversationID: owner.ProviderConversationID,
			ForkAfterSequence:      0,
			ProviderScopeID:        rootBranchID,
			ProviderIdsScoped:      1,
			CreatedAt:              options.now,
		}); err != nil {
			return err
		}
		if scope == domain.ConversationScopeSession && owner.ImportSource != "" {
			var seedErr error
			latestSequence, seedErr = q.SeedImportedConversationSequence(ctx, gen.SeedImportedConversationSequenceParams{SessionID: string(options.session), ID: options.id})
			return seedErr
		}
		if !options.adoptQueue || scope != domain.ConversationScopeProject {
			return nil
		}
		var adoptErr error
		latestSequence, adoptErr = adoptProvisioningQueue(ctx, q, options.session, options.id, options.now)
		return adoptErr
	})
	if err != nil {
		return domain.ConversationRecord{}, errors.Errorf("insert conversation %s: %w", options.id, err)
	}

	return domain.ConversationRecord{
		ID:             options.id,
		Scope:          scope,
		ProjectID:      options.project,
		SessionID:      options.session,
		ActiveBranchID: rootBranchID,
		LatestSequence: latestSequence,
		CreatedAt:      options.now,
		UpdatedAt:      options.now,
	}, nil
}

// adoptProvisioningQueue moves the rows of every other session-scoped
// conversation the session is bound to into targetID, then detaches those rows.
// Turns, messages, and activities keep their IDs, so a turn id a client already
// holds still resolves for edit and cancel. Messages and activities go after the
// target's latest sequence, which is after any context boundary the caller just
// recorded. It returns the target's new latest sequence.
func adoptProvisioningQueue(
	ctx context.Context,
	q *gen.Queries,
	session domain.SessionID,
	targetID string,
	now time.Time,
) (int64, error) {
	target, err := q.SelectConversationByID(ctx, targetID)
	if err != nil {
		return 0, errors.Errorf("select adopting conversation %s: %w", targetID, err)
	}
	sources, err := q.SelectProvisioningConversationsForSession(ctx,
		gen.SelectProvisioningConversationsForSessionParams{CurrentSessionID: &session, ID: targetID})
	if err != nil {
		return 0, errors.Errorf("select provisioning conversations for %s: %w", session, err)
	}
	latest := target.LatestSequence
	for _, source := range sources {
		if err := retargetExcerptReferences(ctx, q, source.ID, targetID); err != nil {
			return 0, err
		}
		if err := q.MoveConversationTurns(ctx, gen.MoveConversationTurnsParams{
			TargetID: targetID, BranchID: target.ActiveBranchID, SourceID: source.ID,
		}); err != nil {
			return 0, errors.Errorf("move turns from %s: %w", source.ID, err)
		}
		if err := q.MoveConversationMessages(ctx, gen.MoveConversationMessagesParams{
			TargetID: targetID, BranchID: target.ActiveBranchID, SequenceOffset: latest, SourceID: source.ID,
		}); err != nil {
			return 0, errors.Errorf("move messages from %s: %w", source.ID, err)
		}
		if err := q.MoveConversationActivities(ctx, gen.MoveConversationActivitiesParams{
			TargetID: targetID, BranchID: target.ActiveBranchID, SequenceOffset: latest, SourceID: source.ID,
		}); err != nil {
			return 0, errors.Errorf("move activities from %s: %w", source.ID, err)
		}
		if err := q.MoveConversationQueuedEditDeliveries(ctx, gen.MoveConversationQueuedEditDeliveriesParams{
			TargetID: targetID, SourceID: source.ID,
		}); err != nil {
			return 0, errors.Errorf("move queued edit receipts from %s: %w", source.ID, err)
		}
		if err := q.AdvanceConversationSequence(ctx, gen.AdvanceConversationSequenceParams{
			LatestSequence: source.LatestSequence, UpdatedAt: now, ID: targetID,
		}); err != nil {
			return 0, errors.Errorf("advance sequence of %s: %w", targetID, err)
		}
		latest += source.LatestSequence
		// Only a turn whose prompt already reached the target stays behind. Settle
		// it so nothing queued is left where no lookup can find it.
		if _, err := q.CancelAllQueuedConversationTurns(ctx, gen.CancelAllQueuedConversationTurnsParams{
			CompletedAt: timeToNullTime(now), ConversationID: source.ID,
		}); err != nil {
			return 0, errors.Errorf("settle duplicate turns in %s: %w", source.ID, err)
		}
		if err := q.DetachSessionConversation(ctx, gen.DetachSessionConversationParams{
			UpdatedAt: now, ID: source.ID, CurrentSessionID: &session,
		}); err != nil {
			return 0, errors.Errorf("detach provisioning conversation %s: %w", source.ID, err)
		}
	}
	return latest, nil
}

// retargetExcerptReferences points the excerpt references queued in sourceID at
// targetID before the rows move, because drain checks each reference against the
// conversation it runs in.
func retargetExcerptReferences(ctx context.Context, q *gen.Queries, sourceID, targetID string) error {
	rows, err := q.SelectConversationDeliveryContent(ctx, sourceID)
	if err != nil {
		return errors.Errorf("select delivery content in %s: %w", sourceID, err)
	}
	for _, row := range rows {
		var content []ports.ChatContent
		if err := json.Unmarshal([]byte(row.DeliveryContentJson), &content); err != nil {
			// Drain fails a turn with corrupt content; moving it unchanged keeps that.
			continue
		}
		changed := false
		for i := range content {
			if excerpt := content[i].Excerpt; excerpt != nil && excerpt.Reference.ConversationID == sourceID {
				excerpt.Reference.ConversationID = targetID
				changed = true
			}
		}
		if !changed {
			continue
		}
		encoded, err := json.Marshal(content)
		if err != nil {
			return errors.Errorf("encode delivery content of %s: %w", row.ID, err)
		}
		if err := q.SetConversationMessageDeliveryContent(ctx, gen.SetConversationMessageDeliveryContentParams{
			DeliveryContentJson: string(encoded), ID: row.ID,
		}); err != nil {
			return errors.Errorf("retarget excerpts of %s: %w", row.ID, err)
		}
	}
	return nil
}

// CreateConversationBranch records a provider-thread child without changing the
// active controller. Activation is a separate transaction after the replacement
// provider controller is ready.
func (s *Store) CreateConversationBranch(
	ctx context.Context,
	branch domain.ConversationBranch,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	return s.inTx(ctx, "insert conversation branch", func(q *gen.Queries) error {
		return insertConversationBranchTx(ctx, q, branch, now)
	})
}

func insertConversationBranchTx(
	ctx context.Context,
	q *gen.Queries,
	branch domain.ConversationBranch,
	now time.Time,
) error {
	conversation, err := q.SelectConversationByID(ctx, branch.ConversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("%w: conversation %s", domain.ErrNoConversationBranch, branch.ConversationID)
	}
	if err != nil {
		return errors.Errorf("select conversation %s: %w", branch.ConversationID, err)
	}
	if branch.SessionID == "" && conversation.CurrentSessionID != nil {
		branch.SessionID = *conversation.CurrentSessionID
	}
	if branch.ParentBranchID != "" {
		if _, err := q.SelectConversationBranch(ctx, gen.SelectConversationBranchParams{
			ConversationID: branch.ConversationID,
			BranchID:       branch.ParentBranchID,
		}); err != nil {
			return errors.Errorf("parent branch %s is not in conversation %s: %w",
				branch.ParentBranchID, branch.ConversationID, err)
		}
	}
	for label, turnID := range map[string]string{
		"fork-after":  branch.ForkAfterTurnID,
		"replaced":    branch.ReplacedTurnID,
		"replacement": branch.ReplacementTurnID,
	} {
		if turnID == "" {
			continue
		}
		turn, turnErr := q.SelectConversationTurnByID(ctx, turnID)
		if turnErr != nil || turn.ConversationID != branch.ConversationID {
			if turnErr == nil {
				turnErr = ErrConversationTurnNotFound
			}
			return errors.Errorf("%s turn %s is not in conversation %s: %w",
				label, turnID, branch.ConversationID, turnErr)
		}
	}
	if now.IsZero() {
		now = branch.CreatedAt
	}
	if err := q.InsertConversationBranch(ctx, gen.InsertConversationBranchParams{
		ID:                     branch.ID,
		ConversationID:         branch.ConversationID,
		SessionID:              nullableString(string(branch.SessionID)),
		ProviderConversationID: branch.ProviderConversationID,
		ParentBranchID:         nullableString(branch.ParentBranchID),
		ForkAfterTurnID:        nullableString(branch.ForkAfterTurnID),
		ReplacedTurnID:         nullableString(branch.ReplacedTurnID),
		ReplacementTurnID:      nullableString(branch.ReplacementTurnID),
		ForkAfterSequence:      branch.ForkAfterSequence,
		Strategy:               string(domain.NormalizeConversationBranchStrategy(branch.Strategy)),
		ReplayCutoffSequence:   branch.ReplayCutoffSequence,
		ReplayTruncated:        boolInt(branch.ReplayTruncated),
		ProviderScopeID:        branch.ProviderScopeID,
		ProviderIdsScoped:      boolInt(branch.ProviderIDsScoped),
		CreatedAt:              now,
		HandoffNote:            branch.HandoffNote,
	}); err != nil {
		return errors.Errorf("insert conversation branch %s: %w", branch.ID, err)
	}
	return nil
}

// CreateAndActivateConversationBranch publishes a ready provider branch and the
// session controller generation in one transaction. The caller retains the
// fenced source controller until this commit succeeds.
func (s *Store) CreateAndActivateConversationBranch(
	ctx context.Context,
	sessionID domain.SessionID,
	branch domain.ConversationBranch,
	generation string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	return s.inTx(ctx, "create and activate conversation branch", func(q *gen.Queries) error {
		if err := insertAndActivateConversationBranchTx(ctx, q, branch, now); err != nil {
			return err
		}
		sessionRows, err := q.ActivateConversationBranchSession(ctx, gen.ActivateConversationBranchSessionParams{
			ProviderConversationID: branch.ProviderConversationID,
			ControllerGeneration:   generation,
			UpdatedAt:              now,
			ID:                     sessionID,
		})
		if err != nil {
			return errors.Errorf("move session controller: %w", err)
		}
		if sessionRows != 1 {
			return errors.Errorf("move session controller: live chat session %s not found", sessionID)
		}
		return nil
	})
}

// CommitProviderSwitch atomically publishes the fresh provider branch and the
// target harness/controller metadata. Provider startup happens before this
// method; until it commits, the old branch remains the durable owner.
func (s *Store) CommitProviderSwitch(ctx context.Context, rec domain.SessionRecord, branch domain.ConversationBranch, generation string, settings domain.ConversationSettings, activity domain.ConversationActivity, request domain.ProviderSwitchRequest) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "commit provider switch", func(q *gen.Queries) error {
		if err := insertAndActivateConversationBranchTx(ctx, q, branch, rec.UpdatedAt); err != nil {
			return err
		}
		sessionRows, err := q.ActivateConversationBranchSession(ctx, gen.ActivateConversationBranchSessionParams{
			ProviderConversationID: branch.ProviderConversationID, ControllerGeneration: generation, UpdatedAt: rec.UpdatedAt, ID: rec.ID,
		})
		if err != nil {
			return errors.Errorf("move session controller: %w", err)
		} else if sessionRows != 1 {
			return errors.Errorf("move session controller: live chat session %s not found", rec.ID)
		}
		if err := q.UpdateSession(ctx, recordToUpdate(rec)); err != nil {
			return errors.Errorf("update switched session: %w", err)
		}
		if err := syncOrchestratorDefaults(ctx, q, rec.ID, settings.Model); err != nil {
			return errors.Errorf("save switched orchestrator defaults: %w", err)
		}
		if err := q.UpdateConversationTurnSettings(ctx, gen.UpdateConversationTurnSettingsParams{
			Model: nullableString(settings.Model), ReasoningEffort: nullableString(settings.ReasoningEffort),
			ApprovalMode: nullableString(string(settings.ApprovalMode)), OpencodeMode: settings.OpenCodeMode,
			AutoCompactWindow: settings.AutoCompactWindow, UpdatedAt: rec.UpdatedAt, ID: branch.ConversationID,
		}); err != nil {
			return errors.Errorf("save switched conversation settings: %w", err)
		}
		if err := q.UpdateConversationModelReroute(ctx, gen.UpdateConversationModelRerouteParams{
			ModelRerouteJson: sql.NullString{}, UpdatedAt: rec.UpdatedAt, ID: branch.ConversationID,
		}); err != nil {
			return errors.Errorf("clear switched conversation model reroute: %w", err)
		}
		// The old provider's view of its thread says nothing about the new one.
		if err := q.UpdateConversationThreadState(ctx, gen.UpdateConversationThreadStateParams{
			ThreadStateJson: sql.NullString{}, ID: branch.ConversationID,
		}); err != nil {
			return errors.Errorf("clear switched conversation thread state: %w", err)
		}
		sequence, err := q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{UpdatedAt: rec.UpdatedAt, ID: branch.ConversationID})
		if err != nil {
			return errors.Errorf("allocate provider switch activity sequence: %w", err)
		}
		if err := q.InsertConversationActivity(ctx, gen.InsertConversationActivityParams{
			ID: activity.ID, ConversationID: branch.ConversationID, Sequence: sequence,
			Kind: activity.Kind, Status: activity.Status, Summary: activity.Summary,
			DetailJson: string(activity.Detail), RequestID: activity.RequestID,
			ProviderItemID: activity.ProviderItemID, CreatedAt: rec.UpdatedAt, UpdatedAt: rec.UpdatedAt,
		}); err != nil {
			return err
		}
		// A fresh session must not receive earlier prompts. A reset that was
		// itself queued has already reached the front and starts the new session.
		if request.ResetContext && request.QueuedTurnID == "" {
			if _, err := q.CancelAllQueuedConversationTurns(ctx, gen.CancelAllQueuedConversationTurnsParams{
				ConversationID: branch.ConversationID, CompletedAt: timeToNullTime(rec.UpdatedAt),
			}); err != nil {
				return errors.Errorf("interrupt queue before fresh session: %w", err)
			}
		}
		// Resume releases the queue in the transaction that appends its message.
		if request.ResumeTurnID == "" {
			if err := q.ReleaseConversationQueue(ctx, branch.ConversationID); err != nil {
				return errors.Errorf("release queue after provider switch: %w", err)
			}
		}
		// A forced switch has cancelled its queue by now, so any turn still queued is one
		// a held queue keeps for the new agent: it runs after this row, not where its
		// prompt was recorded.
		if err := q.MarkQueuedTurnsReleasedAfter(ctx, gen.MarkQueuedTurnsReleasedAfterParams{
			Sequence: sql.NullInt64{Int64: sequence, Valid: true}, ConversationID: branch.ConversationID,
		}); err != nil {
			return errors.Errorf("mark queued turns released after provider switch: %w", err)
		}
		return nil
	})
}

// CreateAndActivateReviewConversationBranch publishes a fresh provider branch
// with the review's controller generation. Reviewer Chat does not own the
// worker session controller, so its boundary must claim the review row.
func (s *Store) CreateAndActivateReviewConversationBranch(
	ctx context.Context,
	reviewID string,
	branch domain.ConversationBranch,
	generation string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	return s.inTx(ctx, "create and activate reviewer conversation branch", func(q *gen.Queries) error {
		if err := insertAndActivateConversationBranchTx(ctx, q, branch, now); err != nil {
			return err
		}
		reviewRows, err := q.ClaimReviewChatController(ctx, gen.ClaimReviewChatControllerParams{
			ProviderConversationID: branch.ProviderConversationID,
			ControllerGeneration:   generation,
			UpdatedAt:              now,
			ID:                     reviewID,
		})
		if err != nil {
			return errors.Errorf("move reviewer controller: %w", err)
		}
		if reviewRows != 1 {
			return errors.Errorf("move reviewer controller: chat review %s not found", reviewID)
		}
		return nil
	})
}

func insertAndActivateConversationBranchTx(ctx context.Context, q *gen.Queries, branch domain.ConversationBranch, now time.Time) error {
	if err := insertConversationBranchTx(ctx, q, branch, now); err != nil {
		return err
	}
	rows, err := q.ActivateConversationBranch(ctx, gen.ActivateConversationBranchParams{
		ActiveBranchID: branch.ID,
		UpdatedAt:      now,
		ID:             branch.ConversationID,
	})
	if err != nil {
		return errors.Errorf("move conversation head: %w", err)
	}
	if rows != 1 {
		return errors.Errorf("move conversation head: conversation %s not found", branch.ConversationID)
	}
	// An edited branch's path drops the copies written after its fork.
	return reconcileSpanningPlans(ctx, q, branch.ConversationID, now)
}

// CommitChatSpawn publishes a reserved fresh-provider boundary and the complete
// lifecycle-owned session record in one transaction. It is intentionally
// separate from CreateAndActivateConversationBranch: ordinary ControllerReady
// must not commit MarkSpawned first and leave the previous provider branch
// active if the boundary write fails.
func (s *Store) CommitChatSpawn(
	ctx context.Context,
	rec domain.SessionRecord,
	branch domain.ConversationBranch,
) error {
	return s.commitChatSpawn(ctx, rec, branch, nil, nil)
}

// CommitChatSpawnPrepared stages the reserved boundary and controller generation,
// projects a reconciled native replay onto that branch, then publishes the live
// session as one transaction. The staged ownership is invisible outside the
// transaction, so input cannot reach the controller before its history exists.
func (s *Store) CommitChatSpawnPrepared(
	ctx context.Context,
	rec domain.SessionRecord,
	branch domain.ConversationBranch,
	handoff *domain.ChatProviderHandoff,
	prepare func(context.Context) error,
) error {
	if prepare == nil {
		return errors.New("commit Chat spawn: provider-history preparation is missing")
	}
	return s.commitChatSpawn(ctx, rec, branch, handoff, prepare)
}

func (s *Store) commitChatSpawn(
	ctx context.Context,
	rec domain.SessionRecord,
	branch domain.ConversationBranch,
	handoff *domain.ChatProviderHandoff,
	prepare func(context.Context) error,
) error {
	if rec.ID == "" || branch.ID == "" || branch.ConversationID == "" ||
		branch.SessionID != rec.ID || branch.ParentBranchID == "" ||
		branch.ProviderConversationID == "" ||
		branch.ProviderConversationID != rec.Metadata.ProviderConversationID ||
		branch.ProviderScopeID != branch.ID || rec.Metadata.ControllerGeneration == "" {
		return errors.New("commit Chat spawn: incomplete or mismatched provider boundary ownership")
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTxDB(ctx, "commit Chat spawn", func(q *gen.Queries, db gen.DBTX) error {
		owner, err := q.GetSession(ctx, rec.ID)
		if err != nil {
			return errors.Errorf("select Chat session %s: %w", rec.ID, err)
		}
		if domain.NormalizeSessionMode(owner.SessionMode) != domain.SessionModeChat {
			return errors.Errorf("session %s is not in Chat mode", rec.ID)
		}
		if handoff != nil && (handoff.BoundaryID != branch.ID || handoff.ConversationID != branch.ConversationID ||
			handoff.PreviousBranchID != branch.ParentBranchID ||
			rowToRecord(owner).ControllerOwner() != handoff.ExpectedControllerOwner) {
			return errors.New("native Chat handoff controller ownership changed")
		}
		conversation, err := q.SelectConversationByID(ctx, branch.ConversationID)
		if err != nil {
			return errors.Errorf("select conversation %s: %w", branch.ConversationID, err)
		}
		expectedSession := rec.ID
		if handoff != nil {
			expectedSession = handoff.PreviousSessionID
			if conversation.LatestSequence != handoff.PreviousSequence {
				return errors.New("native Chat handoff history changed")
			}
		}
		if conversation.CurrentSessionID == nil || *conversation.CurrentSessionID != expectedSession {
			return errors.Errorf("conversation %s is no longer owned by session %s",
				branch.ConversationID, rec.ID)
		}
		if conversation.ActiveBranchID != branch.ParentBranchID {
			return errors.Errorf("conversation %s active branch changed from %s to %s",
				branch.ConversationID, branch.ParentBranchID, conversation.ActiveBranchID)
		}
		if expectedSession != rec.ID {
			previous, err := q.GetSession(ctx, expectedSession)
			if err != nil {
				return err
			}
			if conversation.Scope != domain.ConversationScopeProject || previous.ProjectID == nil || *previous.ProjectID != rec.ProjectID ||
				!previous.IsTerminated || !rec.CreatedAt.After(previous.CreatedAt) {
				return errors.New("native Chat handoff project owner is not a retired predecessor")
			}
			sessions, err := q.ListSessionsByProject(ctx, optionalProjectID(rec.ProjectID))
			if err != nil {
				return err
			}
			for _, session := range sessions {
				if session.Kind == domain.KindOrchestrator && session.ID != rec.ID && !session.IsTerminated {
					return errors.New("native Chat handoff has a competing live orchestrator")
				}
			}
			if err := q.BindProjectConversationSession(ctx, gen.BindProjectConversationSessionParams{
				CurrentSessionID: &rec.ID, UpdatedAt: rec.UpdatedAt, ID: conversation.ID,
			}); err != nil {
				return err
			}
		}
		if err := insertConversationBranchTx(ctx, q, branch, branch.CreatedAt); err != nil {
			return err
		}
		rows, err := q.ActivateConversationBranch(ctx, gen.ActivateConversationBranchParams{
			ActiveBranchID: branch.ID,
			UpdatedAt:      rec.UpdatedAt,
			ID:             branch.ConversationID,
		})
		if err != nil {
			return errors.Errorf("move conversation head: %w", err)
		}
		if rows != 1 {
			return errors.Errorf("move conversation head: conversation %s not found", branch.ConversationID)
		}
		if err := moveUndispatchedIntakeTx(ctx, q, rec.ID, branch); err != nil {
			return err
		}
		if prepare != nil {
			// Provider-event projection is fenced by controller generation. Stage
			// that generation only inside this transaction, after the new branch is
			// active, so the replay lands in the new provider namespace while the
			// terminated target remains unavailable to every concurrent reader.
			rows, err := q.ClaimChatControllerGeneration(ctx, gen.ClaimChatControllerGenerationParams{
				ControllerGeneration: rec.Metadata.ControllerGeneration,
				ID:                   rec.ID,
			})
			if err != nil {
				return errors.Errorf("stage Chat controller generation: %w", err)
			}
			if rows != 1 {
				return errors.Errorf("stage Chat controller generation: Chat session %s not found", rec.ID)
			}
			txCtx := projectionContext(ctx, q, db)
			if err := prepare(txCtx); err != nil {
				return errors.Errorf("project native provider history: %w", err)
			}
		}
		if err := updateSessionRow(ctx, q, rec); err != nil {
			return errors.Errorf("commit Chat session owner: %w", err)
		}
		return nil
	})
}

// moveUndispatchedIntakeTx hands the session's queued, never-dispatched turns
// to the fresh provider boundary. They will run on that provider, and native
// replay only correlates turns inside the active provider scope; left on the
// parent branch, a restart would import the replayed prompt a second time.
func moveUndispatchedIntakeTx(ctx context.Context, q *gen.Queries, session domain.SessionID, branch domain.ConversationBranch) error {
	if err := q.MoveUndispatchedTurnMessagesToBranch(ctx, gen.MoveUndispatchedTurnMessagesToBranchParams{
		BranchID: branch.ID, ConversationID: branch.ConversationID, ParentBranchID: branch.ParentBranchID, SessionID: session,
	}); err != nil {
		return errors.Errorf("move undispatched intake messages: %w", err)
	}
	if err := q.MoveUndispatchedTurnActivitiesToBranch(ctx, gen.MoveUndispatchedTurnActivitiesToBranchParams{
		BranchID: branch.ID, ConversationID: branch.ConversationID, ParentBranchID: branch.ParentBranchID, SessionID: session,
	}); err != nil {
		return errors.Errorf("move undispatched intake activities: %w", err)
	}
	if err := q.MoveUndispatchedTurnsToBranch(ctx, gen.MoveUndispatchedTurnsToBranchParams{
		BranchID: branch.ID, ConversationID: branch.ConversationID, ParentBranchID: branch.ParentBranchID, SessionID: session,
	}); err != nil {
		return errors.Errorf("move undispatched intake turns: %w", err)
	}
	return nil
}

// ConversationBranch reads one branch and reports whether it is active.
func (s *Store) ConversationBranch(
	ctx context.Context,
	conversationID, branchID string,
) (domain.ConversationBranch, error) {
	row, err := s.qr.SelectConversationBranch(ctx, gen.SelectConversationBranchParams{
		ConversationID: conversationID,
		BranchID:       branchID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationBranch{}, errors.Errorf("%w: %s", domain.ErrNoConversationBranch, branchID)
	}
	if err != nil {
		return domain.ConversationBranch{}, errors.Errorf("select conversation branch %s: %w", branchID, err)
	}
	return conversationBranchToDomain(row), nil
}

// ConversationBranches lists every durable sibling and descendant in creation
// order. Only the current head is marked active.
func (s *Store) ConversationBranches(
	ctx context.Context,
	conversationID string,
) ([]domain.ConversationBranch, error) {
	rows, err := s.qr.SelectConversationBranches(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("select conversation branches for %s: %w", conversationID, err)
	}
	branches := make([]domain.ConversationBranch, 0, len(rows))
	for _, row := range rows {
		branches = append(branches, conversationBranchListToDomain(row))
	}
	return branches, nil
}

// ConversationEditAnchor resolves the active-lineage fork point and preserves
// the original structured delivery content for the replacement send.
func (s *Store) ConversationEditAnchor(
	ctx context.Context,
	conversationID, replacedTurnID string,
) (domain.ConversationEditAnchor, error) {
	row, err := s.qr.SelectConversationEditAnchor(ctx, gen.SelectConversationEditAnchorParams{
		ConversationID: conversationID,
		ReplacedTurnID: nullableString(replacedTurnID),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationEditAnchor{}, errors.Errorf("%w: %s", ErrConversationTurnNotFound, replacedTurnID)
	}
	if err != nil {
		return domain.ConversationEditAnchor{}, errors.Errorf("select conversation edit anchor %s: %w", replacedTurnID, err)
	}
	return domain.ConversationEditAnchor{
		ConversationID:              row.ConversationID,
		SourceBranchID:              row.SourceBranchID,
		ReplacedTurnID:              row.ReplacedTurnID.String,
		PreviousProviderTurnID:      row.PreviousProviderTurnID,
		ForkAfterSequence:           row.ForkAfterSequence,
		ReplayFloorSequence:         row.ReplayFloorSequence,
		HasPriorContext:             row.HasPriorContext,
		OriginalDeliveryContentJSON: row.OriginalDeliveryContentJson,
		RetryActiveBranch:           row.RetryActiveBranch.Valid && row.RetryActiveBranch.Bool,
	}, nil
}

// UpdateConversationBranchReplacement attaches the first turn created on a
// child branch to the source prompt it replaces.
func (s *Store) UpdateConversationBranchReplacement(
	ctx context.Context,
	branchID, replacementTurnID string,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.UpdateConversationBranchReplacement(ctx,
		gen.UpdateConversationBranchReplacementParams{
			ReplacementTurnID: nullableString(replacementTurnID),
			BranchID:          branchID,
		})
	if err != nil {
		return errors.Errorf("update conversation branch %s replacement: %w", branchID, err)
	}
	if rows != 1 {
		return errors.Errorf("%w: %s", domain.ErrNoConversationBranch, branchID)
	}
	return nil
}

// RepairIncompleteConversationEdit closes the only crash window in edit branch
// creation. If the active edit child already owns a durable human prompt, that
// earliest prompt becomes its replacement. If no prompt was recorded, the child
// was never dispatched and the conversation plus session provider ownership move
// back to the source branch in the same transaction.
//
// A non-empty returned branch means a repair was applied. restoredProviderOwner
// is true only when the abandoned child belongs to the same AO session, so
// startup may replace that session's stale child provider handle. A project
// conversation can be rebound to a new orchestrator session; that new owner must
// start its own provider boundary rather than inherit the prior agent's handle.
func (s *Store) RepairIncompleteConversationEdit(
	ctx context.Context,
	sessionID domain.SessionID,
	conversationID string,
	now time.Time,
) (repaired domain.ConversationBranch, restoredProviderOwner bool, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	err = s.inTx(ctx, "repair incomplete conversation edit", func(q *gen.Queries) error {
		conversation, selectErr := q.SelectConversationByID(ctx, conversationID)
		if selectErr != nil {
			return errors.Errorf("select conversation %s: %w", conversationID, selectErr)
		}
		if conversation.CurrentSessionID == nil || *conversation.CurrentSessionID != sessionID {
			return errors.Errorf("conversation %s is not controlled by session %s", conversationID, sessionID)
		}
		activeRow, selectErr := q.SelectConversationBranch(ctx, gen.SelectConversationBranchParams{
			ConversationID: conversationID,
			BranchID:       conversation.ActiveBranchID,
		})
		if selectErr != nil {
			return errors.Errorf("select active conversation branch %s: %w",
				conversation.ActiveBranchID, selectErr)
		}
		active := conversationBranchToDomain(activeRow)
		if active.ParentBranchID == "" || active.ReplacedTurnID == "" || active.ReplacementTurnID != "" {
			return nil
		}

		replacementTurnID, selectErr := q.SelectFirstHumanTurnOnBranch(
			ctx, gen.SelectFirstHumanTurnOnBranchParams{
				ConversationID: conversationID,
				BranchID:       active.ID,
			})
		if selectErr == nil {
			rows, updateErr := q.UpdateConversationBranchReplacement(
				ctx, gen.UpdateConversationBranchReplacementParams{
					ReplacementTurnID: nullableString(replacementTurnID),
					BranchID:          active.ID,
				})
			if updateErr != nil {
				return errors.Errorf("link recovered edit branch %s: %w", active.ID, updateErr)
			}
			if rows != 1 {
				return errors.Errorf("link recovered edit branch %s: branch disappeared", active.ID)
			}
			active.ReplacementTurnID = replacementTurnID
			repaired = active
			return nil
		}
		if !errors.Is(selectErr, sql.ErrNoRows) {
			return errors.Errorf("select first prompt on edit branch %s: %w", active.ID, selectErr)
		}

		parentRow, selectErr := q.SelectConversationBranch(ctx, gen.SelectConversationBranchParams{
			ConversationID: conversationID,
			BranchID:       active.ParentBranchID,
		})
		if selectErr != nil {
			return errors.Errorf("select source conversation branch %s: %w",
				active.ParentBranchID, selectErr)
		}
		parent := conversationBranchToDomain(parentRow)
		conversationRows, updateErr := q.ActivateConversationBranch(
			ctx, gen.ActivateConversationBranchParams{
				ActiveBranchID: parent.ID,
				UpdatedAt:      now,
				ID:             conversationID,
			})
		if updateErr != nil {
			return errors.Errorf("restore source conversation head: %w", updateErr)
		}
		if conversationRows != 1 {
			return errors.Errorf("restore source conversation head: conversation %s not found", conversationID)
		}
		// The source path holds the copies written after the abandoned fork again.
		if reconcileErr := reconcileSpanningPlans(ctx, q, conversationID, now); reconcileErr != nil {
			return reconcileErr
		}
		parent.Active = true
		repaired = parent
		if active.SessionID != sessionID {
			// CreateConversation may have just rebound a project narrative to a new
			// orchestrator. Repair the lineage, but never copy the prior agent's
			// opaque provider handle into this new session.
			return nil
		}
		sessionRows, updateErr := q.ActivateConversationBranchSession(
			ctx, gen.ActivateConversationBranchSessionParams{
				ProviderConversationID: parent.ProviderConversationID,
				ControllerGeneration:   "",
				UpdatedAt:              now,
				ID:                     sessionID,
			})
		if updateErr != nil {
			return errors.Errorf("restore source session controller: %w", updateErr)
		}
		if sessionRows != 1 {
			return errors.Errorf("restore source session controller: live chat session %s not found", sessionID)
		}
		restoredProviderOwner = true
		return nil
	})
	if err != nil {
		return domain.ConversationBranch{}, false, err
	}
	return repaired, restoredProviderOwner, nil
}

// ActivateConversationBranch moves the durable conversation head and the Chat
// controller's provider handle/generation together. If the session is not a live
// Chat session, the conversation update is rolled back.
func (s *Store) ActivateConversationBranch(
	ctx context.Context,
	sessionID domain.SessionID,
	conversationID, branchID, providerConversationID, generation string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	return s.inTx(ctx, "activate conversation branch", func(q *gen.Queries) error {
		conversation, err := q.SelectConversationByID(ctx, conversationID)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("%w: conversation %s", domain.ErrNoConversationBranch, conversationID)
		}
		if err != nil {
			return errors.Errorf("select conversation %s: %w", conversationID, err)
		}
		if conversation.CurrentSessionID == nil || *conversation.CurrentSessionID != sessionID {
			return errors.Errorf("conversation %s is not controlled by session %s", conversationID, sessionID)
		}
		branch, err := q.SelectConversationBranch(ctx, gen.SelectConversationBranchParams{
			ConversationID: conversationID,
			BranchID:       branchID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("%w: %s", domain.ErrNoConversationBranch, branchID)
		}
		if err != nil {
			return errors.Errorf("select conversation branch %s: %w", branchID, err)
		}
		if branch.ProviderConversationID != providerConversationID {
			return errors.Errorf("activate conversation branch %s: provider conversation %q does not match stored %q",
				branchID, providerConversationID, branch.ProviderConversationID)
		}
		conversationRows, err := q.ActivateConversationBranch(ctx, gen.ActivateConversationBranchParams{
			ActiveBranchID: branchID,
			UpdatedAt:      now,
			ID:             conversationID,
		})
		if err != nil {
			return errors.Errorf("move conversation head: %w", err)
		}
		if conversationRows != 1 {
			return errors.Errorf("move conversation head: conversation %s not found", conversationID)
		}
		sessionRows, err := q.ActivateConversationBranchSession(ctx,
			gen.ActivateConversationBranchSessionParams{
				ProviderConversationID: providerConversationID,
				ControllerGeneration:   generation,
				UpdatedAt:              now,
				ID:                     sessionID,
			})
		if err != nil {
			return errors.Errorf("move session controller: %w", err)
		}
		if sessionRows != 1 {
			return errors.Errorf("move session controller: live chat session %s not found", sessionID)
		}
		// The new path holds its own copies of a list that spans turns.
		return reconcileSpanningPlans(ctx, q, conversationID, now)
	})
}

// ProjectConversation is a read-only lookup; unlike CreateConversation it does
// not transfer ownership before a replacement provider has connected.
func (s *Store) ProjectConversation(ctx context.Context, project domain.ProjectID) (domain.ConversationRecord, error) {
	row, err := s.qr.SelectProjectConversation(ctx, optionalProjectID(project))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationRecord{}, ErrConversationNotFound
	}
	if err != nil {
		return domain.ConversationRecord{}, errors.Errorf("select project conversation: %w", err)
	}
	return conversationToDomain(row), nil
}

// SessionForActivityProviderItem finds the session holding an action activity.
func (s *Store) SessionForActivityProviderItem(ctx context.Context, providerItemID string) (domain.SessionID, bool, error) {
	sessionID, err := s.qr.SelectSessionForActivityProviderItem(ctx, providerItemID)
	if errors.Is(err, sql.ErrNoRows) || sessionID == nil {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return *sessionID, true, nil
}

// ConversationForSession looks up a session's conversation.
func (s *Store) ConversationForSession(
	ctx context.Context,
	session domain.SessionID,
) (domain.ConversationRecord, error) {
	row, err := s.qr.SelectConversationBySession(ctx, &session)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationRecord{}, ErrConversationNotFound
	}
	if err != nil {
		return domain.ConversationRecord{}, errors.Errorf("select conversation for %s: %w", session, err)
	}
	return conversationToDomain(row), nil
}

// ListInterruptedSessions reports which of the given sessions had their latest
// Chat turn interrupted by the person. Sessions without a Chat conversation are
// absent from the result.
func (s *Store) ListInterruptedSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]bool, error) {
	out := make(map[domain.SessionID]bool)
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("marshal session ids: %w", err)
	}
	rows, err := s.qr.ListInterruptedSessions(ctx, string(encoded))
	if err != nil {
		return nil, errors.Errorf("list interrupted sessions: %w", err)
	}
	for _, id := range rows {
		out[domain.SessionID(id)] = true
	}
	return out, nil
}

// ListFailedLatestTurns returns, for each of the given sessions whose latest
// Chat turn failed, that turn's error ("" when the provider gave none).
// Sessions whose latest turn did not fail are absent from the result.
func (s *Store) ListFailedLatestTurns(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	turns, err := s.FailedLatestTurns(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make(map[domain.SessionID]string, len(turns))
	for id, turn := range turns {
		out[id] = turn.Error
	}
	return out, nil
}

// FailedLatestTurns is ListFailedLatestTurns with when each turn failed and whether it continues by itself.
func (s *Store) FailedLatestTurns(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.FailedTurn, error) {
	out := make(map[domain.SessionID]domain.FailedTurn)
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("marshal session ids: %w", err)
	}
	rows, err := s.qr.ListFailedLatestTurns(ctx, string(encoded))
	if err != nil {
		return nil, errors.Errorf("list failed latest turns: %w", err)
	}
	for _, row := range rows {
		at := row.RequestedAt
		if row.CompletedAt.Valid {
			at = row.CompletedAt.Time
		}
		out[domain.SessionID(row.SessionID)] = domain.FailedTurn{Error: row.ErrorMessage, At: at, Resumes: row.UsageLimitAutoResume != 0}
	}
	return out, nil
}

// ConversationForReview looks up the durable conversation owned by a reviewer
// row rather than by its parent worker session.
func (s *Store) ConversationForReview(ctx context.Context, reviewID string) (domain.ConversationRecord, error) {
	row, err := s.qr.SelectConversationByReview(ctx, nullableString(reviewID))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationRecord{}, ErrConversationNotFound
	}
	if err != nil {
		return domain.ConversationRecord{}, errors.Errorf("select conversation for review %s: %w", reviewID, err)
	}
	return conversationToDomain(row), nil
}

// HasConversationTurns includes hidden and settled turns: an empty visible
// timeline is not proof that the provider conversation never started.
func (s *Store) HasConversationTurns(ctx context.Context, conversationID string) (bool, error) {
	hasTurns, err := s.qr.HasConversationTurns(ctx, conversationID)
	if err != nil {
		return false, errors.Errorf("check conversation turns %s: %w", conversationID, err)
	}
	return hasTurns, nil
}

// LatestConversationTurn reads the latest non-rolled-back turn on the active
// branch lineage without loading messages or activities.
func (s *Store) LatestConversationTurn(ctx context.Context, conversationID string) (domain.ConversationTurn, error) {
	row, err := s.qr.SelectLatestConversationTurn(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationTurn{}, domain.ErrNoConversationTurn
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("select latest conversation turn: %w", err)
	}
	return turnToDomain(row), nil
}

// ConversationQueueHeldByFailedTurn reports whether the latest turn on the
// active branch lineage that is not rolled back, queued or cancelled failed. A
// failed turn holds the queue whoever authored its prompt: only a completed turn
// releases queued work, so queued messages behind it are not work in flight.
func (s *Store) ConversationQueueHeldByFailedTurn(ctx context.Context, conversationID string) (bool, error) {
	row, err := s.conversationReader(ctx).SelectLatestSettledConversationTurn(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("select latest settled turn of %s: %w", conversationID, err)
	}
	return row.State == domain.TurnStateFailed, nil
}

// HasDispatchedConversationTurn reports whether the active branch lineage keeps
// a turn the provider accepted: one not rolled back that it gave an id. A turn
// still queued, cancelled, or failed before it reached the provider is no
// history of the provider's.
func (s *Store) HasDispatchedConversationTurn(ctx context.Context, conversationID string) (bool, error) {
	dispatched, err := s.conversationReader(ctx).HasDispatchedConversationTurn(ctx, conversationID)
	if err != nil {
		return false, errors.Errorf("check dispatched turns of %s: %w", conversationID, err)
	}
	return dispatched, nil
}

// TurnByProviderID is the conversation's turn the provider knows as
// providerTurnID.
func (s *Store) TurnByProviderID(ctx context.Context, conversationID, providerTurnID string) (domain.ConversationTurn, error) {
	row, err := s.qr.SelectConversationTurnByProviderID(ctx, gen.SelectConversationTurnByProviderIDParams{
		ConversationID: conversationID, ProviderTurnID: providerTurnID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationTurn{}, domain.ErrNoConversationTurn
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("select turn by provider id %s: %w", providerTurnID, err)
	}
	return turnToDomain(row), nil
}

// maxRetryLineageHops bounds the walk from a retry back to the turn it retried.
const maxRetryLineageHops = 32

// TurnStart is who started the turn the provider knows as providerTurnID and the
// last thing the agent said in it. ok is false for a turn no user message led,
// such as one the provider started itself; its TurnID and Reply are still set.
func (s *Store) TurnStart(ctx context.Context, conversationID, providerTurnID string) (domain.TurnStart, bool, error) {
	turn, err := s.TurnByProviderID(ctx, conversationID, providerTurnID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return domain.TurnStart{}, false, nil
	}
	if err != nil {
		return domain.TurnStart{}, false, errors.Errorf("turn start %s: %w", providerTurnID, err)
	}
	reply, err := s.qr.SelectTurnLastAssistantText(ctx, gen.SelectTurnLastAssistantTextParams{ConversationID: conversationID, TurnID: nullableString(turn.ID)})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return domain.TurnStart{}, false, errors.Errorf("select turn reply %s: %w", turn.ID, err)
	}
	unled := domain.TurnStart{TurnID: turn.ID, Reply: reply}
	// A retry (the user's, or an automatic resume after a usage limit) resends
	// the prompt without its sender, so who sent it, and whether it was the
	// session's opening task, come from the turn the retries began with.
	origin := turn
	for hops := 0; origin.RetryOfTurnID != "" && hops < maxRetryLineageHops; hops++ {
		origin, err = s.TurnByID(ctx, origin.RetryOfTurnID)
		if errors.Is(err, domain.ErrNoConversationTurn) {
			return unled, false, nil
		}
		if err != nil {
			return domain.TurnStart{}, false, errors.Errorf("turn start %s: read retried turn: %w", providerTurnID, err)
		}
	}
	if origin.RetryOfTurnID != "" {
		// Retried past the bound: who sent the prompt is unknown, so it is not the user's.
		return unled, false, nil
	}
	lead, err := s.qr.SelectTurnLeadUserMessage(ctx, gen.SelectTurnLeadUserMessageParams{ConversationID: conversationID, TurnID: nullableString(origin.ID)})
	if errors.Is(err, sql.ErrNoRows) {
		return unled, false, nil
	}
	if err != nil {
		return domain.TurnStart{}, false, errors.Errorf("select turn lead message %s: %w", origin.ID, err)
	}
	return domain.TurnStart{
		TurnID:           turn.ID,
		Origin:           lead.Origin,
		SenderSessionID:  lead.SenderSessionID,
		AuthoredByUser:   lead.AuthoredByUser != 0,
		FirstUserMessage: lead.FirstUserMessage != 0,
		Reply:            reply,
	}, true, nil
}

// LatestVisibleUserTurnSettled checks the current branch's latest user prompt
// without loading the full conversation history.
func (s *Store) LatestVisibleUserTurnSettled(ctx context.Context, conversationID string, sessionID domain.SessionID) (bool, error) {
	settled, err := s.qr.LatestVisibleUserTurnSettled(ctx, gen.LatestVisibleUserTurnSettledParams{
		ConversationID: conversationID,
		SessionID:      sessionID,
	})
	if err != nil {
		return false, errors.Errorf("check latest user turn for %s: %w", conversationID, err)
	}
	return settled, nil
}

// AppendUserMessage records an inbound message and the turn it opens.
//
// Idempotent on clientMessageID: a retried send returns the message and turn that
// already exist instead of opening a second provider turn. The caller must not
// dispatch to the provider when `created` is false.
func (s *Store) AppendUserMessage(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	generation string,
	msg domain.ConversationMessage,
	turnID string,
	now time.Time,
) (created bool, err error) {
	return s.appendUserMessage(ctx, conversationID, session, "", generation, msg, turnID, "", nil, now)
}

// AppendReviewUserMessage preserves the worker session needed for lifecycle
// projection while recording the typed reviewer that owns the turn.
func (s *Store) AppendReviewUserMessage(ctx context.Context, conversationID string, session domain.SessionID, reviewID, generation string, msg domain.ConversationMessage, turnID string, now time.Time) (bool, error) {
	return s.appendUserMessage(ctx, conversationID, session, reviewID, generation, msg, turnID, "", nil, now)
}

// AppendRetryUserMessage records a retry and its source as one transaction.
// Idempotency is owned by the explicit retry relation, not by caller-controlled
// client message ids.
func (s *Store) AppendRetryUserMessage(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	generation string,
	msg domain.ConversationMessage,
	turnID string,
	retryOfTurnID string,
	now time.Time,
) (created bool, err error) {
	return s.appendUserMessage(ctx, conversationID, session, "", generation, msg, turnID, retryOfTurnID, nil, now)
}

// AppendAutoResumeRetryUserMessage consumes due consent in the retry transaction.
// Cancellation and account binding changes use the same writer boundary.
func (s *Store) AppendAutoResumeRetryUserMessage(ctx context.Context, conversationID string, session domain.SessionID, generation string, msg domain.ConversationMessage, turnID, retryOfTurnID string, armVersion int64, now time.Time) (bool, error) {
	return s.appendUserMessage(ctx, conversationID, session, "", generation, msg, turnID, retryOfTurnID, &armVersion, now)
}

// AppendReviewRetryUserMessage atomically persists a retry for a reviewer chat.
func (s *Store) AppendReviewRetryUserMessage(ctx context.Context, conversationID string, session domain.SessionID, reviewID, generation string, msg domain.ConversationMessage, turnID, retryOfTurnID string, now time.Time) (bool, error) {
	return s.appendUserMessage(ctx, conversationID, session, reviewID, generation, msg, turnID, retryOfTurnID, nil, now)
}

func (s *Store) appendUserMessage(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	reviewID string,
	generation string,
	msg domain.ConversationMessage,
	turnID string,
	retryOfTurnID string,
	armVersion *int64,
	now time.Time,
) (created bool, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if msg.ExpectedOwnerID != "" {
		rec, err := s.qw.GetSession(ctx, session)
		if err != nil {
			return false, err
		}
		if rec.OwnerID != msg.ExpectedOwnerID || rec.IsTerminated || domain.NormalizeSessionMode(rec.SessionMode) != domain.SessionModeChat {
			return false, errors.New("bot automation can no longer continue this session")
		}
		if _, err := s.qw.GetActiveSessionInterfaceTransition(ctx, session); err == nil {
			return false, errors.New("cannot continue bot automation during an interface switch")
		} else if !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	if generation == "" && reviewID == "" {
		// A Send may have read "provisioning" just before Kill or Ready.
		// Session writes share writeMu, so this check and the append are atomic.
		record, readErr := s.qw.GetSession(ctx, session)
		if readErr != nil {
			return false, errors.Errorf("check queued session %s: %w", session, readErr)
		}
		if record.IsTerminated {
			return false, domain.ErrSessionNotProvisioning
		}
		if !record.ProvisionState.IsProvisioning() && !record.HibernatedAt.Valid {
			move, moveErr := s.qw.GetActiveSessionInterfaceTransition(ctx, session)
			if moveErr != nil && !errors.Is(moveErr, sql.ErrNoRows) {
				return false, errors.Errorf("check account move of %s: %w", session, moveErr)
			}
			if moveErr != nil || !transitionRowToDomain(move).AccountMoveAwaitsTarget() {
				return false, domain.ErrSessionNotProvisioning
			}
		}
		// The caller read the conversation before taking writeMu. An orchestrator's
		// first controller may have moved the queue out of it since then; a turn
		// appended here would never drain or show.
		conversation, readErr := s.qw.SelectConversationByID(ctx, conversationID)
		if readErr != nil {
			return false, errors.Errorf("check queued conversation %s: %w", conversationID, readErr)
		}
		if conversation.CurrentSessionID == nil || *conversation.CurrentSessionID != session {
			return false, domain.ErrConversationRebound
		}
	}

	if retryOfTurnID != "" {
		_, lookupErr := s.qr.SelectConversationRetryTurnIDBySource(ctx,
			gen.SelectConversationRetryTurnIDBySourceParams{
				ConversationID: conversationID,
				RetryOfTurnID:  sql.NullString{String: retryOfTurnID, Valid: true},
			})
		if lookupErr == nil {
			return false, nil
		}
		if !errors.Is(lookupErr, sql.ErrNoRows) {
			return false, errors.Errorf("lookup retry of turn %s: %w", retryOfTurnID, lookupErr)
		}
	} else if msg.ClientMessageID != "" {
		existing, lookupErr := s.qr.SelectConversationMessageByClientID(ctx,
			gen.SelectConversationMessageByClientIDParams{
				ConversationID:  conversationID,
				ClientMessageID: msg.ClientMessageID,
			})
		if lookupErr == nil {
			// Older rows have no intake fingerprint. Compare their current
			// persisted payload exactly; never guess through AO-added context.
			if existing.ClientPayloadHash.Valid {
				if msg.ClientPayloadHash == "" || existing.ClientPayloadHash.String != msg.ClientPayloadHash {
					return false, domain.ErrClientMessageConflict
				}
			} else if existing.Text != msg.Text || existing.Origin != msg.Origin ||
				existing.DeliveryContentJson != msg.DeliveryContentJSON {
				return false, domain.ErrClientMessageConflict
			}
			return false, nil
		}
		if !errors.Is(lookupErr, sql.ErrNoRows) {
			return false, errors.Errorf("lookup client message %s: %w", msg.ClientMessageID, lookupErr)
		}
	}

	err = s.inTxDB(ctx, "append user message", func(q *gen.Queries, db gen.DBTX) error {
		if err := normalizeSessionGuardTimes(ctx, db, session); err != nil {
			return err
		}
		if armVersion != nil {
			source, err := q.SelectConversationTurnByID(ctx, retryOfTurnID)
			if err != nil {
				return errors.Errorf("read auto-resume source: %w", err)
			}
			changed, err := sessionAgentAccountChangedSince(ctx, q, source.HandledBySessionID, source.RequestedAt)
			if err != nil {
				return errors.Errorf("read auto-resume account binding: %w", err)
			}
			if changed {
				return ports.ErrAgentAccountChanged
			}
			consumed, err := q.ConsumeConversationTurnAutoResume(ctx, gen.ConsumeConversationTurnAutoResumeParams{
				ID: retryOfTurnID, ConversationID: conversationID, SessionID: session, Now: timeToNullTime(now), ArmVersion: *armVersion,
			})
			if err != nil {
				return errors.Errorf("consume due auto-resume consent: %w", err)
			}
			if consumed == 0 {
				if source.UsageLimitAutoResume != 0 && (source.UsageLimitArmVersion != *armVersion || source.UsageLimitRequiresVerification != 0 || (source.UsageLimitResetsAt.Valid && source.UsageLimitResetsAt.Time.After(now))) {
					return domain.ErrConversationAutoResumeNotDue
				}
				return domain.ErrNoConversationTurn
			}
		}
		sequence, err := q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{
			UpdatedAt: now,
			ID:        conversationID,
		})
		if err != nil {
			return errors.Errorf("allocate sequence: %w", err)
		}

		if reviewID == "" {
			if err := q.InsertConversationTurn(ctx, gen.InsertConversationTurnParams{ID: turnID, ConversationID: conversationID, HandledBySessionID: session, ControllerGeneration: generation, RetryOfTurnID: nullableString(retryOfTurnID), State: domain.TurnStateQueued, RequestedAt: now}); err != nil {
				return errors.Errorf("insert turn: %w", err)
			}
		} else if err := q.InsertReviewConversationTurn(ctx, gen.InsertReviewConversationTurnParams{ID: turnID, ConversationID: conversationID, HandledBySessionID: session, HandledByReviewID: nullableString(reviewID), ControllerGeneration: generation, RetryOfTurnID: nullableString(retryOfTurnID), State: domain.TurnStateQueued, RequestedAt: now}); err != nil {
			return errors.Errorf("insert reviewer turn: %w", err)
		}
		if msg.ProviderSwitchJSON != "" {
			if err := q.SetQueuedConversationTurnProviderSwitch(ctx, gen.SetQueuedConversationTurnProviderSwitchParams{
				ProviderSwitchJson: msg.ProviderSwitchJSON, ID: turnID, ConversationID: conversationID,
			}); err != nil {
				return errors.Errorf("record turn provider switch: %w", err)
			}
		}
		if retryOfTurnID != "" && armVersion == nil {
			if _, err := q.SetConversationTurnAutoResume(ctx, gen.SetConversationTurnAutoResumeParams{
				ID: retryOfTurnID, ConversationID: conversationID,
			}); err != nil {
				return errors.Errorf("consume source auto-resume: %w", err)
			}
		}

		if err := q.InsertConversationMessage(ctx, gen.InsertConversationMessageParams{
			ID:                  msg.ID,
			ConversationID:      conversationID,
			TurnID:              sql.NullString{String: turnID, Valid: true},
			Sequence:            sequence,
			Role:                domain.MessageRoleUser,
			Origin:              msg.Origin,
			Text:                msg.Text,
			ProviderItemID:      "",
			ClientMessageID:     msg.ClientMessageID,
			ClientPayloadHash:   sql.NullString{String: msg.ClientPayloadHash, Valid: msg.ClientPayloadHash != ""},
			DeliveryContentJson: msg.DeliveryContentJSON,
			Continuation:        boolInt(msg.Continuation),
			AuthoredByUser:      boolInt(msg.AuthoredByUser),
			SenderSessionID:     msg.SenderSessionID,
			SenderProjectID:     msg.SenderProjectID,
			SenderDisplayName:   msg.SenderDisplayName,
			SenderHostID:        msg.SenderHost.HostID,
			SenderHostSessionID: msg.SenderHost.SessionID,
			SenderHostProjectID: msg.SenderHost.ProjectID,
			CreatedAt:           now,
			UpdatedAt:           now,
		}); err != nil {
			return err
		}
		if retryOfTurnID == "" && domain.UserSentMessage(msg.Origin, msg.SenderSessionID, msg.AuthoredByUser) {
			if err := q.ReleaseConversationQueue(ctx, conversationID); err != nil {
				return errors.Errorf("release held queue: %w", err)
			}
		}
		if retryOfTurnID == "" && reviewID == "" && !msg.SpawnOpeningPrompt && msg.Origin == domain.MessageOriginHuman &&
			msg.SenderSessionID == "" && s.usageAllowed() {
			if err := q.IncrementUsageMessageSummary(ctx, usageMessageIncrement(ctx, session, usageMessageChat, now)); err != nil {
				return errors.Errorf("record usage message count: %w", err)
			}
		}
		interactionAt := msg.InteractionAt
		if interactionAt.IsZero() {
			interactionAt = now
		}
		if msg.SenderSessionID != "" {
			if err := s.recordSessionInteraction(ctx, q, db, session, msg.SenderSessionID, interactionAt); err != nil {
				return err
			}
		}
		if msg.Origin == domain.MessageOriginHuman || msg.AuthoredByUser {
			if _, err := q.RecordSessionHumanMessage(ctx, gen.RecordSessionHumanMessageParams{
				ID:                 session,
				LatestUserPrompt:   msg.Text,
				LatestUserPromptAt: timeToNullTime(interactionAt),
			}); err != nil {
				return errors.Errorf("record latest human message: %w", err)
			}
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	return true, nil
}

// ConversationMessageByClientID finds the durable normal-message outcome for an
// idempotent client delivery handle.
func (s *Store) ConversationMessageByClientID(
	ctx context.Context,
	conversationID, clientMessageID string,
) (domain.ConversationMessage, bool, error) {
	row, err := s.qr.SelectConversationMessageByClientID(ctx,
		gen.SelectConversationMessageByClientIDParams{
			ConversationID: conversationID, ClientMessageID: clientMessageID,
		})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationMessage{}, false, nil
	}
	if err != nil {
		return domain.ConversationMessage{}, false, err
	}
	return messageToDomain(row), true, nil
}

// ConversationMessages returns the durable transcript in sequence order.
func (s *Store) ConversationMessages(ctx context.Context, conversationID string) ([]domain.ConversationMessage, error) {
	rows, err := s.qr.SelectConversationMessages(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	messages := make([]domain.ConversationMessage, 0, len(rows))
	for _, row := range rows {
		messages = append(messages, messageToDomain(row))
	}
	return messages, nil
}

// ConversationActivities is the conversation's activities the agent still
// holds: the active branch's, without rolled-back turns, like ConversationMessages.
func (s *Store) ConversationActivities(ctx context.Context, conversationID string) ([]domain.ConversationActivity, error) {
	rows, err := s.qr.SelectConversationActivities(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	activities := make([]domain.ConversationActivity, 0, len(rows))
	for _, row := range rows {
		activities = append(activities, activityToDomain(row))
	}
	return activities, nil
}

// AdoptProviderTurn records a turn the provider started that AO never dispatched.
//
// A compaction runs as its own provider turn, and so does work the provider
// resumes inside its own history. Without a row, every item those turns emit
// correlates to no turn: the activities lose their turn id and the timeline stops
// grouping them, which reads to a user as the conversation falling apart. Idempotent
// because the provider re-announces a turn on resume.
func (s *Store) AdoptProviderTurn(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	generation, turnID, providerTurnID string,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.AdoptProviderConversationTurn(ctx, gen.AdoptProviderConversationTurnParams{
		ID:                   turnID,
		ConversationID:       conversationID,
		HandledBySessionID:   session,
		ProviderTurnID:       providerTurnID,
		ControllerGeneration: generation,
		RequestedAt:          now,
		StartedAt:            sql.NullTime{Time: now, Valid: true},
	}); err != nil {
		return errors.Errorf("adopt provider turn %s: %w", providerTurnID, err)
	}
	return nil
}

// AdoptReviewProviderTurn projects provider-initiated reviewer work with its
// typed owner. The worker session remains present for the existing lifecycle
// and CDC projection, but never substitutes for reviewer ownership.
func (s *Store) AdoptReviewProviderTurn(ctx context.Context, conversationID string, session domain.SessionID, reviewID, generation, turnID, providerTurnID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.AdoptReviewProviderConversationTurn(ctx, gen.AdoptReviewProviderConversationTurnParams{
		ID: turnID, ConversationID: conversationID, HandledBySessionID: session, HandledByReviewID: nullableString(reviewID),
		ProviderTurnID: providerTurnID, ControllerGeneration: generation, RequestedAt: now, StartedAt: sql.NullTime{Time: now, Valid: true},
	}); err != nil {
		return errors.Errorf("adopt reviewer provider turn %s: %w", providerTurnID, err)
	}
	return nil
}

// AppendImportedUserMessage records a user prompt recovered from the provider's
// native thread. The enclosing turn must already have been adopted from the
// history's turn.started event.
//
// Idempotency is by provider turn rather than only by clientMessageID. A prompt AO
// originally sent in Chat mode already belongs to that turn but may carry a
// different client id from the history adapter; checking the turn is what keeps a
// Chat -> TUI -> Chat round trip from duplicating it.
func (s *Store) AppendImportedUserMessage(
	ctx context.Context,
	conversationID, providerTurnID string,
	msg domain.ConversationMessage,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	_, err := q.SelectConversationUserMessageByTurn(ctx,
		gen.SelectConversationUserMessageByTurnParams{
			ConversationID: conversationID,
			ProviderTurnID: providerTurnID,
		})
	if err == nil {
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("lookup imported user message for turn %s: %w", providerTurnID, err)
	}

	turn, err := q.SelectConversationTurnByProviderID(ctx,
		gen.SelectConversationTurnByProviderIDParams{
			ConversationID: conversationID,
			ProviderTurnID: providerTurnID,
		})
	if errors.Is(err, sql.ErrNoRows) {
		// Nothing was written yet, so a caller may skip this message inside a
		// shared projection transaction.
		return errors.Errorf("lookup imported provider turn %s: %w", providerTurnID, domain.ErrNoConversationTurn)
	}
	if err != nil {
		return errors.Errorf("lookup imported provider turn %s: %w", providerTurnID, err)
	}
	sequence, err := q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{
		UpdatedAt: now,
		ID:        conversationID,
	})
	if err != nil {
		return errors.Errorf("allocate imported user message sequence: %w", err)
	}
	if err := q.InsertConversationMessage(ctx, gen.InsertConversationMessageParams{
		ID:                  msg.ID,
		ConversationID:      conversationID,
		TurnID:              sql.NullString{String: turn.ID, Valid: true},
		Sequence:            sequence,
		Role:                domain.MessageRoleUser,
		Origin:              importedUserOrigin(msg.Origin),
		Text:                msg.Text,
		ProviderItemID:      msg.ProviderItemID,
		ClientMessageID:     msg.ClientMessageID,
		DeliveryContentJson: msg.DeliveryContentJSON,
		CreatedAt:           now,
		UpdatedAt:           now,
	}); err != nil {
		return errors.Errorf("insert imported user message for turn %s: %w", providerTurnID, err)
	}
	return nil
}

// importedUserOrigin is who an imported prompt is from: AO's automation when
// the caller recognised it as such, else the person.
func importedUserOrigin(origin domain.MessageOrigin) domain.MessageOrigin {
	if origin == domain.MessageOriginAutomation {
		return origin
	}
	return domain.MessageOriginHuman
}

// MarkTurnDispatching removes a turn from automatic queue replay before any
// provider call. If the later provider-ID binding fails, delivery is uncertain
// but the prompt cannot be sent a second time by a reconnected controller.
func (s *Store) MarkTurnDispatching(ctx context.Context, turnID string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.MarkConversationTurnStarted(ctx, gen.MarkConversationTurnStartedParams{
		ID: turnID,
	})
	if err != nil {
		return errors.Errorf("mark turn %s dispatching: %w", turnID, err)
	}
	if rows == 0 {
		return errors.Errorf("mark turn %s dispatching: %w", turnID, ErrTurnSettled)
	}
	return nil
}

// SetTurnDispatchedSettings records the model and effort a turn was dispatched with.
func (s *Store) SetTurnDispatchedSettings(ctx context.Context, conversationID, turnID, model, reasoningEffort string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.SetConversationTurnDispatchedSettings(ctx, gen.SetConversationTurnDispatchedSettingsParams{
		Model:           model,
		ReasoningEffort: reasoningEffort,
		ID:              turnID,
		ConversationID:  conversationID,
	}); err != nil {
		return errors.Errorf("record turn %s dispatched settings: %w", turnID, err)
	}
	return nil
}

// RecordProviderInput saves the exact combined text for native replay. A normal
// send records it before provider I/O; an accepted steer records it afterward.
func (s *Store) RecordProviderInput(ctx context.Context, turnID, text string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.SetConversationProviderInputText(ctx, gen.SetConversationProviderInputTextParams{
		ProviderInputText: text, ID: turnID,
	})
	return expectBatchRow("record provider input", turnID, rows, err)
}

func expectBatchRow(action, id string, rows int64, err error) error {
	if err != nil {
		return errors.Errorf("%s %s: %w", action, id, err)
	}
	if rows != 1 {
		return errors.Errorf("%s %s: expected one row, got %d", action, id, rows)
	}
	return nil
}

// BindTurnToProvider records the provider's turn id once a send is accepted and
// marks the turn running.
func (s *Store) BindTurnToProvider(ctx context.Context, turnID, providerTurnID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	return bindTurnToProvider(ctx, q, turnID, providerTurnID, now)
}

// BindDeferredTurnToProvider also records that the turn's prompt has yet to go out.
// One transaction keeps that mark off a turn that could not be bound and stays queued.
func (s *Store) BindDeferredTurnToProvider(ctx context.Context, turnID, providerTurnID string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "bind deferred turn", func(q *gen.Queries) error {
		if err := q.SetConversationTurnStartUnconfirmed(ctx, turnID); err != nil {
			return errors.Errorf("record pending start of turn %s: %w", turnID, err)
		}
		return bindTurnToProvider(ctx, q, turnID, providerTurnID, now)
	})
}

func bindTurnToProvider(ctx context.Context, q *gen.Queries, turnID, providerTurnID string, now time.Time) error {
	rows, err := q.BindConversationTurnProviderID(ctx, gen.BindConversationTurnProviderIDParams{
		ProviderTurnID: providerTurnID,
		StartedAt:      sql.NullTime{Time: now, Valid: true},
		ID:             turnID,
	})
	if err != nil {
		return errors.Errorf("bind turn %s to provider turn %s: %w", turnID, providerTurnID, err)
	}
	if rows == 0 {
		return errors.Errorf("bind turn %s to provider turn %s: %w", turnID, providerTurnID, ErrTurnSettled)
	}
	if _, err := q.MarkConversationTurnStarted(ctx, gen.MarkConversationTurnStartedParams{
		StartedAt: sql.NullTime{Time: now, Valid: true},
		ID:        turnID,
	}); err != nil {
		return errors.Errorf("mark turn %s started: %w", turnID, err)
	}
	return nil
}

// ConfirmTurnStart records that a running turn's prompt went out.
func (s *Store) ConfirmTurnStart(ctx context.Context, conversationID, providerTurnID string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.ConfirmConversationTurnStart(ctx, gen.ConfirmConversationTurnStartParams{ConversationID: conversationID, ProviderTurnID: providerTurnID}); err != nil {
		return errors.Errorf("confirm start of provider turn %s: %w", providerTurnID, err)
	}
	return nil
}

// ErrTurnSettled means the turn already reached a terminal state, so a late provider acceptance must not reopen it.
var ErrTurnSettled = errors.New("turn is already settled")

// SettleTurn records a turn's terminal state. An interrupted turn is not an
// error and carries no message.
func (s *Store) SettleTurn(
	ctx context.Context,
	conversationID, providerTurnID string,
	state domain.TurnState,
	errMessage string,
	now time.Time,
) error {
	return s.SettleTurnWithFailureCode(ctx, conversationID, providerTurnID, state, errMessage, "", time.Time{}, now)
}

// SettleTurnWithFailureCode retains a provider-classified cause beside the raw
// error so recovery guidance survives a daemon or desktop restart.
func (s *Store) SettleTurnWithFailureCode(
	ctx context.Context,
	conversationID, providerTurnID string,
	state domain.TurnState,
	errMessage string,
	failureCode domain.ConversationFailureCode,
	usageLimitResetsAt time.Time,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	turn, err := q.SelectConversationTurnByProviderID(ctx,
		gen.SelectConversationTurnByProviderIDParams{
			ConversationID: conversationID,
			ProviderTurnID: providerTurnID,
		})
	if errors.Is(err, sql.ErrNoRows) {
		// A turn AO never recorded, e.g. one started by a previous controller
		// before a restart. Not an error: there is nothing to settle.
		return nil
	}
	if err != nil {
		return errors.Errorf("select turn %s: %w", providerTurnID, err)
	}
	// A history replay re-settles a turn without its error, which is not
	// portable. Keep the live reason: a usage limit is classified from it.
	// A resumed Codex thread also replays a turn AO already failed as interrupted.
	// The stored failure is what happened; nobody interrupted that turn.
	if errMessage == "" && state == domain.TurnStateInterrupted &&
		turn.State == domain.TurnStateFailed && turn.ErrorMessage != "" {
		state = domain.TurnStateFailed
	}
	if errMessage == "" && turn.State == state {
		errMessage = turn.ErrorMessage
	}

	if err := q.SettleConversationTurn(ctx, gen.SettleConversationTurnParams{
		State:              state,
		ErrorMessage:       errMessage,
		FailureCode:        string(failureCode),
		CompletedAt:        sql.NullTime{Time: now, Valid: true},
		UsageLimitResetsAt: timeToNullTime(usageLimitResetsAt),
		ID:                 turn.ID,
	}); err != nil {
		return errors.Errorf("settle turn %s: %w", turn.ID, err)
	}
	if err := holdQueueBehindUsageLimit(ctx, q, turn, nil, state, errMessage, now); err != nil {
		return err
	}
	if err := q.SettleStreamingConversationMessagesForTurn(ctx,
		gen.SettleStreamingConversationMessagesForTurnParams{
			UpdatedAt:      now,
			ConversationID: conversationID,
			TurnID:         sql.NullString{String: turn.ID, Valid: true},
		}); err != nil {
		return errors.Errorf("settle streaming messages for turn %s: %w", turn.ID, err)
	}
	if err := q.SettleRunningConversationActivitiesForTurn(ctx,
		gen.SettleRunningConversationActivitiesForTurnParams{
			Status:         terminalActivityStatus(state),
			UpdatedAt:      now,
			ConversationID: conversationID,
			TurnID:         sql.NullString{String: turn.ID, Valid: true},
		}); err != nil {
		return errors.Errorf("settle running activities for turn %s: %w", turn.ID, err)
	}
	if turn.HandledByReviewID.Valid {
		detail := domain.CapSingleLine(domain.SanitizeControlChars(errMessage), ReviewBodyDetailLimit)
		if detail == "" {
			// The turn settled as completed with no error (e.g. the reviewer
			// ran out of allowed commands but AO did not classify it as
			// failed). Use the reviewer's last assistant message as a human-
			// readable hint so "ao review ls" shows something useful. The
			// newest message can be blank or whitespace-only, so take the
			// first one that is still usable after sanitizing and folding.
			if texts, msgErr := q.SelectAssistantMessageTextsForTurn(ctx, sql.NullString{String: turn.ID, Valid: true}); msgErr == nil {
				for _, text := range texts {
					lastMsg := domain.CapSingleLine(domain.SanitizeControlChars(text), ReviewBodyDetailLimit)
					if lastMsg == "" {
						continue
					}
					// The assistant message is the reviewer talking to its user
					// ("I could not complete the review…"), not an AO failure
					// reason. Mark it as quoted so the CLI and the worker can
					// tell it apart from an error string; a bare error-shaped
					// detail reads as AO's own reason and blames the worker
					// for permission declines it never made.
					const reviewerLastMessagePrefix = `reviewer's last message: "`
					budget := ReviewBodyDetailLimit - len(reviewerLastMessagePrefix) - 1
					if capped := domain.CapSingleLine(lastMsg, budget); capped != "" {
						detail = reviewerLastMessagePrefix + capped + `"`
					}
					break
				}
			}
		}
		if err := q.FailUnsubmittedReviewBatchForChatTurn(ctx, gen.FailUnsubmittedReviewBatchForChatTurnParams{
			Detail:  detail,
			EndedAt: sql.NullTime{Time: now, Valid: true},
			TurnID:  turn.ID,
		}); err != nil {
			return errors.Errorf("settle unsubmitted review batch for turn %s: %w", turn.ID, err)
		}
	}
	if state == domain.TurnStateCompleted {
		if err := finalizeCompletedTurnPlan(ctx, q, turn, now); err != nil {
			return err
		}
	}
	if state == domain.TurnStateFailed && turn.State != domain.TurnStateFailed {
		return s.moveEventAutoResume(ctx, q, turn, errMessage, usageLimitResetsAt, now)
	}
	return nil
}

func (s *Store) moveEventAutoResume(ctx context.Context, q *gen.Queries, turn gen.ConversationTurn, errMessage string, resetsAt, now time.Time) error {
	limit := domain.ParseConversationUsageLimit(errMessage, &now)
	if limit == nil {
		return nil
	}
	armed, err := q.SelectSupersededArmedEventTurn(ctx, turn.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return errors.Errorf("read armed event before %s: %w", turn.ID, err)
	}
	newResetsAt := armed.UsageLimitResetsAt
	if !resetsAt.IsZero() {
		newResetsAt = timeToNullTime(resetsAt)
	} else if limit.ResetsAt != nil {
		newResetsAt = timeToNullTime(*limit.ResetsAt)
	}
	verify := armed.UsageLimitRequiresVerification != 0 || s.probePending(armed.ID, armed.UsageLimitArmVersion)
	if _, err := q.SetConversationTurnAutoResume(ctx, gen.SetConversationTurnAutoResumeParams{
		ID: turn.ID, ConversationID: turn.ConversationID, ResetsAt: newResetsAt, Enabled: 1, RequiresVerification: boolInt(verify),
	}); err != nil {
		return errors.Errorf("arm newer event %s: %w", turn.ID, err)
	}
	if _, err := q.SetConversationTurnAutoResume(ctx, gen.SetConversationTurnAutoResumeParams{
		ID: armed.ID, ConversationID: turn.ConversationID,
	}); err != nil {
		return errors.Errorf("release superseded event %s: %w", armed.ID, err)
	}
	return nil
}

// finalizeCompletedTurnPlan reconciles the two durable plan projections when a
// provider completes a turn without sending a final plan notification. The raw
// provider event remains unchanged; this only records AO's terminal inference.
func finalizeCompletedTurnPlan(
	ctx context.Context,
	q *gen.Queries,
	turn gen.ConversationTurn,
	now time.Time,
) error {
	if turn.PlanJson == "" {
		return nil
	}
	var plan domain.ConversationPlan
	if err := json.Unmarshal([]byte(turn.PlanJson), &plan); err != nil {
		return errors.Errorf("decode plan for completed turn %s: %w", turn.ID, err)
	}
	if plan.SpansTurns {
		// The agent keeps this list across turns, so its open steps are still open
		// work: the turn ending is not the list ending.
		return nil
	}
	changed := false
	for i := range plan.Steps {
		if plan.Steps[i].Status != domain.PlanStepCompleted {
			plan.Steps[i].Status = domain.PlanStepCompleted
			changed = true
		}
	}
	if !changed {
		return nil
	}

	encodedPlan, err := json.Marshal(plan)
	if err != nil {
		return errors.Errorf("encode finalized plan for turn %s: %w", turn.ID, err)
	}
	if _, err := q.UpdateConversationTurnPlan(ctx, gen.UpdateConversationTurnPlanParams{
		PlanJson:       string(encodedPlan),
		ConversationID: turn.ConversationID,
		ProviderTurnID: turn.ProviderTurnID,
	}); err != nil {
		return errors.Errorf("finalize turn plan %s: %w", turn.ID, err)
	}

	detail := map[string]any{"event": "plan", "steps": plan.Steps}
	if plan.Explanation != "" {
		detail["explanation"] = plan.Explanation
	}
	encodedDetail, err := json.Marshal(detail)
	if err != nil {
		return errors.Errorf("encode finalized plan activity for turn %s: %w", turn.ID, err)
	}
	if err := q.FinalizeConversationPlanActivity(ctx, gen.FinalizeConversationPlanActivityParams{
		Summary:        fmt.Sprintf("Plan %d/%d steps done", len(plan.Steps), len(plan.Steps)),
		DetailJson:     string(encodedDetail),
		UpdatedAt:      now,
		ConversationID: turn.ConversationID,
		TurnID:         sql.NullString{String: turn.ID, Valid: true},
	}); err != nil {
		return errors.Errorf("finalize plan activity for turn %s: %w", turn.ID, err)
	}
	return nil
}

// terminalActivityStatus mirrors why the enclosing turn ended. Interrupted work
// is neither successful nor failed: it stopped because the user asked it to.
func terminalActivityStatus(state domain.TurnState) domain.ActivityStatus {
	switch state {
	case domain.TurnStateCompleted:
		return domain.ActivityStatusCompleted
	case domain.TurnStateRecovered:
		return domain.ActivityStatusRecovered
	case domain.TurnStateInterrupted:
		return domain.ActivityStatusCancelled
	default:
		return domain.ActivityStatusFailed
	}
}

// SettleOrphanedTurns fails work left in flight by a dead controller. A restart
// on the same provider branch can name its conversation to keep held intake.
func (s *Store) SettleOrphanedTurns(ctx context.Context, session domain.SessionID, resumedConversationID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	heldConversationID, err := heldQueueForSettlement(ctx, q, session, resumedConversationID, now)
	if err != nil {
		return err
	}
	if err := q.FailOrphanedConversationActivities(ctx,
		gen.FailOrphanedConversationActivitiesParams{
			UpdatedAt:          now,
			HandledBySessionID: session,
		}); err != nil {
		return errors.Errorf("settle orphaned activities for %s: %w", session, err)
	}
	if err := returnSessionHeldSteers(ctx, q, session, now); err != nil {
		return err
	}
	if err := q.SettleOrphanedConversationTurns(ctx,
		gen.SettleOrphanedConversationTurnsParams{
			CompletedAt:        sql.NullTime{Time: now, Valid: true},
			HandledBySessionID: session,
			HeldConversationID: heldConversationID,
		}); err != nil {
		return errors.Errorf("settle orphaned turns for %s: %w", session, err)
	}
	return nil
}

// The failure records the hold. Inferring one from history here would undo a
// release or inherit the previous provider's failure after a switch.
func heldQueueForSettlement(ctx context.Context, q *gen.Queries, session domain.SessionID, conversationID string, now time.Time) (string, error) {
	if conversationID == "" {
		return "", nil
	}
	held, err := conversationQueueHeld(ctx, q, conversationID, now)
	if err == nil && !held {
		held, err = queueWaitsForAccountMove(ctx, q, session, conversationID, true)
	}
	if err != nil || !held {
		return "", err
	}
	return conversationID, nil
}

// queueWaitsForAccountMove reports a queue that the session's latest account move
// keeps behind a request a usage limit stopped, once it has ended only with
// afterMove. Failing that queue would hide the request from every later resume.
func queueWaitsForAccountMove(ctx context.Context, q *gen.Queries, session domain.SessionID, conversationID string, afterMove bool) (bool, error) {
	latestMove, err := q.GetLatestSessionInterfaceTransition(ctx, session)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read latest account move of %s: %w", session, err)
	}
	if move := transitionRowToDomain(latestMove); !move.AccountMove() || (!move.Active() && !afterMove) {
		return false, nil
	}
	row, err := q.SelectLatestAutoResumeConversationTurn(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read latest request of %s: %w", conversationID, err)
	}
	latest := turnToDomain(row)
	return latest.State == domain.TurnStateFailed && latest.UsageLimit != nil && latest.RolledBackAt == nil, nil
}

// SettleStrandedActivities settles rows on finished turns and child runs or idle
// compactions whose controller state cannot be restored, including live reconnects.
func (s *Store) SettleStrandedActivities(ctx context.Context, conversationID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.SettleStrandedConversationActivities(ctx,
		gen.SettleStrandedConversationActivitiesParams{
			UpdatedAt:      now,
			ConversationID: conversationID,
		}); err != nil {
		return errors.Errorf("settle stranded activities in %s: %w", conversationID, err)
	}
	if err := q.FailDetachedSubagentActivities(ctx,
		gen.FailDetachedSubagentActivitiesParams{
			UpdatedAt:      now,
			ConversationID: conversationID,
		}); err != nil {
		return errors.Errorf("settle detached subagent activities in %s: %w", conversationID, err)
	}
	return nil
}

// SettleUnboundRunningTurn closes an ambiguous dispatch after live reconnect.
// Recheck under the writer lock so a bound or queued turn is never settled.
func (s *Store) SettleUnboundRunningTurn(ctx context.Context, conversationID string, session domain.SessionID, turnID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	turn, err := q.SelectConversationTurnByID(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return errors.Errorf("select unbound running turn %s: %w", turnID, err)
	}
	if turn.ConversationID != conversationID || turn.HandledBySessionID != session || turn.State != domain.TurnStateRunning || turn.ProviderTurnID != "" || turn.RolledBackAt.Valid {
		return nil
	}
	if err := q.SettleConversationTurn(ctx, gen.SettleConversationTurnParams{
		State: domain.TurnStateFailed, ErrorMessage: "provider delivery unconfirmed after reconnect",
		CompletedAt: sql.NullTime{Time: now, Valid: true}, ID: turnID,
	}); err != nil {
		return errors.Errorf("settle unbound running turn %s: %w", turnID, err)
	}
	return nil
}

// CleanupOwnedControllerWork settles work only when the closing controller still
// owns its session generation. Branch/interface handoffs start the replacement
// before closing the source, so an unconditional stream-end cleanup would
// otherwise fail the replacement's turns and requests. Project conversations can
// be rebound to another session before the old stream ends; request cleanup is
// therefore scoped through turns handled by this session, not current ownership
// of the conversation.
//
// Startup uses SettleOrphanedTurns and FailPending* directly to repair the
// abandoned generation.
func (s *Store) CleanupOwnedControllerWork(
	ctx context.Context,
	session domain.SessionID,
	conversationID, generation string,
	keepHeldQueue bool,
	now time.Time,
) (owned bool, err error) {
	return s.cleanupOwnedControllerWorkWithMode(ctx, session, conversationID, generation, now, keepHeldQueue, false, false)
}

// CleanupOwnedControllerWorkAfterExit is CleanupOwnedControllerWork for an agent
// stopped while its session stays: a queue an account move left waiting is kept.
func (s *Store) CleanupOwnedControllerWorkAfterExit(
	ctx context.Context,
	session domain.SessionID,
	conversationID, generation string,
	now time.Time,
) (owned bool, err error) {
	return s.cleanupOwnedControllerWorkWithMode(ctx, session, conversationID, generation, now, false, true, false)
}

// CleanupOwnedControllerWorkForQuit settles owned work during an explicit
// desktop quit: running turns are marked interrupted and non-drain-held queued
// turns are cancelled cleanly instead of failing with a controller-ended error.
func (s *Store) CleanupOwnedControllerWorkForQuit(
	ctx context.Context,
	session domain.SessionID,
	conversationID, generation string,
	now time.Time,
) (owned bool, err error) {
	return s.cleanupOwnedControllerWorkWithMode(ctx, session, conversationID, generation, now, false, true, true)
}

func (s *Store) cleanupOwnedControllerWorkWithMode(
	ctx context.Context,
	session domain.SessionID,
	conversationID, generation string,
	now time.Time,
	keepHeldQueue, keepMovedQueue, interruptOnQuit bool,
) (owned bool, err error) {
	if q, ok := ctx.Value(conversationProjectionTxKey{}).(*gen.Queries); ok && q != nil {
		return cleanupOwnedControllerWork(ctx, q, session, conversationID, generation, now, keepHeldQueue, keepMovedQueue, interruptOnQuit)
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	err = s.inTx(ctx, "clean up owned Chat controller work", func(q *gen.Queries) error {
		var cleanupErr error
		owned, cleanupErr = cleanupOwnedControllerWork(
			ctx, q, session, conversationID, generation, now, keepHeldQueue, keepMovedQueue, interruptOnQuit)
		return cleanupErr
	})
	return owned, err
}

func cleanupOwnedControllerWork(
	ctx context.Context,
	q *gen.Queries,
	session domain.SessionID,
	conversationID, generation string,
	now time.Time,
	keepHeldQueue, keepMovedQueue, interruptOnQuit bool,
) (bool, error) {
	owner, err := q.GetSession(ctx, session)
	if err != nil {
		return false, errors.Errorf("read controller generation for %s: %w", session, err)
	}
	if owner.ControllerGeneration != generation {
		return false, nil
	}
	if err := q.FailOrphanedConversationActivities(ctx,
		gen.FailOrphanedConversationActivitiesParams{
			UpdatedAt: now, HandledBySessionID: session,
		}); err != nil {
		return false, errors.Errorf("settle orphaned activities for %s: %w", session, err)
	}
	// A background child's turn-less rows end only through this controller,
	// and only while the conversation is still this session's. A rebound
	// project conversation's rows carry no session, so they may be the
	// replacement's, whose children are still running.
	conversation, err := q.SelectConversationByID(ctx, conversationID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, errors.Errorf("read conversation %s: %w", conversationID, err)
	}
	currentOwner := err == nil && conversation.CurrentSessionID != nil && *conversation.CurrentSessionID == session
	if currentOwner {
		if err := q.FailDetachedSubagentActivities(ctx,
			gen.FailDetachedSubagentActivitiesParams{
				UpdatedAt: now, ConversationID: conversationID,
			}); err != nil {
			return false, errors.Errorf("settle detached subagent activities in %s: %w", conversationID, err)
		}
	}
	var heldConversationID string
	if currentOwner && keepHeldQueue {
		heldConversationID, err = heldQueueForSettlement(ctx, q, session, conversationID, now)
	} else if currentOwner {
		var waits bool
		if waits, err = queueWaitsForAccountMove(ctx, q, session, conversationID, keepMovedQueue); waits {
			heldConversationID = conversationID
		}
	}
	if err != nil {
		return false, err
	}
	if interruptOnQuit && heldConversationID == "" {
		if err := q.InterruptStoppedControllerTurns(ctx,
			gen.InterruptStoppedControllerTurnsParams{
				CompletedAt:        sql.NullTime{Time: now, Valid: true},
				HandledBySessionID: session,
			}); err != nil {
			return false, errors.Errorf("interrupt stopped turns for %s: %w", session, err)
		}
	} else {
		if err := returnSessionHeldSteers(ctx, q, session, now); err != nil {
			return false, err
		}
		if err := q.SettleStoppedControllerTurns(ctx,
			gen.SettleStoppedControllerTurnsParams{
				CompletedAt:        sql.NullTime{Time: now, Valid: true},
				HandledBySessionID: session,
				HeldConversationID: heldConversationID,
			}); err != nil {
			return false, errors.Errorf("settle orphaned turns for %s: %w", session, err)
		}
	}
	if err := q.FailPendingConversationRequestsForSession(ctx,
		gen.FailPendingConversationRequestsForSessionParams{
			UpdatedAt:            now,
			TargetConversationID: conversationID,
			HandledBySessionID:   session,
		}); err != nil {
		return false, errors.Errorf("fail pending requests for %s on %s: %w", session, conversationID, err)
	}
	return true, nil
}

// CleanupOwnedReviewControllerWork uses the review's generation fence. Reviewer
// Chat never claims the worker session's controller generation, so the session
// cleanup above cannot settle its in-flight turn when the reviewer stops.
func (s *Store) CleanupOwnedReviewControllerWork(
	ctx context.Context,
	reviewID, conversationID, generation string,
	now time.Time,
) (owned bool, err error) {
	if q, ok := ctx.Value(conversationProjectionTxKey{}).(*gen.Queries); ok && q != nil {
		return cleanupOwnedReviewControllerWork(ctx, q, reviewID, conversationID, generation, now)
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "clean up owned reviewer Chat work", func(q *gen.Queries) error {
		var cleanupErr error
		owned, cleanupErr = cleanupOwnedReviewControllerWork(ctx, q, reviewID, conversationID, generation, now)
		return cleanupErr
	})
	return owned, err
}

func cleanupOwnedReviewControllerWork(
	ctx context.Context,
	q *gen.Queries,
	reviewID, conversationID, generation string,
	now time.Time,
) (bool, error) {
	owner, err := q.GetReviewByID(ctx, reviewID)
	if err != nil {
		return false, errors.Errorf("read reviewer controller generation for %s: %w", reviewID, err)
	}
	// The generation is the ownership fence. A Chat controller may be stopped
	// after the review row has already switched to Terminal, so checking the
	// current interface mode here would skip cleanup for the very transition
	// this method is meant to settle.
	if owner.ControllerGeneration != generation {
		return false, nil
	}
	review := sql.NullString{String: reviewID, Valid: true}
	if err := q.FailOrphanedReviewActivities(ctx, gen.FailOrphanedReviewActivitiesParams{
		UpdatedAt: now, ConversationID: conversationID, ReviewID: review,
	}); err != nil {
		return false, errors.Errorf("settle reviewer activities for %s: %w", reviewID, err)
	}
	if err := q.SettleOrphanedReviewTurns(ctx, gen.SettleOrphanedReviewTurnsParams{
		CompletedAt: sql.NullTime{Time: now, Valid: true}, ConversationID: conversationID, ReviewID: review,
	}); err != nil {
		return false, errors.Errorf("settle reviewer turns for %s: %w", reviewID, err)
	}
	if err := q.FailPendingReviewRequests(ctx, gen.FailPendingReviewRequestsParams{
		UpdatedAt: now, ConversationID: conversationID, ReviewID: review,
	}); err != nil {
		return false, errors.Errorf("settle reviewer requests for %s: %w", reviewID, err)
	}
	return true, nil
}

// ListVisibleRunningTurnProviderIDs returns the same active-branch running turns,
// in the same order, that a conversation snapshot exposes to clients. Interrupt
// uses the full set because a root and nested provider turn may overlap; settling
// only one would leave the UI's Working state behind.
func (s *Store) ListVisibleRunningTurnProviderIDs(
	ctx context.Context,
	conversationID string,
) ([]string, error) {
	providerTurnIDs, err := s.qr.ListVisibleRunningTurnsForConversation(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("list visible running turns for %s: %w", conversationID, err)
	}
	return providerTurnIDs, nil
}

// FixConversationApprovalMode saves a mode the user did not choose and keeps
// theirs in ReplacedApprovalMode. A conversation already in mode is unchanged.
func (s *Store) FixConversationApprovalMode(ctx context.Context, conversationID string, mode domain.PermissionMode, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.FixConversationApprovalMode(ctx, gen.FixConversationApprovalModeParams{
		ApprovalMode: nullableString(string(mode)), UpdatedAt: now, ID: conversationID,
	}); err != nil {
		return errors.Errorf("fix approval mode for %s: %w", conversationID, err)
	}
	return nil
}

// SetConversationSettings records the provider choices for the next turn.
//
// An empty field is stored as NULL rather than as an empty string, so "the user
// cleared this" and "the user never chose" stay the same thing: fall back to the
// provider's default.
func (s *Store) SetConversationSettings(
	ctx context.Context,
	conversationID string,
	settings domain.ConversationSettings,
	now time.Time,
) error {
	_, unlock := s.conversationWriter(ctx)
	defer unlock()
	return s.inTx(ctx, "set conversation settings", func(q *gen.Queries) error {
		if err := q.UpdateConversationTurnSettings(ctx, gen.UpdateConversationTurnSettingsParams{
			Model:           nullableString(settings.Model),
			ReasoningEffort: nullableString(settings.ReasoningEffort),
			ApprovalMode:    nullableString(string(settings.ApprovalMode)),
			OpencodeMode:    settings.OpenCodeMode,
			UpdatedAt:       now,
			ID:              conversationID,

			AutoCompactWindow: settings.AutoCompactWindow,
		}); err != nil {
			return errors.Errorf("set conversation settings for %s: %w", conversationID, err)
		}
		conversation, err := q.SelectConversationByID(ctx, conversationID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if conversation.CurrentSessionID == nil {
			return nil
		}
		return syncOrchestratorDefaults(ctx, q, *conversation.CurrentSessionID, settings.Model)
	})
}

// MarkCompacted records that the conversation's history was summarized to reclaim
// context.
//
// Separate from the timeline row the caller writes alongside it, and deliberately
// not folded into UpsertActivity: this is conversation state ("has compaction ever
// run"), the activity is the narrative ("here is where it happened"), and a
// generic activity writer has no business knowing which kinds move a column on the
// conversation.
func (s *Store) MarkCompacted(ctx context.Context, conversationID string, at time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.MarkConversationCompacted(ctx, gen.MarkConversationCompactedParams{
		CompactedAt: sql.NullTime{Time: at, Valid: true},
		UpdatedAt:   at,
		ID:          conversationID,
	}); err != nil {
		return errors.Errorf("mark conversation %s compacted: %w", conversationID, err)
	}
	return nil
}

func nullableString(value string) sql.NullString {
	if value == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: value, Valid: true}
}

// RecordUsage stores the conversation's current token position, overwriting the
// previous one.
//
// Latest-wins on purpose. The provider reports usage after every tool call, and
// the history of those reports is not information anyone wants: the question is
// "how full is this conversation now", which has exactly one answer.
func (s *Store) RecordUsage(
	ctx context.Context,
	conversationID string,
	usage domain.ConversationUsage,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationUsage(ctx, gen.UpdateConversationUsageParams{
		ContextUsed:       nullablePositive(usage.ContextUsed),
		ContextWindow:     nullablePositive(usage.ContextWindow),
		UsageInputTokens:  nullablePositive(usage.InputTokens),
		UsageOutputTokens: nullablePositive(usage.OutputTokens),
		UsageCachedTokens: nullablePositive(usage.CachedTokens),
		UsageTotalTokens:  nullablePositive(usage.TotalTokens),
		UsageCost:         nullableCost(usage.Cost),
		UsageCurrency:     nullableString(usage.Currency),
		ID:                conversationID,
	}); err != nil {
		return errors.Errorf("record usage for %s: %w", conversationID, err)
	}
	return nil
}

// RecordRateLimits stores the account's current quota position, overwriting the
// previous one.
func (s *Store) RecordRateLimits(
	ctx context.Context,
	conversationID string,
	limits domain.ConversationRateLimits,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationRateLimits(ctx, gen.UpdateConversationRateLimitsParams{
		RateLimitPrimaryPercent:    nullablePercent(limits.PrimaryUsedPercent),
		RateLimitSecondaryPercent:  nullablePercent(limits.SecondaryUsedPercent),
		RateLimitPrimaryResetsIn:   nullablePositive(limits.PrimaryResetsInSeconds),
		RateLimitSecondaryResetsIn: nullablePositive(limits.SecondaryResetsInSeconds),
		RateLimitPlan:              nullableString(limits.PlanLabel),
		ID:                         conversationID,
	}); err != nil {
		return errors.Errorf("record rate limits for %s: %w", conversationID, err)
	}
	return nil
}

// nullablePositive stores zero as NULL. For every column that uses it, zero and
// unreported are the same thing to a reader, and NULL is the honest encoding of
// "the provider never said".
func nullablePositive(value int64) sql.NullInt64 {
	if value <= 0 {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: value, Valid: true}
}

// nullablePercent stores an unreported window as NULL. Negative is the port's
// "not reported" signal, and it must not be written as a real percentage: a
// reader seeing -1 as data would draw a meter running backwards.
func nullablePercent(value float64) sql.NullFloat64 {
	if value < 0 {
		return sql.NullFloat64{}
	}
	return sql.NullFloat64{Float64: value, Valid: true}
}

// RecordModelReroute stores the provider answering with a model other than the one
// asked for, overwriting the previous report.
//
// Latest wins because there is one current answer to "which model is actually
// replying". The earlier reroutes of a long conversation are not lost information a
// reader wants: the turn each one happened on is recorded with it, and what a client
// needs to say is what is answering now.
func (s *Store) RecordModelReroute(
	ctx context.Context,
	conversationID string,
	reroute domain.ConversationModelReroute,
) error {
	encoded, err := json.Marshal(reroute)
	if err != nil {
		return errors.Errorf("encode model reroute for %s: %w", conversationID, err)
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationModelReroute(ctx,
		gen.UpdateConversationModelRerouteParams{
			ModelRerouteJson: sql.NullString{String: string(encoded), Valid: true},
			UpdatedAt:        reroute.At,
			ID:               conversationID,
		}); err != nil {
		return errors.Errorf("record model reroute for %s: %w", conversationID, err)
	}
	return nil
}

// RecordAccount stores what the provider says about the account this conversation
// runs under.
//
// The caller passes the whole account, not a patch: the provider reports auth mode
// and plan together on account/updated and neither on a credential demand, so
// merging is the caller's job and it needs the previous value to do it. Doing it
// here would need a read inside the write lock for a field nothing queries.
func (s *Store) RecordAccount(
	ctx context.Context,
	conversationID string,
	account domain.ConversationAccount,
	now time.Time,
) error {
	encoded, err := json.Marshal(account)
	if err != nil {
		return errors.Errorf("encode account for %s: %w", conversationID, err)
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationAccount(ctx, gen.UpdateConversationAccountParams{
		AccountJson: sql.NullString{String: string(encoded), Valid: true},
		UpdatedAt:   now,
		ID:          conversationID,
	}); err != nil {
		return errors.Errorf("record account for %s: %w", conversationID, err)
	}
	return nil
}

// ConversationAccount reads account facts through the projection transaction when present.
func (s *Store) ConversationAccount(ctx context.Context, conversationID string) (*domain.ConversationAccount, error) {
	row, err := s.conversationReader(ctx).SelectConversationByID(ctx, conversationID)
	if err != nil {
		return nil, err
	}
	return conversationToDomain(row).Account, nil
}

// ReconcileConversationAuthentication clears a demand only from durable provider
// success in the owning generation and active branch. Empty providerTurnID permits
// bounded legacy reconciliation on reconnect/read, never a liveness inference.
// The writer transaction makes evidence selection and demand clearing atomic with
// newer failures, generation claims, and branch/account changes.
func (s *Store) ReconcileConversationAuthentication(ctx context.Context, conversationID, generation, providerTurnID string, now time.Time) (*domain.ConversationAccount, error) {
	if _, ok := ctx.Value(conversationProjectionTxKey{}).(*gen.Queries); !ok {
		if account, verifiedAt, err := authenticationEvidence(ctx, s.qr, conversationID, generation, providerTurnID); err != nil || verifiedAt == nil {
			return account, err
		}
		s.writeMu.Lock()
		defer s.writeMu.Unlock()
		tx, err := s.writeDB.BeginTx(ctx, nil)
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback() }()
		account, err := s.ReconcileConversationAuthentication(projectionContext(ctx, s.txQueries(tx), utcTimes{tx}), conversationID, generation, providerTurnID, now)
		if err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return account, nil
	}
	account, verifiedAt, err := authenticationEvidence(ctx, s.conversationReader(ctx), conversationID, generation, providerTurnID)
	if err != nil || verifiedAt == nil {
		return account, err
	}
	markAuthenticated(account, *verifiedAt)
	if err := s.RecordAccount(ctx, conversationID, *account, now); err != nil {
		return nil, err
	}
	return account, nil
}

// authenticationEvidence returns the conversation's account and, when a verified
// turn would update it, that turn's completion time.
func authenticationEvidence(ctx context.Context, q *gen.Queries, conversationID, generation, providerTurnID string) (*domain.ConversationAccount, *time.Time, error) {
	row, err := q.SelectConversationByID(ctx, conversationID)
	if err != nil {
		return nil, nil, err
	}
	account := conversationToDomain(row).Account
	if account == nil {
		if providerTurnID == "" {
			return nil, nil, nil
		}
		account = &domain.ConversationAccount{AuthenticationState: "unknown"}
	}
	cutoff := row.CreatedAt
	if account.ReauthRequiredAt != nil {
		cutoff = *account.ReauthRequiredAt
	}
	if account.AuthChangedAt != nil && account.AuthChangedAt.After(cutoff) {
		cutoff = *account.AuthChangedAt
	}
	turn, err := q.SelectVerifiedAuthenticationTurn(ctx, gen.SelectVerifiedAuthenticationTurnParams{
		ConversationID: conversationID, Generation: generation, ProviderTurnID: providerTurnID,
		AfterAt: sql.NullTime{Time: cutoff, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return account, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if account.AuthVerifiedAt != nil && !turn.CompletedAt.Time.After(*account.AuthVerifiedAt) && account.ReauthRequiredAt == nil {
		return account, nil, nil
	}
	return account, &turn.CompletedAt.Time, nil
}

// ConversationAwaitingLogin is a session conversation whose provider asked for
// credentials, and the harness its session runs.
type ConversationAwaitingLogin struct {
	ConversationID string
	SessionID      domain.SessionID
	Harness        domain.AgentHarness
}

// ConversationsAwaitingLogin lists session conversations with an unanswered
// credential demand.
func (s *Store) ConversationsAwaitingLogin(ctx context.Context) ([]ConversationAwaitingLogin, error) {
	rows, err := s.qr.SelectConversationsAwaitingLogin(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]ConversationAwaitingLogin, 0, len(rows))
	for _, row := range rows {
		out = append(out, ConversationAwaitingLogin(row))
	}
	return out, nil
}

// ConfirmConversationLogin clears a credential demand that a later check of the
// session's account answered: at is when a check began that found the account
// signed in and read its limits from the provider with that login. A demand
// recorded at or after at stays, since that check cannot speak for it.
func (s *Store) ConfirmConversationLogin(ctx context.Context, conversationID string, at, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	cleared := false
	err := s.inTxDB(ctx, "confirm conversation login", func(q *gen.Queries, db gen.DBTX) error {
		row, err := q.SelectConversationByID(ctx, conversationID)
		if err != nil {
			return err
		}
		account := conversationToDomain(row).Account
		if account == nil || account.ReauthRequiredAt == nil || !account.ReauthRequiredAt.Before(at) {
			return nil
		}
		markAuthenticated(account, at)
		cleared = true
		return s.RecordAccount(projectionContext(ctx, q, db), conversationID, *account, now)
	})
	return cleared && err == nil, err
}

// RequireSessionLogin records a login demand on the session's chat unless one is pending.
func (s *Store) RequireSessionLogin(ctx context.Context, id domain.SessionID, reason string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "require session login", func(q *gen.Queries) error {
		row, err := q.SelectConversationBySession(ctx, &id)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		record := conversationToDomain(row)
		account := domain.ConversationAccount{AuthenticationState: "unknown"}
		if record.Account != nil {
			if record.Account.ReauthRequiredAt != nil {
				return nil
			}
			account = *record.Account
		}
		account.RequireLogin(reason, uuid.NewString(), now)
		return s.RecordAccount(context.WithValue(ctx, conversationProjectionTxKey{}, q), record.ID, account, now)
	})
}

// markAuthenticated records provider success at verifiedAt. A demand it
// answers is kept as the last failure.
func markAuthenticated(account *domain.ConversationAccount, verifiedAt time.Time) {
	if account.ReauthRequiredAt != nil && account.LastAuthFailureAt == nil {
		account.LastAuthFailureAt = account.ReauthRequiredAt
		account.LastAuthFailureReason = account.ReauthReason
	}
	account.AuthenticationState = "authenticated"
	account.AuthVerifiedAt = &verifiedAt
	account.ReauthRequiredAt = nil
	account.ReauthReason = ""
}

// RecordThreadState stores the provider's lifecycle view of the thread.
//
// updated_at is deliberately not bumped by the statement this runs: thread status
// flips active/idle on every turn, and marking the conversation modified twice per
// message would make every chat session look freshly active forever.
func (s *Store) RecordThreadState(
	ctx context.Context,
	conversationID string,
	state domain.ConversationThreadState,
) error {
	encoded, err := json.Marshal(state)
	if err != nil {
		return errors.Errorf("encode thread state for %s: %w", conversationID, err)
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationThreadState(ctx,
		gen.UpdateConversationThreadStateParams{
			ThreadStateJson: sql.NullString{String: string(encoded), Valid: true},
			ID:              conversationID,
		}); err != nil {
		return errors.Errorf("record thread state for %s: %w", conversationID, err)
	}
	return nil
}

// NoteConfigOptionsChanged bumps the revision the settings trigger announces.
func (s *Store) NoteConfigOptionsChanged(ctx context.Context, conversationID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.BumpConversationConfigOptionsRevision(ctx, gen.BumpConversationConfigOptionsRevisionParams{UpdatedAt: now, ID: conversationID}); err != nil {
		return errors.Errorf("note config options changed for %s: %w", conversationID, err)
	}
	return nil
}

// RecordMCPServers stores the tool servers' startup state.
//
// The whole list is written, not one server: the provider reports servers one at a
// time and re-reports all of them on every turn, so the caller merges by name and
// this stores the result. An empty list is stored as an empty array rather than
// NULL, because "AO asked and there are none" is a different answer from "AO never
// asked".
func (s *Store) RecordMCPServers(
	ctx context.Context,
	conversationID string,
	servers []domain.ConversationMCPServer,
) error {
	if servers == nil {
		servers = []domain.ConversationMCPServer{}
	}
	encoded, err := json.Marshal(servers)
	if err != nil {
		return errors.Errorf("encode mcp servers for %s: %w", conversationID, err)
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationMcpServers(ctx,
		gen.UpdateConversationMcpServersParams{
			McpServersJson: sql.NullString{String: string(encoded), Valid: true},
			ID:             conversationID,
		}); err != nil {
		return errors.Errorf("record mcp servers for %s: %w", conversationID, err)
	}
	return nil
}

// SetTurnPlan overwrites a turn's plan and reports whether the turn was found.
//
// A plan for a turn AO never recorded happens after a restart, when a controller
// reattaches to a provider turn that predates it. There is nothing to update, and
// that is not a failure.
func (s *Store) SetTurnPlan(
	ctx context.Context,
	conversationID, providerTurnID string,
	plan domain.ConversationPlan,
) (bool, error) {
	if providerTurnID == "" {
		// Without a turn id there is no row to attribute this to, and guessing the
		// most recent turn would file one turn's plan under another.
		return false, nil
	}
	encoded, err := json.Marshal(plan)
	if err != nil {
		return false, errors.Errorf("encode plan for %s: %w", providerTurnID, err)
	}

	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.UpdateConversationTurnPlan(ctx, gen.UpdateConversationTurnPlanParams{
		PlanJson:       string(encoded),
		ConversationID: conversationID,
		ProviderTurnID: providerTurnID,
	})
	if err != nil {
		return false, errors.Errorf("set turn plan for %s: %w", providerTurnID, err)
	}
	return rows > 0, nil
}

// ReconcileSpanningPlans marks which copy of a list that spans turns is current
// on the conversation's active path: the copy written last. Every other copy on
// the path is superseded. Copies on other branches keep their marks until their
// branch is active again, when this runs for that path.
func (s *Store) ReconcileSpanningPlans(ctx context.Context, conversationID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	return reconcileSpanningPlans(ctx, q, conversationID, now)
}

func reconcileSpanningPlans(ctx context.Context, q *gen.Queries, conversationID string, now time.Time) error {
	copies, err := q.SelectSpanningPlanCopiesOnActivePath(ctx, conversationID)
	if err != nil {
		return errors.Errorf("select spanning plan copies in %s: %w", conversationID, err)
	}
	current := -1
	var currentAt time.Time
	for index, planCopy := range copies {
		at := spanningPlanWrittenAt(planCopy)
		// Rows come in sequence order, so a tie goes to the later row.
		if current < 0 || !at.Before(currentAt) {
			current, currentAt = index, at
		}
	}
	for index, planCopy := range copies {
		superseded := index != current
		if err := q.SetConversationPlanActivitySuperseded(ctx, gen.SetConversationPlanActivitySupersededParams{
			Superseded: superseded,
			UpdatedAt:  now,
			ID:         planCopy.ID,
		}); err != nil {
			return errors.Errorf("mark plan row %s: %w", planCopy.ID, err)
		}
		// A turn's plan and its plan row are one planCopy, written from one event.
		if planCopy.TurnID.Valid {
			if err := q.SetConversationTurnPlanSuperseded(ctx, gen.SetConversationTurnPlanSupersededParams{
				Superseded: superseded,
				ID:         planCopy.TurnID.String,
			}); err != nil {
				return errors.Errorf("mark turn plan %s: %w", planCopy.TurnID.String, err)
			}
		}
	}
	return nil
}

// spanningPlanWrittenAt is when a planCopy's content was last written. The daemon
// records it on each write. A planCopy from before that is dated as the upgrade
// migration dates it: a turnless row was one revision, written when created,
// and a turn's planCopy could change only until its turn ended. The row's updated_at
// is no guide, since settling and recovery touch rows they do not rewrite.
func spanningPlanWrittenAt(planCopy gen.SelectSpanningPlanCopiesOnActivePathRow) time.Time {
	var detail struct {
		WrittenAt time.Time `json:"writtenAt"`
	}
	if json.Unmarshal([]byte(planCopy.DetailJson), &detail) == nil && !detail.WrittenAt.IsZero() {
		return detail.WrittenAt
	}
	if planCopy.TurnID.Valid && planCopy.TurnCompletedAt.Valid {
		return planCopy.TurnCompletedAt.Time
	}
	return planCopy.CreatedAt
}

// MaxStreamedTextChars caps the provider prose stored for one activity.
//
// Reasoning on a long turn is the case this bounds: a model reasoning at high
// effort can emit tens of kilobytes of summary for one item, and this row is
// re-read by every conversation snapshot poll. 32K is well past what a collapsed
// card shows and past what anyone reads; half the command-output cap because
// reasoning has a settled restatement to fall back on and a program's output does
// not.
const MaxStreamedTextChars = 32 * 1024

// AppendActivityStreamedText folds a streamed provider-prose delta into its
// activity.
//
// Reports whether a row was found. A delta for an activity AO has not recorded is
// an ordinary race, not a failure: the provider can emit a reasoning delta before
// the item/started that creates the row, and the settled summary on item/completed
// still lands.
func (s *Store) AppendActivityStreamedText(
	ctx context.Context,
	conversationID, providerItemID, delta string,
	now time.Time,
) (bool, error) {
	if delta == "" {
		return false, nil
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	rows, err := q.AppendConversationActivityStreamedText(ctx,
		gen.AppendConversationActivityStreamedTextParams{
			Delta:          delta,
			MaxTextChars:   MaxStreamedTextChars,
			UpdatedAt:      now,
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	if err != nil {
		return false, errors.Errorf("append streamed text to %s: %w", providerItemID, err)
	}
	if rows > 0 {
		return true, nil
	}
	found, err := q.ConversationActivityExistsForProviderItem(ctx,
		gen.ConversationActivityExistsForProviderItemParams{
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	if err != nil {
		return false, errors.Errorf("find streamed text activity %s after no-op append: %w", providerItemID, err)
	}
	return found, nil
}

// SettleActivityStreamedText replaces streamed prose with the provider's settled
// version, and reports whether the activity was there to update.
//
// Replacing rather than appending is what makes a dropped delta cosmetic: the
// accumulated text is a preview of the settled text, so once the settled form
// arrives it is the only account worth keeping.
func (s *Store) SettleActivityStreamedText(
	ctx context.Context,
	conversationID, providerItemID, text string,
	now time.Time,
) (bool, error) {
	if providerItemID == "" {
		return false, nil
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	rows, err := q.SettleConversationActivityStreamedText(ctx,
		gen.SettleConversationActivityStreamedTextParams{
			StreamedText:   text,
			UpdatedAt:      now,
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	if err != nil {
		return false, errors.Errorf("settle streamed text on %s: %w", providerItemID, err)
	}
	return rows > 0, nil
}

// NextQueuedTurn returns the oldest message recorded while the agent was busy,
// or ErrNoQueuedTurn when the queue is empty.
//
// The queue is these rows, not a slice in a controller: a message the user typed
// is durable before it is delivered, so a daemon that dies with one queued can
// still account for it.
func (s *Store) NextQueuedTurn(ctx context.Context, conversationID string) (domain.QueuedTurn, error) {
	row, err := s.qr.SelectNextQueuedConversationTurn(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.QueuedTurn{}, ErrNoQueuedTurn
	}
	if err != nil {
		return domain.QueuedTurn{}, errors.Errorf("select next queued turn for %s: %w", conversationID, err)
	}
	return domain.QueuedTurn{
		TurnID:              row.ID,
		Text:                row.Text,
		ClientMessageID:     row.ClientMessageID,
		Origin:              row.Origin,
		DeliveryContentJSON: row.DeliveryContentJson,
		SenderSessionID:     row.SenderSessionID,
		SenderProjectID:     row.SenderProjectID,
		SenderDisplayName:   row.SenderDisplayName,
		SenderHost:          senderHostOf(row.SenderHostID, row.SenderHostSessionID, row.SenderHostProjectID),
		AuthoredByUser:      row.AuthoredByUser != 0,
		ProviderSwitchJSON:  row.ProviderSwitchJson,
	}, nil
}

// SetQueuedComposerSwitch updates waiting human messages without changing explicit context resets.
func (s *Store) SetQueuedComposerSwitch(ctx context.Context, conversationID, pick string) (int64, error) {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	return q.SetQueuedComposerSwitch(ctx, gen.SetQueuedComposerSwitchParams{
		ConversationID: conversationID, ProviderSwitchJson: pick,
	})
}

// ReleaseQueuedComposerSwitch releases messages sharing the completed switch.
func (s *Store) ReleaseQueuedComposerSwitch(ctx context.Context, conversationID, pick string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	return q.ReleaseQueuedComposerSwitch(ctx, gen.ReleaseQueuedComposerSwitchParams{
		ConversationID: conversationID, ProviderSwitchJson: pick,
	})
}

// ConversationQueueHeld reports whether the conversation's queue waits for a usage
// limit that has not reset, or for the resume its account move was asked for.
func (s *Store) ConversationQueueHeld(ctx context.Context, conversationID string, now time.Time) (bool, error) {
	return conversationQueueHeld(ctx, s.conversationReader(ctx), conversationID, now)
}

func conversationQueueHeld(ctx context.Context, q *gen.Queries, conversationID string, now time.Time) (bool, error) {
	if resuming, err := q.ConversationAwaitsMoveResume(ctx, conversationID); err != nil {
		return false, errors.Errorf("read pending resume of %s: %w", conversationID, err)
	} else if resuming {
		return true, nil
	}
	row, err := q.SelectConversationQueueHoldTurn(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read queue hold of %s: %w", conversationID, err)
	}
	limit := turnToDomain(row).UsageLimit
	reset := limit != nil && !limit.AutoResume && limit.ResetsAt != nil && !limit.ResetsAt.After(now)
	return !reset, nil
}

// ReleaseConversationQueue lets the conversation's queued turns dispatch again.
func (s *Store) ReleaseConversationQueue(ctx context.Context, conversationID string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.ReleaseConversationQueue(ctx, conversationID); err != nil {
		return errors.Errorf("release queue of %s: %w", conversationID, err)
	}
	return nil
}

// ReleaseConversationQueueAfterTurn releases the conversation's queue when a provider turn completes, unless a newer turn holds it.
func (s *Store) ReleaseConversationQueueAfterTurn(ctx context.Context, conversationID, providerTurnID string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	turn, err := q.SelectConversationTurnByProviderID(ctx, gen.SelectConversationTurnByProviderIDParams{
		ConversationID: conversationID, ProviderTurnID: providerTurnID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return errors.Errorf("select turn %s: %w", providerTurnID, err)
	}
	if err := q.ReleaseConversationQueueAfterTurn(ctx, gen.ReleaseConversationQueueAfterTurnParams{
		ConversationID: conversationID, TurnID: turn.ID,
	}); err != nil {
		return errors.Errorf("release queue of %s after turn %s: %w", conversationID, turn.ID, err)
	}
	return nil
}

// ReleaseConversationQueueHeldBy releases the conversation's queue only while turnID holds it.
func (s *Store) ReleaseConversationQueueHeldBy(ctx context.Context, conversationID, turnID string) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.ReleaseConversationQueueHeldByTurn(ctx, gen.ReleaseConversationQueueHeldByTurnParams{
		ConversationID: conversationID, TurnID: sql.NullString{String: turnID, Valid: true},
	}); err != nil {
		return errors.Errorf("release queue of %s held by %s: %w", conversationID, turnID, err)
	}
	return nil
}

// ListQueuedBatch previews the current queue without reserving any message.
func (s *Store) ListQueuedBatch(ctx context.Context, conversationID string, limit int) ([]domain.QueuedTurn, error) {
	rows, err := s.qr.SelectQueuedConversationBatch(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("list queued batch: %w", err)
	}
	if limit > 0 && len(rows) > limit {
		rows = rows[:limit]
	}
	if len(rows) == 0 {
		return nil, domain.ErrNoQueuedTurn
	}
	batch := make([]domain.QueuedTurn, 0, len(rows))
	for _, row := range rows {
		batch = append(batch, domain.QueuedTurn{
			TurnID: row.ID, Text: row.Text, ClientMessageID: row.ClientMessageID,
			Origin: row.Origin, DeliveryContentJSON: row.DeliveryContentJson,
			SenderSessionID: row.SenderSessionID, SenderProjectID: row.SenderProjectID,
			SenderDisplayName: row.SenderDisplayName, ProviderSwitchJSON: row.ProviderSwitchJson,
			SenderHost: senderHostOf(row.SenderHostID, row.SenderHostSessionID, row.SenderHostProjectID),
			// The preview reports authorship so a queue check can leave
			// user-written relays alone. Claiming keeps its own mapping.
			AuthoredByUser: row.AuthoredByUser != 0,
		})
	}
	return batch, nil
}

// ClaimQueuedBatch fixes one delivery boundary before provider I/O. The first
// row becomes the provider turn for a normal drain. Other rows are reserved as
// members of that input. A steer reserves every row without starting a new turn.
func (s *Store) ClaimQueuedBatch(ctx context.Context, conversationID string, dispatch bool, limit int, now time.Time) ([]domain.QueuedTurn, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var batch []domain.QueuedTurn
	err := s.inTx(ctx, "claim queued batch", func(q *gen.Queries) error {
		rows, err := q.SelectQueuedConversationBatch(ctx, conversationID)
		if err != nil {
			return err
		}
		if limit > 0 && len(rows) > limit {
			rows = rows[:limit]
		}
		for _, row := range rows {
			// A message sent to another agent, and those behind it, wait for that switch.
			if row.ProviderSwitchJson != "" {
				break
			}
			changed, err := q.ReserveQueuedConversationTurnForPromotion(ctx, gen.ReserveQueuedConversationTurnForPromotionParams{
				PromotionStartedAt: sql.NullTime{Time: now, Valid: true}, ID: row.ID, ConversationID: conversationID,
			})
			if checkErr := expectBatchRow("reserve queued batch turn", row.ID, changed, err); checkErr != nil {
				return checkErr
			}
			batch = append(batch, domain.QueuedTurn{
				TurnID: row.ID, Text: row.Text, ClientMessageID: row.ClientMessageID,
				Origin: row.Origin, DeliveryContentJSON: row.DeliveryContentJson,
				SenderSessionID: row.SenderSessionID, SenderProjectID: row.SenderProjectID,
				SenderDisplayName: row.SenderDisplayName, AuthoredByUser: row.AuthoredByUser != 0,
				SenderHost: senderHostOf(row.SenderHostID, row.SenderHostSessionID, row.SenderHostProjectID),
			})
		}
		domain.TypedFirst(batch)
		if len(batch) > 0 && domain.UserSentMessage(batch[0].Origin, batch[0].SenderSessionID, batch[0].AuthoredByUser) {
			if err := q.RecordConversationEngaged(ctx, gen.RecordConversationEngagedParams{EngagedAt: timeToNullTime(now.UTC()), ConversationID: conversationID}); err != nil {
				return err
			}
		}
		if dispatch && len(batch) > 0 {
			// A send that failed before it left the queue may have saved its input.
			cleared, err := q.SetConversationProviderInputText(ctx, gen.SetConversationProviderInputTextParams{ID: batch[0].TurnID})
			if checkErr := expectBatchRow("clear unsent input of", batch[0].TurnID, cleared, err); checkErr != nil {
				return checkErr
			}
			rows, err := q.MarkConversationTurnStarted(ctx, gen.MarkConversationTurnStartedParams{ID: batch[0].TurnID})
			if checkErr := expectBatchRow("dispatch queued batch turn", batch[0].TurnID, rows, err); checkErr != nil {
				return checkErr
			}
		}
		return nil
	})
	if err != nil {
		return nil, errors.Errorf("claim queued batch: %w", err)
	}
	if len(batch) == 0 {
		return nil, domain.ErrNoQueuedTurn
	}
	return batch, nil
}

// MarkQueuedBatchStarted preserves provider acceptance before binding or
// completion can fail, including across controller reconnects.
func (s *Store) MarkQueuedBatchStarted(ctx context.Context, conversationID string, turnIDs []string, now time.Time) error {
	if len(turnIDs) == 0 {
		return nil
	}
	ids, err := json.Marshal(turnIDs)
	if err != nil {
		return err
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	return q.MarkQueuedConversationBatchStarted(ctx, gen.MarkQueuedConversationBatchStartedParams{
		StartedAt: sql.NullTime{Time: now, Valid: true}, ConversationID: conversationID, TurnIds: string(ids),
	})
}

// CompleteQueuedBatch links each source receipt to the provider turn that took
// its input. The original messages keep their own transcript metadata.
// steerActivityID names the steer that carried the turns into a running turn;
// empty means a queue drain, the turns joining the input providerTurnID started with.
func (s *Store) CompleteQueuedBatch(ctx context.Context, conversationID string, turnIDs []string, providerTurnID, steerActivityID string, now time.Time) error {
	if len(turnIDs) == 0 {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "complete queued batch", func(q *gen.Queries) error {
		target, err := q.SelectConversationTurnByProviderID(ctx, gen.SelectConversationTurnByProviderIDParams{
			ConversationID: conversationID, ProviderTurnID: providerTurnID,
		})
		if err != nil {
			return err
		}
		for _, id := range turnIDs {
			changed, err := q.CompleteQueuedConversationBatchMember(ctx, gen.CompleteQueuedConversationBatchMemberParams{
				CompletedAt:          sql.NullTime{Time: now, Valid: true},
				PromotedToTurnID:     sql.NullString{String: target.ID, Valid: true},
				BatchDeliveryKind:    batchDeliveryKind(steerActivityID),
				BatchDeliverySteerID: steerActivityID,
				ID:                   id, ConversationID: conversationID,
			})
			if checkErr := expectBatchRow("complete queued batch turn", id, changed, err); checkErr != nil {
				return checkErr
			}
		}
		return nil
	})
}

// ReleaseQueuedBatch returns a definitively refused steer batch to its queue.
func (s *Store) ReleaseQueuedBatch(ctx context.Context, conversationID string, turnIDs []string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "release queued batch", func(q *gen.Queries) error {
		for _, id := range turnIDs {
			changed, err := q.ReleaseQueuedConversationTurnPromotion(ctx, gen.ReleaseQueuedConversationTurnPromotionParams{ID: id, ConversationID: conversationID})
			if checkErr := expectBatchRow("release queued batch turn", id, changed, err); checkErr != nil {
				return checkErr
			}
		}
		return nil
	})
}

// FailQueuedBatch retains uncertain source messages without replaying them.
func (s *Store) FailQueuedBatch(ctx context.Context, conversationID string, turnIDs []string, reason string, now time.Time, accepted bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "fail queued batch", func(q *gen.Queries) error {
		return failQueuedBatch(ctx, q, turnIDs, reason, now, accepted)
	})
}

func failQueuedBatch(ctx context.Context, q *gen.Queries, turnIDs []string, reason string, now time.Time, accepted bool) error {
	for _, id := range turnIDs {
		if err := q.SettleConversationTurn(ctx, gen.SettleConversationTurnParams{
			State: domain.TurnStateFailed, ErrorMessage: reason,
			StartedAt:   sql.NullTime{Time: now, Valid: accepted},
			CompletedAt: sql.NullTime{Time: now, Valid: true}, ID: id,
		}); err != nil {
			return errors.Errorf("fail queued batch turn %s: %w", id, err)
		}
	}
	return nil
}

// FailReservedQueuedBatch closes stranded reservations during live reconnect.
func (s *Store) FailReservedQueuedBatch(ctx context.Context, conversationID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	return q.FailReservedQueuedConversationTurns(ctx, gen.FailReservedQueuedConversationTurnsParams{
		CompletedAt: sql.NullTime{Time: now, Valid: true}, ConversationID: conversationID,
	})
}

// ReserveQueuedTurnForPromotion atomically removes one selected queued turn from
// automatic drain and returns the durable content that must be steered.
func (s *Store) ReserveQueuedTurnForPromotion(
	ctx context.Context,
	conversationID, turnID string,
	now time.Time,
) (domain.QueuedTurn, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.ReserveQueuedConversationTurnForPromotion(ctx,
		gen.ReserveQueuedConversationTurnForPromotionParams{
			PromotionStartedAt: sql.NullTime{Time: now, Valid: true},
			ID:                 turnID, ConversationID: conversationID,
		})
	if err != nil {
		return domain.QueuedTurn{}, errors.Errorf("reserve queued turn %s: %w", turnID, err)
	}
	if rows == 0 {
		return domain.QueuedTurn{}, errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, turnID)
	}
	row, err := s.qw.SelectReservedConversationTurnForPromotion(ctx,
		gen.SelectReservedConversationTurnForPromotionParams{ID: turnID, ConversationID: conversationID})
	if err != nil {
		// Do not strand a reservation when its message row is corrupt or absent.
		_, _ = s.qw.ReleaseQueuedConversationTurnPromotion(ctx,
			gen.ReleaseQueuedConversationTurnPromotionParams{ID: turnID, ConversationID: conversationID})
		return domain.QueuedTurn{}, errors.Errorf("load reserved queued turn %s: %w", turnID, err)
	}
	return domain.QueuedTurn{
		TurnID: row.ID, Text: row.Text, ClientMessageID: row.ClientMessageID,
		Origin: row.Origin, AuthoredByUser: row.AuthoredByUser != 0, Edited: row.Revision > 0,
		DeliveryContentJSON: row.DeliveryContentJson,
		SenderDisplayName:   row.SenderDisplayName,
		SenderHost:          senderHostOf(row.SenderHostID, row.SenderHostSessionID, row.SenderHostProjectID),
	}, nil
}

// ReleaseQueuedTurnPromotion restores a provider-refused reservation without
// changing its immutable queue order.
func (s *Store) ReleaseQueuedTurnPromotion(
	ctx context.Context,
	conversationID, turnID string,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.ReleaseQueuedConversationTurnPromotion(ctx,
		gen.ReleaseQueuedConversationTurnPromotionParams{ID: turnID, ConversationID: conversationID})
	if err != nil {
		return errors.Errorf("release queued turn promotion %s: %w", turnID, err)
	}
	if rows == 0 {
		return errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, turnID)
	}
	return nil
}

// CompleteQueuedTurnPromotion records the visible steer and retires its queued
// source together, so snapshots can never show both copies or neither copy.
func (s *Store) CompleteQueuedTurnPromotion(
	ctx context.Context,
	conversationID, sourceTurnID, providerTurnID string,
	activity domain.ConversationActivity,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTxDB(ctx, "complete queued turn promotion", func(q *gen.Queries, db gen.DBTX) error {
		target, err := q.SelectConversationTurnByProviderID(ctx,
			gen.SelectConversationTurnByProviderIDParams{
				ConversationID: conversationID, ProviderTurnID: providerTurnID,
			})
		if err != nil {
			return errors.Errorf("select promotion target %s: %w", providerTurnID, err)
		}
		txCtx := projectionContext(ctx, q, db)
		if err := s.UpsertActivity(txCtx, conversationID, providerTurnID, activity, now); err != nil {
			return err
		}
		rows, err := q.CompleteQueuedConversationTurnPromotion(ctx,
			gen.CompleteQueuedConversationTurnPromotionParams{
				CompletedAt:      sql.NullTime{Time: now, Valid: true},
				PromotedToTurnID: sql.NullString{String: target.ID, Valid: true},
				ID:               sourceTurnID,
				ConversationID:   conversationID,
			})
		if err != nil {
			return errors.Errorf("complete source turn %s: %w", sourceTurnID, err)
		}
		if rows == 0 {
			return errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, sourceTurnID)
		}
		return nil
	})
}

// SteerHold reads what keeps the user's messages from the agent in a running turn.
func (s *Store) SteerHold(ctx context.Context, conversationID, turnID string) (domain.SteerHold, error) {
	return steerHold(ctx, s.qr, conversationID, turnID)
}

func steerHold(ctx context.Context, q *gen.Queries, conversationID, turnID string) (domain.SteerHold, error) {
	steers, err := q.SelectTurnUserSteers(ctx, gen.SelectTurnUserSteersParams{
		ConversationID: conversationID, TurnID: nullableString(turnID),
	})
	if err != nil {
		return domain.SteerHold{}, errors.Errorf("read user steers of turn %s: %w", turnID, err)
	}
	tools, err := q.SelectTurnToolTimes(ctx, nullableString(turnID))
	if err != nil {
		return domain.SteerHold{}, errors.Errorf("read tools of turn %s: %w", turnID, err)
	}
	asks, err := q.TurnAsksUser(ctx, nullableString(turnID))
	if err != nil {
		return domain.SteerHold{}, errors.Errorf("read questions of turn %s: %w", turnID, err)
	}
	replies, err := q.SelectTurnReplyTimes(ctx, nullableString(turnID))
	if err != nil {
		return domain.SteerHold{}, errors.Errorf("read replies of turn %s: %w", turnID, err)
	}
	hold := domain.SteerHold{Asking: asks != 0}
	for _, tool := range tools {
		if activityOpen(tool.Status) {
			hold.Tools = append(hold.Tools, tool.ID)
		}
	}
	for _, steer := range steers {
		if steer.SourceTurnID == "" || steer.Taken != 0 || steerTaken(steer, tools, replies) {
			hold.Joined = true
		} else {
			hold.Untaken = append(hold.Untaken, steer.SourceTurnID)
		}
	}
	return hold, nil
}

func activityOpen(status domain.ActivityStatus) bool {
	return status == domain.ActivityStatusPending || status == domain.ActivityStatusRunning
}

// steerTaken reports whether the agent has started a new step since the steer, which is when it reads one: all the
// tool calls it was waiting on ended, or it ended one reply and began another. Text alone proves nothing, since the
// agent may have been writing it already.
func steerTaken(steer gen.SelectTurnUserSteersRow, tools []gen.SelectTurnToolTimesRow, replies []gen.SelectTurnReplyTimesRow) bool {
	sent, err := time.Parse(time.RFC3339Nano, steer.SentAt)
	if err != nil {
		sent = steer.CreatedAt
	}
	for _, ended := range tools {
		if activityOpen(ended.Status) || ended.UpdatedAt.Before(sent) {
			continue
		}
		if !slices.ContainsFunc(tools, func(tool gen.SelectTurnToolTimesRow) bool {
			return activityOpen(tool.Status) && tool.CreatedAt.Before(ended.UpdatedAt)
		}) {
			return true
		}
	}
	for i, reply := range replies {
		if i > 0 && !reply.CreatedAt.Before(sent) && replies[i-1].Streaming == 0 && !replies[i-1].UpdatedAt.Before(sent) {
			return true
		}
	}
	return false
}

// HoldUntakenSteers marks the user's messages the agent has not taken, before the turn is stopped for them: stopping
// it ends its tool calls, after which nothing shows which messages it never took.
func (s *Store) HoldUntakenSteers(ctx context.Context, conversationID, turnID string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "hold untaken steers", func(q *gen.Queries) error {
		hold, err := steerHold(ctx, q, conversationID, turnID)
		if err != nil || len(hold.Untaken) == 0 {
			return err
		}
		steers, err := q.SelectTurnUserSteers(ctx, gen.SelectTurnUserSteersParams{
			ConversationID: conversationID, TurnID: nullableString(turnID),
		})
		if err != nil {
			return errors.Errorf("read user steers of turn %s: %w", turnID, err)
		}
		for _, steer := range steers {
			if !slices.Contains(hold.Untaken, steer.SourceTurnID) {
				continue
			}
			if err := q.MarkConversationSteerHeld(ctx, gen.MarkConversationSteerHeldParams{ID: steer.ID, UpdatedAt: now}); err != nil {
				return errors.Errorf("mark steer %s held: %w", steer.ID, err)
			}
		}
		return nil
	})
}

// UndoTurnStop drops a running turn's queued redelivery and releases the messages held for it, when the turn goes on
// after all. It reports false once the turn has ended, which settles both.
func (s *Store) UndoTurnStop(ctx context.Context, conversationID, turnID string, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	undone := false
	err := s.inTx(ctx, "undo turn stop", func(q *gen.Queries) error {
		turn, err := q.SelectConversationTurnByID(ctx, turnID)
		if err != nil {
			return errors.Errorf("read turn %s: %w", turnID, err)
		}
		if turn.State != domain.TurnStateRunning {
			return nil
		}
		if err := q.DropQueuedConversationRetry(ctx, gen.DropQueuedConversationRetryParams{
			CompletedAt: sql.NullTime{Time: now, Valid: true}, ConversationID: conversationID, RetryOfTurnID: nullableString(turnID),
		}); err != nil {
			return errors.Errorf("drop redelivery of turn %s: %w", turnID, err)
		}
		if err := q.ReleaseHeldConversationSteers(ctx, gen.ReleaseHeldConversationSteersParams{
			UpdatedAt: now, ConversationID: conversationID, TurnID: nullableString(turnID),
		}); err != nil {
			return errors.Errorf("release steers held by turn %s: %w", turnID, err)
		}
		undone = true
		return nil
	})
	return undone, err
}

// PromotedTurnSteer returns the provider turn a queued message was steered into and the steer's activity.
func (s *Store) PromotedTurnSteer(ctx context.Context, conversationID, sourceTurnID string) (providerTurnID, activityID string, found bool, err error) {
	row, err := s.qr.SelectPromotedTurnSteer(ctx, gen.SelectPromotedTurnSteerParams{
		ConversationID: conversationID, SourceTurnID: sourceTurnID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, errors.Errorf("read steer of turn %s: %w", sourceTurnID, err)
	}
	return row.ProviderTurnID, row.ID, true, nil
}

// ReturnHeldSteers queues again the user's messages that a stopped turn never took. The message and its
// steer row change together, so a snapshot never shows both or neither.
func (s *Store) ReturnHeldSteers(ctx context.Context, conversationID, turnID string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "return held steers", func(q *gen.Queries) error {
		return returnHeldSteers(ctx, q, conversationID, turnID, now)
	})
}

func returnHeldSteers(ctx context.Context, q *gen.Queries, conversationID, turnID string, now time.Time) error {
	steers, err := q.SelectTurnUserSteers(ctx, gen.SelectTurnUserSteersParams{
		ConversationID: conversationID, TurnID: nullableString(turnID),
	})
	if err != nil {
		return errors.Errorf("read user steers of turn %s: %w", turnID, err)
	}
	for _, steer := range steers {
		if steer.Held == 0 {
			continue
		}
		rows, err := q.RequeuePromotedConversationTurn(ctx, gen.RequeuePromotedConversationTurnParams{
			ID: steer.SourceTurnID, ConversationID: conversationID, TurnID: nullableString(turnID),
		})
		if err != nil {
			return errors.Errorf("queue turn %s again: %w", steer.SourceTurnID, err)
		}
		if rows == 0 {
			continue
		}
		if err := q.MarkConversationSteerReturned(ctx, gen.MarkConversationSteerReturnedParams{ID: steer.ID, UpdatedAt: now}); err != nil {
			return errors.Errorf("mark steer %s returned: %w", steer.ID, err)
		}
	}
	return nil
}

// returnSessionHeldSteers gives back the user's messages that a dead controller had not yet returned, before its
// queue is settled, so they end like every other message it never delivered.
func returnSessionHeldSteers(ctx context.Context, q *gen.Queries, session domain.SessionID, now time.Time) error {
	turns, err := q.ListTurnsWithHeldSteers(ctx, session)
	if err != nil {
		return errors.Errorf("list turns holding user messages for %s: %w", session, err)
	}
	for _, turn := range turns {
		if err := returnHeldSteers(ctx, q, turn.ConversationID, turn.ID, now); err != nil {
			return err
		}
	}
	return nil
}

// CancelQueuedTurns stops work through the cutoff, preserving a switch away from a named harness.
//
// They settle as interrupted rather than failed: nothing went wrong, the user
// stopped the agent, and a message that was never dispatched did not fail. The
// cutoff keeps a message typed after the stop out of a cancellation it predates.
func (s *Store) CancelQueuedTurns(
	ctx context.Context,
	conversationID string,
	cutoff, now time.Time,
	harness domain.AgentHarness,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.CancelQueuedConversationTurns(ctx, gen.CancelQueuedConversationTurnsParams{
		CompletedAt:    sql.NullTime{Time: now, Valid: true},
		ConversationID: conversationID,
		RequestedAt:    cutoff,
		CurrentHarness: string(harness),
	}); err != nil {
		return errors.Errorf("cancel queued turns for %s: %w", conversationID, err)
	}
	return nil
}

// DropQueuedTurns cancels the queue a Stop finds with nothing running.
func (s *Store) DropQueuedTurns(ctx context.Context, conversationID string, cutoff, now time.Time) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.DropQueuedConversationTurns(ctx, gen.DropQueuedConversationTurnsParams{
		CompletedAt:    sql.NullTime{Time: now, Valid: true},
		ConversationID: conversationID,
		RequestedAt:    cutoff,
	})
	if err != nil {
		return 0, errors.Errorf("drop queued turns for %s: %w", conversationID, err)
	}
	return rows, nil
}

// CancelAllQueuedTurns closes the whole durable queue after an interface
// handoff has synchronously fenced intake and promotion. Unlike an ordinary Stop
// action, there is no post-request message to preserve with a timestamp cutoff.
func (s *Store) CancelAllQueuedTurns(
	ctx context.Context,
	conversationID string,
	now time.Time,
) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.CancelAllQueuedConversationTurns(ctx, gen.CancelAllQueuedConversationTurnsParams{
		CompletedAt:    sql.NullTime{Time: now, Valid: true},
		ConversationID: conversationID,
	})
	if err != nil {
		return 0, errors.Errorf("cancel all queued turns for %s: %w", conversationID, err)
	}
	return int(rows), nil
}

// CancelQueuedTurnByID removes one undispatched queue item without disturbing
// later queue items or the running turn.
func (s *Store) CancelQueuedTurnByID(
	ctx context.Context,
	conversationID, turnID string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.CancelQueuedConversationTurnByID(ctx,
		gen.CancelQueuedConversationTurnByIDParams{
			CompletedAt:    sql.NullTime{Time: now, Valid: true},
			ID:             turnID,
			ConversationID: conversationID,
		})
	if err != nil {
		return errors.Errorf("cancel queued turn %s: %w", turnID, err)
	}
	if rows == 0 {
		return errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, turnID)
	}
	return nil
}

// ErrInvalidQueuedTurnOrder is domain.ErrInvalidQueuedTurnOrder.
var ErrInvalidQueuedTurnOrder = domain.ErrInvalidQueuedTurnOrder

// ReorderQueuedTurns permutes the durable queue order by reassigning existing
// requested_at values. The caller must pass every currently queued turn id in
// the desired FIFO order.
func (s *Store) ReorderQueuedTurns(
	ctx context.Context,
	conversationID string,
	turnIDs []string,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	current, err := s.qr.SelectQueuedConversationTurnOrder(ctx, conversationID)
	if err != nil {
		return errors.Errorf("list queued turns for reorder: %w", err)
	}
	if len(current) != len(turnIDs) {
		return errors.Errorf("%w: got %d ids for %d queued turns", ErrInvalidQueuedTurnOrder, len(turnIDs), len(current))
	}
	if len(current) == 0 {
		return nil
	}

	currentByID := make(map[string]time.Time, len(current))
	for _, row := range current {
		currentByID[row.ID] = row.RequestedAt
	}
	seen := make(map[string]struct{}, len(turnIDs))
	for _, turnID := range turnIDs {
		if _, ok := currentByID[turnID]; !ok {
			return errors.Errorf("%w: unknown turn %s", ErrInvalidQueuedTurnOrder, turnID)
		}
		if _, dup := seen[turnID]; dup {
			return errors.Errorf("%w: duplicate turn %s", ErrInvalidQueuedTurnOrder, turnID)
		}
		seen[turnID] = struct{}{}
	}

	requestedAts := make([]time.Time, len(current))
	for i, row := range current {
		requestedAts[i] = row.RequestedAt
	}
	sort.Slice(requestedAts, func(i, j int) bool {
		return requestedAts[i].Before(requestedAts[j])
	})

	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return errors.Errorf("begin queued turn reorder: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	for i, turnID := range turnIDs {
		rows, err := q.UpdateQueuedConversationTurnRequestedAt(ctx,
			gen.UpdateQueuedConversationTurnRequestedAtParams{
				RequestedAt:    requestedAts[i],
				ID:             turnID,
				ConversationID: conversationID,
			})
		if err != nil {
			return errors.Errorf("reorder queued turn %s: %w", turnID, err)
		}
		if rows == 0 {
			return errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, turnID)
		}
	}
	// Turns a provider switch released show in queue order after its "Switched" row,
	// so their places follow the new order.
	if err := q.RerankReleasedQueuedTurns(ctx, conversationID); err != nil {
		return errors.Errorf("rerank released queued turns: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return errors.Errorf("commit queued turn reorder: %w", err)
	}
	return nil
}

// PutQueuedTurnFirst moves one queued turn ahead of the rest, in the order the
// queue runs and in the order the chat shows it.
func (s *Store) PutQueuedTurnFirst(ctx context.Context, conversationID, turnID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "put queued turn first", func(q *gen.Queries) error {
		queue, err := q.SelectQueuedConversationTurnOrder(ctx, conversationID)
		if err != nil {
			return errors.Errorf("list queued turns of %s: %w", conversationID, err)
		}
		at := slices.IndexFunc(queue, func(row gen.SelectQueuedConversationTurnOrderRow) bool { return row.ID == turnID })
		if at < 0 {
			return errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, turnID)
		}
		ids := []string{turnID}
		for i, row := range queue {
			if i != at {
				ids = append(ids, row.ID)
			}
		}
		var last time.Time
		for i, id := range ids {
			place := queue[i].RequestedAt
			if i > 0 && !place.After(last) {
				place = last.Add(time.Microsecond)
			}
			last = place
			if _, err := q.UpdateQueuedConversationTurnRequestedAt(ctx, gen.UpdateQueuedConversationTurnRequestedAtParams{
				RequestedAt: place, ID: id, ConversationID: conversationID,
			}); err != nil {
				return errors.Errorf("move queued turn %s: %w", id, err)
			}
		}
		conversation, err := q.SelectConversationByID(ctx, conversationID)
		if err != nil {
			return errors.Errorf("read conversation %s: %w", conversationID, err)
		}
		if err := q.MarkQueuedTurnsReleasedAfter(ctx, gen.MarkQueuedTurnsReleasedAfterParams{
			Sequence: sql.NullInt64{Int64: conversation.LatestSequence, Valid: true}, ConversationID: conversationID,
		}); err != nil {
			return errors.Errorf("place queued turns of %s: %w", conversationID, err)
		}
		return nil
	})
}

// QueuedTurnMessage reads the durable text and content without exposing image
// bytes to the renderer.
func (s *Store) QueuedTurnMessage(ctx context.Context, conversationID, turnID string) (domain.ConversationMessage, error) {
	row, err := s.qr.SelectQueuedConversationMessage(ctx, gen.SelectQueuedConversationMessageParams{
		ConversationID: conversationID, TurnID: nullableString(turnID),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationMessage{}, ErrQueuedTurnNotAvailable
	}
	if err != nil {
		return domain.ConversationMessage{}, err
	}
	return messageToDomain(row), nil
}

// UpdateQueuedTurnMessage commits the prompt and its retry receipt atomically.
func (s *Store) UpdateQueuedTurnMessage(
	ctx context.Context,
	conversationID, turnID, text, contentJSON string,
	revision int64,
	now time.Time,
	delivery domain.ConversationQueuedEditDelivery,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "update queued turn message", func(q *gen.Queries) error {
		if delivery.ClientMessageID != "" {
			hash, err := q.SelectConversationQueuedEditDelivery(ctx, gen.SelectConversationQueuedEditDeliveryParams{
				ConversationID: conversationID, ClientMessageID: delivery.ClientMessageID,
			})
			if err == nil {
				if hash != delivery.RequestHash {
					return ErrQueuedEditDeliveryConflict
				}
				return nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		rows, err := q.UpdateQueuedConversationMessageText(ctx,
			gen.UpdateQueuedConversationMessageTextParams{
				Text: text, DeliveryContentJson: contentJSON, Revision: revision,
				UpdatedAt: now, ConversationID: conversationID,
				TurnID: sql.NullString{String: turnID, Valid: true},
			})
		if err != nil {
			return errors.Errorf("update queued turn message %s: %w", turnID, err)
		}
		if rows == 0 {
			return errors.Errorf("%w: %s", ErrQueuedTurnNotAvailable, turnID)
		}
		if delivery.ClientMessageID != "" {
			return q.InsertConversationQueuedEditDelivery(ctx, gen.InsertConversationQueuedEditDeliveryParams{
				ConversationID: conversationID, ClientMessageID: delivery.ClientMessageID,
				RequestHash: delivery.RequestHash, CreatedAt: now,
			})
		}
		return nil
	})
}

// SettleTurnByID records a terminal state for a turn AO can name directly.
//
// Needed for a turn that never reached the provider: it has no provider turn id,
// so it cannot be found the way a running turn is. Settling those by the empty
// provider id would match an arbitrary undispatched turn instead of this one.
func (s *Store) SettleTurnByID(
	ctx context.Context,
	turnID string,
	state domain.TurnState,
	errMessage string,
	now time.Time,
) error {
	return s.settleTurnByID(ctx, turnID, nil, state, errMessage, now)
}

// SettleRefusedBatchLead fails a batch lead the provider refused at send, so a
// usage limit holds the queue when any claimed follower is the user's prompt.
func (s *Store) SettleRefusedBatchLead(ctx context.Context, turnID string, followers []string, errMessage string, now time.Time) error {
	return s.settleTurnByID(ctx, turnID, followers, domain.TurnStateFailed, errMessage, now)
}

// FailUnsentTurn fails a turn, and the turns batched behind it, whose prompt certainly did not reach the provider.
// One transaction keeps a reader or a crash from seeing the failure without that fact.
func (s *Store) FailUnsentTurn(ctx context.Context, turnID string, followers []string, errMessage, followerMessage string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "fail unsent turn "+turnID, func(q *gen.Queries) error {
		if err := failQueuedBatch(ctx, q, followers, followerMessage, now, false); err != nil {
			return err
		}
		turn, err := q.SelectConversationTurnByID(ctx, turnID)
		if err != nil {
			return errors.Errorf("select turn %s: %w", turnID, err)
		}
		// A turn that ended meanwhile, for example by a cancel, keeps its own end.
		if turn.State == domain.TurnStateQueued || turn.State == domain.TurnStateRunning {
			if err := settleTurnByID(ctx, q, turnID, followers, domain.TurnStateFailed, errMessage, now); err != nil {
				return err
			}
		}
		for _, id := range append([]string{turnID}, followers...) {
			if err := q.MarkFailedConversationTurnNeverSent(ctx, id); err != nil {
				return errors.Errorf("record turn %s as never sent: %w", id, err)
			}
		}
		return nil
	})
}

func (s *Store) settleTurnByID(ctx context.Context, turnID string, followers []string, state domain.TurnState, errMessage string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "settle turn "+turnID, func(q *gen.Queries) error {
		return settleTurnByID(ctx, q, turnID, followers, state, errMessage, now)
	})
}

func settleTurnByID(ctx context.Context, q *gen.Queries, turnID string, followers []string, state domain.TurnState, errMessage string, now time.Time) error {
	turn, err := q.SelectConversationTurnByID(ctx, turnID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("select turn %s: %w", turnID, err)
	}
	if err := q.SettleConversationTurn(ctx, gen.SettleConversationTurnParams{
		State:        state,
		ErrorMessage: errMessage,
		FailureCode:  "",
		CompletedAt:  sql.NullTime{Time: now, Valid: true},
		ID:           turnID,
	}); err != nil {
		return errors.Errorf("settle turn %s: %w", turnID, err)
	}
	if turn.ID == "" {
		return nil
	}
	return holdQueueBehindUsageLimit(ctx, q, turn, followers, state, errMessage, now)
}

func holdQueueBehindUsageLimit(ctx context.Context, q *gen.Queries, turn gen.ConversationTurn, followers []string, state domain.TurnState, errMessage string, now time.Time) error {
	if state != domain.TurnStateFailed || turn.State == domain.TurnStateFailed ||
		domain.ParseConversationUsageLimit(errMessage, &now) == nil {
		return nil
	}
	if err := q.HoldConversationQueueForTurn(ctx, gen.HoldConversationQueueForTurnParams{
		ConversationID: turn.ConversationID,
		TurnID:         sql.NullString{String: turn.ID, Valid: true},
		FollowerIds:    followers,
	}); err != nil {
		return errors.Errorf("hold queue behind turn %s: %w", turn.ID, err)
	}
	return nil
}

// AppendAssistantDelta folds a streaming delta into its message, creating the
// message on first sight. The provider item id is the correlation key because AO
// does not choose the provider's message identity.
func (s *Store) AppendAssistantDelta(
	ctx context.Context,
	conversationID, providerItemID, providerTurnID, delta, messageID string,
	now time.Time,
) error {
	_, err := s.AppendAssistantDeltaResult(ctx, conversationID, providerItemID, providerTurnID, delta, messageID, now)
	return err
}

// AppendAssistantDeltaResult folds a streaming delta into its message and returns the committed row metadata.
func (s *Store) AppendAssistantDeltaResult(
	ctx context.Context,
	conversationID, providerItemID, providerTurnID, delta, messageID string,
	now time.Time,
) (domain.AssistantDeltaResult, error) {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	_, err := q.SelectConversationMessageByProviderItem(ctx,
		gen.SelectConversationMessageByProviderItemParams{
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	switch {
	case err == nil:
		if appendErr := q.AppendConversationMessageDelta(ctx,
			gen.AppendConversationMessageDeltaParams{
				Text:           delta,
				UpdatedAt:      now,
				ConversationID: conversationID,
				ProviderItemID: providerItemID,
			}); appendErr != nil {
			return domain.AssistantDeltaResult{}, errors.Errorf("append delta to %s: %w", providerItemID, appendErr)
		}
		updated, readErr := q.SelectConversationMessageByProviderItem(ctx,
			gen.SelectConversationMessageByProviderItemParams{
				ConversationID: conversationID,
				ProviderItemID: providerItemID,
			})
		if readErr != nil {
			return domain.AssistantDeltaResult{}, errors.Errorf("read updated delta %s: %w", providerItemID, readErr)
		}
		return domain.AssistantDeltaResult{
			MessageID: updated.ID,
			TurnID:    updated.TurnID.String,
			Sequence:  updated.Sequence,
			Revision:  updated.Revision,
			Streaming: updated.Streaming != 0,
			CreatedAt: updated.CreatedAt,
		}, nil

	case errors.Is(err, sql.ErrNoRows):
		var turnID sql.NullString
		streaming := int64(1)
		if providerTurnID != "" {
			turn, turnErr := q.SelectConversationTurnByProviderID(ctx, gen.SelectConversationTurnByProviderIDParams{
				ConversationID: conversationID,
				ProviderTurnID: providerTurnID,
			})
			if turnErr == nil {
				turnID = sql.NullString{String: turn.ID, Valid: true}
				if turn.State.Terminal() {
					streaming = 0
				}
			} else if !errors.Is(turnErr, sql.ErrNoRows) {
				return domain.AssistantDeltaResult{}, errors.Errorf("lookup turn %s for assistant delta: %w", providerTurnID, turnErr)
			}
		}
		var sequence int64
		if txErr := s.inTx(ctx, "insert assistant message", func(q *gen.Queries) error {
			var seqErr error
			sequence, seqErr = q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{
				UpdatedAt: now,
				ID:        conversationID,
			})
			if seqErr != nil {
				return errors.Errorf("allocate sequence: %w", seqErr)
			}
			return q.InsertConversationMessage(ctx, gen.InsertConversationMessageParams{
				ID:             messageID,
				ConversationID: conversationID,
				TurnID:         turnID,
				Sequence:       sequence,
				Role:           domain.MessageRoleAssistant,
				Origin:         domain.MessageOriginProvider,
				Text:           delta,
				Streaming:      streaming,
				ProviderItemID: providerItemID,
				CreatedAt:      now,
				UpdatedAt:      now,
			})
		}); txErr != nil {
			return domain.AssistantDeltaResult{}, txErr
		}
		return domain.AssistantDeltaResult{
			MessageID: messageID,
			TurnID:    turnID.String,
			Sequence:  sequence,
			Revision:  0,
			Streaming: streaming != 0,
			CreatedAt: now,
		}, nil

	default:
		return domain.AssistantDeltaResult{}, errors.Errorf("lookup message %s: %w", providerItemID, err)
	}
}

// SettleAssistantMessage replaces streamed text with the provider's settled text
// and stops the streaming marker. An empty settle means the provider settled
// nothing, so it keeps the streamed text.
func (s *Store) SettleAssistantMessage(
	ctx context.Context,
	conversationID, providerItemID, providerTurnID, text, messageID string,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	existing, err := q.SelectConversationMessageByProviderItem(ctx,
		gen.SelectConversationMessageByProviderItemParams{
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	if errors.Is(err, sql.ErrNoRows) {
		// A message whose deltas AO never saw — possible if it completed inside a
		// reconnect window. Record it whole rather than dropping it.
		turnID := s.turnIDFor(ctx, conversationID, providerTurnID)
		return s.inTx(ctx, "insert assistant message", func(q *gen.Queries) error {
			sequence, seqErr := q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{
				UpdatedAt: now,
				ID:        conversationID,
			})
			if seqErr != nil {
				return errors.Errorf("allocate sequence: %w", seqErr)
			}
			return q.InsertConversationMessage(ctx, gen.InsertConversationMessageParams{
				ID:             messageID,
				ConversationID: conversationID,
				TurnID:         turnID,
				Sequence:       sequence,
				Role:           domain.MessageRoleAssistant,
				Origin:         domain.MessageOriginProvider,
				Text:           text,
				ProviderItemID: providerItemID,
				CreatedAt:      now,
				UpdatedAt:      now,
			})
		})
	}
	if err != nil {
		return errors.Errorf("lookup message %s: %w", providerItemID, err)
	}
	if text == "" {
		text = existing.Text
	}

	if err := q.SettleConversationMessage(ctx, gen.SettleConversationMessageParams{
		Text:           text,
		UpdatedAt:      now,
		ConversationID: conversationID,
		ProviderItemID: providerItemID,
	}); err != nil {
		return errors.Errorf("settle message %s: %w", providerItemID, err)
	}
	return nil
}

// ActivityStatusByProviderItem reports the status of one provider item.
// Missing rows return ok=false.
func (s *Store) ActivityStatusByProviderItem(ctx context.Context, conversationID, providerItemID string) (domain.ActivityStatus, bool, error) {
	row, err := s.qr.SelectConversationActivityByProviderItem(ctx, gen.SelectConversationActivityByProviderItemParams{
		ConversationID: conversationID,
		ProviderItemID: providerItemID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return row.Status, true, nil
}

func aoActionStatusSettled(status domain.ActivityStatus) bool {
	switch status {
	case domain.ActivityStatusCompleted, domain.ActivityStatusFailed, domain.ActivityStatusCancelled, domain.ActivityStatusResolved:
		return true
	default:
		return false
	}
}

// UpsertActivity records or updates a non-message timeline entry.
// A running ao_action does not replace a completed, failed, cancelled, or
// resolved row. The admission write and the terminal callback take this lock
// separately, so the decision uses the row read in this call.
func (s *Store) UpsertActivity(
	ctx context.Context,
	conversationID, providerTurnID string,
	activity domain.ConversationActivity,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	detail := string(activity.Detail)

	if activity.ProviderItemID != "" {
		row, err := q.SelectConversationActivityByProviderItem(ctx,
			gen.SelectConversationActivityByProviderItemParams{
				ConversationID: conversationID,
				ProviderItemID: activity.ProviderItemID,
			})
		if err == nil {
			if activity.Kind == domain.ActivityKindAOAction &&
				activity.Status == domain.ActivityStatusRunning &&
				aoActionStatusSettled(row.Status) {
				return nil
			}
			if settleErr := q.SettleConversationActivity(ctx,
				gen.SettleConversationActivityParams{
					Status:         activity.Status,
					Summary:        activity.Summary,
					DetailJson:     detail,
					UpdatedAt:      now,
					ConversationID: conversationID,
					ProviderItemID: activity.ProviderItemID,
				}); settleErr != nil {
				return errors.Errorf("settle activity %s: %w", activity.ProviderItemID, settleErr)
			}
			// A provider can name the tool or command only in an update (an ACP
			// tool call starts without its input), so count what this update
			// newly shows.
			db, ok := ctx.Value(conversationProjectionDBKey{}).(gen.DBTX)
			if !ok {
				db = s.writeDB
			}
			return s.recordUsageBrowserToolUpdate(ctx, db, conversationID, row.Kind, row.Summary, row.DetailJson, activity, now)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("lookup activity %s: %w", activity.ProviderItemID, err)
		}
	}

	// A pending interaction that carries no provider item — an elicited
	// question — can still be one AO already stored: the chat host replays the
	// pending request after a reconnect. Refresh that row rather than inserting
	// a duplicate the (conversation_id, request_id) index would refuse; a failed
	// insert here is a fatal projection error and would leave the turn running
	// with no recoverable controller (#7944). Only an in-flight row is
	// refreshed: a row the user answered stays untouched so a late replay
	// cannot reopen it, and so does a row a dead controller failed —
	// settleOrphanedWork fails that question together with its turn, and
	// revived it would sit pending on a failed turn, where the dock never
	// shows it.
	if activity.RequestID != "" {
		if _, err := q.SelectConversationActivityByRequest(ctx,
			gen.SelectConversationActivityByRequestParams{
				ConversationID: conversationID,
				RequestID:      activity.RequestID,
			}); err == nil {
			if settleErr := q.SettleConversationActivityByRequest(ctx,
				gen.SettleConversationActivityByRequestParams{
					Status:         activity.Status,
					Summary:        activity.Summary,
					DetailJson:     detail,
					UpdatedAt:      now,
					ConversationID: conversationID,
					RequestID:      activity.RequestID,
				}); settleErr != nil {
				return errors.Errorf("settle activity %s: %w", activity.RequestID, settleErr)
			}
			return nil
		} else if !errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("lookup activity %s: %w", activity.RequestID, err)
		}
	}

	turnID := s.turnIDFor(ctx, conversationID, providerTurnID)
	if !turnID.Valid && activity.TurnID != "" {
		turnID = sql.NullString{String: activity.TurnID, Valid: true}
	}
	return s.inTxDB(ctx, "insert activity", func(q *gen.Queries, db gen.DBTX) error {
		sequence, seqErr := q.NextConversationSequence(ctx, gen.NextConversationSequenceParams{
			UpdatedAt: now,
			ID:        conversationID,
		})
		if seqErr != nil {
			return errors.Errorf("allocate sequence: %w", seqErr)
		}
		if err := s.recordSteerInteraction(ctx, q, db, conversationID, activity, now); err != nil {
			return err
		}
		if err := s.recordUsageBrowserTool(ctx, db, conversationID, activity, now); err != nil {
			return err
		}
		return q.InsertConversationActivity(ctx, gen.InsertConversationActivityParams{
			ID:             activity.ID,
			ConversationID: conversationID,
			TurnID:         turnID,
			Sequence:       sequence,
			Kind:           activity.Kind,
			Status:         activity.Status,
			Summary:        activity.Summary,
			DetailJson:     detail,
			RequestID:      activity.RequestID,
			ProviderItemID: activity.ProviderItemID,
			CreatedAt:      now,
			UpdatedAt:      now,
		})
	})
}

// MaxCommandOutputChars caps the streamed output stored for one command.
//
// A command that prints without bound (a build, a test run with verbose logging, a
// `yes`) must not put megabytes into a row that every conversation snapshot reads.
// 64K is comfortably more than a person reads in a timeline card and is where the
// full record belongs to a shell in the worktree instead.
//
// Exported so the truncation boundary is testable and so a caller can state the
// limit rather than restating a magic number.
const MaxCommandOutputChars = 64 * 1024

// AppendCommandOutput folds a streamed output delta into its activity.
//
// Reports whether a row was found. A delta for an activity AO has not recorded is
// an ordinary race, not a failure: the provider can emit a delta before the
// item/started that creates the row, and the aggregate on item/completed still
// lands. Silently dropping it is correct; claiming an error is not.
func (s *Store) AppendCommandOutput(
	ctx context.Context,
	conversationID, providerItemID, delta string,
	now time.Time,
) (bool, error) {
	if delta == "" {
		return false, nil
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	rows, err := q.AppendConversationActivityOutput(ctx,
		gen.AppendConversationActivityOutputParams{
			Delta:          delta,
			MaxOutputChars: MaxCommandOutputChars,
			UpdatedAt:      now,
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	if err != nil {
		return false, errors.Errorf("append command output to %s: %w", providerItemID, err)
	}
	if rows > 0 {
		return true, nil
	}
	found, err := q.ConversationActivityExistsForProviderItem(ctx,
		gen.ConversationActivityExistsForProviderItemParams{
			ConversationID: conversationID,
			ProviderItemID: providerItemID,
		})
	if err != nil {
		return false, errors.Errorf("find command output activity %s after no-op append: %w", providerItemID, err)
	}
	return found, nil
}

// SetTurnDiff overwrites a turn's changed-file summary.
//
// Reports whether the turn was found. A diff for a turn AO never recorded happens
// after a restart, when a controller reattaches to a provider turn that predates
// it, and there is nothing to update.
func (s *Store) SetTurnDiff(
	ctx context.Context,
	conversationID, providerTurnID string,
	diff domain.ConversationTurnDiff,
	now time.Time,
) (bool, error) {
	if providerTurnID == "" {
		// Without a turn id there is no row to attribute this to, and guessing the
		// most recent turn would attach one turn's edits to another.
		return false, nil
	}
	encoded, err := json.Marshal(diff)
	if err != nil {
		return false, errors.Errorf("encode turn diff for %s: %w", providerTurnID, err)
	}

	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.UpdateConversationTurnDiff(ctx, gen.UpdateConversationTurnDiffParams{
		DiffJson:       string(encoded),
		ConversationID: conversationID,
		ProviderTurnID: providerTurnID,
	})
	if err != nil {
		return false, errors.Errorf("set turn diff for %s: %w", providerTurnID, err)
	}
	return rows > 0, nil
}

// SetTurnArtifacts records the session artifacts a provider turn created or
// edited, replacing any earlier list. It reports whether a turn matched.
func (s *Store) SetTurnArtifacts(
	ctx context.Context,
	conversationID, providerTurnID string,
	artifacts []domain.ConversationTurnArtifact,
) (bool, error) {
	if providerTurnID == "" {
		return false, nil
	}
	encoded := ""
	if len(artifacts) > 0 {
		raw, err := json.Marshal(domain.ConversationTurnArtifacts{Files: artifacts})
		if err != nil {
			return false, errors.Errorf("encode turn artifacts for %s: %w", providerTurnID, err)
		}
		encoded = string(raw)
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.UpdateConversationTurnArtifacts(ctx, gen.UpdateConversationTurnArtifactsParams{
		ArtifactsJson:  encoded,
		ConversationID: conversationID,
		ProviderTurnID: providerTurnID,
	})
	if err != nil {
		return false, errors.Errorf("set turn artifacts for %s: %w", providerTurnID, err)
	}
	return rows > 0, nil
}

// SetTurnQuickReplies records the one-click replies offered with a provider
// turn's message, replacing any earlier ones. It reports whether a turn matched.
func (s *Store) SetTurnQuickReplies(ctx context.Context, conversationID, providerTurnID string, replies []quickreply.Reply) (bool, error) {
	if providerTurnID == "" {
		return false, nil
	}
	encoded, err := json.Marshal(domain.ConversationQuickReplies{Replies: replies})
	if err != nil {
		return false, errors.Errorf("encode quick replies for %s: %w", providerTurnID, err)
	}
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.UpdateConversationTurnQuickReplies(ctx, gen.UpdateConversationTurnQuickRepliesParams{
		QuickRepliesJson: string(encoded),
		ConversationID:   conversationID,
		ProviderTurnID:   providerTurnID,
	})
	if err != nil {
		return false, errors.Errorf("set quick replies for %s: %w", providerTurnID, err)
	}
	return rows > 0, nil
}

// ResolveApproval marks an approval answered. It only matches a still-pending
// row, so a card the user left on screen cannot answer a newer request.
func (s *Store) ResolveApproval(
	ctx context.Context,
	conversationID, requestID, detailJSON string,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.ResolveConversationApproval(ctx, gen.ResolveConversationApprovalParams{
		DetailJson:     detailJSON,
		UpdatedAt:      now,
		ConversationID: conversationID,
		RequestID:      requestID,
	}); err != nil {
		return errors.Errorf("resolve approval %s: %w", requestID, err)
	}
	return nil
}

// UpdatePendingInput rewrites a question that is still open, and reports false once it is answered or closed.
func (s *Store) UpdatePendingInput(ctx context.Context, conversationID, requestID, summary, detailJSON string, now time.Time) (bool, error) {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	rows, err := q.UpdatePendingConversationInput(ctx, gen.UpdatePendingConversationInputParams{
		Summary: summary, DetailJson: detailJSON, UpdatedAt: now, ConversationID: conversationID, RequestID: requestID,
	})
	if err != nil {
		return false, errors.Errorf("update input %s: %w", requestID, err)
	}
	return rows > 0, nil
}

// LastReviewAnswer reports whether the user has answered a review question in the project, and the reviewer they last chose.
func (s *Store) LastReviewAnswer(ctx context.Context, project domain.ProjectID) (reviewer domain.ReviewerConfig, answered bool, err error) {
	raw, err := s.qr.LastReviewAnswer(ctx, optionalProjectID(project))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ReviewerConfig{}, false, nil
	}
	if err != nil {
		return domain.ReviewerConfig{}, false, errors.Errorf("last review answer in %s: %w", project, err)
	}
	if raw != "" && (json.Unmarshal([]byte(raw), &reviewer) != nil || !reviewer.Harness.IsKnown()) {
		reviewer = domain.ReviewerConfig{}
	}
	return reviewer, true, nil
}

// HasPendingConversationInteractions reports whether the durable conversation
// still contains an actionable approval or structured-input request.
func (s *Store) HasPendingConversationInteractions(ctx context.Context, conversationID string) (bool, error) {
	pending, err := s.qr.HasPendingConversationInteractions(ctx, conversationID)
	if err != nil {
		return false, errors.Errorf("check pending interactions for %s: %w", conversationID, err)
	}
	return pending, nil
}

// FailPendingApprovals closes out anything the user can no longer answer, because
// the provider call it was blocking is gone.
func (s *Store) FailPendingApprovals(ctx context.Context, conversationID string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.FailPendingConversationApprovals(ctx,
		gen.FailPendingConversationApprovalsParams{
			UpdatedAt:      now,
			ConversationID: conversationID,
		}); err != nil {
		return errors.Errorf("fail pending approvals for %s: %w", conversationID, err)
	}
	return nil
}

// FailPendingInputs closes structured input requests after the provider call
// waiting for them has gone away. Keeping this separate from approvals preserves
// the activity-kind boundary even though both use the same pending/resolved state
// machine. Requests whose id starts with a non-empty keptPrefix stay open.
func (s *Store) FailPendingInputs(ctx context.Context, conversationID, keptPrefix string, now time.Time) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.FailPendingConversationInputs(ctx,
		gen.FailPendingConversationInputsParams{
			UpdatedAt:      now,
			ConversationID: conversationID,
			KeptPrefix:     keptPrefix,
		}); err != nil {
		return errors.Errorf("fail pending inputs for %s: %w", conversationID, err)
	}
	return nil
}

// ProjectProviderEvent commits a raw provider event and the durable projection
// derived from it together. A real provider event identity deduplicates the
// entire unit; an empty identity is deliberately never deduplicated.
func (s *Store) ProjectProviderEvent(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	generation, providerEventID, method, payloadJSON string,
	now time.Time,
	project func(context.Context) error,
) (bool, error) {
	return s.projectProviderEvent(ctx, conversationID, session, "", generation, providerEventID, method, payloadJSON, now, project)
}

// ProjectReviewProviderEvent uses the review's controller generation. Reviewer
// Chat shares the worker session but never owns its Chat controller fence.
func (s *Store) ProjectReviewProviderEvent(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	reviewID, generation, providerEventID, method, payloadJSON string,
	now time.Time,
	project func(context.Context) error,
) (bool, error) {
	return s.projectProviderEvent(ctx, conversationID, session, reviewID, generation, providerEventID, method, payloadJSON, now, project)
}

func (s *Store) projectProviderEvent(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	reviewID, generation, providerEventID, method, payloadJSON string,
	now time.Time,
	project func(context.Context) error,
) (bool, error) {
	if q, ok := ctx.Value(conversationProjectionTxKey{}).(*gen.Queries); ok && q != nil {
		db, ok := ctx.Value(conversationProjectionDBKey{}).(gen.DBTX)
		if !ok {
			return false, errors.New("projection transaction database is missing")
		}
		return projectProviderEventTx(
			ctx, q, db, conversationID, session, reviewID, generation,
			providerEventID, method, payloadJSON, now, project,
		)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return false, errors.Errorf("begin provider event projection: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	projected, err := projectProviderEventTx(
		ctx, q, utcTimes{tx}, conversationID, session, reviewID, generation,
		providerEventID, method, payloadJSON, now, project,
	)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, errors.Errorf("commit provider event %s: %w", method, err)
	}
	return projected, nil
}

func projectProviderEventTx(
	ctx context.Context,
	q *gen.Queries,
	db gen.DBTX,
	conversationID string,
	session domain.SessionID,
	reviewID, generation, providerEventID, method, payloadJSON string,
	now time.Time,
	project func(context.Context) error,
) (bool, error) {
	if reviewID != "" {
		owner, err := q.GetReviewByID(ctx, reviewID)
		if err != nil {
			return false, errors.Errorf("read reviewer controller generation for %s: %w", reviewID, err)
		}
		if owner.ControllerGeneration != generation || owner.InterfaceMode != "chat" || owner.SessionID != session {
			return false, nil
		}
	} else {
		owner, err := q.GetSession(ctx, session)
		if err != nil {
			return false, errors.Errorf("read controller generation for %s: %w", session, err)
		}
		if owner.ControllerGeneration != generation {
			return false, nil
		}
	}
	inserted, err := q.InsertConversationProviderEvent(ctx, gen.InsertConversationProviderEventParams{
		ConversationID:  conversationID,
		SessionID:       session,
		ProviderEventID: providerEventID,
		Method:          method,
		PayloadJson:     payloadJSON,
		ReceivedAt:      now,
	})
	if err != nil {
		return false, errors.Errorf("archive provider event %s: %w", method, err)
	}
	if inserted == 0 {
		return false, nil
	}
	txCtx := projectionContext(ctx, q, db)
	if err := project(txCtx); err != nil {
		return false, errors.Errorf("project provider event %s: %w", method, err)
	}
	return true, nil
}

// ErrConversationTurnNotFound reports a turn id that is not in the conversation it
// was named against. Distinct from a rollback the provider refused: the caller
// pointed at nothing. It aliases the domain sentinel so a service can recognize it
// without importing the storage layer.
var ErrConversationTurnNotFound = domain.ErrNoConversationTurn

// TurnByID reads one turn. It returns ErrConversationTurnNotFound rather than a
// zero value, so a caller cannot mistake "no such turn" for "a turn with no
// provider id".
func (s *Store) TurnByID(ctx context.Context, turnID string) (domain.ConversationTurn, error) {
	row, err := s.qr.SelectConversationTurnByID(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrConversationTurnNotFound, turnID)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("select turn %s: %w", turnID, err)
	}
	return turnToDomain(row), nil
}

// SetTurnAutoResume keeps user consent on the failed source, separate from the
// new attempt. The retry transaction consumes it before provider dispatch.
func (s *Store) SetTurnAutoResume(ctx context.Context, conversationID, turnID string, resetsAt *time.Time, enabled bool, resumeError string) error {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	turn, err := s.qw.SelectConversationTurnByID(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ErrNoConversationTurn
	}
	if err != nil {
		return errors.Errorf("read turn auto-resume consent: %w", err)
	}
	if turn.ConversationID != conversationID {
		return domain.ErrNoConversationTurn
	}
	// A manual retry or cancellation may have consumed the scanned intent.
	if !enabled && resumeError != "" && turn.UsageLimitAutoResume == 0 {
		return nil
	}
	if enabled {
		_, retryErr := s.qw.SelectConversationRetryTurnIDBySource(ctx, gen.SelectConversationRetryTurnIDBySourceParams{
			ConversationID: conversationID, RetryOfTurnID: sql.NullString{String: turnID, Valid: true},
		})
		if retryErr == nil {
			return domain.ErrNoConversationTurn
		}
		if !errors.Is(retryErr, sql.ErrNoRows) {
			return errors.Errorf("read turn retry receipt: %w", retryErr)
		}
		changed, err := sessionAgentAccountChangedSince(ctx, s.qw, turn.HandledBySessionID, turn.RequestedAt)
		if err != nil {
			return errors.Errorf("read turn account binding: %w", err)
		}
		if changed {
			return ports.ErrAgentAccountChanged
		}
	}
	var reset sql.NullTime
	if resetsAt != nil {
		reset = timeToNullTime(*resetsAt)
	}
	n, err := s.qw.SetConversationTurnAutoResume(ctx, gen.SetConversationTurnAutoResumeParams{
		ID: turnID, ConversationID: conversationID, ResetsAt: reset, Enabled: boolInt(enabled), ResumeError: resumeError,
		RequiresVerification: boolInt(s.probePending(turnID, turn.UsageLimitArmVersion)),
	})
	if err != nil {
		return errors.Errorf("set turn auto-resume: %w", err)
	}
	if n == 0 {
		return domain.ErrNoConversationTurn
	}
	return nil
}

type autoResumeProbe struct {
	turnID     string
	armVersion int64
}

func (s *Store) probePending(turnID string, armVersion int64) bool {
	return s.autoResumeProbes[autoResumeProbe{turnID: turnID, armVersion: armVersion}] > 0
}

// BeginAutoResumeProbe checks and registers the authorization under the same lock as consent transfers.
func (s *Store) BeginAutoResumeProbe(ctx context.Context, turnID string, armVersion int64) (func(), error) {
	if err := s.writeMu.LockContext(ctx); err != nil {
		return nil, err
	}
	defer s.writeMu.Unlock()
	turn, err := s.qw.SelectConversationTurnByID(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, domain.ErrConversationAutoResumeNotDue
	}
	if err != nil {
		return nil, errors.Errorf("read auto-resume probe authorization: %w", err)
	}
	if turn.UsageLimitAutoResume == 0 || turn.UsageLimitArmVersion != armVersion {
		return nil, domain.ErrConversationAutoResumeNotDue
	}
	key := autoResumeProbe{turnID: turnID, armVersion: armVersion}
	s.autoResumeProbes[key]++
	return func() {
		s.writeMu.Lock()
		defer s.writeMu.Unlock()
		s.autoResumeProbes[key]--
		if s.autoResumeProbes[key] == 0 {
			delete(s.autoResumeProbes, key)
		}
	}, nil
}

// UpdateArmedTurn applies a probe only to the authorization it started with.
func (s *Store) UpdateArmedTurn(ctx context.Context, conversationID, turnID string, limit domain.ConversationUsageLimit) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var reset sql.NullTime
	if limit.ResetsAt != nil {
		reset = timeToNullTime(*limit.ResetsAt)
	}
	n, err := s.qw.UpdateArmedConversationTurn(ctx, gen.UpdateArmedConversationTurnParams{
		ID: turnID, ConversationID: conversationID, ArmVersion: limit.ArmVersion,
		ResetsAt: reset, Enabled: boolInt(limit.AutoResume), RequiresVerification: boolInt(limit.RequiresVerification), ResumeError: limit.ResumeError,
	})
	if err != nil {
		return false, errors.Errorf("update armed turn: %w", err)
	}
	return n > 0, nil
}

// SetTurnUsageLimitReset records a reset time on a failed turn whose reset is still unknown.
func (s *Store) SetTurnUsageLimitReset(ctx context.Context, conversationID, turnID string, resetAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	turn, err := s.qw.SelectConversationTurnByID(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read turn usage-limit reset: %w", err)
	}
	if turn.ConversationID != conversationID || turn.State != domain.TurnStateFailed || turn.RolledBackAt.Valid || turn.UsageLimitResetsAt.Valid {
		return false, nil
	}
	changed, err := sessionAgentAccountChangedSince(ctx, s.qw, turn.HandledBySessionID, turn.RequestedAt)
	if err != nil {
		return false, errors.Errorf("read turn account binding: %w", err)
	}
	if changed {
		return false, ports.ErrAgentAccountChanged
	}
	n, err := s.qw.SetConversationTurnUsageLimitReset(ctx, gen.SetConversationTurnUsageLimitResetParams{
		ID: turnID, ConversationID: conversationID, ResetsAt: timeToNullTime(resetAt),
	})
	if err != nil {
		return false, errors.Errorf("set turn usage-limit reset: %w", err)
	}
	return n > 0, nil
}

// AutoResumeTurns reads durable intent and deadlines so a sweep can skip future
// turns cheaply and validate their eligibility when due.
func (s *Store) AutoResumeTurns(ctx context.Context) ([]domain.ConversationTurn, error) {
	rows, err := s.qr.SelectAutoResumeConversationTurns(ctx)
	if err != nil {
		return nil, errors.Errorf("read auto-resume turns: %w", err)
	}
	turns := make([]domain.ConversationTurn, 0, len(rows))
	for _, row := range rows {
		turns = append(turns, turnToDomain(row))
	}
	return turns, nil
}

// LatestAutoResumeTurn finds the latest visible turn that has left the queue.
func (s *Store) LatestAutoResumeTurn(ctx context.Context, conversationID string) (domain.ConversationTurn, error) {
	row, err := s.qr.SelectLatestAutoResumeConversationTurn(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationTurn{}, domain.ErrNoConversationTurn
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("read latest auto-resume source: %w", err)
	}
	return turnToDomain(row), nil
}

// RollbackTurns records that a rollback discarded the named turn and everything
// after it, and returns how many turns that was.
//
// This is the AO half of an operation the provider has already performed: the agent
// has forgotten those turns, and these rows are what stop the user being shown
// prose the agent cannot recall. The three statements commit together because a
// partial result is the one state that reintroduces the disagreement the whole
// operation exists to prevent.
//
// Nothing is deleted. The turns keep their rows and their immutable sequence
// positions, marked with when they were taken back.
func (s *Store) RollbackTurns(
	ctx context.Context,
	conversationID, turnID string,
	now time.Time,
) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	turn, err := s.qr.SelectConversationTurnByID(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, errors.Errorf("%w: %s", ErrConversationTurnNotFound, turnID)
	}
	if err != nil {
		return 0, errors.Errorf("select turn %s: %w", turnID, err)
	}
	if turn.ConversationID != conversationID {
		// A turn from another conversation would otherwise anchor a rollback by
		// rowid alone and discard an arbitrary range of this one.
		return 0, errors.Errorf("%w: %s is not in conversation %s",
			ErrConversationTurnNotFound, turnID, conversationID)
	}

	var discarded int64
	err = s.inTx(ctx, "roll back turns", func(q *gen.Queries) error {
		rows, markErr := q.MarkConversationTurnsRolledBack(ctx,
			gen.MarkConversationTurnsRolledBackParams{
				RolledBackAt:   sql.NullTime{Time: now, Valid: true},
				ConversationID: conversationID,
				AnchorTurnID:   turnID,
			})
		if markErr != nil {
			return errors.Errorf("mark turns rolled back: %w", markErr)
		}
		discarded = rows

		// The provider may hand the discarded items' ids to its next replies.
		if err := q.RetireRolledBackMessageProviderItems(ctx, gen.RetireRolledBackMessageProviderItemsParams{
			UpdatedAt: now, ConversationID: conversationID,
		}); err != nil {
			return errors.Errorf("retire rolled back message provider items: %w", err)
		}
		if err := q.RetireRolledBackActivityProviderItems(ctx, gen.RetireRolledBackActivityProviderItemsParams{
			UpdatedAt: now, ConversationID: conversationID,
		}); err != nil {
			return errors.Errorf("retire rolled back activity provider items: %w", err)
		}

		if err := q.InterruptRolledBackQueuedTurns(ctx,
			gen.InterruptRolledBackQueuedTurnsParams{
				CompletedAt:    sql.NullTime{Time: now, Valid: true},
				ConversationID: conversationID,
			}); err != nil {
			return errors.Errorf("interrupt rolled back queued turns: %w", err)
		}

		if err := q.AttachLegacyCompactionsToRollbackAnchor(ctx,
			gen.AttachLegacyCompactionsToRollbackAnchorParams{
				AnchorTurnID:         sql.NullString{String: turnID, Valid: true},
				UpdatedAt:            now,
				TargetConversationID: conversationID,
			}); err != nil {
			return errors.Errorf("correlate legacy compactions with rollback: %w", err)
		}

		if err := q.RecomputeConversationCompactedAt(ctx,
			gen.RecomputeConversationCompactedAtParams{
				UpdatedAt:            now,
				TargetConversationID: conversationID,
			}); err != nil {
			return errors.Errorf("recompute compacted conversation state: %w", err)
		}

		if err := q.FailRolledBackConversationApprovals(ctx,
			gen.FailRolledBackConversationApprovalsParams{
				UpdatedAt:        now,
				ConversationID:   conversationID,
				ConversationID_2: conversationID,
			}); err != nil {
			return errors.Errorf("fail rolled back approvals: %w", err)
		}
		// A rolled-back turn's copy of a list that spans turns is no longer current.
		return reconcileSpanningPlans(ctx, q, conversationID, now)
	})
	if err != nil {
		return 0, err
	}
	return int(discarded), nil
}

// SetProviderTitle records the title the provider reports for this conversation.
func (s *Store) SetProviderTitle(
	ctx context.Context,
	conversationID, title string,
	now time.Time,
) error {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()
	if err := q.UpdateConversationProviderTitle(ctx,
		gen.UpdateConversationProviderTitleParams{
			ProviderTitle: title,
			UpdatedAt:     now,
			ID:            conversationID,
		}); err != nil {
		return errors.Errorf("set provider title for %s: %w", conversationID, err)
	}
	return nil
}

// ApplyProviderTitle pushes a provider thread title into the session's display
// name, and reports whether it landed.
//
// applied=false is the ordinary outcome, not a failure: it means the session
// already carries a name a person chose, and that name wins. The check is the
// UPDATE's own guard rather than a read followed by a write, because a manual
// rename arriving between those two would be silently overwritten by whatever the
// provider said a moment earlier.
//
// Writing display_name is what fans the new label out to every live surface: the
// sessions_cdc_update trigger includes display_name in its guard, so the existing
// session_updated event carries it without a second notification path.
func (s *Store) ApplyProviderTitle(
	ctx context.Context,
	conversationID string,
	session domain.SessionID,
	title string,
	now time.Time,
) (bool, error) {
	q, unlock := s.conversationWriter(ctx)
	defer unlock()

	conversation, err := q.SelectConversationByID(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrConversationNotFound
	}
	if err != nil {
		return false, errors.Errorf("select conversation %s: %w", conversationID, err)
	}

	var applied bool
	err = s.inTx(ctx, "apply provider title", func(q *gen.Queries) error {
		if conversation.AppliedTitle == title {
			if row, getErr := q.GetSession(ctx, session); getErr == nil && row.DisplayName == title {
				// Re-announcing the unchanged title (for example on provider resume)
				// must not bump sessions.updated_at and mark a read chat unread.
				applied = true
				return nil
			}
		}
		rows, updateErr := q.ApplyConversationTitleToSession(ctx,
			gen.ApplyConversationTitleToSessionParams{
				DisplayName: title,
				UpdatedAt:   now,
				ID:          session,
				// The witness: only a label AO itself last wrote may be replaced.
				DisplayName_2: conversation.AppliedTitle,
			})
		if updateErr != nil {
			return errors.Errorf("apply title to session %s: %w", session, updateErr)
		}
		if rows == 0 {
			return nil
		}
		applied = true
		return q.UpdateConversationAppliedTitle(ctx, gen.UpdateConversationAppliedTitleParams{
			AppliedTitle: title,
			UpdatedAt:    now,
			ID:           conversationID,
		})
	})
	if err != nil {
		return false, err
	}
	return applied, nil
}

// ConversationSnapshot is the durable read model for one conversation.
type ConversationSnapshot struct {
	Conversation                     domain.ConversationRecord
	ActiveBranch                     domain.ConversationBranch
	EditFloorSequence                int64
	NativeForkAvailableAfterSequence int64
	Turns                            []domain.ConversationTurn
	Messages                         []domain.ConversationMessage
	Activities                       []domain.ConversationActivity
	BranchPoints                     []domain.ConversationBranchPoint
	BranchedFromEarlierMessage       bool
	OldestSequence                   int64
	HasMoreBefore                    bool
	// AfterSequence is the floor a range read applied, or zero.
	AfterSequence     int64
	BatchedDeliveries []domain.ConversationBatchedDelivery
	// OpenQuestions are pending questions older than the page, oldest first.
	OpenQuestions []domain.ConversationActivity
}

// DefaultConversationPageSize is the standard number of messages in a conversation page.
const DefaultConversationPageSize = 200

// Tool activity rides along with the messages around it and does not count toward
// a page, so a long tool run cannot push its own prompt onto an older page. These
// bounds only stop a pathological history, thousands of tool calls or megabytes of
// output, from making one page unbounded. Reaching back to keep turns with their
// prompts may cost one more page, so a page holds at most twice these.
const (
	conversationPageMaxActivities = 1000
	conversationPageMaxBytes      = 4 << 20
	conversationPageActivityChunk = 200
)

// conversationPageRow is one row of the merged timeline as the page walk sees it.
type conversationPageRow struct {
	sequence int64
	turnID   sql.NullString
	size     int
	message  bool
}

// conversationPageRows reads one table newest-first, a chunk at a time, only as
// far as the page walk reaches. Rows at or below the visibility floor end it.
type conversationPageRows[T any] struct {
	rows     []T
	done     bool
	chunk    int64
	sequence func(T) int64
	read     func(before, limit int64) ([]T, error)
}

func (r *conversationPageRows[T]) at(index int, before, visibleAfter int64) (*T, error) {
	for index >= len(r.rows) && !r.done {
		cursor := before
		if n := len(r.rows); n > 0 {
			cursor = r.sequence(r.rows[n-1])
		}
		chunk, err := r.read(cursor, r.chunk)
		if err != nil {
			return nil, err
		}
		// SQL excludes rows at or below the floor. A short chunk alone does
		// not mean EOF: the byte budget can cut it before the row limit.
		r.done = len(chunk) == 0 || r.sequence(chunk[len(chunk)-1]) == visibleAfter+1
		if len(r.rows) == 0 {
			r.rows = chunk
		} else {
			r.rows = append(r.rows, chunk...)
		}
	}
	if index < len(r.rows) {
		return &r.rows[index], nil
	}
	return nil, nil
}

// conversationPageWalk merges messages and activities newest-first. taken holds
// the page so far; the walk always resumes at the first row it does not hold.
type conversationPageWalk struct {
	messages     *conversationPageRows[gen.ConversationMessage]
	activities   *conversationPageRows[gen.ConversationActivity]
	before       int64
	visibleAfter int64
	taken        []conversationPageRow
	messageCount int
	activityRows int
	bytes        int
}

func (w *conversationPageWalk) peek() (*conversationPageRow, error) {
	message, err := w.messages.at(w.messageCount, w.before, w.visibleAfter)
	if err != nil {
		return nil, err
	}
	activity, err := w.activities.at(w.activityRows, w.before, w.visibleAfter)
	if err != nil {
		return nil, err
	}
	switch {
	case message != nil && (activity == nil || message.Sequence > activity.Sequence):
		return &conversationPageRow{
			sequence: message.Sequence, turnID: message.TurnID, message: true,
			size: len(message.Text) + len(message.DeliveryContentJson),
		}, nil
	case activity != nil:
		return &conversationPageRow{
			sequence: activity.Sequence, turnID: activity.TurnID,
			size: len(activity.Summary) + len(activity.DetailJson) + len(activity.CommandOutput) + len(activity.StreamedText),
		}, nil
	}
	return nil, nil
}

func (w *conversationPageWalk) take(row conversationPageRow) {
	w.taken = append(w.taken, row)
	w.bytes += row.size
	if row.message {
		w.messageCount++
	} else {
		w.activityRows++
	}
}

// truncate gives back every row after the first n.
func (w *conversationPageWalk) truncate(n int) {
	for _, row := range w.taken[n:] {
		w.bytes -= row.size
		if row.message {
			w.messageCount--
		} else {
			w.activityRows--
		}
	}
	w.taken = w.taken[:n]
}

// fits reports whether row stays inside pages times the activity and byte bounds.
// The first row always fits, so every page moves back by at least one row.
func (w *conversationPageWalk) fits(row *conversationPageRow, pages int) bool {
	if !row.message && w.activityRows >= pages*conversationPageMaxActivities {
		return false
	}
	return len(w.taken) == 0 || w.bytes+row.size <= pages*conversationPageMaxBytes
}

func (w *conversationPageWalk) oldest() int64 {
	if len(w.taken) == 0 {
		return w.visibleAfter
	}
	return w.taken[len(w.taken)-1].sequence
}

// conversationPage walks back from beforeSequence and returns the rows it read,
// newest-first, with the page's oldest sequence. Rows below oldest were read but
// belong to the older page.
func (s *Store) conversationPage(
	ctx context.Context,
	conversationID string,
	beforeSequence, visibleAfterSequence, limit int64,
) (messages []gen.ConversationMessage, activities []gen.ConversationActivity, oldest int64, hasMore bool, err error) {
	walk := &conversationPageWalk{
		before:       beforeSequence,
		visibleAfter: visibleAfterSequence,
		messages: &conversationPageRows[gen.ConversationMessage]{
			chunk:    limit + 1,
			sequence: func(row gen.ConversationMessage) int64 { return row.Sequence },
			read: func(before, n int64) ([]gen.ConversationMessage, error) {
				rows, err := s.qr.SelectConversationMessagesPage(ctx, gen.SelectConversationMessagesPageParams{
					ConversationID: conversationID, BeforeSequence: before, AfterSequence: visibleAfterSequence,
					PageLimit: n, PageBytes: conversationPageMaxBytes,
				})
				if err != nil {
					return nil, errors.Errorf("select message page: %w", err)
				}
				return rows, nil
			},
		},
		activities: &conversationPageRows[gen.ConversationActivity]{
			chunk:    conversationPageActivityChunk,
			sequence: func(row gen.ConversationActivity) int64 { return row.Sequence },
			read: func(before, n int64) ([]gen.ConversationActivity, error) {
				rows, err := s.qr.SelectConversationActivitiesPage(ctx, gen.SelectConversationActivitiesPageParams{
					ConversationID: conversationID, BeforeSequence: before, AfterSequence: visibleAfterSequence,
					PageLimit: n, PageBytes: conversationPageMaxBytes,
				})
				if err != nil {
					return nil, errors.Errorf("select activity page: %w", err)
				}
				return rows, nil
			},
		},
	}
	// Walk until the next row would overflow the page.
	var next *conversationPageRow
	for {
		row, err := walk.peek()
		if err != nil {
			return nil, nil, 0, false, err
		}
		if row == nil {
			break
		}
		if (row.message && int64(walk.messageCount) == limit) || !walk.fits(row, 1) {
			next = row
			break
		}
		walk.take(*row)
	}
	if next != nil {
		if next.turnID.Valid {
			// End between two turns rather than inside the one the page would
			// split. A turn larger than a whole page is left split.
			end := len(walk.taken)
			for end > 0 && walk.taken[end-1].turnID == next.turnID {
				end--
			}
			if end > 0 {
				walk.truncate(end)
			}
		}
		if err := s.extendPageToTurnPrompts(ctx, conversationID, walk, limit); err != nil {
			return nil, nil, 0, false, err
		}
		if next, err = walk.peek(); err != nil {
			return nil, nil, 0, false, err
		}
	}
	oldest = walk.oldest()
	return walk.messages.rows, walk.activities.rows, oldest, next != nil && oldest > visibleAfterSequence, nil
}

// extendPageToTurnPrompts keeps interleaved turns with their prompts. A prompt
// queued while another turn runs sits among that turn's rows, so a cut between
// two different turns can still leave a turn on the page and its prompt below
// it. The walk continues down to the earliest such prompt, checking the turns it
// picks up on the way. Reaching back may cost one more page: if the page would
// then hold more than twice limit messages or twice the activity and byte
// bounds, it keeps its original end.
func (s *Store) extendPageToTurnPrompts(ctx context.Context, conversationID string, walk *conversationPageWalk, limit int64) error {
	kept := len(walk.taken)
	from := 0
	for {
		seen := map[string]bool{}
		var turns []sql.NullString
		for _, row := range walk.taken[from:] {
			if row.turnID.Valid && !seen[row.turnID.String] {
				seen[row.turnID.String] = true
				turns = append(turns, row.turnID)
			}
		}
		from = len(walk.taken)
		if len(turns) == 0 {
			return nil
		}
		target, err := s.qr.SelectConversationEarliestTurnPrompt(ctx, gen.SelectConversationEarliestTurnPromptParams{
			ConversationID: conversationID, TurnIds: turns,
		})
		if err != nil {
			return errors.Errorf("select earliest turn prompt: %w", err)
		}
		if target <= walk.visibleAfter || target >= walk.oldest() {
			return nil
		}
		for {
			row, err := walk.peek()
			if err != nil {
				return err
			}
			if row == nil || row.sequence < target {
				break
			}
			if (row.message && int64(walk.messageCount) >= 2*limit) || !walk.fits(row, 2) {
				walk.truncate(kept)
				return nil
			}
			walk.take(*row)
		}
	}
}

// LoadConversationSnapshotPage reads a bounded slice ending immediately before
// beforeSequence. Zero starts at the live edge. limit counts messages; activities
// in between come along, within the bounds above. A page ends between two turns
// and reaches back to the prompt of every turn on it, so a turn is not shown
// without its prompt unless keeping them together would overflow the bounds.
func (s *Store) LoadConversationSnapshotPage(
	ctx context.Context,
	conversationID string,
	beforeSequence int64,
	limit int64,
) (ConversationSnapshot, error) {
	return s.loadConversationSnapshotRange(ctx, conversationID, beforeSequence, 0, limit, true)
}

// LoadConversationSnapshotRange is LoadConversationSnapshotPage with a floor:
// rows at or below afterSequence are left out, so a client that holds them reads
// only the tail. AfterSequence echoes the floor when it applied. A floor below
// the visible history is not applied, because the client then holds rows the
// conversation no longer shows and needs the whole page. HasMoreBefore with an
// applied floor means rows between the floor and OldestSequence were left out.
func (s *Store) LoadConversationSnapshotRange(
	ctx context.Context,
	conversationID string,
	beforeSequence, afterSequence int64,
	limit int64,
) (ConversationSnapshot, error) {
	return s.loadConversationSnapshotRange(ctx, conversationID, beforeSequence, afterSequence, limit, true)
}

// loadConversationSnapshotRange skips the lazy auth reconciliation write when
// reconcile is false, so read-only callers such as find stay off the writer lock.
func (s *Store) loadConversationSnapshotRange(
	ctx context.Context,
	conversationID string,
	beforeSequence, afterSequence int64,
	limit int64,
	reconcile bool,
) (ConversationSnapshot, error) {
	conv, err := s.qr.SelectConversationByID(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return ConversationSnapshot{}, ErrConversationNotFound
	}
	if err != nil {
		return ConversationSnapshot{}, errors.Errorf("select conversation %s: %w", conversationID, err)
	}

	// Targeted lazy reconciliation of legacy demands, using durable provider
	// evidence. Ordinary snapshots remain read-only and avoid the writer lock.
	if account := conversationToDomain(conv).Account; reconcile && account != nil && account.ReauthRequiredAt != nil {
		reconciled, reconcileErr := s.ReconcileConversationAuthentication(ctx, conversationID, "", "", time.Now())
		if reconcileErr != nil {
			return ConversationSnapshot{}, reconcileErr
		}
		if reconciled != nil && reconciled.ReauthRequiredAt == nil {
			conv, err = s.qr.SelectConversationByID(ctx, conversationID)
			if err != nil {
				return ConversationSnapshot{}, err
			}
		}
	}
	if limit <= 0 {
		limit = DefaultConversationPageSize
	}
	if limit > 500 {
		limit = 500
	}
	if beforeSequence <= 0 || beforeSequence > conv.LatestSequence+1 {
		beforeSequence = conv.LatestSequence + 1
	}
	visibleAfterSequence, err := s.conversationVisibleAfterSequence(ctx, conv)
	if err != nil {
		return ConversationSnapshot{}, err
	}
	// The floor bounds the rows; visibleAfterSequence alone still decides which
	// turns are visible, because a positive value there means a context reset.
	floor := visibleAfterSequence
	if afterSequence <= 0 || afterSequence < visibleAfterSequence {
		afterSequence = 0
	} else {
		floor = afterSequence
	}
	presentation := s.conversationHistoryPresentation(ctx, conversationID)
	if beforeSequence <= floor {
		snapshot := ConversationSnapshot{
			Conversation:                     conversationToDomain(conv),
			ActiveBranch:                     presentation.activeBranch,
			EditFloorSequence:                presentation.editFloorSequence,
			NativeForkAvailableAfterSequence: presentation.nativeForkAvailableAfterSequence,
			BranchPoints:                     presentation.branchPoints,
			BranchedFromEarlierMessage:       presentation.branchedFromEarlierMessage,
			OldestSequence:                   floor,
			HasMoreBefore:                    false,
			AfterSequence:                    afterSequence,
		}
		return snapshot, nil
	}
	messageRows, activityRows, oldest, hasMore, err := s.conversationPage(ctx, conversationID, beforeSequence, floor, limit)
	if err != nil {
		return ConversationSnapshot{}, err
	}

	turnRows, err := s.qr.SelectConversationTurnsPage(ctx, gen.SelectConversationTurnsPageParams{
		ConversationID: conversationID,
		OldestSequence: oldest,
		BeforeSequence: beforeSequence,
	})
	if err != nil {
		return ConversationSnapshot{}, errors.Errorf("select turn page: %w", err)
	}
	// Only the batches this page's messages belong to, not the whole history.
	batchedDeliveries := s.conversationBatchedDeliveriesInRange(ctx, conversationID, max(oldest, floor+1), beforeSequence)

	snapshot := ConversationSnapshot{
		Conversation:                     conversationToDomain(conv),
		ActiveBranch:                     presentation.activeBranch,
		EditFloorSequence:                presentation.editFloorSequence,
		NativeForkAvailableAfterSequence: presentation.nativeForkAvailableAfterSequence,
		BranchPoints:                     presentation.branchPoints,
		BranchedFromEarlierMessage:       presentation.branchedFromEarlierMessage,
		OldestSequence:                   oldest,
		HasMoreBefore:                    hasMore,
		AfterSequence:                    afterSequence,
		BatchedDeliveries:                batchedDeliveries,
	}
	for _, row := range turnRows {
		if !conversationTurnVisibleAfterSequence(row.ConversationTurn, conv, visibleAfterSequence) {
			continue
		}
		turn := turnToDomain(row.ConversationTurn)
		turn.HasRetryAttempt = row.HasRetryAttempt
		turn.HasHumanPrompt = row.HasHumanPrompt
		turn.HasEventPrompt = row.HasEventPrompt
		turn.UserPrompted = (row.HasHumanPrompt || row.HasEventPrompt) && !row.HasUnauthoredPrompt
		presentation.filterInactiveProviderTurn(&turn)
		snapshot.Turns = append(snapshot.Turns, turn)
	}
	if err := s.dropMovedAccountResets(ctx, snapshot.Turns); err != nil {
		return ConversationSnapshot{}, err
	}
	// SQL returns newest-first so LIMIT is useful; the API contract remains
	// oldest-first inside each page.
	for i := len(messageRows) - 1; i >= 0; i-- {
		if messageRows[i].Sequence >= oldest && messageRows[i].Sequence > floor {
			snapshot.Messages = append(snapshot.Messages, messageToDomain(messageRows[i]))
		}
	}
	for i := len(activityRows) - 1; i >= 0; i-- {
		if activityRows[i].Sequence >= oldest && activityRows[i].Sequence > floor {
			snapshot.Activities = append(snapshot.Activities, activityToDomain(activityRows[i]))
		}
	}
	if hasMore {
		questions, err := s.qr.SelectOpenConversationQuestions(ctx, gen.SelectOpenConversationQuestionsParams{
			ConversationID: conversationID, AfterSequence: floor, BeforeSequence: oldest,
		})
		if err != nil {
			return ConversationSnapshot{}, errors.Errorf("select open questions: %w", err)
		}
		for _, row := range questions {
			snapshot.OpenQuestions = append(snapshot.OpenQuestions, activityToDomain(row))
		}
	}
	return snapshot, nil
}

func (s *Store) conversationVisibleAfterSequence(
	ctx context.Context,
	conv gen.Conversation,
) (int64, error) {
	if conv.Scope == domain.ConversationScopeSession && conv.SessionID != nil {
		// An adopted import hides the provider's partial replay; the chat service
		// shows the import archive below it instead.
		raw, err := s.qr.GetSessionImportSource(ctx, *conv.SessionID)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil
		}
		if err != nil {
			return 0, errors.Errorf("select session %s import source: %w", *conv.SessionID, err)
		}
		if source := unmarshalImportSource(raw); source != nil {
			return source.HistoryThrough, nil
		}
		return 0, nil
	}
	// A project conversation keeps its history across orchestrators: what came
	// before a new orchestrator's "Agent context reset" stays visible above that
	// divider, read-only (the edit floor is the active branch's fork point).
	return 0, nil
}

func conversationTurnVisibleAfterSequence(row gen.ConversationTurn, conv gen.Conversation, visibleAfterSequence int64) bool {
	if conv.CurrentSessionID == nil {
		return true
	}
	if conv.Scope == domain.ConversationScopeProject && row.HandledBySessionID != "" && row.HandledBySessionID != *conv.CurrentSessionID {
		// An earlier orchestrator's turn shows once it ended; one it left open
		// is not the current orchestrator's to run. Its messages show either way.
		return row.State.Terminal()
	}
	if visibleAfterSequence <= 0 {
		return true
	}
	return row.HandledBySessionID == *conv.CurrentSessionID
}

// LoadConversationSnapshot reads a whole conversation. Items come back ordered by
// sequence so the caller never has to sort.
func (s *Store) LoadConversationSnapshot(
	ctx context.Context,
	conversationID string,
) (ConversationSnapshot, error) {
	conv, err := s.qr.SelectConversationByID(ctx, conversationID)
	if errors.Is(err, sql.ErrNoRows) {
		return ConversationSnapshot{}, ErrConversationNotFound
	}
	if err != nil {
		return ConversationSnapshot{}, errors.Errorf("select conversation %s: %w", conversationID, err)
	}

	// Targeted lazy reconciliation of legacy demands, using durable provider
	// evidence. Ordinary snapshots remain read-only and avoid the writer lock.
	if account := conversationToDomain(conv).Account; account != nil && account.ReauthRequiredAt != nil {
		reconciled, reconcileErr := s.ReconcileConversationAuthentication(ctx, conversationID, "", "", time.Now())
		if reconcileErr != nil {
			return ConversationSnapshot{}, reconcileErr
		}
		if reconciled != nil && reconciled.ReauthRequiredAt == nil {
			conv, err = s.qr.SelectConversationByID(ctx, conversationID)
			if err != nil {
				return ConversationSnapshot{}, err
			}
		}
	}

	turnRows, err := s.qr.SelectConversationTurns(ctx, conversationID)
	if err != nil {
		return ConversationSnapshot{}, errors.Errorf("select turns: %w", err)
	}
	retriedSources, err := s.conversationRetriedSources(ctx, conversationID)
	if err != nil {
		return ConversationSnapshot{}, err
	}
	turnPrompts, err := s.conversationTurnPrompts(ctx, conversationID)
	if err != nil {
		return ConversationSnapshot{}, err
	}
	// Messages and activities exclude anything attached to a rolled-back turn: the
	// agent has forgotten those, and a timeline that still showed them would be
	// describing a conversation the agent is not in.
	messageRows, err := s.qr.SelectConversationMessages(ctx, conversationID)
	if err != nil {
		return ConversationSnapshot{}, errors.Errorf("select messages: %w", err)
	}
	activityRows, err := s.qr.SelectConversationActivities(ctx, conversationID)
	if err != nil {
		return ConversationSnapshot{}, errors.Errorf("select activities: %w", err)
	}

	batchedDeliveries := s.conversationBatchedDeliveries(ctx, conversationID)

	presentation := s.conversationHistoryPresentation(ctx, conversationID)
	snapshot := ConversationSnapshot{
		Conversation:                     conversationToDomain(conv),
		ActiveBranch:                     presentation.activeBranch,
		EditFloorSequence:                presentation.editFloorSequence,
		NativeForkAvailableAfterSequence: presentation.nativeForkAvailableAfterSequence,
		BranchPoints:                     presentation.branchPoints,
		BranchedFromEarlierMessage:       presentation.branchedFromEarlierMessage,
		BatchedDeliveries:                batchedDeliveries,
	}
	for _, row := range turnRows {
		turn := turnToDomain(row)
		turn.HasRetryAttempt = retriedSources[turn.ID]
		prompts := turnPrompts[turn.ID]
		turn.HasHumanPrompt, turn.HasEventPrompt = prompts.human, prompts.event
		turn.UserPrompted = (prompts.human || prompts.event) && !prompts.unauthored
		presentation.filterInactiveProviderTurn(&turn)
		snapshot.Turns = append(snapshot.Turns, turn)
	}
	if err := s.dropMovedAccountResets(ctx, snapshot.Turns); err != nil {
		return ConversationSnapshot{}, err
	}
	for _, row := range messageRows {
		snapshot.Messages = append(snapshot.Messages, messageToDomain(row))
	}
	for _, row := range activityRows {
		snapshot.Activities = append(snapshot.Activities, activityToDomain(row))
	}
	return snapshot, nil
}

func (s *Store) dropMovedAccountResets(ctx context.Context, turns []domain.ConversationTurn) error {
	for i := range turns {
		limit := turns[i].UsageLimit
		if limit == nil || limit.ResetsAt == nil {
			continue
		}
		changed, err := sessionAgentAccountChangedSince(ctx, s.qr, turns[i].HandledBySessionID, turns[i].RequestedAt)
		if err != nil {
			return errors.Errorf("read turn account binding: %w", err)
		}
		if changed {
			limit.ResetsAt = nil
		}
	}
	return nil
}

func (s *Store) conversationRetriedSources(ctx context.Context, conversationID string) (map[string]bool, error) {
	rows, err := s.qr.SelectConversationRetriedSourceTurnIDs(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("select retried conversation sources: %w", err)
	}
	sources := make(map[string]bool, len(rows))
	for _, sourceTurnID := range rows {
		sources[sourceTurnID] = true
	}
	return sources, nil
}

type turnPromptFacts struct{ human, event, unauthored bool }

func (s *Store) conversationTurnPrompts(ctx context.Context, conversationID string) (map[string]turnPromptFacts, error) {
	rows, err := s.qr.SelectConversationPromptOrigins(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("select conversation prompt origins: %w", err)
	}
	turns := make(map[string]turnPromptFacts, len(rows))
	for _, row := range rows {
		prompts := turns[row.TurnID]
		event := row.Origin == domain.MessageOriginAutomation
		prompts.human = prompts.human || !event
		prompts.event = prompts.event || event
		prompts.unauthored = prompts.unauthored || (event && row.AuthoredByUser == 0)
		turns[row.TurnID] = prompts
	}
	return turns, nil
}

type conversationHistoryPresentation struct {
	activeBranch                     domain.ConversationBranch
	activeProviderScopeID            string
	activeProviderBindingID          string
	editFloorSequence                int64
	nativeForkAvailableAfterSequence int64
	branchProviderScopes             map[string]string
	branchPoints                     []domain.ConversationBranchPoint
	branchedFromEarlierMessage       bool
}

func (p conversationHistoryPresentation) filterInactiveProviderTurn(turn *domain.ConversationTurn) {
	if p.activeProviderScopeID == "" || turn.BranchID == "" {
		return
	}
	providerScopeID, known := p.branchProviderScopes[turn.BranchID]
	if known && providerScopeID != p.activeProviderScopeID {
		// The opaque id remains durable in SQLite, but exposing it on the active
		// snapshot would draw rollback/edit controls that the current provider can
		// never honor.
		turn.ProviderTurnID = ""
	}
}

// conversationHistoryPresentation scopes edit affordances to the provider that
// currently owns the conversation. Provider boundaries are parented lineage
// nodes, but unlike an edit branch they replace no human prompt.
func (s *Store) conversationHistoryPresentation(
	ctx context.Context,
	conversationID string,
) conversationHistoryPresentation {
	branches, err := s.ConversationBranches(ctx, conversationID)
	if err != nil {
		return conversationHistoryPresentation{}
	}
	presentation := conversationHistoryPresentation{
		branchProviderScopes: make(map[string]string, len(branches)),
	}
	for _, branch := range branches {
		presentation.branchProviderScopes[branch.ID] = branch.ProviderScopeID
		if branch.Active {
			presentation.activeBranch = branch
			presentation.activeProviderScopeID = branch.ProviderScopeID
			presentation.activeProviderBindingID = branch.ProviderBindingID
			presentation.branchedFromEarlierMessage =
				branch.ParentBranchID != "" && branch.ReplacedTurnID != ""
		}
	}
	if sequence, queryErr := s.qr.SelectConversationNativeForkAvailableAfterSequence(ctx, conversationID); queryErr == nil {
		presentation.nativeForkAvailableAfterSequence = sequence
	}
	for _, branch := range branches {
		if branch.ID == presentation.activeProviderBindingID {
			presentation.editFloorSequence = branch.ForkAfterSequence
			break
		}
	}
	presentation.branchPoints = conversationBranchPointsForProviderBinding(
		branches, presentation.activeProviderBindingID)
	return presentation
}

func conversationBranchPointsForProviderBinding(
	branches []domain.ConversationBranch,
	activeProviderBindingID string,
) []domain.ConversationBranchPoint {
	type groupKey struct {
		sourceBranchID string
		replacedTurnID string
	}
	type member struct {
		branchID string
		turnID   string
	}
	groups := make(map[groupKey][]member)
	groupByReplacement := make(map[string]groupKey)
	order := make([]groupKey, 0)
	for _, branch := range branches {
		if branch.ProviderBindingID != activeProviderBindingID ||
			branch.ParentBranchID == "" || branch.ReplacedTurnID == "" || branch.ReplacementTurnID == "" {
			continue
		}
		key := groupKey{sourceBranchID: branch.ParentBranchID, replacedTurnID: branch.ReplacedTurnID}
		if existing, ok := groupByReplacement[branch.ReplacedTurnID]; ok {
			key = existing
		}
		if _, exists := groups[key]; !exists {
			order = append(order, key)
			groups[key] = []member{{branchID: key.sourceBranchID, turnID: key.replacedTurnID}}
		}
		groups[key] = append(groups[key], member{branchID: branch.ID, turnID: branch.ReplacementTurnID})
		groupByReplacement[branch.ReplacementTurnID] = key
	}

	points := make([]domain.ConversationBranchPoint, 0, len(branches))
	for _, key := range order {
		members := groups[key]
		for index, current := range members {
			point := domain.ConversationBranchPoint{
				TurnID: current.turnID, Position: index + 1, Total: len(members),
			}
			if index > 0 {
				point.PreviousBranchID = members[index-1].branchID
			}
			if index+1 < len(members) {
				point.NextBranchID = members[index+1].branchID
			}
			points = append(points, point)
		}
	}
	return points
}

/* ---- helpers ---------------------------------------------------------- */

// turnIDFor resolves a provider turn id to AO's turn id, or nil when the turn is
// unknown. An item with no turn still belongs in the timeline, so an unresolved
// lookup is not an error.
func (s *Store) turnIDFor(ctx context.Context, conversationID, providerTurnID string) sql.NullString {
	if providerTurnID == "" {
		return sql.NullString{}
	}
	row, err := s.conversationReader(ctx).SelectConversationTurnByProviderID(ctx,
		gen.SelectConversationTurnByProviderIDParams{
			ConversationID: conversationID,
			ProviderTurnID: providerTurnID,
		})
	if err != nil {
		return sql.NullString{}
	}
	return sql.NullString{String: row.ID, Valid: true}
}

func conversationToDomain(row gen.Conversation) domain.ConversationRecord {
	rec := domain.ConversationRecord{
		ID:             row.ID,
		Scope:          row.Scope,
		ProjectID:      projectIDValue(row.ProjectID),
		ActiveBranchID: row.ActiveBranchID,
		LatestSequence: row.LatestSequence,
		Settings: domain.ConversationSettings{
			Model:           row.Model.String,
			ReasoningEffort: row.ReasoningEffort.String,
			ApprovalMode:    domain.PermissionMode(row.ApprovalMode.String),
			OpenCodeMode:    row.OpencodeMode,

			AutoCompactWindow: row.AutoCompactWindow,
		},
		ProviderTitle: row.ProviderTitle,
		AppliedTitle:  row.AppliedTitle,
		CreatedAt:     row.CreatedAt,
		UpdatedAt:     row.UpdatedAt,
	}
	if row.CurrentSessionID != nil {
		rec.SessionID = *row.CurrentSessionID
	}
	if row.ReplacedApprovalMode.Valid {
		replaced := domain.PermissionMode(row.ReplacedApprovalMode.String)
		rec.ReplacedApprovalMode = &replaced
	}
	rec.Usage = usageFromRow(row)
	rec.RateLimits = rateLimitsFromRow(row)
	if row.CompactedAt.Valid {
		compacted := row.CompactedAt.Time
		rec.CompactedAt = &compacted
	}
	rec.ModelReroute = decodeJSONColumn[domain.ConversationModelReroute](row.ModelRerouteJson)
	rec.Account = decodeJSONColumn[domain.ConversationAccount](row.AccountJson)
	if rec.Account != nil && rec.Account.AuthenticationState == "" {
		rec.Account.AuthenticationState = "unknown"
		if rec.Account.ReauthRequiredAt != nil {
			rec.Account.AuthenticationState = "required"
		}
	}
	rec.ThreadState = decodeJSONColumn[domain.ConversationThreadState](row.ThreadStateJson)
	if servers := decodeJSONColumn[[]domain.ConversationMCPServer](row.McpServersJson); servers != nil {
		rec.MCPServers = *servers
	}
	return rec
}

func conversationBranchToDomain(row gen.SelectConversationBranchRow) domain.ConversationBranch {
	return domain.ConversationBranch{
		ID:                     row.ID,
		ConversationID:         row.ConversationID,
		SessionID:              domain.SessionID(row.SessionID.String),
		ProviderConversationID: row.ProviderConversationID,
		ParentBranchID:         row.ParentBranchID.String,
		ForkAfterTurnID:        row.ForkAfterTurnID.String,
		ReplacedTurnID:         row.ReplacedTurnID.String,
		ReplacementTurnID:      row.ReplacementTurnID.String,
		ForkAfterSequence:      row.ForkAfterSequence,
		Strategy:               domain.NormalizeConversationBranchStrategy(domain.ConversationBranchStrategy(row.Strategy)),
		ReplayCutoffSequence:   row.ReplayCutoffSequence,
		ReplayTruncated:        row.ReplayTruncated != 0,
		ProviderBindingID:      row.ProviderBindingID,
		ProviderScopeID:        row.EffectiveProviderScopeID,
		ProviderIDsScoped:      row.ProviderIdsScoped != 0,
		Active:                 row.Active,
		CreatedAt:              row.CreatedAt,
		HandoffNote:            row.HandoffNote,
	}
}

func conversationBranchListToDomain(row gen.SelectConversationBranchesRow) domain.ConversationBranch {
	return domain.ConversationBranch{
		ID:                     row.ID,
		ConversationID:         row.ConversationID,
		SessionID:              domain.SessionID(row.SessionID.String),
		ProviderConversationID: row.ProviderConversationID,
		ParentBranchID:         row.ParentBranchID.String,
		ForkAfterTurnID:        row.ForkAfterTurnID.String,
		ReplacedTurnID:         row.ReplacedTurnID.String,
		ReplacementTurnID:      row.ReplacementTurnID.String,
		ForkAfterSequence:      row.ForkAfterSequence,
		Strategy:               domain.NormalizeConversationBranchStrategy(domain.ConversationBranchStrategy(row.Strategy)),
		ReplayCutoffSequence:   row.ReplayCutoffSequence,
		ReplayTruncated:        row.ReplayTruncated != 0,
		ProviderBindingID:      row.ProviderBindingID,
		ProviderScopeID:        row.EffectiveProviderScopeID,
		ProviderIDsScoped:      row.ProviderIdsScoped != 0,
		Active:                 row.Active,
		CreatedAt:              row.CreatedAt,
		HandoffNote:            row.HandoffNote,
	}
}

// decodeJSONColumn reads one of the conversation's latest-wins JSON columns.
//
// A payload this build cannot parse yields nil rather than a zero value, which
// matters because nil is how a reader learns the provider never reported. A
// half-decoded account or thread state would be worse than none: only the first
// looks authoritative.
func decodeJSONColumn[T any](column sql.NullString) *T {
	if !column.Valid || column.String == "" {
		return nil
	}
	var value T
	if err := json.Unmarshal([]byte(column.String), &value); err != nil {
		return nil
	}
	return &value
}

// usageFromRow returns nil when the provider never reported, so a client can tell
// "no usage yet" from "a conversation using zero tokens" -- the second cannot
// happen, and showing an empty meter for the first would be a claim AO has not
// earned.
func usageFromRow(row gen.Conversation) *domain.ConversationUsage {
	if !row.ContextUsed.Valid && !row.UsageTotalTokens.Valid && !row.UsageCost.Valid {
		return nil
	}
	usage := &domain.ConversationUsage{
		ContextUsed:   row.ContextUsed.Int64,
		ContextWindow: row.ContextWindow.Int64,
		InputTokens:   row.UsageInputTokens.Int64,
		OutputTokens:  row.UsageOutputTokens.Int64,
		CachedTokens:  row.UsageCachedTokens.Int64,
		TotalTokens:   row.UsageTotalTokens.Int64,
		Currency:      row.UsageCurrency.String,
	}
	if row.UsageCost.Valid {
		cost := row.UsageCost.Float64
		usage.Cost = &cost
	}
	return usage
}

func nullableCost(value *float64) sql.NullFloat64 {
	if value == nil {
		return sql.NullFloat64{}
	}
	return sql.NullFloat64{Float64: *value, Valid: true}
}

// rateLimitsFromRow reconstitutes the quota position, restoring the port's
// negative "not reported" convention for a window the provider omitted.
func rateLimitsFromRow(row gen.Conversation) *domain.ConversationRateLimits {
	if !row.RateLimitPrimaryPercent.Valid && !row.RateLimitSecondaryPercent.Valid {
		return nil
	}
	limits := &domain.ConversationRateLimits{
		PrimaryUsedPercent:       -1,
		SecondaryUsedPercent:     -1,
		PrimaryResetsInSeconds:   row.RateLimitPrimaryResetsIn.Int64,
		SecondaryResetsInSeconds: row.RateLimitSecondaryResetsIn.Int64,
		PlanLabel:                row.RateLimitPlan.String,
	}
	if row.RateLimitPrimaryPercent.Valid {
		limits.PrimaryUsedPercent = row.RateLimitPrimaryPercent.Float64
	}
	if row.RateLimitSecondaryPercent.Valid {
		limits.SecondaryUsedPercent = row.RateLimitSecondaryPercent.Float64
	}
	return limits
}

func turnToDomain(row gen.ConversationTurn) domain.ConversationTurn {
	turn := domain.ConversationTurn{
		ID:                 row.ID,
		ConversationID:     row.ConversationID,
		BranchID:           row.BranchID,
		HandledBySessionID: row.HandledBySessionID,
		ProviderTurnID:     row.ProviderTurnID,
		Model:              row.Model,
		ReasoningEffort:    row.ReasoningEffort,
		ProviderInputText:  row.ProviderInputText,
		State:              row.State,
		ErrorMessage:       row.ErrorMessage,
		FailureCode:        domain.ConversationFailureCode(row.FailureCode),
		RequestedAt:        row.RequestedAt,
		ProviderSwitchJSON: row.ProviderSwitchJson,

		DeliveredWithTurnID: row.PromotedToTurnID.String,
	}
	if row.RetryOfTurnID.Valid {
		turn.RetryOfTurnID = row.RetryOfTurnID.String
	}
	if row.ReleasedAfterSequence.Valid {
		turn.ReleasedAfterSequence = row.ReleasedAfterSequence.Int64
	}
	if row.ReleasedRank.Valid {
		turn.ReleasedRank = row.ReleasedRank.Int64
	}
	if row.StartedAt.Valid {
		started := row.StartedAt.Time
		turn.StartedAt = &started
	}
	switch end := domain.ConversationQueueEnd(row.FailureCode); end {
	case domain.ConversationQueueEndNeverSent, domain.ConversationQueueEndWithdrawn, domain.ConversationQueueEndUnconfirmed:
		turn.QueueEnd, turn.FailureCode = end, ""
	}
	if row.CompletedAt.Valid {
		completed := row.CompletedAt.Time
		turn.CompletedAt = &completed
	}
	if turn.State == domain.TurnStateFailed {
		turn.UsageLimit = domain.ParseConversationUsageLimit(turn.ErrorMessage, turn.CompletedAt)
		if turn.UsageLimit != nil {
			if row.UsageLimitResetsAt.Valid {
				reset := row.UsageLimitResetsAt.Time
				turn.UsageLimit.ResetsAt = &reset
			}
			turn.UsageLimit.AutoResume = row.UsageLimitAutoResume != 0
			turn.UsageLimit.ResumeError = row.UsageLimitResumeError
			turn.UsageLimit.ArmVersion = row.UsageLimitArmVersion
			turn.UsageLimit.RequiresVerification = row.UsageLimitRequiresVerification != 0
		}
	}
	if row.DiffJson != "" {
		var diff domain.ConversationTurnDiff
		// A payload this build cannot parse is dropped rather than surfaced half
		// decoded: a diff summary that lists some of the files is worse than one
		// that admits it has nothing, because only the first looks authoritative.
		if err := json.Unmarshal([]byte(row.DiffJson), &diff); err == nil {
			turn.Diff = &diff
		}
	}
	if row.RolledBackAt.Valid {
		rolledBack := row.RolledBackAt.Time
		turn.RolledBackAt = &rolledBack
	}
	if row.ArtifactsJson != "" {
		var artifacts domain.ConversationTurnArtifacts
		// Dropped whole when unreadable, like the diff: a partial list would look complete.
		if err := json.Unmarshal([]byte(row.ArtifactsJson), &artifacts); err == nil && len(artifacts.Files) > 0 {
			turn.Artifacts = &artifacts
		}
	}
	if row.QuickRepliesJson != "" {
		var quick domain.ConversationQuickReplies
		if err := json.Unmarshal([]byte(row.QuickRepliesJson), &quick); err == nil && len(quick.Replies) > 0 {
			turn.QuickReplies = &quick
		}
	}
	if row.PlanJson != "" {
		var plan domain.ConversationPlan
		// Dropped rather than surfaced half decoded, the same rule the diff follows: a
		// plan showing some of its steps is worse than one that admits it has nothing,
		// because only the first looks like the agent's actual plan.
		if err := json.Unmarshal([]byte(row.PlanJson), &plan); err == nil {
			turn.Plan = &plan
		}
	}
	return turn
}

func senderHostOf(hostID, sessionID, projectID string) domain.SenderHost {
	return domain.SenderHost{HostID: hostID, SessionID: sessionID, ProjectID: projectID}
}

func messageToDomain(row gen.ConversationMessage) domain.ConversationMessage {
	msg := domain.ConversationMessage{
		ID:                  row.ID,
		ConversationID:      row.ConversationID,
		Sequence:            row.Sequence,
		Revision:            row.Revision,
		Role:                row.Role,
		Origin:              row.Origin,
		Text:                row.Text,
		Streaming:           row.Streaming != 0,
		ProviderItemID:      row.ProviderItemID,
		ClientMessageID:     row.ClientMessageID,
		ClientPayloadHash:   row.ClientPayloadHash.String,
		DeliveryContentJSON: row.DeliveryContentJson,
		Continuation:        row.Continuation != 0,
		AuthoredByUser:      row.AuthoredByUser != 0,
		SenderSessionID:     row.SenderSessionID,
		SenderProjectID:     row.SenderProjectID,
		SenderDisplayName:   row.SenderDisplayName,
		SenderHost:          senderHostOf(row.SenderHostID, row.SenderHostSessionID, row.SenderHostProjectID),
		CreatedAt:           row.CreatedAt,
		UpdatedAt:           row.UpdatedAt,
	}
	if row.TurnID.Valid {
		msg.TurnID = row.TurnID.String
	}
	return msg
}

func activityToDomain(row gen.ConversationActivity) domain.ConversationActivity {
	activity := domain.ConversationActivity{
		ID:                     row.ID,
		ConversationID:         row.ConversationID,
		Sequence:               row.Sequence,
		Revision:               row.Revision,
		Kind:                   row.Kind,
		Status:                 row.Status,
		Summary:                row.Summary,
		RequestID:              row.RequestID,
		ProviderItemID:         row.ProviderItemID,
		CreatedAt:              row.CreatedAt,
		UpdatedAt:              row.UpdatedAt,
		CommandOutput:          row.CommandOutput,
		CommandOutputTruncated: row.CommandOutputTruncated != 0,
		StreamedText:           row.StreamedText,
		StreamedTextTruncated:  row.StreamedTextTruncated != 0,
	}
	if row.TurnID.Valid {
		activity.TurnID = row.TurnID.String
	}
	if row.DetailJson != "" && json.Valid([]byte(row.DetailJson)) {
		activity.Detail = []byte(row.DetailJson)
	}
	return activity
}

// ProviderEventsSince reads the raw provider-event archive forward from an id.
// This is the recovery path: when a projection turns out to be wrong, these rows
// are the only account of what the provider actually said.
func (s *Store) ProviderEventsSince(
	ctx context.Context,
	conversationID string,
	afterID int64,
	limit int64,
) ([]gen.ConversationProviderEvent, error) {
	rows, err := s.qr.SelectConversationProviderEvents(ctx,
		gen.SelectConversationProviderEventsParams{
			ConversationID: conversationID,
			ID:             afterID,
			PageLimit:      limit,
		})
	if err != nil {
		return nil, errors.Errorf("select provider events for %s: %w", conversationID, err)
	}
	return rows, nil
}

// PruneProviderEvents settles the rows received before before in the next
// window of archive rows after afterID. It deletes rows no replay can bring
// back, empties the payloads of the rest, and returns the id of the window's
// last old row to continue from; it returns afterID when the window has none.
func (s *Store) PruneProviderEvents(ctx context.Context, afterID int64, before time.Time, window int64) (next, deleted int64, err error) {
	end, err := s.qr.SelectProviderEventWindowEnd(ctx, gen.SelectProviderEventWindowEndParams{
		AfterID: afterID, WindowRows: window, Before: before.UTC(),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return afterID, 0, nil
	}
	if err != nil {
		return afterID, 0, errors.Errorf("read provider event window: %w", err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "prune provider events", func(q *gen.Queries) error {
		if deleted, err = q.DeleteSettledProviderEvents(ctx, gen.DeleteSettledProviderEventsParams{AfterID: afterID, ThroughID: end, Before: before.UTC()}); err != nil {
			return err
		}
		_, err = q.ClearSettledProviderEventPayloads(ctx, gen.ClearSettledProviderEventPayloadsParams{AfterID: afterID, ThroughID: end, Before: before.UTC()})
		return err
	})
	if err != nil {
		return afterID, 0, err
	}
	return end, deleted, nil
}

type steerRetryInput struct {
	Text                       string              `json:"text"`
	Content                    []ports.ChatContent `json:"content"`
	ProviderInputText          string              `json:"providerInputText"`
	ProviderInputContent       []ports.ChatContent `json:"providerInputContent"`
	ProviderInputCaptured      bool                `json:"providerInputCaptured"`
	ProviderInputStoredOnTurn  bool                `json:"providerInputStoredOnTurn"`
	ProviderInputSourceTurnIDs []string            `json:"providerInputSourceTurnIds"`
}

type retryProviderInputItem struct {
	Text         string `json:"text"`
	ContentStart int    `json:"contentStart,omitempty"`
	ContentCount int    `json:"contentCount,omitempty"`
}

// RetryPrompt returns the durable prompt of a failed turn, for
// re-dispatching it as a new turn. The content is loaded from AO's own rows
// rather than from a client request that could be stale or substituted.
func (s *Store) RetryPrompt(ctx context.Context, conversationID, turnID string) (domain.RetryPrompt, error) {
	return s.turnPrompt(ctx, conversationID, turnID, domain.TurnStateFailed)
}

// RunningTurnPrompt is RetryPrompt for a turn still running, without the user's messages it has not taken.
func (s *Store) RunningTurnPrompt(ctx context.Context, conversationID, turnID string) (domain.RetryPrompt, error) {
	return s.turnPrompt(ctx, conversationID, turnID, domain.TurnStateRunning)
}

// UserSteeredTurn reports whether the user's own message joined the turn while it ran, or one it was sent again from.
func (s *Store) UserSteeredTurn(ctx context.Context, turnID string) (bool, error) {
	for seen := map[string]bool{}; turnID != "" && !seen[turnID]; {
		seen[turnID] = true
		sequence, err := s.qr.SelectTurnFirstUserSteerSequence(ctx, nullableString(turnID))
		if err != nil {
			return false, errors.Errorf("read user steer of turn %s: %w", turnID, err)
		}
		if sequence > 0 {
			return true, nil
		}
		turn, err := s.TurnByID(ctx, turnID)
		if errors.Is(err, domain.ErrNoConversationTurn) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		turnID = turn.RetryOfTurnID
	}
	return false, nil
}

// turnPrompt is what a turn was asked, to send it again.
func (s *Store) turnPrompt(ctx context.Context, conversationID, turnID string, state domain.TurnState) (domain.RetryPrompt, error) {
	prompt, err := s.sentTurnPrompt(ctx, conversationID, turnID, state)
	prompt.Text = domain.WithoutSlackReply(prompt.Text)
	prompt.ProviderInputText = domain.WithoutSlackReply(prompt.ProviderInputText)
	return prompt, err
}

func (s *Store) sentTurnPrompt(ctx context.Context, conversationID, turnID string, state domain.TurnState) (domain.RetryPrompt, error) {
	row, err := s.qr.SelectRetryableConversationPrompt(ctx, gen.SelectRetryableConversationPromptParams{
		ID: turnID, ConversationID: conversationID, State: state,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.RetryPrompt{}, errors.Errorf("%w: %s", domain.ErrNoConversationTurn, turnID)
	}
	if err != nil {
		return domain.RetryPrompt{}, errors.Errorf("read retry prompt %s: %w", turnID, err)
	}
	prompt := domain.RetryPrompt{
		Continuation:        row.Continuation != 0,
		Text:                row.Text,
		ProviderInputText:   row.ProviderInputText,
		Origin:              row.Origin,
		AuthoredByUser:      row.AuthoredByUser != 0,
		DeliveryContentJSON: row.DeliveryContentJson,
		ActiveLineage:       row.ActiveLineage,
	}
	activityDetails, err := s.qr.SelectConversationSteerRetryInputs(ctx, gen.SelectConversationSteerRetryInputsParams{
		ConversationID: conversationID, TurnID: sql.NullString{String: turnID, Valid: true},
	})
	if err != nil {
		return domain.RetryPrompt{}, errors.Errorf("read steer inputs %s: %w", turnID, err)
	}
	if prompt.ProviderInputText == "" && len(activityDetails) == 0 {
		return prompt, nil
	}
	steers := make([]steerRetryInput, 0, len(activityDetails))
	steeredSourceIDs := make(map[string]bool)
	returning := make(map[string]bool)
	if state == domain.TurnStateRunning {
		userSteers, err := s.qr.SelectTurnUserSteers(ctx, gen.SelectTurnUserSteersParams{
			ConversationID: conversationID, TurnID: nullableString(turnID),
		})
		if err != nil {
			return domain.RetryPrompt{}, errors.Errorf("read user steers of turn %s: %w", turnID, err)
		}
		for _, steer := range userSteers {
			if steer.Held != 0 {
				returning[steer.SourceTurnID] = true
			}
		}
	}
	initialText := prompt.Text
	initialWasRendered := prompt.ProviderInputText != ""
	if initialWasRendered {
		initialText = prompt.ProviderInputText
	}
	for _, detail := range activityDetails {
		var steer steerRetryInput
		if err := json.Unmarshal([]byte(detail), &steer); err != nil {
			return domain.RetryPrompt{}, errors.Errorf("decode steer input %s: %w", turnID, err)
		}
		if steer.ProviderInputStoredOnTurn && steer.ProviderInputText == prompt.ProviderInputText {
			// Older turns could save the first batch steer in this field instead of
			// the opening input. Its activity still identifies that steer.
			initialText = prompt.Text
			initialWasRendered = false
		}
		if steer.ProviderInputCaptured {
			for _, id := range steer.ProviderInputSourceTurnIDs {
				steeredSourceIDs[id] = true
			}
			if slices.ContainsFunc(steer.ProviderInputSourceTurnIDs, func(id string) bool { return returning[id] }) {
				continue
			}
		}
		steers = append(steers, steer)
	}
	blocks, err := s.qr.SelectConversationProviderInputContent(ctx, gen.SelectConversationProviderInputContentParams{
		ConversationID: conversationID, TurnID: turnID,
	})
	if err != nil {
		return domain.RetryPrompt{}, errors.Errorf("read provider input content %s: %w", turnID, err)
	}
	var content []ports.ChatContent
	for _, block := range blocks {
		if steeredSourceIDs[block.SourceTurnID] || block.DeliveryContentJson == "" {
			continue
		}
		var items []ports.ChatContent
		if err := json.Unmarshal([]byte(block.DeliveryContentJson), &items); err != nil {
			return domain.RetryPrompt{}, errors.Errorf("decode provider input content %s: %w", turnID, err)
		}
		for _, item := range items {
			if initialWasRendered && ((item.Type == "excerpt" && item.Excerpt != nil) || (item.Type == "text" && item.Internal)) {
				continue
			}
			content = append(content, item)
		}
	}
	if len(steers) > 0 {
		inputs := []retryProviderInputItem{{Text: initialText, ContentCount: len(content)}}
		for _, steer := range steers {
			text := steer.Text
			blocks := steer.Content
			if steer.ProviderInputText != "" {
				text = steer.ProviderInputText
			}
			if steer.ProviderInputCaptured {
				blocks = steer.ProviderInputContent
			}
			inputs = append(inputs, retryProviderInputItem{
				Text: text, ContentStart: len(content), ContentCount: len(blocks),
			})
			content = append(content, blocks...)
		}
		encoded, err := json.Marshal(inputs)
		if err != nil {
			return domain.RetryPrompt{}, errors.Errorf("encode provider inputs %s: %w", turnID, err)
		}
		prompt.ProviderInputText = "Orchestrator prior provider inputs in order. Each JSON item is one complete input; content blocks follow contentStart and contentCount indices.\n" + string(encoded)
	}
	prompt.DeliveryContentJSON = ""
	if len(content) > 0 {
		encoded, err := json.Marshal(content)
		if err != nil {
			return domain.RetryPrompt{}, errors.Errorf("encode provider input content %s: %w", turnID, err)
		}
		prompt.DeliveryContentJSON = string(encoded)
	}
	return prompt, nil
}

// RetryTurnIDForSource returns the retry attempt already linked to a source.
func (s *Store) RetryTurnIDForSource(ctx context.Context, conversationID, sourceTurnID string) (string, bool, error) {
	row, err := s.qr.SelectConversationRetryTurnIDBySource(ctx, gen.SelectConversationRetryTurnIDBySourceParams{
		ConversationID: conversationID,
		RetryOfTurnID:  sql.NullString{String: sourceTurnID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return row, true, nil
}

// ErrQueuedEditDeliveryConflict is domain.ErrQueuedEditDeliveryConflict.
var ErrQueuedEditDeliveryConflict = domain.ErrQueuedEditDeliveryConflict

// QueuedEditDelivery finds the fingerprint of an atomically accepted queue edit.
func (s *Store) QueuedEditDelivery(ctx context.Context, conversationID, clientMessageID string) (string, bool, error) {
	hash, err := s.conversationReader(ctx).SelectConversationQueuedEditDelivery(ctx,
		gen.SelectConversationQueuedEditDeliveryParams{ConversationID: conversationID, ClientMessageID: clientMessageID})
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	return hash, err == nil, err
}

func reserveConversationDelivery[Row, Delivery any](
	ctx context.Context,
	s *Store,
	insert func(context.Context) (int64, error),
	load func(context.Context) (Row, error),
	toDomain func(Row) Delivery,
	insertError, loadError string,
) (delivery Delivery, created bool, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := insert(ctx)
	if err != nil {
		return delivery, false, errors.Errorf("%s: %w", insertError, err)
	}
	row, err := load(ctx)
	if err != nil {
		return delivery, false, errors.Errorf("%s: %w", loadError, err)
	}
	return toDomain(row), rows == 1, nil
}

// EditDelivery loads the durable outcome for one caller-owned inline edit key.
func (s *Store) EditDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
) (domain.ConversationEditDelivery, bool, error) {
	row, err := s.conversationReader(ctx).SelectConversationEditDelivery(ctx,
		gen.SelectConversationEditDeliveryParams{
			ConversationID: conversationID, ClientMessageID: clientMessageID,
		})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationEditDelivery{}, false, nil
	}
	if err != nil {
		return domain.ConversationEditDelivery{}, false,
			errors.Errorf("select edit delivery %s: %w", clientMessageID, err)
	}
	return editDeliveryToDomain(row), true, nil
}

// ReserveEditDelivery claims a client handle before anchor lookup or provider
// I/O. created is false when another request already owns the handle.
func (s *Store) ReserveEditDelivery(
	ctx context.Context,
	conversationID, clientMessageID, requestJSON string,
	now time.Time,
) (delivery domain.ConversationEditDelivery, created bool, err error) {
	return reserveConversationDelivery(
		ctx,
		s,
		func(ctx context.Context) (int64, error) {
			return s.qw.InsertConversationEditDeliveryReservation(ctx,
				gen.InsertConversationEditDeliveryReservationParams{
					ConversationID: conversationID, ClientMessageID: clientMessageID,
					RequestJson: requestJSON, CreatedAt: now,
				})
		},
		func(ctx context.Context) (gen.ConversationEditDelivery, error) {
			return s.qw.SelectConversationEditDelivery(ctx,
				gen.SelectConversationEditDeliveryParams{
					ConversationID: conversationID, ClientMessageID: clientMessageID,
				})
		},
		editDeliveryToDomain,
		"reserve edit delivery "+clientMessageID,
		"read edit delivery reservation "+clientMessageID,
	)
}

// RecoverCompletedEditDelivery uses provider completion as proof of acceptance.
// A queued, bound, or failed turn alone does not prove provider execution.
func (s *Store) RecoverCompletedEditDelivery(ctx context.Context, conversationID, clientMessageID string, now time.Time) error {
	row, err := s.conversationReader(ctx).SelectCompletedEditReplacement(ctx, gen.SelectCompletedEditReplacementParams{
		ConversationID: conversationID, ClientMessageID: clientMessageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return errors.Errorf("load completed edit replacement: %w", err)
	}
	turn := turnToDomain(row.ConversationTurn)
	return s.CompleteEditDelivery(ctx, conversationID, clientMessageID, row.ParentBranchID.String, turn.BranchID, turn, now)
}

// BeginEditProviderWork fences retries before any provider operation can occur.
func (s *Store) BeginEditProviderWork(ctx context.Context, conversationID, clientMessageID, generation string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.BeginConversationEditProviderWork(ctx, gen.BeginConversationEditProviderWorkParams{
		ConversationID: conversationID, ClientMessageID: clientMessageID, Generation: generation,
	})
	if err != nil {
		return errors.Errorf("begin edit provider work: %w", err)
	}
	if rows != 1 {
		return errors.New("edit provider work already started or controller replaced")
	}
	return nil
}

// CompleteEditDelivery attaches the replacement turn to its branch and records
// the replayable accepted result in one transaction. A crash cannot publish one
// fact without the other.
func (s *Store) CompleteEditDelivery(
	ctx context.Context,
	conversationID, clientMessageID, sourceBranchID, activeBranchID string,
	turn domain.ConversationTurn,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "complete edit delivery", func(q *gen.Queries) error {
		rows, err := q.UpdateConversationBranchReplacement(ctx,
			gen.UpdateConversationBranchReplacementParams{
				ReplacementTurnID: nullableString(turn.ID), BranchID: activeBranchID,
			})
		if err != nil {
			return errors.Errorf("update conversation branch %s replacement: %w", activeBranchID, err)
		}
		if rows != 1 {
			return errors.Errorf("%w: %s", domain.ErrNoConversationBranch, activeBranchID)
		}
		rows, err = q.AcceptConversationEditDelivery(ctx,
			gen.AcceptConversationEditDeliveryParams{
				SourceBranchID: sourceBranchID, ActiveBranchID: activeBranchID,
				TurnID: turn.ID, HandledBySessionID: string(turn.HandledBySessionID),
				ProviderTurnID: turn.ProviderTurnID, TurnState: string(turn.State),
				TurnRequestedAt: sql.NullTime{Time: turn.RequestedAt, Valid: !turn.RequestedAt.IsZero()},
				SettledAt:       sql.NullTime{Time: now, Valid: true},
				ConversationID:  conversationID, ClientMessageID: clientMessageID,
			})
		if err != nil {
			return errors.Errorf("accept edit delivery %s: %w", clientMessageID, err)
		}
		if rows != 1 {
			return errors.Errorf("accept edit delivery %s: reservation is not active", clientMessageID)
		}
		return nil
	})
}

// RejectEditDelivery settles a definitive edit non-acceptance for replay after
// active lineage changes or daemon restart.
func (s *Store) RejectEditDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
	kind domain.ConversationEditRejectionKind,
	message string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.RejectConversationEditDelivery(ctx,
		gen.RejectConversationEditDeliveryParams{
			RejectionKind: string(kind), RejectionMessage: message,
			SettledAt:      sql.NullTime{Time: now, Valid: true},
			ConversationID: conversationID, ClientMessageID: clientMessageID,
		})
	if err != nil {
		return errors.Errorf("reject edit delivery %s: %w", clientMessageID, err)
	}
	if rows != 1 {
		return errors.Errorf("reject edit delivery %s: reservation is not active", clientMessageID)
	}
	return nil
}

func editDeliveryToDomain(row gen.ConversationEditDelivery) domain.ConversationEditDelivery {
	delivery := domain.ConversationEditDelivery{
		ConversationID: row.ConversationID, ClientMessageID: row.ClientMessageID,
		RequestJSON: row.RequestJson, State: domain.ConversationEditDeliveryState(row.State),
		ProviderWorkStarted: row.ProviderWorkStarted != 0,
		SourceBranchID:      row.SourceBranchID, ActiveBranchID: row.ActiveBranchID,
		Turn: domain.ConversationTurn{
			ID: row.TurnID, ConversationID: row.ConversationID,
			HandledBySessionID: domain.SessionID(row.HandledBySessionID),
			ProviderTurnID:     row.ProviderTurnID, State: domain.TurnState(row.TurnState),
		},
		RejectionKind:    domain.ConversationEditRejectionKind(row.RejectionKind),
		RejectionMessage: row.RejectionMessage, CreatedAt: row.CreatedAt,
	}
	if row.SettledAt.Valid {
		settled := row.SettledAt.Time
		delivery.SettledAt = &settled
	}
	if row.TurnRequestedAt.Valid {
		delivery.Turn.RequestedAt = row.TurnRequestedAt.Time
	}
	return delivery
}

// SteerDelivery loads the durable outcome for one caller-owned idempotency key.
func (s *Store) SteerDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
) (domain.ConversationSteerDelivery, bool, error) {
	row, err := s.conversationReader(ctx).SelectConversationSteerDelivery(ctx,
		gen.SelectConversationSteerDeliveryParams{
			ConversationID: conversationID, ClientMessageID: clientMessageID,
		})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ConversationSteerDelivery{}, false, nil
	}
	if err != nil {
		return domain.ConversationSteerDelivery{}, false,
			errors.Errorf("select steer delivery %s: %w", clientMessageID, err)
	}
	return steerDeliveryToDomain(row), true, nil
}

// ReserveSteerDelivery claims a client handle before provider I/O. created is
// false when another controller or a previous process already owns the handle;
// callers must interpret the returned durable state instead of dispatching.
func (s *Store) ReserveSteerDelivery(
	ctx context.Context,
	conversationID, clientMessageID, requestJSON string,
	now time.Time,
) (delivery domain.ConversationSteerDelivery, created bool, err error) {
	return reserveConversationDelivery(
		ctx,
		s,
		func(ctx context.Context) (int64, error) {
			return s.qw.InsertConversationSteerDeliveryReservation(ctx,
				gen.InsertConversationSteerDeliveryReservationParams{
					ConversationID: conversationID, ClientMessageID: clientMessageID,
					RequestJson: requestJSON, CreatedAt: now,
				})
		},
		func(ctx context.Context) (gen.ConversationSteerDelivery, error) {
			return s.qw.SelectConversationSteerDelivery(ctx,
				gen.SelectConversationSteerDeliveryParams{
					ConversationID: conversationID, ClientMessageID: clientMessageID,
				})
		},
		steerDeliveryToDomain,
		"reserve steer delivery "+clientMessageID,
		"load reserved steer delivery "+clientMessageID,
	)
}

// CompleteSteerDelivery records the visible timeline row and accepted provider
// result together. A crash can therefore leave either an accepted replay or an
// unresolved reservation, never an accepted result without its visible cause.
func (s *Store) CompleteSteerDelivery(
	ctx context.Context,
	conversationID, clientMessageID, providerTurnID string,
	activity domain.ConversationActivity,
	now time.Time,
) error {
	return s.CompleteSteerBatchDelivery(ctx, conversationID, clientMessageID, providerTurnID, activity, nil, now)
}

// CompleteSteerBatchDelivery records the steer receipt and all source links together.
func (s *Store) CompleteSteerBatchDelivery(
	ctx context.Context,
	conversationID, clientMessageID, providerTurnID string,
	activity domain.ConversationActivity,
	turnIDs []string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTxDB(ctx, "complete steer delivery", func(q *gen.Queries, db gen.DBTX) error {
		if len(turnIDs) > 0 {
			target, err := q.SelectConversationTurnByProviderID(ctx, gen.SelectConversationTurnByProviderIDParams{
				ConversationID: conversationID, ProviderTurnID: providerTurnID,
			})
			if err != nil {
				return err
			}
			for _, id := range turnIDs {
				changed, err := q.CompleteQueuedConversationBatchMember(ctx, gen.CompleteQueuedConversationBatchMemberParams{
					CompletedAt:          sql.NullTime{Time: now, Valid: true},
					PromotedToTurnID:     sql.NullString{String: target.ID, Valid: true},
					BatchDeliveryKind:    batchDeliveryKind(activity.ID),
					BatchDeliverySteerID: activity.ID,
					ID:                   id, ConversationID: conversationID,
				})
				if checkErr := expectBatchRow("complete steered batch turn", id, changed, err); checkErr != nil {
					return checkErr
				}
			}
		}
		txCtx := projectionContext(ctx, q, db)
		if err := s.UpsertActivity(txCtx, conversationID, providerTurnID, activity, now); err != nil {
			return err
		}
		rows, err := q.AcceptConversationSteerDelivery(ctx,
			gen.AcceptConversationSteerDeliveryParams{
				ProviderTurnID: providerTurnID, ActivityID: activity.ID,
				SettledAt:      sql.NullTime{Time: now, Valid: true},
				ConversationID: conversationID, ClientMessageID: clientMessageID,
			})
		if err != nil {
			return errors.Errorf("accept steer delivery %s: %w", clientMessageID, err)
		}
		if rows != 1 {
			return errors.Errorf("accept steer delivery %s: reservation is not active", clientMessageID)
		}
		return nil
	})
}

// RejectSteerDelivery settles a provider-declared non-acceptance. Retrying the
// same handle replays this typed result without contacting the provider again.
func (s *Store) RejectSteerDelivery(
	ctx context.Context,
	conversationID, clientMessageID string,
	kind domain.ConversationSteerRejectionKind,
	message string,
	now time.Time,
) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.RejectConversationSteerDelivery(ctx,
		gen.RejectConversationSteerDeliveryParams{
			RejectionKind: string(kind), RejectionMessage: message,
			SettledAt:      sql.NullTime{Time: now, Valid: true},
			ConversationID: conversationID, ClientMessageID: clientMessageID,
		})
	if err != nil {
		return errors.Errorf("reject steer delivery %s: %w", clientMessageID, err)
	}
	if rows != 1 {
		return errors.Errorf("reject steer delivery %s: reservation is not active", clientMessageID)
	}
	return nil
}

func steerDeliveryToDomain(row gen.ConversationSteerDelivery) domain.ConversationSteerDelivery {
	delivery := domain.ConversationSteerDelivery{
		ConversationID: row.ConversationID, ClientMessageID: row.ClientMessageID,
		RequestJSON: row.RequestJson, State: domain.ConversationSteerDeliveryState(row.State),
		ProviderTurnID: row.ProviderTurnID, ActivityID: row.ActivityID,
		RejectionKind:    domain.ConversationSteerRejectionKind(row.RejectionKind),
		RejectionMessage: row.RejectionMessage, CreatedAt: row.CreatedAt,
	}
	if row.SettledAt.Valid {
		settled := row.SettledAt.Time
		delivery.SettledAt = &settled
	}
	return delivery
}

// SettleReviewChatWork closes the previous review epoch before a downgrade or
// configuration replacement. There may be durable work without a live process.
func (s *Store) SettleReviewChatWork(ctx context.Context, reviewID string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "settle reviewer Chat epoch", func(q *gen.Queries) error {
		review, err := q.GetReviewByID(ctx, reviewID)
		if err != nil {
			return err
		}
		conversation, err := q.SelectConversationByReview(ctx, nullableString(reviewID))
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			if _, err := cleanupOwnedReviewControllerWork(ctx, q, reviewID, conversation.ID, review.ControllerGeneration, now); err != nil {
				return err
			}
		}
		_, err = q.ClearReviewChatController(ctx, gen.ClearReviewChatControllerParams{ID: reviewID, UpdatedAt: now})
		return err
	})
}

// RebindUnansweredBranchProvider points a branch that never had a turn at the
// provider conversation that replaced one its provider never saved.
func (s *Store) RebindUnansweredBranchProvider(ctx context.Context, conversationID, branchID, previous, provider string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	res, err := s.writeDB.ExecContext(ctx, `
UPDATE conversation_branches SET provider_conversation_id = ?
WHERE id = ? AND conversation_id = ? AND provider_conversation_id = ?
  AND NOT EXISTS (SELECT 1 FROM conversation_turns WHERE conversation_id = ? AND branch_id = ?)`,
		provider, branchID, conversationID, previous, conversationID, branchID)
	if err != nil {
		return errors.Errorf("rebind branch %s provider: %w", branchID, err)
	}
	rows, err := res.RowsAffected()
	if err != nil {
		return errors.Errorf("rebind branch %s provider: %w", branchID, err)
	}
	if rows != 1 {
		return errors.Errorf("rebind branch %s provider: %d rows", branchID, rows)
	}
	return nil
}

// batchDeliveryKind is how a batch reached the provider: by the steer named,
// or with no steer, in a queue drain.
func batchDeliveryKind(steerActivityID string) string {
	if steerActivityID != "" {
		return "steer"
	}
	return "drain"
}

// conversationBatchedDeliveries reads where each batched queued turn was
// delivered, as recorded when its batch completed. The links only place report
// lines, so a failed read leaves them out rather than failing the snapshot.
func (s *Store) conversationBatchedDeliveries(ctx context.Context, conversationID string) []domain.ConversationBatchedDelivery {
	turns, err := s.qr.ListConversationBatchedTurns(ctx, conversationID)
	if err != nil {
		slog.Warn("list batched turns failed", "conversation", conversationID, "error", err)
		return nil
	}
	out := make([]domain.ConversationBatchedDelivery, 0, len(turns))
	for _, turn := range turns {
		out = append(out, batchedDelivery(gen.ListConversationBatchedTurnsInRangeRow(turn)))
	}
	return out
}

// conversationBatchedDeliveriesInRange reads the deliveries a page needs: every
// member of a batch with a message in [from, before), siblings included, so a
// drain finds its human message. A failed read leaves them out.
func (s *Store) conversationBatchedDeliveriesInRange(ctx context.Context, conversationID string, from, before int64) []domain.ConversationBatchedDelivery {
	turns, err := s.qr.ListConversationBatchedTurnsInRange(ctx, gen.ListConversationBatchedTurnsInRangeParams{
		ConversationID: conversationID, FromSequence: from, BeforeSequence: before,
	})
	if err != nil {
		slog.Warn("list batched turns in range failed", "conversation", conversationID, "error", err)
		return nil
	}
	out := make([]domain.ConversationBatchedDelivery, 0, len(turns))
	for _, turn := range turns {
		out = append(out, batchedDelivery(turn))
	}
	return out
}

func batchedDelivery(row gen.ListConversationBatchedTurnsInRangeRow) domain.ConversationBatchedDelivery {
	return domain.ConversationBatchedDelivery{
		TurnID:              row.ID,
		DeliveredWithTurnID: row.PromotedToTurnID.String,
		SteerActivityID:     row.BatchDeliverySteerID,
	}
}

// GetSwitchContinueOutcome returns an empty string for an unseen switch key.
func (s *Store) GetSwitchContinueOutcome(ctx context.Context, conversationID, key string) (string, error) {
	result, err := s.qr.GetSwitchContinueOutcome(ctx, gen.GetSwitchContinueOutcomeParams{ConversationID: conversationID, IdempotencyKey: key})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return result, err
}

// SaveSwitchContinueOutcome records a switch that produced no continuation message.
func (s *Store) SaveSwitchContinueOutcome(ctx context.Context, conversationID, key, result string) error {
	return s.qw.SaveSwitchContinueOutcome(ctx, gen.SaveSwitchContinueOutcomeParams{ConversationID: conversationID, IdempotencyKey: key, ResultJson: result})
}
