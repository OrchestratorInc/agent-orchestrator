package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/contract"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/prwatch"
)

// CreateOrchestratorFollowUp stores a validated open follow-up.
func (s *Store) CreateOrchestratorFollowUp(ctx context.Context, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error) {
	f = f.WithDefaults()
	if err := f.Validate(); err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return createFollowUp(ctx, s.qw, f)
}

func createFollowUp(ctx context.Context, q *gen.Queries, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error) {
	if f.ForPR() {
		if err := admitPRWatch(ctx, q, f); err != nil {
			return domain.OrchestratorFollowUp{}, err
		}
	}
	row, err := q.CreateOrchestratorFollowUp(ctx, gen.CreateOrchestratorFollowUpParams{
		ID: f.ID, ProjectID: string(f.ProjectID), Kind: string(f.Kind), TargetSessionID: string(f.TargetSessionID),
		DueAt: nullTime(f.DueAt.UTC()), MatchState: f.MatchState, Instruction: f.Instruction,
		CreatedBySessionID: string(f.CreatedBySessionID), CreatedAt: f.CreatedAt.UTC(),
		TargetKind: string(f.TargetKind), MatchEvent: string(f.MatchEvent), FireMode: string(f.FireMode),
		PRSeen: f.PRSeen, RelatedRef: f.RelatedRef, MaxAttempts: int64(f.MaxAttempts),
		RequestedBy: string(f.RequestedBy),
	})
	if err != nil {
		return domain.OrchestratorFollowUp{}, errors.Errorf("create follow-up %s: %w", f.ID, err)
	}
	return followUpFromGen(row), nil
}

// admitPRWatch checks a new PR watch. The writer lock serializes admission with all other writes to the watch
// list. Every open watch counts, including one that matched but is not delivered yet and one in an archived
// orchestrator, so no limit can be passed later. A PR a live worker tracks costs no request, so it uses up no limit.
// Orchestrator's own watch on a worker's PR is always admitted, so a full list never hides that the PR needs the user.
func admitPRWatch(ctx context.Context, q *gen.Queries, f domain.OrchestratorFollowUp) error {
	open, err := q.ListAllOpenOrchestratorPRWatches(ctx)
	if err != nil {
		return err
	}
	tracked, err := trackedPRKeys(ctx, q)
	if err != nil {
		return err
	}
	ref, _ := domain.ParsePRWatchRef(f.RelatedRef)
	watched, mine := map[string]bool{}, map[string]bool{}
	for _, other := range open {
		otherRef, _ := domain.ParsePRWatchRef(other.RelatedRef)
		key := otherRef.Key()
		if other.ProjectID == string(f.ProjectID) && key == ref.Key() && other.MatchEvent == string(f.MatchEvent) &&
			(f.MatchEvent != domain.PRWatchNeedsUser || ownPRWatch(domain.FollowUpRequester(other.RequestedBy)) == ownPRWatch(f.RequestedBy)) {
			return domain.ErrDuplicatePRWatch
		}
		if tracked[key] {
			continue
		}
		watched[key] = true
		if other.ProjectID == string(f.ProjectID) &&
			!followsWorkerPR(domain.FollowUpEvent(other.MatchEvent), domain.FollowUpRequester(other.RequestedBy), other.PRSeen) {
			mine[key] = true
		}
	}
	if tracked[ref.Key()] || followsWorkerPR(f.MatchEvent, f.RequestedBy, f.PRSeen) {
		return nil
	}
	if !watched[ref.Key()] && len(watched) >= domain.MaxWatchedPRs {
		return domain.ErrPRWatchLimit
	}
	if mine[ref.Key()] {
		return nil
	}
	limit := domain.DefaultPRWatchLimit
	if project, err := q.GetProject(ctx, f.ProjectID); err == nil {
		if identity := projectRowFromGen(project).Config.Identity; identity != nil {
			limit = identity.PRWatchMax()
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("read PR watch limit of %s: %w", f.ProjectID, err)
	}
	if len(mine) >= limit {
		return domain.ErrOrchestratorPRWatchLimit
	}
	return nil
}

// SetOrchestratorFollowUpFiredTurn records the orchestrator chat turn a follow-up's firing was delivered into.
func (s *Store) SetOrchestratorFollowUpFiredTurn(ctx context.Context, id, turnID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetOrchestratorFollowUpFiredTurn(ctx, gen.SetOrchestratorFollowUpFiredTurnParams{FiredTurnID: turnID, ID: id}); err != nil {
		return errors.Errorf("record fired turn of follow-up %s: %w", id, err)
	}
	return nil
}

// GetOrchestratorFollowUp returns one follow-up.
func (s *Store) GetOrchestratorFollowUp(ctx context.Context, id string) (domain.OrchestratorFollowUp, bool, error) {
	row, err := s.qr.GetOrchestratorFollowUp(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.OrchestratorFollowUp{}, false, nil
	}
	if err != nil {
		return domain.OrchestratorFollowUp{}, false, errors.Errorf("get follow-up %s: %w", id, err)
	}
	return followUpFromGen(row), true, nil
}

// ListOrchestratorFollowUps returns a project's follow-ups, oldest first.
func (s *Store) ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListOrchestratorFollowUpsByProject(ctx, string(projectID))
	if err != nil {
		return nil, errors.Errorf("list follow-ups of %s: %w", projectID, err)
	}
	out := make([]domain.OrchestratorFollowUp, len(rows))
	for i, row := range rows {
		out[i] = followUpFromGen(row.OrchestratorFollowUp)
		out[i].FiredTurnID = row.ReplyTurnID
	}
	return out, nil
}

// ListOpenOrchestratorWatches returns open event watches on a worker.
func (s *Store) ListOpenOrchestratorWatches(ctx context.Context, sessionID domain.SessionID) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListOpenOrchestratorWatchesBySession(ctx, string(sessionID))
	if err != nil {
		return nil, errors.Errorf("list watches on %s: %w", sessionID, err)
	}
	return followUpsFromGen(rows), nil
}

// ListTimedOutOrchestratorWatches returns open watches whose timeout is at or before now.
func (s *Store) ListTimedOutOrchestratorWatches(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListTimedOutOrchestratorWatches(ctx, nullTime(now.UTC()))
	if err != nil {
		return nil, errors.Errorf("list timed-out watches: %w", err)
	}
	return followUpsFromGen(rows), nil
}

// NextFollowUpDueAt returns the earliest due time of an open timer or watch timeout.
func (s *Store) NextFollowUpDueAt(ctx context.Context) (time.Time, bool, error) {
	due, err := s.qr.GetNextOrchestratorFollowUpDue(ctx)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, errors.Errorf("next follow-up due: %w", err)
	}
	return timeFromNull(due), due.Valid, nil
}

// ListDueOrchestratorTimers returns open timers due at or before now.
func (s *Store) ListDueOrchestratorTimers(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListDueOrchestratorTimers(ctx, nullTime(now.UTC()))
	if err != nil {
		return nil, errors.Errorf("list due follow-up timers: %w", err)
	}
	return followUpsFromGen(rows), nil
}

// CloseOrchestratorFollowUp fires or cancels an open follow-up; false when it was not open.
func (s *Store) CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.CloseOrchestratorFollowUp(ctx, gen.CloseOrchestratorFollowUpParams{
		Status: string(status), ClosedAt: nullTime(at.UTC()), ID: id,
	})
	if err != nil {
		return false, errors.Errorf("close follow-up %s: %w", id, err)
	}
	return n > 0, nil
}

// FireOrchestratorFollowUp closes an open follow-up as fired by a report that was already delivered.
func (s *Store) FireOrchestratorFollowUp(ctx context.Context, id, reportID string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.CloseOrchestratorFollowUp(ctx, gen.CloseOrchestratorFollowUpParams{
		Status: string(domain.FollowUpFired), ClosedAt: nullTime(at.UTC()), FiredReportID: reportID, ID: id,
	})
	if err != nil {
		return false, errors.Errorf("fire follow-up %s: %w", id, err)
	}
	return n > 0, nil
}

// FiredFollowUpsByReports returns the watches each report fired.
func (s *Store) FiredFollowUpsByReports(ctx context.Context, reportIDs []string) (map[string][]domain.OrchestratorFollowUp, error) {
	if len(reportIDs) == 0 {
		return nil, nil
	}
	rows, err := s.qr.ListFiredOrchestratorFollowUpsByReports(ctx, reportIDs)
	if err != nil {
		return nil, errors.Errorf("list fired follow-ups: %w", err)
	}
	out := map[string][]domain.OrchestratorFollowUp{}
	for _, f := range followUpsFromGen(rows) {
		out[f.FiredReportID] = append(out[f.FiredReportID], f)
	}
	return out, nil
}

func followUpsFromGen(rows []gen.OrchestratorFollowUp) []domain.OrchestratorFollowUp {
	out := make([]domain.OrchestratorFollowUp, len(rows))
	for i, row := range rows {
		out[i] = followUpFromGen(row)
	}
	return out
}

func followUpFromGen(r gen.OrchestratorFollowUp) domain.OrchestratorFollowUp {
	return domain.OrchestratorFollowUp{
		ID: r.ID, ProjectID: domain.ProjectID(r.ProjectID), Kind: domain.FollowUpKind(r.Kind),
		TargetSessionID: domain.SessionID(r.TargetSessionID), DueAt: timeFromNull(r.DueAt), MatchState: r.MatchState,
		Instruction: r.Instruction, Status: domain.FollowUpStatus(r.Status),
		CreatedBySessionID: domain.SessionID(r.CreatedBySessionID), CreatedAt: r.CreatedAt,
		ClosedAt: timeFromNull(r.ClosedAt), FiredReportID: r.FiredReportID,
		TargetKind: domain.FollowUpTargetKind(r.TargetKind), MatchEvent: domain.FollowUpEvent(r.MatchEvent),
		FireMode: domain.FollowUpFireMode(r.FireMode), RelatedRef: r.RelatedRef,
		Attempts: int(r.Attempts), MaxAttempts: int(r.MaxAttempts), PRSeen: r.PRSeen, Outcome: r.Outcome,
		CreatedTurnID: r.CreatedTurnID, FiredTurnID: r.FiredTurnID, RequestedBy: domain.FollowUpRequester(r.RequestedBy),
	}
}

// ListOpenOrchestratorTimers returns open timers about a worker.
func (s *Store) ListOpenOrchestratorTimers(ctx context.Context, sessionID domain.SessionID) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListOpenOrchestratorTimersBySession(ctx, string(sessionID))
	if err != nil {
		return nil, errors.Errorf("list timers on %s: %w", sessionID, err)
	}
	return followUpsFromGen(rows), nil
}

// ListOpenUserFollowUps returns every open follow-up with the user.
func (s *Store) ListOpenUserFollowUps(ctx context.Context) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListOpenUserFollowUps(ctx)
	if err != nil {
		return nil, errors.Errorf("list user follow-ups: %w", err)
	}
	return followUpsFromGen(rows), nil
}

// RearmOrchestratorFollowUp counts a nudge and sets the next one; false when the follow-up is not open.
func (s *Store) RearmOrchestratorFollowUp(ctx context.Context, id string, dueAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.RearmOrchestratorFollowUp(ctx, gen.RearmOrchestratorFollowUpParams{DueAt: nullTime(dueAt.UTC()), ID: id})
	if err != nil {
		return false, errors.Errorf("rearm follow-up %s: %w", id, err)
	}
	return n > 0, nil
}

// CloseOrchestratorFollowUpAttempt counts a final nudge and closes the follow-up in one step.
func (s *Store) CloseOrchestratorFollowUpAttempt(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	closed := false
	err := s.inTx(ctx, "close follow-up attempt", func(q *gen.Queries) error {
		n, err := q.CloseOrchestratorFollowUp(ctx, gen.CloseOrchestratorFollowUpParams{Status: string(status), ClosedAt: nullTime(at.UTC()), ID: id})
		if err != nil || n == 0 {
			return err
		}
		closed = true
		_, err = q.CountOrchestratorFollowUpAttempt(ctx, id)
		return err
	})
	if err != nil {
		return false, errors.Errorf("close follow-up %s: %w", id, err)
	}
	return closed, nil
}

// ListOpenPRWatches returns every open PR watch that has not matched yet, in orchestrators that are not archived and
// still have PR Watch.
func (s *Store) ListOpenPRWatches(ctx context.Context) ([]domain.OrchestratorFollowUp, error) {
	rows, err := s.qr.ListOpenOrchestratorPRWatches(ctx)
	if err != nil {
		return nil, errors.Errorf("list PR watches: %w", err)
	}
	return followUpsFromGen(rows), nil
}

// SetPRWatchSeen stores what a PR watch last saw.
func (s *Store) SetPRWatchSeen(ctx context.Context, id, seen string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetOrchestratorPRWatchSeen(ctx, gen.SetOrchestratorPRWatchSeenParams{PRSeen: seen, ID: id}); err != nil {
		return errors.Errorf("save PR watch %s: %w", id, err)
	}
	return nil
}

// MatchPRWatch makes an open PR watch due with what happened and what it saw; the health loop then delivers it like any due follow-up.
func (s *Store) MatchPRWatch(ctx context.Context, id, outcome, seen string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.MatchOrchestratorPRWatch(ctx, gen.MatchOrchestratorPRWatchParams{DueAt: nullTime(at.UTC()), Outcome: outcome, PRSeen: seen, ID: id})
	if err != nil {
		return false, errors.Errorf("match PR watch %s: %w", id, err)
	}
	return n > 0, nil
}

// AttachNeedsUserWatch adds f to the project's open needs_user watch on its PR and creates that watch when there is none.
// The user's watch and the orchestrator's own stay apart, so each keeps its instruction; both fire in one wake. The
// standard instruction needs no watch next to another. A new watch starts from what the last one saw, so a moment
// already told is not told again.
func (s *Store) AttachNeedsUserWatch(ctx context.Context, f domain.OrchestratorFollowUp) (domain.OrchestratorFollowUp, error) {
	f = f.WithDefaults()
	if err := f.Validate(); err != nil {
		return domain.OrchestratorFollowUp{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.ListNeedsUserPRWatches(ctx, gen.ListNeedsUserPRWatchesParams{ProjectID: string(f.ProjectID), RelatedRef: f.RelatedRef})
	if err != nil {
		return domain.OrchestratorFollowUp{}, errors.Errorf("list needs_user watches on %s: %w", f.RelatedRef, err)
	}
	watches := make([]prwatch.NeedsUserWatch, len(rows))
	for i, row := range rows {
		old := followUpFromGen(row)
		var seen prwatch.Seen
		if old.PRSeen != "" {
			_ = json.Unmarshal([]byte(old.PRSeen), &seen)
		}
		watches[i] = prwatch.NeedsUserWatch{ID: old.ID, Own: ownPRWatch(old.RequestedBy), Open: old.Status == domain.FollowUpOpen, Due: !old.DueAt.IsZero(), Instruction: old.Instruction, Seen: seen}
	}
	plan := prwatch.AttachNeedsUser(watches, ownPRWatch(f.RequestedBy), f.Instruction, domain.MaxReportTextCharacters)
	if !plan.Fits {
		return domain.OrchestratorFollowUp{}, domain.ErrPRWatchInstructionLimit
	}
	if plan.ExistingID != "" {
		for _, row := range rows {
			if row.ID == plan.ExistingID {
				return s.setNeedsUserInstruction(ctx, followUpFromGen(row), plan.Instruction)
			}
		}
	}
	if len(rows) > 0 {
		f.PRSeen = rows[len(rows)-1].PRSeen
	}
	if plan.ReplaceID == "" {
		return createFollowUp(ctx, s.qw, f)
	}
	var created domain.OrchestratorFollowUp
	err = s.inTx(ctx, "replace needs_user watch", func(q *gen.Queries) error {
		if _, err := q.CloseOrchestratorFollowUp(ctx, gen.CloseOrchestratorFollowUpParams{
			Status: string(domain.FollowUpSatisfied), ClosedAt: nullTime(f.CreatedAt.UTC()), ID: plan.ReplaceID,
		}); err != nil {
			return err
		}
		var err error
		created, err = createFollowUp(ctx, q, f)
		return err
	})
	return created, err
}

func (s *Store) setNeedsUserInstruction(ctx context.Context, f domain.OrchestratorFollowUp, instruction string) (domain.OrchestratorFollowUp, error) {
	if instruction == f.Instruction {
		return f, nil
	}
	row, err := s.qw.SetOrchestratorFollowUpInstruction(ctx, gen.SetOrchestratorFollowUpInstructionParams{Instruction: instruction, ID: f.ID})
	if err != nil {
		return domain.OrchestratorFollowUp{}, errors.Errorf("update needs_user watch %s: %w", f.ID, err)
	}
	return followUpFromGen(row), nil
}

// ownPRWatch reports a watch the orchestrator set for itself. One without a recorded requester counts as the user's.
func ownPRWatch(by domain.FollowUpRequester) bool {
	return by == domain.FollowUpRequestedByOrchestrator
}

// followsWorkerPR reports the needs_user watch Orchestrator keeps on a PR one of its workers fixed, which uses up none
// of the orchestrator's limit, also after the worker ended.
func followsWorkerPR(event domain.FollowUpEvent, by domain.FollowUpRequester, prSeen string) bool {
	var seen prwatch.Seen
	return json.Unmarshal([]byte(prSeen), &seen) == nil && prwatch.FollowsWorkerPR(string(event), ownPRWatch(by), seen)
}

// SetWorkerPRWatches gives every open PR an orchestrator's worker is fixing its needs_user watch, and sets it again after
// it fired until the PR is merged or closed, also without its worker.
func (s *Store) SetWorkerPRWatches(ctx context.Context, now time.Time) error {
	rows, err := s.qr.ListWorkerPRsWithoutWatch(ctx)
	if err != nil {
		return errors.Errorf("list workers' PRs without a watch: %w", err)
	}
	var errs []error
	for _, row := range rows {
		var last prwatch.Seen
		if row.LastSeen != "" {
			_ = json.Unmarshal([]byte(row.LastSeen), &last)
		}
		if !prwatch.NeedsUserWatchRequired(row.Fixing, row.LastStatus, last) {
			continue
		}
		ref, ok := domain.ParsePRWatchRef(row.URL)
		if !ok {
			continue
		}
		_, err := s.AttachNeedsUserWatch(ctx, domain.OrchestratorFollowUp{
			ID: domain.NewFollowUpID(), ProjectID: row.ProjectID, Kind: domain.FollowUpEventWatch,
			TargetKind: domain.FollowUpTargetPR, MatchEvent: domain.PRWatchNeedsUser, RelatedRef: ref.String(),
			Instruction: prwatch.NeedsUserInstruction, Status: domain.FollowUpOpen, CreatedAt: now,
			CreatedBySessionID: domain.SessionID(row.OrchestratorID), RequestedBy: domain.FollowUpRequestedByOrchestrator,
		})
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

func trackedPRKeys(ctx context.Context, q *gen.Queries) (map[string]bool, error) {
	rows, err := q.ListWorkerTrackedPRs(ctx)
	if err != nil {
		return nil, errors.Errorf("list tracked PRs: %w", err)
	}
	keys := make(map[string]bool, len(rows))
	for _, row := range rows {
		if ref, ok := domain.ParsePRWatchRef(row.PR.URL); ok {
			keys[ref.Key()] = true
		}
	}
	return keys, nil
}

// ListTrackedPRs returns the GitHub PRs live workers track, by domain.PRWatchRef.Key, as last observed.
func (s *Store) ListTrackedPRs(ctx context.Context) (map[string]ports.TrackedPR, error) {
	rows, err := s.qr.ListWorkerTrackedPRs(ctx)
	if err != nil {
		return nil, errors.Errorf("list tracked PRs: %w", err)
	}
	out := make(map[string]ports.TrackedPR, len(rows))
	for _, row := range rows {
		ref, ok := domain.ParsePRWatchRef(row.PR.URL)
		if !ok {
			continue
		}
		watched, err := s.watchedByWorker(ctx, row)
		if err != nil {
			return nil, err
		}
		out[ref.Key()] = ports.TrackedPR{Ref: ref, Handled: row.Handled, PR: watched}
	}
	return out, nil
}

// ListWorkerPRs returns the PRs the live workers of one project track on any provider, as last observed.
func (s *Store) ListWorkerPRs(ctx context.Context, projectID domain.ProjectID) ([]ports.WorkerPR, error) {
	rows, err := s.qr.ListWorkerTrackedPRs(ctx)
	if err != nil {
		return nil, errors.Errorf("list tracked PRs: %w", err)
	}
	var out []ports.WorkerPR
	for _, row := range rows {
		if row.ProjectID == nil || *row.ProjectID != projectID {
			continue
		}
		watched, err := s.watchedByWorker(ctx, row)
		if err != nil {
			return nil, err
		}
		out = append(out, ports.WorkerPR{Stored: prRowFromGen(row.PR), Watched: watched})
	}
	return out, nil
}

func (s *Store) watchedByWorker(ctx context.Context, row gen.ListWorkerTrackedPRsRow) (ports.WatchedPR, error) {
	comments, err := s.ListPRComments(ctx, row.PR.URL)
	if err != nil {
		return ports.WatchedPR{}, err
	}
	reviews, err := s.ListPRReviews(ctx, row.PR.URL)
	if err != nil {
		return ports.WatchedPR{}, err
	}
	checks, err := s.ListChecks(ctx, row.PR.URL)
	if err != nil {
		return ports.WatchedPR{}, err
	}
	watched := watchedFromStored(prRowFromGen(row.PR), len(checks) > 0, comments, reviews)
	worker := prwatch.Worker{
		Fixing: row.Handled && row.ActivityState != domain.ActivityExited,
		Busy:   row.ActivityState == domain.ActivityActive,
	}
	report, found, err := s.GetLatestReportBySession(ctx, row.WorkerID)
	if err != nil {
		return ports.WatchedPR{}, err
	}
	if found {
		if report.State.Blocking() {
			worker.BlockedAt = report.CreatedAt
		}
		worker.WaitingUntil = report.WaitingUntil()
	}
	watched.Needs.Worker = worker
	return watched, nil
}

func watchedFromStored(pr domain.PullRequest, hasChecks bool, comments []domain.PullRequestComment, reviews []domain.PullRequestReview) ports.WatchedPR {
	out := ports.WatchedPR{
		Read: ports.WatchedPRFound, Merged: pr.Merged, Closed: pr.Closed, HeadSHA: pr.HeadSHA,
		Needs: prwatch.Facts{Draft: pr.Draft, Review: string(pr.Review), Merge: string(pr.Mergeability), Queued: pr.MergeQueue != nil, CommentsPartial: pr.ReviewPartial},
	}
	switch pr.CI {
	case domain.CIPassing:
		out.CI = ports.WatchedCIPassed
	case domain.CIFailing:
		out.CI = ports.WatchedCIFailed
	case domain.CIPending:
		out.CI = ports.WatchedCIPending
	default:
		// GitHub calls a head mergeable without a result only when nothing is expected to run on it. Checks that start
		// late are waited for by the watch.
		if pr.Mergeability == domain.MergeMergeable || !hasChecks {
			out.CI = ports.WatchedCINone
		}
	}
	if pr.Mergeability == domain.MergeUnknown && strings.EqualFold(pr.ProviderMergeStateStatus, "BEHIND") {
		out.Needs.Merge = prwatch.MergeBehind
	}
	for _, c := range comments {
		if contract.IsActionableReviewComment(c.Resolved, c.IsBot, c.File, c.Line) {
			out.Needs.OpenComments = true
		}
	}
	verdicts := make([]prwatch.Review, len(reviews))
	for i, r := range reviews {
		verdicts[i] = prwatch.Review{Author: r.Author, State: string(r.State), TargetSHA: r.TargetSHA}
	}
	out.Needs.Rereview = prwatch.Rereview(pr.HeadSHA, verdicts)
	return out
}
