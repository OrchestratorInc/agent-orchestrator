package lifecycle

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/activitydispatch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

var ctx = context.Background()

type fakeStore struct {
	sessions         map[domain.SessionID]domain.SessionRecord
	projects         map[string]domain.ProjectRecord
	prs              map[domain.SessionID][]domain.PullRequest
	checks           map[string][]domain.PullRequestCheck
	reviews          map[string][]domain.PullRequestReview
	comments         map[string][]domain.PullRequestComment
	prPolicies       map[string]bool
	conflictPolicies map[string]bool
	signatures       map[string]string

	listPRsErr        error
	listChecksErr     error
	listReviewsErr    error
	signatureWriteErr error
	signatureWrites   int
	chatSpawnErr      error
	chatSpawnCalls    []domain.ConversationBranch
	replies           []time.Time
	replyCtxErrs      []error
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		sessions:   map[domain.SessionID]domain.SessionRecord{},
		projects:   map[string]domain.ProjectRecord{},
		prs:        map[domain.SessionID][]domain.PullRequest{},
		checks:     map[string][]domain.PullRequestCheck{},
		reviews:    map[string][]domain.PullRequestReview{},
		comments:   map[string][]domain.PullRequestComment{},
		prPolicies: map[string]bool{},
		signatures: map[string]string{},
	}
}

func (f *fakeStore) RecordSessionReply(ctx context.Context, _ domain.SessionID, at time.Time) error {
	f.replies = append(f.replies, at)
	f.replyCtxErrs = append(f.replyCtxErrs, ctx.Err())
	return nil
}

func TestReplyWriteOutlivesACanceledRequest(t *testing.T) {
	st := newFakeStore()
	m := &Manager{store: st}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	m.recordReply(ctx, "s-1", time.Now())
	if len(st.replyCtxErrs) != 1 || st.replyCtxErrs[0] != nil {
		t.Fatalf("reply write saw ctx errors %v, want it to run uncanceled", st.replyCtxErrs)
	}
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	r, ok := f.sessions[id]
	return r, ok, nil
}

func (f *fakeStore) ListPRsBySession(_ context.Context, id domain.SessionID) ([]domain.PullRequest, error) {
	if f.listPRsErr != nil {
		return nil, f.listPRsErr
	}
	return f.prs[id], nil
}

func (f *fakeStore) GetPR(_ context.Context, prURL string) (domain.PullRequest, bool, error) {
	for _, prs := range f.prs {
		for _, pr := range prs {
			if pr.URL != prURL {
				continue
			}
			if policy, ok := f.prPolicies[prURL]; ok {
				pr.AutoInjectCI = policy
				pr.AutoInjectConflicts = policy
			} else {
				pr.AutoInjectCI = true
				pr.AutoInjectConflicts = true
			}
			if policy, ok := f.conflictPolicies[prURL]; ok {
				pr.AutoInjectConflicts = policy
			}
			return pr, true, nil
		}
	}
	policy, explicitlySet := f.prPolicies[prURL]
	if !explicitlySet {
		policy = true
	}
	conflicts, conflictsSet := f.conflictPolicies[prURL]
	if !conflictsSet {
		conflicts = policy
	}
	return domain.PullRequest{URL: prURL, AutoInjectCI: policy, AutoInjectConflicts: conflicts}, true, nil
}

func (f *fakeStore) ListPRReviews(_ context.Context, prURL string) ([]domain.PullRequestReview, error) {
	if f.listReviewsErr != nil {
		return nil, f.listReviewsErr
	}
	return append([]domain.PullRequestReview(nil), f.reviews[prURL]...), nil
}

func (f *fakeStore) ListChecks(_ context.Context, prURL string) ([]domain.PullRequestCheck, error) {
	if f.listChecksErr != nil {
		return nil, f.listChecksErr
	}
	return append([]domain.PullRequestCheck(nil), f.checks[prURL]...), nil
}

func (f *fakeStore) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	rec, ok := f.projects[id]
	return rec, ok, nil
}

func (f *fakeStore) ListPRComments(_ context.Context, prURL string) ([]domain.PullRequestComment, error) {
	return append([]domain.PullRequestComment(nil), f.comments[prURL]...), nil
}

func (f *fakeStore) ListSessions(_ context.Context, project domain.ProjectID) ([]domain.SessionRecord, error) {
	var out []domain.SessionRecord
	for _, rec := range f.sessions {
		if rec.ProjectID == project {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (f *fakeStore) UpdateSession(_ context.Context, rec domain.SessionRecord) error {
	rec.Revision = f.sessions[rec.ID].Revision + 1
	f.sessions[rec.ID] = rec
	return nil
}

func (f *fakeStore) UpdateSessionArtifactOutput(_ context.Context, id domain.SessionID, artifactDir string, outputType domain.SessionOutputType) (bool, error) {
	rec, ok := f.sessions[id]
	if !ok {
		return false, nil
	}
	rec.Metadata.ArtifactDir = artifactDir
	rec.OutputType = outputType
	f.sessions[id] = rec
	return true, nil
}

func (f *fakeStore) UpdateSessionFromActivitySignal(_ context.Context, rec domain.SessionRecord, expected int64) (bool, error) {
	if f.sessions[rec.ID].Revision != expected {
		return false, nil
	}
	rec.Revision = expected + 1
	f.sessions[rec.ID] = rec
	return true, nil
}

type activityRevisionConflictStore struct {
	*fakeStore
	conflictNext bool
}

type fakeSemanticDeliveryActivityStore struct {
	*fakeStore
	accepted []string // coordination IDs recorded as accepted
}

func (f *fakeSemanticDeliveryActivityStore) UpdateSessionFromActivitySignalAndAcceptSemanticDelivery(
	ctx context.Context,
	rec domain.SessionRecord,
	expectedRevision int64,
	coordinationID string,
) (bool, error) {
	applied, err := f.UpdateSessionFromActivitySignal(ctx, rec, expectedRevision)
	if applied && err == nil {
		f.accepted = append(f.accepted, coordinationID)
	}
	return applied, err
}

func (f *activityRevisionConflictStore) UpdateSessionFromActivitySignal(
	ctx context.Context,
	rec domain.SessionRecord,
	expectedRevision int64,
) (bool, error) {
	if f.conflictNext {
		f.conflictNext = false
		current := f.sessions[rec.ID]
		current.Revision = expectedRevision + 1
		f.sessions[rec.ID] = current
		return false, nil
	}
	return f.fakeStore.UpdateSessionFromActivitySignal(ctx, rec, expectedRevision)
}

func (f *fakeStore) CommitChatSpawn(
	_ context.Context,
	rec domain.SessionRecord,
	boundary domain.ConversationBranch,
) error {
	if f.chatSpawnErr != nil {
		return f.chatSpawnErr
	}
	f.chatSpawnCalls = append(f.chatSpawnCalls, boundary)
	rec.Revision = f.sessions[rec.ID].Revision + 1
	f.sessions[rec.ID] = rec
	return nil
}

func (f *fakeStore) CommitSessionControllerEpoch(
	_ context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	now time.Time,
) (bool, error) {
	return f.changeSessionControllerEpoch(id, source, target, nativeConversationID, now, false)
}

func (f *fakeStore) CommitSessionControllerEpochArchivedChat(
	_ context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	now time.Time,
) (bool, error) {
	return f.changeSessionControllerEpoch(id, source, target, nativeConversationID, now, false)
}

func (f *fakeStore) RestoreSessionControllerEpoch(
	_ context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	now time.Time,
) (bool, error) {
	return f.changeSessionControllerEpoch(id, source, target, nativeConversationID, now, true)
}

func (f *fakeStore) changeSessionControllerEpoch(
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	now time.Time,
	restore bool,
) (bool, error) {
	rec, ok := f.sessions[id]
	if !ok || rec.IsTerminated || domain.NormalizeSessionMode(rec.Mode) != source {
		return false, nil
	}
	rec.Mode = target
	rec.Metadata.RuntimeHandleID = ""
	rec.Metadata.RuntimeLaunchID = ""
	rec.Metadata.AgentSessionID = nativeConversationID
	rec.Metadata.AgentSessionIDLaunchID = ""
	rec.Metadata.ProviderConversationID = nativeConversationID
	rec.Metadata.ControllerGeneration = ""
	if !restore && target == domain.SessionModeTUI {
		rec.Metadata.LatestUserPrompt = ""
		rec.Metadata.LatestAssistantUpdate = ""
		rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointEmpty
		rec.Metadata.ConversationCheckpointGeneration = ""
		rec.Metadata.ConversationCheckpointNativeID = ""
	}
	rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
	rec.UpdatedAt = now
	rec.Revision++
	f.sessions[id] = rec
	return true, nil
}

func (f *fakeStore) GetPRLastNudgeSignature(_ context.Context, prURL string) (string, error) {
	return f.signatures[prURL], nil
}

func (f *fakeStore) UpdatePRLastNudgeSignature(_ context.Context, prURL, payload string) error {
	if f.signatureWriteErr != nil {
		return f.signatureWriteErr
	}
	if f.signatures == nil {
		f.signatures = map[string]string{}
	}
	f.signatures[prURL] = payload
	f.signatureWrites++
	return nil
}

type fakeMessenger struct {
	mu   sync.Mutex
	msgs []string
	ids  []domain.SessionID
	// clientIDs are the client message ids the sends carried.
	clientIDs []string
	err       error
}

// sent is msgs, read under the lock a delayed flush writes it with.
func (f *fakeMessenger) sent() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.msgs)
}

type fakeCompletionTerminator struct {
	calls    int
	err      error
	holds    bool
	holdOnce bool
}

func (f *fakeCompletionTerminator) HoldsArchive(context.Context, domain.SessionID) bool {
	if f.holdOnce {
		f.holdOnce = false
		return true
	}
	return f.holds
}

func (f *fakeCompletionTerminator) KillMerged(_ context.Context, _ domain.SessionID, _ domain.SessionControllerOwner) (bool, error) {
	f.calls++
	return true, f.err
}

type fixedSessionOperationGate bool

func (g fixedSessionOperationGate) SessionMutationInProgress(domain.SessionID) bool {
	return bool(g)
}

type telemetrySink struct {
	events []ports.TelemetryEvent
}

func (s *telemetrySink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}

func (*telemetrySink) Close(context.Context) error { return nil }

func (f *fakeMessenger) Send(ctx context.Context, id domain.SessionID, msg string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.msgs = append(f.msgs, msg)
	f.ids = append(f.ids, id)
	f.clientIDs = append(f.clientIDs, ports.ClientMessageIDFromContext(ctx))
	return nil
}

func newManager(opts ...Option) (*Manager, *fakeStore, *fakeMessenger) {
	st := newFakeStore()
	msg := &fakeMessenger{}
	return New(st, msg, opts...), st, msg
}

func working(id domain.SessionID) domain.SessionRecord {
	return domain.SessionRecord{
		ID: id, ProjectID: "mer",
		Activity:         domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now()},
		AutoInjectReview: true,
		FirstSignalAt:    time.Now(),
	}
}

// exited seeds a session whose agent has genuinely QUIESCED (ActivityExited) —
// the agent came down and is provably resting/idle, not mid-climb. This is the
// fixture the merged-PR termination contract is meant to be exercised against:
// flag-termination of a session is legitimate only when the agent has actually
// stopped working (quiesced), NOT while it is still ActivityActive (#2879).
// Here the merged lane's sessionComplete must still terminate an agent that
// merged its PR and then genuinely exited.
func exited(id domain.SessionID) domain.SessionRecord {
	rec := working(id)
	rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Now()}
	return rec
}
func TestRuntimeObservation_ConfirmedRuntimeDeathTerminates(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	st.sessions["mer-1"] = rec
	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeFailed}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if !got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("want terminated/exited, got %+v", got)
	}
}

func TestRuntimeObservation_CrashFinalizesUsageBeforeTermination(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	rec.Metadata.RuntimeLaunchID = "launch-1"
	rec.UpdatedAt = time.Date(2026, 8, 2, 11, 0, 0, 0, time.UTC)
	st.sessions[rec.ID] = rec
	finalizer := &fakeUsageFinalizer{store: st}
	m.SetUsageFinalizer(finalizer)

	if err := m.ApplyRuntimeObservation(ctx, rec.ID, ports.RuntimeFacts{
		Runtime:  ports.ProbeDead,
		Workload: ports.ProbeFailed,
		LaunchID: "launch-1",
	}); err != nil {
		t.Fatal(err)
	}
	if finalizer.calls != 1 || finalizer.sawTerminated {
		t.Fatalf("finalizer calls=%d sawTerminated=%v, want 1/false", finalizer.calls, finalizer.sawTerminated)
	}
	if finalizer.launchID != "launch-1" {
		t.Fatalf("finalizer launch id=%q, want launch-1", finalizer.launchID)
	}
	if finalizer.sessionRevision != rec.Revision {
		t.Fatalf("finalizer session revision=%d, want %d", finalizer.sessionRevision, rec.Revision)
	}
	if !st.sessions[rec.ID].IsTerminated {
		t.Fatal("crashed session was not terminated")
	}
}

func TestRuntimeObservation_FinalizerErrorIsLoggedAndDoesNotBlockTermination(t *testing.T) {
	var logs bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })

	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	st.sessions[rec.ID] = rec
	finalizer := &fakeUsageFinalizer{store: st, err: errors.New("usage unavailable")}
	m.SetUsageFinalizer(finalizer)

	if err := m.ApplyRuntimeObservation(ctx, rec.ID, ports.RuntimeFacts{Runtime: ports.ProbeDead}); err != nil {
		t.Fatal(err)
	}
	if !st.sessions[rec.ID].IsTerminated {
		t.Fatal("finalizer error prevented crash termination")
	}
	if got := logs.String(); !strings.Contains(got, "lifecycle: finalize session usage before termination") || !strings.Contains(got, "usage unavailable") {
		t.Fatalf("finalizer error log = %q", got)
	}
}

func TestRuntimeObservation_DoesNotFinalizeRejectedObservations(t *testing.T) {
	now := time.Date(2026, 8, 2, 12, 0, 0, 0, time.UTC)
	oldActivity := domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-2 * time.Minute)}
	tests := []struct {
		name  string
		rec   domain.SessionRecord
		facts ports.RuntimeFacts
	}{
		{
			name:  "probe failed",
			rec:   domain.SessionRecord{ID: "mer-1", Activity: oldActivity},
			facts: ports.RuntimeFacts{Runtime: ports.ProbeFailed, ObservedAt: now},
		},
		{
			name: "stale launch",
			rec: domain.SessionRecord{
				ID:       "mer-1",
				Activity: oldActivity,
				Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch-2"},
			},
			facts: ports.RuntimeFacts{Runtime: ports.ProbeDead, LaunchID: "launch-1", ObservedAt: now},
		},
		{
			name: "workload dead while runtime alive",
			rec: domain.SessionRecord{
				ID:       "mer-1",
				Activity: oldActivity,
				Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch-1"},
			},
			facts: ports.RuntimeFacts{Runtime: ports.ProbeAlive, Workload: ports.ProbeDead, LaunchID: "launch-1", ObservedAt: now},
		},
		{
			name:  "already terminated",
			rec:   domain.SessionRecord{ID: "mer-1", IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited}},
			facts: ports.RuntimeFacts{Runtime: ports.ProbeDead, ObservedAt: now},
		},
		{
			name:  "recent activity",
			rec:   domain.SessionRecord{ID: "mer-1", Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}},
			facts: ports.RuntimeFacts{Runtime: ports.ProbeDead, ObservedAt: now},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m, st, _ := newManager()
			m.clock = func() time.Time { return now }
			st.sessions[tt.rec.ID] = tt.rec
			finalizer := &fakeUsageFinalizer{store: st}
			m.SetUsageFinalizer(finalizer)

			if err := m.ApplyRuntimeObservation(ctx, tt.rec.ID, tt.facts); err != nil {
				t.Fatal(err)
			}
			if finalizer.calls != 0 {
				t.Fatalf("finalizer calls=%d, want 0", finalizer.calls)
			}
		})
	}
}

func TestRuntimeObservation_DoesNotTerminateNewRuntimeGenerationAfterFinalization(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	rec.Metadata.RuntimeLaunchID = "launch-old"
	st.sessions[rec.ID] = rec
	finalizer := &fakeUsageFinalizer{store: st}
	finalizer.onFinalize = func(id domain.SessionID, _ string, _ int64) error {
		return m.MarkSpawned(ctx, id, domain.SessionMetadata{RuntimeLaunchID: "launch-new"})
	}
	m.SetUsageFinalizer(finalizer)

	done := make(chan error, 1)
	go func() {
		done <- m.ApplyRuntimeObservation(ctx, rec.ID, ports.RuntimeFacts{
			Runtime:  ports.ProbeDead,
			LaunchID: "launch-old",
		})
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ApplyRuntimeObservation deadlocked while finalizing usage")
	}

	got := st.sessions[rec.ID]
	if got.IsTerminated || got.Metadata.RuntimeLaunchID != "launch-new" {
		t.Fatalf("stale runtime observation changed new generation: %+v", got)
	}
}

func TestRuntimeObservation_DoesNotTerminateAfterActivityDuringFinalization(t *testing.T) {
	now := time.Date(2026, 8, 2, 12, 0, 0, 0, time.UTC)
	m, st, _ := newManager()
	m.clock = func() time.Time { return now }
	rec := domain.SessionRecord{
		ID:       "mer-1",
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-2 * time.Minute)},
		Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch-1"},
	}
	st.sessions[rec.ID] = rec
	finalizer := &fakeUsageFinalizer{store: st}
	finalizer.onFinalize = func(id domain.SessionID, _ string, _ int64) error {
		return m.ApplyActivitySignal(ctx, id, ports.ActivitySignal{
			Valid:     true,
			State:     domain.ActivityIdle,
			Timestamp: now,
			LaunchID:  "launch-1",
		})
	}
	m.SetUsageFinalizer(finalizer)

	if err := m.ApplyRuntimeObservation(ctx, rec.ID, ports.RuntimeFacts{
		Runtime:    ports.ProbeDead,
		LaunchID:   "launch-1",
		ObservedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions[rec.ID]
	if got.IsTerminated || !got.Activity.LastActivityAt.Equal(now) {
		t.Fatalf("runtime observation overrode activity recorded during finalization: %+v", got)
	}
}

func TestRuntimeObservation_RetriesAfterRevisionChangesDuringFinalization(t *testing.T) {
	now := time.Date(2026, 8, 2, 12, 0, 0, 0, time.UTC)
	m, st, _ := newManager()
	m.clock = func() time.Time { return now }
	rec := domain.SessionRecord{
		ID:        "mer-1",
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-2 * time.Minute)},
		UpdatedAt: now.Add(-2 * time.Minute),
		Metadata:  domain.SessionMetadata{RuntimeLaunchID: "launch-1"},
	}
	st.sessions[rec.ID] = rec
	finalized := 0
	var revisions []int64
	finalizer := &fakeUsageFinalizer{store: st}
	finalizer.onFinalize = func(id domain.SessionID, launchID string, sessionRevision int64) error {
		revisions = append(revisions, sessionRevision)
		if finalizer.calls == 1 {
			if err := m.ApplyActivitySignal(ctx, id, ports.ActivitySignal{
				Valid:     true,
				State:     domain.ActivityExited,
				Timestamp: now,
				Event:     "process-exited",
				LaunchID:  launchID,
			}); err != nil {
				return err
			}
		}
		current := st.sessions[id]
		if !current.IsTerminated &&
			current.Metadata.RuntimeLaunchID == launchID &&
			current.Revision == sessionRevision {
			finalized++
		}
		return nil
	}
	m.SetUsageFinalizer(finalizer)
	facts := ports.RuntimeFacts{
		Runtime:    ports.ProbeDead,
		LaunchID:   "launch-1",
		ObservedAt: now,
	}

	if err := m.ApplyRuntimeObservation(ctx, rec.ID, facts); err != nil {
		t.Fatal(err)
	}
	got := st.sessions[rec.ID]
	if finalized != 0 || got.IsTerminated || got.Activity.State != domain.ActivityExited || !got.UpdatedAt.Equal(now) {
		t.Fatalf("first pass finalized=%d session=%+v, want no finalization and live exited revision", finalized, got)
	}

	if err := m.ApplyRuntimeObservation(ctx, rec.ID, facts); err != nil {
		t.Fatal(err)
	}
	got = st.sessions[rec.ID]
	if finalizer.calls != 2 || finalized != 1 || !got.IsTerminated {
		t.Fatalf("second pass finalizer calls=%d finalized=%d session=%+v", finalizer.calls, finalized, got)
	}
	if len(revisions) != 2 || revisions[0] != rec.Revision || revisions[1] != rec.Revision+1 {
		t.Fatalf("finalizer revisions=%v, want [%d %d]", revisions, rec.Revision, rec.Revision+1)
	}
}

func TestRuntimeObservation_ConfirmedDeathIsSuppressedDuringSessionMutation(t *testing.T) {
	m, st, _ := newManager()
	m.SetSessionOperationGate(fixedSessionOperationGate(true))
	rec := working("mer-1")
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	st.sessions["mer-1"] = rec

	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeFailed}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("runtime observation mutated session during exclusive operation: got %+v, want %+v", got, rec)
	}
}

func TestRuntimeObservation_FailedProbeDoesNotMutate(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = working("mer-1")
	before := st.sessions["mer-1"]
	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeFailed, Workload: ports.ProbeFailed}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("failed probe should not persist a state, got %+v", st.sessions["mer-1"])
	}
}

func TestRuntimeObservation_ExitedWorkloadKeepsSessionLive(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	st.sessions["mer-1"] = rec
	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeAlive, Workload: ports.ProbeDead, LaunchID: "launch-1"}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("want live/exited, got %+v", got)
	}
}

func TestRuntimeObservation_AliveWorkloadCannotResurrectExitedSession(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	rec.Metadata.RuntimeLaunchID = "launch-1"
	st.sessions["mer-1"] = rec
	before := st.sessions["mer-1"]

	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{
		Runtime:  ports.ProbeAlive,
		Workload: ports.ProbeAlive,
		LaunchID: "launch-1",
	}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("original supervisor observation resurrected exited session: %+v", st.sessions["mer-1"])
	}
}

// ExitAgent destroys a terminal on purpose and keeps the session; Resume
// builds a new one. That runtime's death must leave the session live. A release
// names one launch only: a later launch that dies after its agent exited is a
// crash like any other (the exit hook can win the race with the reaper).
func TestRuntimeObservation_ReleasedRuntimeDeathKeepsSessionLive(t *testing.T) {
	for _, tc := range []struct {
		name      string
		released  string
		terminate bool
	}{
		{name: "released launch", released: "launch-1", terminate: false},
		{name: "earlier launch released", released: "launch-0", terminate: true},
		{name: "nothing released", released: "", terminate: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("mer-1")
			rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Now().Add(-2 * time.Minute)}
			rec.Metadata.RuntimeLaunchID = "launch-1"
			rec.Metadata.RuntimeReleasedLaunchID = tc.released
			st.sessions["mer-1"] = rec

			if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{
				Runtime:  ports.ProbeDead,
				Workload: ports.ProbeFailed,
				LaunchID: "launch-1",
			}); err != nil {
				t.Fatal(err)
			}
			if got := st.sessions["mer-1"]; got.IsTerminated != tc.terminate {
				t.Fatalf("terminated = %v, want %v", got.IsTerminated, tc.terminate)
			}
		})
	}
}

func TestRuntimeObservation_StaleLaunchIsIgnored(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-2"
	st.sessions["mer-1"] = rec
	before := st.sessions["mer-1"]
	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeAlive, Workload: ports.ProbeDead, LaunchID: "launch-1"}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("stale launch observation mutated session: %+v", st.sessions["mer-1"])
	}
}

func TestActivity_InvalidIsIgnored(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = working("mer-1")
	before := st.sessions["mer-1"]
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: false, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatal("invalid signal must not mutate")
	}
}

func TestActivity_MetadataOnlyStoresAgentSessionIDWithoutChangingActivity(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	rec.FirstSignalAt = time.Now().Add(-time.Minute)
	st.sessions["mer-1"] = rec

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		LaunchID: "launch-1", AgentSessionID: "native-session-1",
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.Metadata.AgentSessionID != "native-session-1" {
		t.Fatalf("AgentSessionID = %q, want native-session-1", got.Metadata.AgentSessionID)
	}
	if got.Metadata.AgentSessionIDLaunchID != "launch-1" {
		t.Fatalf("AgentSessionIDLaunchID = %q, want launch-1", got.Metadata.AgentSessionIDLaunchID)
	}
	if got.Activity != rec.Activity {
		t.Fatalf("metadata-only hook changed activity: got %+v, want %+v", got.Activity, rec.Activity)
	}
	if !got.FirstSignalAt.Equal(rec.FirstSignalAt) {
		t.Fatalf("metadata-only hook changed FirstSignalAt: got %v, want %v", got.FirstSignalAt, rec.FirstSignalAt)
	}
}

func TestActivity_UserPromptStoresItsSignalTimestamp(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	rec.FirstSignalAt = time.Now().Add(-time.Minute)
	st.sessions[rec.ID] = rec
	signalAt := time.Unix(456, 0).UTC()

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		LaunchID: "launch-1", LatestUserPrompt: "eventless payload alias", Timestamp: signalAt.Add(-time.Minute),
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions[rec.ID]
	if got.Metadata.LatestUserPrompt != "" || !got.Metadata.LatestUserPromptAt.IsZero() {
		t.Fatalf("eventless payload advanced user fact: %q at %s", got.Metadata.LatestUserPrompt, got.Metadata.LatestUserPromptAt)
	}

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: rec.Activity.State, Event: "user-prompt-submit", LaunchID: "launch-1",
		LatestUserPrompt: "keep the row compact", Timestamp: signalAt,
	}); err != nil {
		t.Fatal(err)
	}
	got = st.sessions[rec.ID]
	if got.Metadata.LatestUserPrompt != "keep the row compact" || !got.Metadata.LatestUserPromptAt.Equal(signalAt) {
		t.Fatalf("latest user prompt = %q at %s", got.Metadata.LatestUserPrompt, got.Metadata.LatestUserPromptAt)
	}

	repeatedAt := signalAt.Add(time.Minute)
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: got.Activity.State, Event: "user-prompt-submit", LaunchID: "launch-1",
		LatestUserPrompt: "keep the row compact", Timestamp: repeatedAt,
	}); err != nil {
		t.Fatal(err)
	}
	got = st.sessions[rec.ID]
	if !got.Metadata.LatestUserPromptAt.Equal(repeatedAt) {
		t.Fatalf("repeated user prompt timestamp = %s, want %s", got.Metadata.LatestUserPromptAt, repeatedAt)
	}
}

func TestActivity_MixedHumanPromptKeepsSemanticReceiptAfterCheckpointOverwrite(t *testing.T) {
	store, err := sqlite.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open sqlite store: %v", err)
	}
	t.Cleanup(func() {
		if err := store.Close(); err != nil {
			t.Errorf("close sqlite store: %v", err)
		}
	})
	now := time.Now().UTC()
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		Metadata:  domain.SessionMetadata{RuntimeLaunchID: "launch-1"},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	const deliveryID = "report-batch:mixedhuman1"
	manager := New(store, nil)
	if err := manager.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit", LaunchID: "launch-1",
		LatestUserPrompt: "human text containing an internal report", Timestamp: now.Add(time.Second),
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman, CoordinationID: deliveryID,
	}); err != nil {
		t.Fatalf("apply mixed human prompt: %v", err)
	}
	afterMixed, found, err := store.GetSession(ctx, rec.ID)
	if err != nil || !found {
		t.Fatalf("load mixed prompt session: found=%v err=%v", found, err)
	}
	if afterMixed.Metadata.LatestUserPrompt != "human text containing an internal report" ||
		afterMixed.Metadata.ConversationCheckpointState == domain.ConversationCheckpointCoordination {
		t.Fatalf("mixed prompt was not retained as human checkpoint: %+v", afterMixed.Metadata)
	}
	if accepted, err := store.SemanticDeliveryAccepted(ctx, rec.ID, "launch-1", deliveryID); err != nil || !accepted {
		t.Fatalf("mixed human prompt receipt: accepted=%v err=%v", accepted, err)
	}

	if err := manager.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit", LaunchID: "launch-1",
		LatestUserPrompt: "a later human prompt replaced the checkpoint", Timestamp: now.Add(2 * time.Second),
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman,
	}); err != nil {
		t.Fatalf("apply later human prompt: %v", err)
	}
	afterOverwrite, found, err := store.GetSession(ctx, rec.ID)
	if err != nil || !found {
		t.Fatalf("load overwritten session: found=%v err=%v", found, err)
	}
	if afterOverwrite.Metadata.LatestUserPrompt != "a later human prompt replaced the checkpoint" {
		t.Fatalf("latest user prompt = %q", afterOverwrite.Metadata.LatestUserPrompt)
	}
	if accepted, err := store.SemanticDeliveryAccepted(ctx, rec.ID, "launch-1", deliveryID); err != nil || !accepted {
		t.Fatalf("receipt lost after checkpoint overwrite: accepted=%v err=%v", accepted, err)
	}
}

// Acceptance needs a runtime launch and a store that can record it. Without
// either, the prompt's activity projection still applies, as before acceptance
// was recorded at all.
func TestActivity_CoordinationIDWithoutAcceptanceStillProjectsActivity(t *testing.T) {
	for _, tt := range []struct {
		name       string
		launchID   string
		acceptance bool
	}{
		{name: "no runtime launch", launchID: "", acceptance: true},
		{name: "store cannot record acceptance", launchID: "launch-1", acceptance: false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m, store, _ := newManager()
			if tt.acceptance {
				m.store = &fakeSemanticDeliveryActivityStore{fakeStore: store}
			}
			rec := working("mer-1")
			rec.Activity.State = domain.ActivityIdle
			rec.Metadata.RuntimeLaunchID = tt.launchID
			store.sessions[rec.ID] = rec
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit", LaunchID: tt.launchID,
				CoordinationID: "report-batch:no-acceptance",
			}); err != nil {
				t.Fatalf("ApplyActivitySignal: %v", err)
			}
			if got := store.sessions[rec.ID].Activity.State; got != domain.ActivityActive {
				t.Fatalf("activity = %q, want active", got)
			}
		})
	}
}

func TestActivity_ReorderedPromptPreservesLatestHumanCheckpoint(t *testing.T) {
	promptAt := time.Unix(456, 0).UTC()
	for _, tt := range []struct {
		name    string
		prompt  string
		at      time.Time
		wantNew bool
	}{
		{name: "older duplicate", prompt: "current prompt", at: promptAt.Add(-time.Minute)},
		{name: "older different prompt", prompt: "old prompt", at: promptAt.Add(-time.Minute)},
		{name: "exact duplicate", prompt: "current prompt", at: promptAt},
		{name: "equal time different prompt", prompt: "new prompt", at: promptAt, wantNew: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("mer-1")
			rec.Metadata.RuntimeLaunchID = "launch-current"
			rec.Metadata.AgentSessionID = "native-current"
			rec.Metadata.AgentSessionIDLaunchID = "launch-current"
			st.sessions[rec.ID] = rec
			for _, signal := range []ports.ActivitySignal{
				{Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
					LaunchID: "launch-current", AgentSessionID: "native-current",
					LatestUserPrompt: "current prompt", Timestamp: promptAt},
				{Valid: true, State: domain.ActivityIdle, Event: "stop",
					LaunchID: "launch-current", AgentSessionID: "native-current",
					LatestAssistantUpdate: "current answer", Timestamp: promptAt.Add(time.Second)},
			} {
				if err := m.ApplyActivitySignal(ctx, rec.ID, signal); err != nil {
					t.Fatal(err)
				}
			}
			before, _, err := st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
				LaunchID: "launch-current", AgentSessionID: "native-current",
				LatestUserPrompt: tt.prompt, Timestamp: tt.at,
			}); err != nil {
				t.Fatal(err)
			}
			got, _, err := st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !got.Metadata.LatestUserPromptAt.Equal(promptAt) {
				t.Fatalf("last human message time regressed to %s, want %s", got.Metadata.LatestUserPromptAt, promptAt)
			}
			if tt.wantNew {
				if got.Metadata.LatestUserPrompt != "new prompt" || got.Metadata.LatestAssistantUpdate != "" ||
					got.Metadata.ConversationCheckpointState != domain.ConversationCheckpointPrompt {
					t.Fatalf("equal-time new prompt lost its own boundary: %+v", got.Metadata)
				}
			} else {
				if tt.prompt != before.Metadata.LatestUserPrompt {
					before.Metadata.ConversationCheckpointUnsettled = true
				}
				if got.Metadata != before.Metadata {
					t.Fatalf("delayed or duplicate prompt replaced newer checkpoint or lost ordering uncertainty: got %+v, want %+v", got.Metadata, before.Metadata)
				}
			}
		})
	}
}

func TestActivity_MetadataOnlyConfirmsIdentityWithoutCreatingActivityReceipt(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	rec.FirstSignalAt = time.Time{}
	st.sessions["mer-1"] = rec

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Event: "session-start", LaunchID: "launch-1", AgentSessionID: "native-session-1",
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.Metadata.AgentSessionID != "native-session-1" || got.Metadata.AgentSessionIDLaunchID != "launch-1" {
		t.Fatalf("metadata-only hook did not confirm current native identity: %+v", got.Metadata)
	}
	if !got.FirstSignalAt.IsZero() {
		t.Fatalf("metadata-only hook created an activity receipt: %v", got.FirstSignalAt)
	}
	if got.Activity != rec.Activity {
		t.Fatalf("metadata-only hook changed activity: got %+v, want %+v", got.Activity, rec.Activity)
	}
}

func TestActivity_SameStateSignalStillStoresAgentSessionID(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	rec.FirstSignalAt = time.Now().Add(-time.Minute)
	st.sessions["mer-1"] = rec

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid:          true,
		State:          rec.Activity.State,
		LaunchID:       "launch-1",
		AgentSessionID: "native-session-1",
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.Metadata.AgentSessionID != "native-session-1" {
		t.Fatalf("AgentSessionID = %q, want native-session-1", got.Metadata.AgentSessionID)
	}
	if got.Metadata.AgentSessionIDLaunchID != "launch-1" {
		t.Fatalf("AgentSessionIDLaunchID = %q, want launch-1", got.Metadata.AgentSessionIDLaunchID)
	}
	if got.Activity != rec.Activity {
		t.Fatalf("same-state metadata signal changed activity: got %+v, want %+v", got.Activity, rec.Activity)
	}
}

func TestActivity_TerminalReconciliationRequiresUnchangedSnapshot(t *testing.T) {
	m, st, _ := newManager()
	updatedAt := time.Unix(100, 0).UTC()
	rec := working("mer-1")
	rec.Kind = domain.KindWorker
	rec.FirstSignalAt = updatedAt
	rec.UpdatedAt = updatedAt
	st.sessions[rec.ID] = rec
	staleRevision := rec.Revision - 1

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid:            true,
		State:            domain.ActivityIdle,
		Event:            "terminal-idle",
		ExpectedRevision: &staleRevision,
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityActive {
		t.Fatalf("stale reconciliation changed activity to %q", got)
	}

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid:            true,
		State:            domain.ActivityIdle,
		Event:            "terminal-idle",
		ExpectedRevision: &rec.Revision,
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("current reconciliation left activity %q", got)
	}

	idleRevision := st.sessions[rec.ID].Revision
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid:            true,
		State:            domain.ActivityActive,
		Event:            "terminal-active",
		ExpectedRevision: &idleRevision,
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityActive {
		t.Fatalf("current idle snapshot did not reconcile to active: %q", got)
	}
}

func TestActivity_RepeatedUserPromptFencesTerminalReconciliation(t *testing.T) {
	m, st, _ := newManager()
	before := time.Unix(100, 0).UTC()
	after := before // Session writes need not move the wall-clock timestamp.
	m.clock = func() time.Time { return after }
	rec := working("mer-1")
	rec.FirstSignalAt = before
	rec.UpdatedAt = before
	st.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true,
		State: domain.ActivityActive,
		Event: "user-prompt-submit",
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[rec.ID].UpdatedAt; !got.Equal(after) {
		t.Fatalf("updated at = %v, want %v", got, after)
	}

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid:            true,
		State:            domain.ActivityIdle,
		Event:            "terminal-idle",
		ExpectedRevision: &rec.Revision,
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityActive {
		t.Fatalf("fresh prompt was overwritten with %q", got)
	}
}

func TestActivity_BlankAgentSessionIDDoesNotOverwriteMetadata(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.AgentSessionID = "existing-native-1"
	st.sessions["mer-1"] = rec

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid:          true,
		State:          domain.ActivityActive,
		AgentSessionID: "   ",
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Metadata.AgentSessionID; got != "existing-native-1" {
		t.Fatalf("AgentSessionID = %q, want existing-native-1", got)
	}
}

func TestActivity_MissingSessionReturnsNotFound(t *testing.T) {
	m, _, _ := newManager()
	err := m.ApplyActivitySignal(ctx, "missing-1", ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput})
	if !errors.Is(err, ports.ErrSessionNotFound) {
		t.Fatalf("err = %v, want ErrSessionNotFound", err)
	}
}

func TestActivity_ExitedPreservesLiveSessionAndRejectsDelayedHooks(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.FirstSignalAt = time.Now().Add(-time.Minute)
	st.sessions["mer-1"] = rec
	m.flights["mer-1"] = &toolFlight{inflight: map[string]string{"tool-1": "Bash"}, blockedCandidates: map[string]struct{}{"tool-1": {}}}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityExited}); err != nil {
		t.Fatal(err)
	}
	exited := st.sessions["mer-1"]
	if exited.IsTerminated || exited.Activity.State != domain.ActivityExited {
		t.Fatalf("agent exit should preserve live session, got %+v", exited)
	}
	if _, ok := m.flights["mer-1"]; ok {
		t.Fatal("tool-flight state leaked after agent exit")
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive}); err != nil {
		t.Fatal(err)
	}
	stillExited := st.sessions["mer-1"]
	if stillExited.IsTerminated || stillExited.Activity.State != domain.ActivityExited {
		t.Fatalf("delayed active signal resurrected exited launch: %+v", stillExited)
	}
}

func TestActivity_UserPromptResumesExitedWorkload(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	rec.Metadata.RuntimeLaunchID = "launch-2"
	st.sessions["mer-1"] = rec
	signalAt := time.Unix(123, 0).UTC()

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid:     true,
		State:     domain.ActivityActive,
		Event:     "user-prompt-submit",
		Timestamp: signalAt,
		LaunchID:  "launch-2",
	}); err != nil {
		t.Fatal(err)
	}

	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State != domain.ActivityActive {
		t.Fatalf("valid prompt did not resume exited workload: %+v", got)
	}
	if !got.Activity.LastActivityAt.Equal(signalAt) {
		t.Fatalf("last activity = %v, want %v", got.Activity.LastActivityAt, signalAt)
	}
}

func TestActivity_StaleUserPromptDoesNotResumeExitedWorkload(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	rec.Metadata.RuntimeLaunchID = "launch-2"
	st.sessions["mer-1"] = rec

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid:    true,
		State:    domain.ActivityActive,
		Event:    "user-prompt-submit",
		LaunchID: "launch-1",
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("stale prompt resumed exited workload: %+v", got)
	}
}

func TestActivity_CurrentChatControllerResumesExitedWorkload(t *testing.T) {
	signals := []ports.ActivitySignal{
		{Valid: true, State: domain.ActivityActive, Event: "chat.turn.started", ControllerGeneration: "gen-current"},
		{Valid: true, State: domain.ActivityIdle, Event: "chat.turn.completed", ControllerGeneration: "gen-current"},
		{Valid: true, State: domain.ActivityWaitingInput, Event: "chat.input.requested", ControllerGeneration: "gen-current"},
	}
	for _, signal := range signals {
		m, st, _ := newManager()
		st.sessions["mer-1"] = domain.SessionRecord{
			ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat,
			Metadata: domain.SessionMetadata{ControllerGeneration: "gen-current"},
			Activity: domain.Activity{State: domain.ActivityExited},
		}
		if err := m.ApplyActivitySignal(ctx, "mer-1", signal); err != nil {
			t.Fatalf("event %q: %v", signal.Event, err)
		}
		if got := st.sessions["mer-1"].Activity.State; got != signal.State {
			t.Fatalf("event %q left state %q, want %q", signal.Event, got, signal.State)
		}
	}
}

func TestActivity_LivenessProbeResumesExitedWorkload(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	rec.Metadata.RuntimeLaunchID = "launch-2"
	st.sessions["mer-1"] = rec
	signalAt := time.Unix(123, 0).UTC()

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid:     true,
		State:     domain.ActivityIdle,
		Event:     "liveness-probe",
		Timestamp: signalAt,
		LaunchID:  "launch-2",
	}); err != nil {
		t.Fatal(err)
	}

	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State != domain.ActivityIdle {
		t.Fatalf("liveness probe did not reconcile exited workload: %+v", got)
	}
	if !got.Activity.LastActivityAt.Equal(signalAt) {
		t.Fatalf("last activity = %v, want %v", got.Activity.LastActivityAt, signalAt)
	}
}

func TestActivity_StaleLaunchSignalIsIgnored(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-2"
	st.sessions["mer-1"] = rec
	before := st.sessions["mer-1"]
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityExited, LaunchID: "launch-1"}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("stale process exit mutated session: %+v", st.sessions["mer-1"])
	}
}

func TestActivity_NewLaunchSignalWaitsForMarkSpawned(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	rec.Metadata.RuntimeLaunchID = "launch-old"
	st.sessions["mer-1"] = rec

	if err := m.PrepareLaunch("mer-1", "launch-new"); err != nil {
		t.Fatal(err)
	}
	signalAt := time.Unix(123, 0).UTC()
	signalDone := make(chan error, 1)
	go func() {
		signalDone <- m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
			Valid:     true,
			State:     domain.ActivityActive,
			Timestamp: signalAt,
			LaunchID:  "launch-new",
		})
	}()

	select {
	case err := <-signalDone:
		t.Fatalf("new-generation signal completed before MarkSpawned: %v", err)
	case <-time.After(25 * time.Millisecond):
	}

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{
		RuntimeHandleID: "pane-mer-1",
		RuntimeLaunchID: "launch-new",
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-signalDone; err != nil {
		t.Fatal(err)
	}

	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State != domain.ActivityActive {
		t.Fatalf("early signal was not applied after spawn commit: %+v", got)
	}
	if got.Metadata.RuntimeLaunchID != "launch-new" {
		t.Fatalf("runtime launch id = %q, want launch-new", got.Metadata.RuntimeLaunchID)
	}
	if !got.FirstSignalAt.Equal(signalAt) {
		t.Fatalf("first signal at = %v, want %v", got.FirstSignalAt, signalAt)
	}
}

func TestActivity_CancelledLaunchReleasesAndRejectsEarlySignal(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	rec.Metadata.RuntimeLaunchID = "launch-old"
	st.sessions["mer-1"] = rec

	if err := m.PrepareLaunch("mer-1", "launch-new"); err != nil {
		t.Fatal(err)
	}
	signalDone := make(chan error, 1)
	go func() {
		signalDone <- m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
			Valid:    true,
			State:    domain.ActivityActive,
			LaunchID: "launch-new",
		})
	}()

	m.CancelLaunch("mer-1", "launch-new")
	if err := <-signalDone; err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("cancelled launch signal mutated durable state: %+v", got)
	}
}

func TestPrepareLaunchRejectsOverlappingGeneration(t *testing.T) {
	m, _, _ := newManager()
	if err := m.PrepareLaunch("mer-1", "launch-1"); err != nil {
		t.Fatal(err)
	}
	if err := m.PrepareLaunch("mer-1", "launch-1"); err != nil {
		t.Fatalf("same generation should be idempotent: %v", err)
	}
	if err := m.PrepareLaunch("mer-1", "launch-2"); err == nil {
		t.Fatal("overlapping generation was accepted")
	}
	m.CancelLaunch("mer-1", "launch-1")
}

func TestActivity_MainPromptStartsNewConversationCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "previous prompt"
	rec.Metadata.LatestAssistantUpdate = "previous answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "launch-current"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	rec.Metadata.ConversationCheckpointUnsettled = true
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		LaunchID: "launch-current", AgentSessionID: "native-current",
		LatestUserPrompt: "current prompt", LatestAssistantUpdate: "stale payload alias",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal prompt: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != "current prompt" || got.LatestAssistantUpdate != "" {
		t.Fatalf("checkpoint after prompt = user:%q assistant:%q, want current prompt with no prior-turn answer",
			got.LatestUserPrompt, got.LatestAssistantUpdate)
	}
	if got.ConversationCheckpointState != domain.ConversationCheckpointPrompt ||
		got.ConversationCheckpointGeneration != "launch-current" ||
		got.ConversationCheckpointNativeID != "native-current" ||
		got.ConversationCheckpointUnsettled {
		t.Fatalf("prompt provenance = state:%q generation:%q native:%q", got.ConversationCheckpointState,
			got.ConversationCheckpointGeneration, got.ConversationCheckpointNativeID)
	}

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		LaunchID: "launch-current", AgentSessionID: "native-current",
		LatestUserPrompt: "stale payload alias", LatestAssistantUpdate: "current answer",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal stop: %v", err)
	}
	got = store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != "current prompt" || got.LatestAssistantUpdate != "current answer" {
		t.Fatalf("completed checkpoint = user:%q assistant:%q", got.LatestUserPrompt, got.LatestAssistantUpdate)
	}
	if got.ConversationCheckpointState != domain.ConversationCheckpointComplete {
		t.Fatalf("completed checkpoint state = %q, want complete", got.ConversationCheckpointState)
	}
}

func TestActivity_CodexCheckpointRequiresSameTurnStop(t *testing.T) {
	for _, stopTurn := range []string{"native-turn", "older-turn", ""} {
		t.Run("stop="+stopTurn, func(t *testing.T) {
			m, store, _ := newManager()
			rec := working("mer-1")
			rec.Harness = domain.HarnessCodex
			rec.Metadata.RuntimeLaunchID = "launch-current"
			rec.Metadata.AgentSessionID = "native-current"
			rec.Metadata.AgentSessionIDLaunchID = "launch-current"
			store.sessions[rec.ID] = rec
			prompt := ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
				LaunchID: "launch-current", AgentSessionID: "native-current", ProviderTurnID: "native-turn", LatestUserPrompt: "continue"}
			if err := m.ApplyActivitySignal(ctx, rec.ID, prompt); err != nil {
				t.Fatal(err)
			}
			got := store.sessions[rec.ID].Metadata
			if got.ConversationCheckpointState != domain.ConversationCheckpointPrompt || got.ConversationCheckpointTurnID != "native-turn" {
				t.Fatalf("prompt checkpoint: %+v", got)
			}
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, Event: "stop",
				LaunchID: "launch-current", AgentSessionID: "native-current", ProviderTurnID: stopTurn}); err != nil {
				t.Fatal(err)
			}
			got = store.sessions[rec.ID].Metadata
			if stopTurn == "native-turn" {
				if got.ConversationCheckpointState != domain.ConversationCheckpointComplete || got.ConversationCheckpointUnsettled {
					t.Fatalf("matching Stop checkpoint: %+v", got)
				}
			} else if got.ConversationCheckpointState != domain.ConversationCheckpointPrompt || !got.ConversationCheckpointUnsettled {
				t.Fatalf("unmatched Stop must fail closed: %+v", got)
			}
		})
	}
}

func TestActivity_MainPromptWithoutTextInvalidatesPriorConversationCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "previous prompt"
	rec.Metadata.LatestAssistantUpdate = "previous answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "launch-current"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	store.sessions[rec.ID] = rec

	// The event boundary is authoritative even when a provider omits the prompt
	// text. Retaining the previous completed pair would make it look like the new
	// turn never started and could permanently gate replay on stale history.
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		LaunchID: "launch-current", AgentSessionID: "native-current",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != "" || got.LatestAssistantUpdate != "" {
		t.Fatalf("prior checkpoint survived a new main-turn boundary without text: %+v", got)
	}
	if got.ConversationCheckpointState != domain.ConversationCheckpointPrompt {
		t.Fatalf("missing-text prompt state = %q, want prompt", got.ConversationCheckpointState)
	}
}

func TestActivity_CoordinationPromptFollowedByPromptlessStopDoesNotAdvanceCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	m.store = &fakeSemanticDeliveryActivityStore{fakeStore: store}
	previousPromptAt := time.Unix(122, 0).UTC()
	coordinationPromptAt := previousPromptAt.Add(time.Minute)
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "terminal-generation"
	rec.Metadata.AgentSessionID = "native-1"
	rec.Metadata.AgentSessionIDLaunchID = "terminal-generation"
	rec.Metadata.LatestUserPrompt = "last real user direction"
	rec.Metadata.LatestUserPromptAt = previousPromptAt
	rec.Metadata.LatestAssistantUpdate = "last real assistant update"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "terminal-generation"
	rec.Metadata.ConversationCheckpointNativeID = "native-1"
	store.sessions[rec.ID] = rec

	// The hook client recognizes AO's continuation kickoff and therefore omits
	// its text. Lifecycle must still carry that ineligible turn boundary across
	// to the provider's later Stop, which need not echo the prompt.
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		LaunchID: "terminal-generation", AgentSessionID: "native-1",
		Timestamp:                    coordinationPromptAt,
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginCoordination,
		CoordinationID:               "report-batch:abc123",
	}); err != nil {
		t.Fatalf("apply coordination prompt boundary: %v", err)
	}
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		LaunchID: "terminal-generation", AgentSessionID: "native-1",
		LatestAssistantUpdate: "AO continuation acknowledged",
		Timestamp:             coordinationPromptAt.Add(time.Second),
	}); err != nil {
		t.Fatalf("apply promptless coordination Stop: %v", err)
	}

	got := store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != rec.Metadata.LatestUserPrompt ||
		!got.LatestUserPromptAt.Equal(previousPromptAt) ||
		got.LatestAssistantUpdate != rec.Metadata.LatestAssistantUpdate ||
		got.ConversationCheckpointState != domain.ConversationCheckpointCoordination ||
		got.ConversationCheckpointTurnID != "report-batch:abc123" {
		t.Fatalf("coordination turn advanced user checkpoint: got %+v, want prior human facts at %s",
			got, previousPromptAt)
	}
}

func TestActivity_StopWithoutCurrentPromptNeverPairsWithPriorTurn(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "prior turn prompt"
	rec.Metadata.LatestUserPromptAt = time.Unix(122, 0).UTC()
	rec.Metadata.LatestAssistantUpdate = "prior turn answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "launch-current"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	store.sessions[rec.ID] = rec

	// The current turn's UserPromptSubmit was lost. Stop must not combine its
	// assistant with the only prompt AO has, which belongs to the prior turn. The
	// older coherent checkpoint stays intact while a hard unresolved-boundary
	// witness records that replay cannot safely stop there.
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		LaunchID: "launch-current", AgentSessionID: "native-current",
		LatestAssistantUpdate: "new turn answer with missing prompt boundary",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal stop: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != "prior turn prompt" || !got.LatestUserPromptAt.Equal(rec.Metadata.LatestUserPromptAt) ||
		got.LatestAssistantUpdate != "prior turn answer" ||
		got.ConversationCheckpointState != domain.ConversationCheckpointComplete ||
		got.ConversationCheckpointGeneration != "launch-current" ||
		got.ConversationCheckpointNativeID != "native-current" ||
		!got.ConversationCheckpointUnsettled {
		t.Fatalf("out-of-order Stop did not retain unresolved boundary: %+v", got)
	}
}

func TestActivity_AgyTUIStopRetainsCheckpointForNativeHistoryReplay(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Harness = domain.HarnessAgy
	rec.Mode = domain.SessionModeTUI
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "prior Chat prompt"
	rec.Metadata.LatestUserPromptAt = time.Unix(122, 0).UTC()
	rec.Metadata.LatestAssistantUpdate = "prior Chat answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "old-chat-generation"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		LaunchID: "launch-current", AgentSessionID: "native-current",
		LatestAssistantUpdate: "TUI answer without a prompt-boundary hook",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal stop: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != rec.Metadata.LatestUserPrompt ||
		got.LatestAssistantUpdate != rec.Metadata.LatestAssistantUpdate ||
		got.ConversationCheckpointState != rec.Metadata.ConversationCheckpointState ||
		got.ConversationCheckpointUnsettled {
		t.Fatalf("Agy Stop changed the trusted checkpoint or marked it unsettled: %+v", got)
	}
}

func TestActivity_NonBoundaryEventCannotReplaceConversationCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "trusted prompt"
	rec.Metadata.LatestUserPromptAt = time.Unix(123, 0).UTC()
	rec.Metadata.LatestAssistantUpdate = "trusted answer"
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "post-tool-use",
		LaunchID: "launch-current", AgentSessionID: "native-current",
		LatestUserPrompt: "repeated payload alias", LatestAssistantUpdate: "tool output alias",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.LatestUserPrompt != "trusted prompt" || !got.LatestUserPromptAt.Equal(rec.Metadata.LatestUserPromptAt) ||
		got.LatestAssistantUpdate != "trusted answer" {
		t.Fatalf("non-boundary event replaced the trusted checkpoint: %+v", got)
	}
}

func TestActivity_NewNativeConversationClearsPriorConversationCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-old"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "old conversation prompt"
	rec.Metadata.LatestAssistantUpdate = "old conversation answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		LaunchID: "launch-current", AgentSessionID: "native-new",
		TranscriptPath: "/tmp/native-new.jsonl",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.AgentSessionID != "native-new" || got.AgentSessionIDLaunchID != "launch-current" {
		t.Fatalf("native identity = id:%q launch:%q", got.AgentSessionID, got.AgentSessionIDLaunchID)
	}
	if got.LatestUserPrompt != "" || got.LatestAssistantUpdate != "" {
		t.Fatalf("old native conversation checkpoint survived identity change: %+v", got)
	}
	if got.ConversationCheckpointState != domain.ConversationCheckpointEmpty {
		t.Fatalf("new conversation checkpoint state = %q, want empty", got.ConversationCheckpointState)
	}
}

// TestActivity_OpenCodeParentOnlyTrafficPreservesNativeIdentity pins the
// plugin-side child filter from the lifecycle side: the OpenCode plugins forward
// only parent-session events, so folded subagent activity must never move the
// persisted native id (the restore handle) or reset the parent conversation
// checkpoint. A child id arriving here would be a plugin regression.
func TestActivity_OpenCodeParentOnlyTrafficPreservesNativeIdentity(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessOpenCode, domain.HarnessOpenCodeV2} {
		t.Run(string(harness), func(t *testing.T) {
			m, store, _ := newManager()
			rec := working("mer-1")
			rec.Harness = harness
			rec.Metadata.RuntimeLaunchID = "launch-current"
			rec.Metadata.AgentSessionID = "native-parent"
			rec.Metadata.AgentSessionIDLaunchID = "launch-current"
			rec.Metadata.LatestUserPrompt = "parent prompt"
			rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointPrompt
			store.sessions[rec.ID] = rec

			for _, s := range []ports.ActivitySignal{
				{Valid: true, State: domain.ActivityActive, Event: "active", LaunchID: "launch-current", AgentSessionID: "native-parent"},
				{Valid: true, State: domain.ActivityBlocked, Event: "permission-blocked", LaunchID: "launch-current", AgentSessionID: "native-parent"},
				{Valid: true, State: domain.ActivityActive, Event: "permission-resolved", LaunchID: "launch-current", AgentSessionID: "native-parent"},
				{Valid: true, State: domain.ActivityActive, Event: "active", LaunchID: "launch-current", AgentSessionID: "native-parent", ToolName: "read", ToolUseID: "folded-child-tool"},
			} {
				if err := m.ApplyActivitySignal(ctx, rec.ID, s); err != nil {
					t.Fatalf("%s: %v", s.Event, err)
				}
				got := store.sessions[rec.ID].Metadata
				if got.AgentSessionID != "native-parent" {
					t.Fatalf("after %s: AgentSessionID = %q, want native-parent", s.Event, got.AgentSessionID)
				}
				if got.ConversationCheckpointState != domain.ConversationCheckpointPrompt || got.LatestUserPrompt != "parent prompt" {
					t.Fatalf("after %s: checkpoint = %q prompt = %q, want the parent turn intact",
						s.Event, got.ConversationCheckpointState, got.LatestUserPrompt)
				}
			}
		})
	}
}

func TestActivity_NewRuntimeLaunchClearsPriorConversationCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-old"
	rec.Metadata.LatestUserPrompt = "old launch prompt"
	rec.Metadata.LatestAssistantUpdate = "old launch answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointUnsettled = true
	store.sessions[rec.ID] = rec

	// A SessionStart hook proves that this native conversation belongs to the
	// current runtime launch, but it carries no main-turn checkpoint of its own.
	// Text observed under the prior launch must not become a hard replay gate for
	// an interface switch from this launch.
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Event: "session-start", LaunchID: "launch-current", AgentSessionID: "native-current",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	got := store.sessions[rec.ID].Metadata
	if got.AgentSessionID != "native-current" || got.AgentSessionIDLaunchID != "launch-current" {
		t.Fatalf("native identity = id:%q launch:%q", got.AgentSessionID, got.AgentSessionIDLaunchID)
	}
	if got.LatestUserPrompt != "" || got.LatestAssistantUpdate != "" {
		t.Fatalf("old runtime launch checkpoint survived current-launch identity proof: %+v", got)
	}
	if got.ConversationCheckpointState != domain.ConversationCheckpointEmpty {
		t.Fatalf("new launch checkpoint state = %q, want empty", got.ConversationCheckpointState)
	}
	if !got.ConversationCheckpointUnsettled {
		t.Fatal("same-native runtime restart erased unresolved provider turn boundary")
	}
}

func TestActivity_NewCheckpointEpochKeepsLastHumanTimeMonotonic(t *testing.T) {
	lastHumanAt := time.Unix(456, 0).UTC()
	for _, tt := range []struct {
		name           string
		previousLaunch string
		previousNative string
	}{
		{name: "new native identity", previousLaunch: "launch-current", previousNative: "native-old"},
		{name: "new runtime launch", previousLaunch: "launch-old", previousNative: "native-current"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("mer-1")
			rec.Metadata = domain.SessionMetadata{
				RuntimeLaunchID: "launch-current", AgentSessionID: tt.previousNative,
				AgentSessionIDLaunchID: tt.previousLaunch, LatestUserPrompt: "old prompt",
				LatestUserPromptAt: lastHumanAt, LatestAssistantUpdate: "old answer",
				ConversationCheckpointState:      domain.ConversationCheckpointComplete,
				ConversationCheckpointGeneration: tt.previousLaunch,
				ConversationCheckpointNativeID:   tt.previousNative,
			}
			st.sessions[rec.ID] = rec
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Event: "session-start", LaunchID: "launch-current", AgentSessionID: "native-current",
			}); err != nil {
				t.Fatal(err)
			}
			cleared, _, err := st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !cleared.Metadata.LatestUserPromptAt.Equal(lastHumanAt) ||
				cleared.Metadata.LatestUserPrompt != "" || cleared.Metadata.LatestAssistantUpdate != "" ||
				cleared.Metadata.ConversationCheckpointState != domain.ConversationCheckpointEmpty {
				t.Fatalf("epoch reset mixed old checkpoint with new owner or lost human time: %+v", cleared.Metadata)
			}
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
				LaunchID: "launch-current", AgentSessionID: "native-current",
				LatestUserPrompt: "new owner prompt", Timestamp: lastHumanAt.Add(-time.Minute),
			}); err != nil {
				t.Fatal(err)
			}
			got, _, err := st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !got.Metadata.LatestUserPromptAt.Equal(lastHumanAt) ||
				got.Metadata.LatestUserPrompt != "new owner prompt" || got.Metadata.LatestAssistantUpdate != "" ||
				got.Metadata.ConversationCheckpointState != domain.ConversationCheckpointPrompt ||
				got.Metadata.ConversationCheckpointGeneration != "launch-current" ||
				got.Metadata.ConversationCheckpointNativeID != "native-current" {
				t.Fatalf("current owner did not establish an independent checkpoint with monotonic human time: %+v", got.Metadata)
			}
			// The retained time is a session-wide high-water mark, not this
			// owner's clock. A later prompt below it is ordering-ambiguous and
			// its Stop must not validate the previous prompt with a new answer.
			for _, signal := range []ports.ActivitySignal{
				{Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
					LaunchID: "launch-current", AgentSessionID: "native-current",
					LatestUserPrompt: "later skewed prompt", Timestamp: lastHumanAt.Add(-time.Second)},
				{Valid: true, State: domain.ActivityIdle, Event: "stop",
					LaunchID: "launch-current", AgentSessionID: "native-current",
					LatestAssistantUpdate: "later answer", Timestamp: lastHumanAt},
			} {
				if err := m.ApplyActivitySignal(ctx, rec.ID, signal); err != nil {
					t.Fatal(err)
				}
			}
			got, _, err = st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !got.Metadata.ConversationCheckpointUnsettled ||
				got.Metadata.LatestUserPrompt != "new owner prompt" || got.Metadata.LatestAssistantUpdate != "" ||
				!got.Metadata.LatestUserPromptAt.Equal(lastHumanAt) {
				t.Fatalf("ambiguous prompt's Stop admitted a mixed checkpoint: %+v", got.Metadata)
			}
		})
	}
}

func TestActivity_OldRuntimeGenerationCannotReplaceConversationCheckpoint(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "current prompt"
	rec.Metadata.LatestAssistantUpdate = "current answer"
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		LaunchID: "launch-old", AgentSessionID: "native-old",
		LatestAssistantUpdate: "late old-generation answer",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	if got := store.sessions[rec.ID]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("old generation mutated current checkpoint: got %+v, want %+v", got, rec)
	}
}

func TestActivity_UntaggedTUIHookCannotMutateLaunchedRuntime(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Mode = domain.SessionModeTUI
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.LatestUserPrompt = "current prompt"
	rec.Metadata.LatestAssistantUpdate = "current answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "launch-current"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	store.sessions[rec.ID] = rec

	// Once a runtime launch owns the TUI session, an untagged legacy callback
	// cannot prove that it belongs to that generation. A delayed callback from a
	// prior launch must therefore be ignored in its entirety.
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		AgentSessionID: "native-old", LatestAssistantUpdate: "late untagged answer",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	if got := store.sessions[rec.ID]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("untagged callback mutated launched runtime: got %+v, want %+v", got, rec)
	}
}

func TestActivity_SideHeadlessClaudeRunCannotHijackTUIIdentity(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Mode = domain.SessionModeTUI
	rec.Harness = domain.HarnessClaudeCode
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-main"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	rec.Metadata.NativeTranscriptPath = "/claude/projects/wt/native-main.jsonl"
	store.sessions[rec.ID] = rec

	// A summarizer's `claude -p` in the same worktree inherits AO_SESSION_ID and
	// the current AO_RUNTIME_LAUNCH_ID, so the generation fence accepts it. Its
	// sdk-cli entrypoint proves it is not the interactive runtime AO launched:
	// its identity must not replace the main conversation and its SessionEnd
	// must not mark the live session exited (#6454).
	side := []ports.ActivitySignal{
		{Event: "session-start", LaunchID: "launch-current", AgentSessionID: "native-side",
			TranscriptPath: "/claude/projects/wt/native-side.jsonl", NativeEntrypoint: "sdk-cli"},
		{Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit", LaunchID: "launch-current",
			AgentSessionID: "native-side", LatestUserPrompt: "Summarize this agent result", NativeEntrypoint: "sdk-cli"},
		{Valid: true, State: domain.ActivityIdle, Event: "stop", LaunchID: "launch-current",
			AgentSessionID: "native-side", LatestAssistantUpdate: "one line", NativeEntrypoint: "sdk-cli"},
		{Valid: true, State: domain.ActivityExited, Event: "session-end", LaunchID: "launch-current",
			AgentSessionID: "native-side", NativeEntrypoint: "sdk-cli"},
	}
	for _, s := range side {
		s.Timestamp = time.Now().Add(time.Hour)
		if err := m.ApplyActivitySignal(ctx, rec.ID, s); err != nil {
			t.Fatalf("ApplyActivitySignal(%s): %v", s.Event, err)
		}
	}
	if got := store.sessions[rec.ID]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("headless side run mutated TUI session: got %+v, want %+v", got, rec)
	}

	// The interactive runtime's own hooks keep their existing semantics.
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop", LaunchID: "launch-current",
		AgentSessionID: "native-main-cleared", NativeEntrypoint: "cli", Timestamp: time.Now().Add(2 * time.Hour),
	}); err != nil {
		t.Fatalf("ApplyActivitySignal(cli): %v", err)
	}
	got := store.sessions[rec.ID]
	if got.Metadata.AgentSessionID != "native-main-cleared" || got.Activity.State != domain.ActivityIdle {
		t.Fatalf("interactive runtime hook rejected: id=%q state=%q", got.Metadata.AgentSessionID, got.Activity.State)
	}
}

func TestActivity_LaunchTaggedTUIStopAfterChatEpochCannotMutateSession(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.RuntimeHandleID = ""
	rec.Metadata.RuntimeLaunchID = ""
	rec.Metadata.ProviderConversationID = "native-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.LatestUserPrompt = "trusted terminal prompt"
	rec.Metadata.LatestAssistantUpdate = "trusted terminal answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "tui-launch"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop", LaunchID: "tui-launch",
		AgentSessionID: "native-current", LatestAssistantUpdate: "late terminal stop",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	if got := store.sessions[rec.ID]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("late TUI Stop mutated Chat owner: got %+v, want %+v", got, rec)
	}
}

func TestActivity_UntaggedTUIStopAfterChatEpochCannotMutateSession(t *testing.T) {
	m, store, _ := newManager()
	rec := working("mer-1")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.RuntimeHandleID = ""
	rec.Metadata.RuntimeLaunchID = ""
	rec.Metadata.ProviderConversationID = "native-current"
	rec.Metadata.ControllerGeneration = "chat-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.LatestUserPrompt = "trusted terminal prompt"
	rec.Metadata.LatestAssistantUpdate = "trusted terminal answer"
	rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
	rec.Metadata.ConversationCheckpointGeneration = "tui-launch"
	rec.Metadata.ConversationCheckpointNativeID = "native-current"
	store.sessions[rec.ID] = rec

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, Event: "stop",
		AgentSessionID: "native-current", LatestAssistantUpdate: "late untagged terminal stop",
	}); err != nil {
		t.Fatalf("ApplyActivitySignal: %v", err)
	}
	if got := store.sessions[rec.ID]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("untagged late TUI Stop mutated Chat owner: got %+v, want %+v", got, rec)
	}
}

func TestMarkTerminated(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = working("mer-1")
	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if !got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("want terminated/exited, got %+v", got)
	}
}

type fakeUsageFinalizer struct {
	store           *fakeStore
	calls           int
	sawTerminated   bool
	launchID        string
	sessionRevision int64
	err             error
	onFinalize      func(domain.SessionID, string, int64) error
	// blockUntilDone waits for the context, like a collector a reconcile holds.
	blockUntilDone bool
	deadline       time.Time
	hasDeadline    bool
}

func (f *fakeUsageFinalizer) FinalizeSession(
	ctx context.Context,
	id domain.SessionID,
	launchID string,
	sessionRevision int64,
) error {
	f.deadline, f.hasDeadline = ctx.Deadline()
	if f.blockUntilDone {
		<-ctx.Done()
		return ctx.Err()
	}
	f.calls++
	f.sawTerminated = f.store.sessions[id].IsTerminated
	f.launchID = launchID
	f.sessionRevision = sessionRevision
	if f.onFinalize != nil {
		return f.onFinalize(id, launchID, sessionRevision)
	}
	return f.err
}

type fakeUsageLifecycle struct {
	fakeUsageFinalizer
	reactivateCalls  int
	reactivateID     domain.SessionID
	reactivateLaunch string
	sawLive          bool
}

func (f *fakeUsageLifecycle) ReactivateSession(
	_ context.Context,
	id domain.SessionID,
	launchID string,
) error {
	f.reactivateCalls++
	f.reactivateID = id
	f.reactivateLaunch = launchID
	f.sawLive = !f.store.sessions[id].IsTerminated
	return nil
}

func TestMarkSpawnedReactivatesUsageAfterLifecycleTransition(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID:           "mer-1",
		ProjectID:    "mer",
		IsTerminated: true,
		Activity:     domain.Activity{State: domain.ActivityExited},
		Metadata:     domain.SessionMetadata{RuntimeLaunchID: "launch-old"},
	}
	rec := st.sessions["mer-1"]
	rec.CleanupGeneration = 7
	st.sessions[rec.ID] = rec
	usage := &fakeUsageLifecycle{fakeUsageFinalizer: fakeUsageFinalizer{store: st}}
	m.SetUsageFinalizer(usage)

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{RuntimeLaunchID: "launch-new"}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].CleanupGeneration; got != 8 {
		t.Fatalf("restored cleanup generation = %d, want 8", got)
	}
	if usage.reactivateCalls != 1 || usage.reactivateID != "mer-1" ||
		usage.reactivateLaunch != "launch-new" || !usage.sawLive {
		t.Fatalf("usage reactivation = calls:%d id:%q launch:%q live:%v",
			usage.reactivateCalls, usage.reactivateID, usage.reactivateLaunch, usage.sawLive)
	}
}

func TestApplyActivitySignalNativeSessionIDReactivatesUsageDiscovery(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	st.sessions[rec.ID] = rec
	usage := &fakeUsageLifecycle{fakeUsageFinalizer: fakeUsageFinalizer{store: st}}
	m.SetUsageFinalizer(usage)

	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
		AgentSessionID: "pi-native-1",
		TranscriptPath: "/ao/data/pi/sessions/pi-native-1.jsonl",
		LaunchID:       "launch-1",
	}); err != nil {
		t.Fatal(err)
	}
	if usage.reactivateCalls != 1 || usage.reactivateID != rec.ID ||
		usage.reactivateLaunch != "launch-1" || !usage.sawLive {
		t.Fatalf("usage discovery = calls:%d id:%q launch:%q live:%v",
			usage.reactivateCalls, usage.reactivateID, usage.reactivateLaunch, usage.sawLive)
	}
	if got := st.sessions[rec.ID].Metadata.NativeTranscriptPath; got != "/ao/data/pi/sessions/pi-native-1.jsonl" {
		t.Fatalf("native transcript path = %q", got)
	}
}

func TestMarkTerminatedFinalizesUsageBeforeLifecycleTransition(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.UpdatedAt = time.Date(2026, 8, 2, 11, 30, 0, 0, time.UTC)
	st.sessions[rec.ID] = rec
	finalizer := &fakeUsageFinalizer{store: st, err: errors.New("best effort failure")}
	m.SetUsageFinalizer(finalizer)

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if finalizer.calls != 1 || finalizer.sawTerminated {
		t.Fatalf("finalizer calls=%d sawTerminated=%v, want 1/false", finalizer.calls, finalizer.sawTerminated)
	}
	if finalizer.sessionRevision != rec.Revision {
		t.Fatalf("finalizer session revision=%d, want %d", finalizer.sessionRevision, rec.Revision)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("finalizer failure prevented session termination")
	}
	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if finalizer.calls != 1 {
		t.Fatalf("already terminated session finalized %d times, want once", finalizer.calls)
	}
}

// A busy usage collector must not spend the time a bounded kill has for its
// terminated write; that failed archives with "momentarily unavailable".
func TestMarkTerminatedKeepsTimeForTheWriteWhenFinalizationStalls(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = working("mer-1")
	finalizer := &fakeUsageFinalizer{store: st, blockUntilDone: true}
	m.SetUsageFinalizer(finalizer)
	bounded, cancel := context.WithTimeout(ctx, usageFinalizeReserve+100*time.Millisecond)
	defer cancel()
	outer, _ := bounded.Deadline()

	if err := m.MarkTerminated(bounded, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if bounded.Err() != nil {
		t.Fatal("termination waited out the caller's whole budget")
	}
	if !finalizer.hasDeadline || outer.Sub(finalizer.deadline) < usageFinalizeReserve {
		t.Fatalf("finalization deadline = %v (set %v), want at least %v before %v",
			finalizer.deadline, finalizer.hasDeadline, usageFinalizeReserve, outer)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("a stalled finalization prevented session termination")
	}
}

func TestMarkTerminatedDoesNotTerminateNewRuntimeGeneration(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-old"
	st.sessions[rec.ID] = rec
	finalizer := &fakeUsageFinalizer{store: st}
	finalizer.onFinalize = func(id domain.SessionID, _ string, _ int64) error {
		return m.MarkSpawned(ctx, id, domain.SessionMetadata{RuntimeLaunchID: "launch-new"})
	}
	m.SetUsageFinalizer(finalizer)

	if err := m.MarkTerminated(ctx, rec.ID); err == nil || !strings.Contains(err.Error(), "runtime launch changed") {
		t.Fatalf("MarkTerminated() error = %v, want runtime launch change", err)
	}
	if finalizer.launchID != "launch-old" {
		t.Fatalf("finalizer launch id=%q, want launch-old", finalizer.launchID)
	}
	got := st.sessions[rec.ID]
	if got.IsTerminated || got.Metadata.RuntimeLaunchID != "launch-new" {
		t.Fatalf("stale termination changed new runtime generation: %+v", got)
	}
}

func TestMarkTerminatedRetriesFinalizationAfterSameLaunchRevisionChange(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	rec.UpdatedAt = time.Date(2026, 8, 5, 10, 0, 0, 0, time.UTC)
	st.sessions[rec.ID] = rec
	var revisions []int64
	finalizer := &fakeUsageFinalizer{store: st}
	finalizer.onFinalize = func(id domain.SessionID, _ string, revision int64) error {
		revisions = append(revisions, revision)
		if len(revisions) == 1 {
			current := st.sessions[id]
			current.Revision++
			st.sessions[id] = current
		}
		return nil
	}
	m.SetUsageFinalizer(finalizer)

	if err := m.MarkTerminated(ctx, rec.ID); err != nil {
		t.Fatal(err)
	}
	if len(revisions) != 2 || revisions[0] != rec.Revision || revisions[1] != rec.Revision+1 {
		t.Fatalf("finalization revisions = %v", revisions)
	}
	if !st.sessions[rec.ID].IsTerminated {
		t.Fatal("session was not terminated after revision-fenced retry")
	}
}

func TestMarkSpawnedStoresRuntimeMetadata(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true}
	metadata := domain.SessionMetadata{
		Branch:            "b",
		WorkspacePath:     "/ws",
		WorkspaceRepoPath: "/repos/mer",
		RuntimeHandleID:   "h1",
		AgentSessionID:    "agent",
		Prompt:            "prompt",
	}
	if err := m.MarkSpawned(ctx, "mer-1", metadata); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State != domain.ActivityIdle || got.Metadata.RuntimeHandleID != "h1" {
		t.Fatalf("spawn metadata wrong: %+v", got)
	}
	if got.Metadata.WorkspaceRepoPath != metadata.WorkspaceRepoPath {
		t.Fatalf("workspace repo path = %q, want %q", got.Metadata.WorkspaceRepoPath, metadata.WorkspaceRepoPath)
	}
}

func TestMarkSpawnedPersistsAndPreservesDiffBase(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true}

	wantSHA := "0123456789abcdef"
	wantRef := "refs/remotes/origin/main"
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{
		WorkspacePath: "/ws",
		DiffBaseSHA:   wantSHA,
		DiffBaseRef:   wantRef,
	}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"].Metadata
	if got.DiffBaseSHA != wantSHA || got.DiffBaseRef != wantRef {
		t.Fatalf("spawn diff base = sha:%q ref:%q, want sha:%q ref:%q", got.DiffBaseSHA, got.DiffBaseRef, wantSHA, wantRef)
	}

	// Restore does not recompute the base. Empty incoming values must preserve
	// the durable comparison metadata recorded by the initial spawn.
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{
		WorkspacePath:   "/ws",
		RuntimeHandleID: "h2",
	}); err != nil {
		t.Fatal(err)
	}
	got = st.sessions["mer-1"].Metadata
	if got.DiffBaseSHA != wantSHA || got.DiffBaseRef != wantRef {
		t.Fatalf("restored diff base = sha:%q ref:%q, want preserved sha:%q ref:%q", got.DiffBaseSHA, got.DiffBaseRef, wantSHA, wantRef)
	}
}

func TestCommitControllerEpochOwnsModeAndActivityFacts(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: time.Unix(10, 0)},
		Metadata: domain.SessionMetadata{
			RuntimeHandleID: "runtime-1", RuntimeLaunchID: "launch-1",
			AgentSessionID:   "native-1",
			LatestUserPrompt: "trusted Terminal turn A", LatestAssistantUpdate: "trusted Terminal answer A",
			ConversationCheckpointState:      domain.ConversationCheckpointComplete,
			ConversationCheckpointGeneration: "launch-1", ConversationCheckpointNativeID: "native-1",
		},
	}

	changed, err := m.CommitControllerEpoch(
		ctx, "mer-1", domain.SessionModeTUI, domain.SessionModeChat, "native-1", false,
	)
	if err != nil || !changed {
		t.Fatalf("CommitControllerEpoch: changed=%v err=%v", changed, err)
	}
	got := st.sessions["mer-1"]
	if got.Mode != domain.SessionModeChat || got.Activity.State != domain.ActivityIdle {
		t.Fatalf("controller facts = mode:%q activity:%q", got.Mode, got.Activity.State)
	}
	if got.Metadata.RuntimeHandleID != "" || got.Metadata.RuntimeLaunchID != "" ||
		got.Metadata.AgentSessionID != "native-1" ||
		got.Metadata.AgentSessionIDLaunchID != "" ||
		got.Metadata.ProviderConversationID != "native-1" ||
		got.Metadata.ControllerGeneration != "" {
		t.Fatalf("controller metadata = %+v", got.Metadata)
	}
	if got.Metadata.ConversationCheckpointState != domain.ConversationCheckpointComplete ||
		got.Metadata.LatestUserPrompt != "trusted Terminal turn A" ||
		got.Metadata.LatestAssistantUpdate != "trusted Terminal answer A" {
		t.Fatalf("TUI -> Chat discarded the admission checkpoint: %+v", got.Metadata)
	}
	changed, err = m.CommitControllerEpoch(
		ctx, "mer-1", domain.SessionModeTUI, domain.SessionModeChat, "native-1", false,
	)
	if err != nil || changed {
		t.Fatalf("stale controller epoch: changed=%v err=%v", changed, err)
	}
	changed, err = m.RestoreControllerEpoch(
		ctx, "mer-1", domain.SessionModeChat, domain.SessionModeTUI, "native-1", false,
	)
	if err != nil || !changed {
		t.Fatalf("restore Chat -> TUI controller epoch: changed=%v err=%v", changed, err)
	}
	got = st.sessions["mer-1"]
	if got.Metadata.ConversationCheckpointState != domain.ConversationCheckpointComplete ||
		got.Metadata.LatestUserPrompt != "trusted Terminal turn A" ||
		got.Metadata.LatestAssistantUpdate != "trusted Terminal answer A" {
		t.Fatalf("rollback discarded the unaccepted replay checkpoint: %+v", got.Metadata)
	}
	changed, err = m.CommitControllerEpoch(
		ctx, "mer-1", domain.SessionModeTUI, domain.SessionModeChat, "native-1", false,
	)
	if err != nil || !changed {
		t.Fatalf("second TUI -> Chat controller epoch: changed=%v err=%v", changed, err)
	}
	changed, err = m.CommitControllerEpoch(
		ctx, "mer-1", domain.SessionModeChat, domain.SessionModeTUI, "native-1", false,
	)
	if err != nil || !changed {
		t.Fatalf("Chat -> TUI controller epoch: changed=%v err=%v", changed, err)
	}
	got = st.sessions["mer-1"]
	if got.Metadata.LatestUserPrompt != "" || got.Metadata.LatestAssistantUpdate != "" ||
		got.Metadata.ConversationCheckpointState != domain.ConversationCheckpointEmpty ||
		got.Metadata.ConversationCheckpointGeneration != "" ||
		got.Metadata.ConversationCheckpointNativeID != "" {
		t.Fatalf("Chat -> TUI retained stale admission checkpoint: %+v", got.Metadata)
	}
}

func TestCommitControllerEpochAllowsExplicitFreshHandoff(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{
			RuntimeHandleID: "runtime-1", RuntimeLaunchID: "launch-1",
			AgentSessionID: "reserved-but-empty",
		},
	}

	changed, err := m.CommitControllerEpoch(
		ctx, "mer-1", domain.SessionModeTUI, domain.SessionModeChat, "", true,
	)
	if err != nil || !changed {
		t.Fatalf("CommitControllerEpoch fresh: changed=%v err=%v", changed, err)
	}
	got := st.sessions["mer-1"]
	if got.Mode != domain.SessionModeChat || got.Metadata.AgentSessionID != "" ||
		got.Metadata.ProviderConversationID != "" {
		t.Fatalf("fresh controller facts = %+v", got)
	}

	if _, err := m.CommitControllerEpoch(
		ctx, "mer-1", domain.SessionModeChat, domain.SessionModeTUI, "", false,
	); err == nil {
		t.Fatal("blank native id without explicit fresh handoff was accepted")
	}
}

// TestMarkSpawned_StampsUTCActivity locks the lifecycle clock to UTC so
// activity-driven timestamps match the session manager's spawn timestamps. A
// local clock here left `ao session get` showing created in UTC but updated in
// local time.
func TestMarkSpawned_StampsUTCActivity(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true}
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{RuntimeHandleID: "h1"}); err != nil {
		t.Fatal(err)
	}
	if loc := st.sessions["mer-1"].Activity.LastActivityAt.Location(); loc != time.UTC {
		t.Fatalf("LastActivityAt location = %v, want UTC", loc)
	}
}

func TestActivity_WaitingInputEntryAndExitEmitTelemetry(t *testing.T) {
	st := newFakeStore()
	sink := &telemetrySink{}
	m := New(st, nil, WithTelemetry(sink))
	now := time.Unix(100, 0).UTC()
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: "mer",
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)},
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput, Timestamp: now}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(3 * time.Second)
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: now}); err != nil {
		t.Fatal(err)
	}

	if len(sink.events) != 2 {
		t.Fatalf("events = %#v, want waiting_input entered/exited", sink.events)
	}
	if sink.events[0].Name != "ao.sessions.input_wait_started" || sink.events[1].Name != "ao.sessions.input_wait_ended" {
		t.Fatalf("event names = %#v", []string{sink.events[0].Name, sink.events[1].Name})
	}
	if got := sink.events[1].Payload["dwell_ms"]; got != int64(3000) {
		t.Fatalf("dwell_ms = %#v, want 3000", got)
	}
}

func TestPRObservation_CIFailingNudgesAgentWithLogs(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{
		{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci.example/build", LogTail: "boom"},
		{Name: "lint", CommitHash: "c1", Status: domain.PRCheckCancelled, URL: "https://ci.example/lint"},
	}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one CI nudge with log tail, got %v", msg.msgs)
	}
	for _, want := range []string{
		"CI is failing on your PR.",
		"Failed: build (failed)",
		"Failure URL: https://ci.example/build",
		"Log tail (last 1 line):",
		"boom",
		"fetch full CI logs only if you need additional context",
	} {
		if !strings.Contains(msg.msgs[0], want) {
			t.Fatalf("CI nudge missing %q:\n%s", want, msg.msgs[0])
		}
	}
	if strings.Contains(msg.msgs[0], "lint") || strings.Contains(msg.msgs[0], "cancelled") {
		t.Fatalf("cancelled checks must not be included in CI nudge:\n%s", msg.msgs[0])
	}
}

func TestPRObservation_CancelledChecksDoNotNudge(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{
		{Name: "lint", CommitHash: "c1", Status: domain.PRCheckCancelled, URL: "https://ci.example/lint"},
	}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("cancelled-only checks must not nudge, got %v", msg.msgs)
	}
}

func TestPRObservation_CIFailureNotInjectedWhenPRPolicyDisabled(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.prPolicies["pr1"] = false
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{
		{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"},
	}}

	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("CI failure was injected with PR policy disabled: %v", msg.msgs)
	}
}

func TestReviewCommentsSignatureUsesStableIDs(t *testing.T) {
	original := []ports.PRCommentObservation{
		{ID: "c1", ThreadID: "t1", Author: "alice", File: "old.go", Line: 10, Body: "old", URL: "https://old"},
		{ID: "c2", ThreadID: "t2", Author: "bob", File: "old.go", Line: 20, Body: "old", URL: "https://old"},
	}
	editedAndReordered := []ports.PRCommentObservation{
		{ID: "c2", ThreadID: "t2", Author: "bob", File: "new.go", Line: 99, Body: "edited", URL: "https://new"},
		{ID: "c1", ThreadID: "t1", Author: "alice", File: "new.go", Line: 42, Body: "edited", URL: "https://new"},
	}
	if got, want := reviewCommentsSignature(editedAndReordered), reviewCommentsSignature(original); got != want {
		t.Fatalf("signature changed after edit/reorder\n got %q\nwant %q", got, want)
	}

	withNewComment := append([]ports.PRCommentObservation(nil), original...)
	withNewComment = append(withNewComment, ports.PRCommentObservation{ID: "c3", ThreadID: "t2", Body: "new comment in same thread"})
	if got, old := reviewCommentsSignature(withNewComment), reviewCommentsSignature(original); got == old {
		t.Fatalf("new comment id should change signature, got %q", got)
	}
}

func TestFormatCIFailureMessageUsesNonMutatingFence(t *testing.T) {
	logTail := "start\n```\ninner\n````\nend"
	msg := formatCIFailureMessage([]ports.PRCheckObservation{{
		Name: "build", Status: domain.PRCheckFailed, LogTail: logTail,
	}})
	if !strings.Contains(msg, logTail) {
		t.Fatalf("message should preserve log text without zero-width mutation:\n%s", msg)
	}
	if strings.Contains(msg, "\u200b") {
		t.Fatalf("message must not insert zero-width characters:\n%s", msg)
	}
	if !strings.Contains(msg, "`````\n"+logTail+"\n`````") {
		t.Fatalf("message should wrap log in a fence longer than embedded runs:\n%s", msg)
	}
}

func TestPRObservation_ReviewCommentsNudgeAgent(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "1", ThreadID: "T1", Author: "alice", File: "foo.go", Line: 12, Body: "fix this", URL: "https://github.com/o/r/pull/1#discussion_r1", AutoInjectReview: true},
		{ID: "2", Author: "bob", Body: "already handled", Resolved: true, AutoInjectReview: true},
	}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want review nudge, got %v", msg.msgs)
	}
	for _, want := range []string{
		"The following 1 unresolved review comment(s)",
		"foo.go:12 (@alice):",
		"fix this",
		"https://github.com/o/r/pull/1#discussion_r1",
		"Thread ID: T1",
		"re-fetch review data unless you need additional context",
	} {
		if !strings.Contains(msg.msgs[0], want) {
			t.Fatalf("review nudge missing %q:\n%s", want, msg.msgs[0])
		}
	}
	if strings.Contains(msg.msgs[0], "already handled") {
		t.Fatalf("review nudge included resolved comment:\n%s", msg.msgs[0])
	}
}

func TestPRObservation_AnchoredBotReviewNudgesAgent(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "bot-1", ThreadID: "thread-1", Author: "react-doctor[bot]", IsBot: true, File: "src/App.tsx", Line: 42, Body: "avoid this pattern", AutoInjectReview: true},
		{ID: "bot-2", ThreadID: "thread-2", Author: "react-doctor[bot]", IsBot: true, Body: "summary chatter", AutoInjectReview: true},
	}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one actionable bot nudge, got %v", msg.msgs)
	}
	if !strings.Contains(msg.msgs[0], "src/App.tsx:42 (@react-doctor[bot]):") || !strings.Contains(msg.msgs[0], "avoid this pattern") {
		t.Fatalf("anchored bot feedback missing from nudge: %q", msg.msgs[0])
	}
	if strings.Contains(msg.msgs[0], "summary chatter") {
		t.Fatalf("unanchored bot chatter was injected: %q", msg.msgs[0])
	}
}

func TestPRObservation_BotChangesRequestedReviewNudgesAgent(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "coderabbitai[bot]", IsBot: true, State: domain.ReviewChangesRequest, Body: "rename the helper", AutoInjectReview: true}}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "rename the helper") {
		t.Fatalf("bot changes-requested review was not delivered: %v", msg.msgs)
	}
}

func TestPRObservation_HumanReplyInBotThreadStillNudgesAgent(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "bot-1", ThreadID: "thread-1", Author: "review-bot[bot]", IsBot: true, Body: "automated summary", AutoInjectReview: true},
		{ID: "human-1", ThreadID: "thread-1", Author: "alice", Body: "i agree, please fix this", AutoInjectReview: true},
	}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "i agree, please fix this") {
		t.Fatalf("human reply was not delivered: %v", msg.msgs)
	}
	if strings.Contains(msg.msgs[0], "automated summary") {
		t.Fatalf("unanchored bot comment was injected with human reply: %q", msg.msgs[0])
	}
}

func TestPRObservation_PRAuthorRepliesAreNotInjected(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Author: "worker-account"}}
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "r1", ThreadID: "T1", Author: "coderabbitai[bot]", IsBot: true, File: "a.go", Line: 3, Body: "merge the buckets", AutoInjectReview: true},
		// The worker answering, with the PR author's account.
		{ID: "r2", ThreadID: "T1", Author: "@Worker-Account", File: "a.go", Line: 3, Body: "Fixed in abc123.", AutoInjectReview: true},
		{ID: "r3", ThreadID: "T1", Author: "alice", File: "a.go", Line: 3, Body: "not quite, keep both links", AutoInjectReview: true},
		// The author reviewing their own PR still reaches the worker.
		{ID: "a1", ThreadID: "T2", Author: "worker-account", File: "b.go", Line: 9, Body: "rename this helper", AutoInjectReview: true},
		// An app named after the author is someone else.
		{ID: "b1", ThreadID: "T3", Author: "worker-account[bot]", IsBot: true, File: "c.go", Line: 1, Body: "bot feedback", AutoInjectReview: true},
		{ID: "b2", ThreadID: "T3", Author: "worker-account[bot]", IsBot: true, File: "c.go", Line: 1, Body: "bot follow-up", AutoInjectReview: true},
	}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	all := strings.Join(msg.msgs, "\n---\n")
	if strings.Contains(all, "Fixed in abc123.") {
		t.Fatalf("the PR author's reply was injected:\n%s", all)
	}
	for _, want := range []string{"merge the buckets", "not quite, keep both links", "rename this helper", "bot feedback", "bot follow-up"} {
		if !strings.Contains(all, want) {
			t.Fatalf("missing %q from nudges:\n%s", want, all)
		}
	}
	if len(msg.msgs) != 1 || len(batchItems(msg.msgs)) != 5 {
		t.Fatalf("want 5 comments in one paste, got %d sends:\n%s", len(msg.msgs), all)
	}
}

func TestWithoutPRAuthorRepliesKeepsEverythingWhenAuthorUnknown(t *testing.T) {
	comments := []domain.PullRequestComment{
		{ID: "1", ThreadID: "T1", Author: "alice"},
		{ID: "2", ThreadID: "T1", Author: "worker-account"},
	}
	if got := withoutPRAuthorReplies(comments, " "); len(got) != 2 {
		t.Fatalf("withoutPRAuthorReplies with no author = %v, want both comments", got)
	}
}

func TestPRObservation_ReviewFeedbackNotInjectedWhenDisabled(t *testing.T) {
	m, st, msg := newManager()
	rec := working("mer-1")
	st.sessions[rec.ID] = rec
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: false}}
	st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "alice", State: domain.ReviewChangesRequest, Body: "change this too", AutoInjectReview: false}}
	o := ports.PRObservation{
		Fetched: true,
		URL:     "pr1",
		CI:      domain.CIFailing,
		Checks:  []ports.PRCheckObservation{{Name: "build", Status: domain.PRCheckFailed, LogTail: "boom"}},
		Review:  domain.ReviewChangesRequest,
	}
	if err := m.ApplyPRObservation(ctx, rec.ID, o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "boom") || strings.Contains(msg.msgs[0], "fix this") {
		t.Fatalf("messages = %v, want CI only while review feedback is not injected", msg.msgs)
	}
}

func TestPRObservation_MixedPersistedCommentDecisions(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "1", Author: "alice", Body: "captured while disabled", AutoInjectReview: false},
		{ID: "2", Author: "alice", Body: "captured while enabled", AutoInjectReview: true},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want only the injectable comment to nudge, got %v", msg.msgs)
	}
	if !strings.Contains(msg.msgs[0], "captured while enabled") || strings.Contains(msg.msgs[0], "captured while disabled") {
		t.Fatalf("nudge did not honor per-comment persisted decisions: %q", msg.msgs[0])
	}
}

func TestPRObservation_AutoInjectReviewRequiresSessionAndFeedbackPolicy(t *testing.T) {
	t.Run("captured enabled then session toggle off before delivery is not injected", func(t *testing.T) {
		m, st, msg := newManager()
		rec := working("mer-1")
		rec.AutoInjectReview = false
		st.sessions[rec.ID] = rec
		st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}
		st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "alice", State: domain.ReviewChangesRequest, Body: "change this too", AutoInjectReview: true}}

		if err := m.ApplyPRObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}); err != nil {
			t.Fatal(err)
		}
		if len(msg.msgs) != 0 {
			t.Fatalf("messages = %v, want zero when session AutoInjectReview is false", msg.msgs)
		}
	})

	t.Run("captured disabled then session toggle on later is not injected", func(t *testing.T) {
		m, st, msg := newManager()
		rec := working("mer-1")
		rec.AutoInjectReview = true
		st.sessions[rec.ID] = rec
		st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "captured while off", AutoInjectReview: false}}
		st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "alice", State: domain.ReviewChangesRequest, Body: "review while off", AutoInjectReview: false}}

		if err := m.ApplyPRObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}); err != nil {
			t.Fatal(err)
		}
		if len(msg.msgs) != 0 {
			t.Fatalf("messages = %v, want zero when feedback was captured while disabled", msg.msgs)
		}
	})

	t.Run("captured enabled and session enabled is injected", func(t *testing.T) {
		m, st, msg := newManager()
		rec := working("mer-1")
		rec.AutoInjectReview = true
		st.sessions[rec.ID] = rec
		st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}
		st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "alice", State: domain.ReviewChangesRequest, Body: "change this too", AutoInjectReview: true}}

		if err := m.ApplyPRObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}); err != nil {
			t.Fatal(err)
		}
		if len(msg.msgs) != 1 || len(batchItems(msg.msgs)) != 2 {
			t.Fatalf("messages = %d (%v), want the comment and the review in one paste", len(msg.msgs), msg.msgs)
		}
	})

	t.Run("session off at observation settles feedback without retro-injecting on re-enable", func(t *testing.T) {
		m, st, msg := newManager()
		rec := working("mer-1")
		rec.AutoInjectReview = false
		st.sessions[rec.ID] = rec
		st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}
		st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "alice", State: domain.ReviewChangesRequest, Body: "change this too", AutoInjectReview: true}}

		observation := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
		if err := m.ApplyPRObservation(ctx, rec.ID, observation); err != nil {
			t.Fatal(err)
		}
		if len(msg.msgs) != 0 {
			t.Fatalf("messages = %v, want none while review feedback is disabled", msg.msgs)
		}

		rec.AutoInjectReview = true
		st.sessions[rec.ID] = rec
		if err := m.ApplyPRObservation(ctx, rec.ID, observation); err != nil {
			t.Fatal(err)
		}
		if len(msg.msgs) != 0 {
			t.Fatalf("messages = %v, want no retro-injection after re-enabling", msg.msgs)
		}
	})

	t.Run("session toggle off before sendOnce settles key without retro-injecting on re-enable", func(t *testing.T) {
		m, st, msg := newManager()
		rec := working("mer-1")
		rec.AutoInjectReview = false
		st.sessions[rec.ID] = rec

		outcome, err := m.sendOnce(ctx, rec.ID, "pr1", "comment:pr1:1", "sig", "fix this", reviewMaxNudge, false, feedbackFacts{})
		if err != nil {
			t.Fatal(err)
		}
		if outcome != sendOnceAccounted {
			t.Fatalf("outcome = %v, want sendOnceAccounted", outcome)
		}
		if len(msg.msgs) != 0 {
			t.Fatalf("messages = %v, want zero", msg.msgs)
		}

		// Re-enabling AutoInjectReview later must not retro-deliver the suppressed key.
		rec.AutoInjectReview = true
		st.sessions[rec.ID] = rec
		if _, err := m.sendOnce(ctx, rec.ID, "pr1", "comment:pr1:1", "sig", "fix this", reviewMaxNudge, false, feedbackFacts{}); err != nil {
			t.Fatal(err)
		}
		if len(msg.msgs) != 0 {
			t.Fatalf("messages = %v, want zero after re-enabling AutoInjectReview", msg.msgs)
		}
	})
}

func TestPRObservation_CIFailingAndReviewBothNudge(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}
	o := ports.PRObservation{
		Fetched: true,
		URL:     "pr1",
		CI:      domain.CIFailing,
		Checks:  []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		Review:  domain.ReviewChangesRequest,
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	// Both actionable items fire, neither suppressed by the other, in one
	// paste in queue order (CI first, then review).
	items := batchItems(msg.msgs)
	if len(msg.msgs) != 1 || len(items) != 2 {
		t.Fatalf("want CI and review in one paste, got %d sends: %v", len(msg.msgs), msg.msgs)
	}
	if !strings.Contains(items[0], "boom") {
		t.Fatalf("first item should carry the CI failure, got %q", items[0])
	}
	if !strings.Contains(items[1], "fix this") {
		t.Fatalf("second item should carry the review feedback, got %q", items[1])
	}
	// Re-observing the identical state re-nudges nothing: per-item dedup is intact.
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("re-observation should not re-nudge, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

// A failed parent-stack lookup (the store read behind the merge-conflict
// exemption) must not discard the CI/review nudges already queued for the same
// PR. Only the merge-conflict nudge is skipped this cycle; CI and review still
// send, the read error still surfaces so the observer logs and re-polls, and the
// merge-conflict nudge fires once the read recovers.
func TestPRObservation_MergeConflictReadErrorStillSendsCIAndReview(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}
	st.listPRsErr = errors.New("transient store read failure")
	o := ports.PRObservation{
		Fetched:      true,
		URL:          "pr1",
		CI:           domain.CIFailing,
		Checks:       []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		Review:       domain.ReviewChangesRequest,
		Mergeability: domain.MergeConflicting,
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err == nil {
		t.Fatal("want the deferred parent-stack read error surfaced")
	}
	// CI and review still fired despite the merge-conflict lookup failing; the
	// merge-conflict nudge itself is skipped this cycle.
	items := batchItems(msg.msgs)
	if len(msg.msgs) != 1 || len(items) != 2 {
		t.Fatalf("want CI and review sent in one paste, got %d sends: %v", len(msg.msgs), msg.msgs)
	}
	if !strings.Contains(items[0], "boom") {
		t.Fatalf("first item should carry the CI failure, got %q", items[0])
	}
	if !strings.Contains(items[1], "fix this") {
		t.Fatalf("second item should carry the review feedback, got %q", items[1])
	}
	for _, sent := range msg.msgs {
		if strings.Contains(sent, "merge conflicts") {
			t.Fatalf("merge-conflict nudge must be skipped on read error, got %q", sent)
		}
	}

	// Next poll, the read recovers: the merge-conflict nudge now fires while
	// CI/review stay deduped (their signatures persisted before the error).
	st.listPRsErr = nil
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("want merge-conflict nudge on recovery with CI/review deduped, got %d: %v", len(msg.msgs), msg.msgs)
	}
	if !strings.Contains(msg.msgs[1], "merge conflicts") {
		t.Fatalf("second send should be the merge-conflict nudge alone, got %q", msg.msgs[1])
	}
}

func TestPRObservation_CINudgeSanitizesLogTailControlChars(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	// A CI log tail with an embedded ANSI escape sequence and a NUL byte; the
	// agent's pane must receive the visible text without the control bytes.
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "line1\x1b[2Jline2\x00\ttabbed"}}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one CI nudge, got %v", msg.msgs)
	}
	got := msg.msgs[0]
	if strings.ContainsRune(got, '\x1b') || strings.ContainsRune(got, '\x00') {
		t.Fatalf("nudge still carries control bytes: %q", got)
	}
	if !strings.Contains(got, "line1") || !strings.Contains(got, "line2") || !strings.Contains(got, "\ttabbed") {
		t.Fatalf("nudge dropped visible text or tab: %q", got)
	}
}

func TestPRObservation_ReviewNudgeSanitizesCommentControlChars(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Body: "please\x1b]0;pwned\afix this", AutoInjectReview: true}}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one review nudge, got %v", msg.msgs)
	}
	got := msg.msgs[0]
	if strings.ContainsRune(got, '\x1b') || strings.ContainsRune(got, '\a') {
		t.Fatalf("review nudge still carries control bytes: %q", got)
	}
	if !strings.Contains(got, "please") || !strings.Contains(got, "fix this") {
		t.Fatalf("review nudge dropped visible text: %q", got)
	}
}

func TestPRObservation_ChangesRequestedReviewUsesPersistedBodyAndDecision(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.reviews["pr1"] = []domain.PullRequestReview{
		{ID: "r1", Author: "alice\x1b]0;pwned\a", State: domain.ReviewChangesRequest, URL: "https://github.com/o/r/pull/1#pullrequestreview-1", Body: "please\x1b[2Jfix this", AutoInjectReview: true},
		{ID: "r2", Author: "bob", State: domain.ReviewApproved, Body: "approved", AutoInjectReview: true},
		{ID: "r3", Author: "carol", State: domain.ReviewChangesRequest, Body: "do not inject", AutoInjectReview: false},
	}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one persisted review nudge, got %v", msg.msgs)
	}
	got := msg.msgs[0]
	for _, want := range []string{"@alice", "please", "fix this", "https://github.com/o/r/pull/1#pullrequestreview-1", "Review ID: r1"} {
		if !strings.Contains(got, want) {
			t.Fatalf("review nudge missing %q:\n%s", want, got)
		}
	}
	if strings.ContainsRune(got, '\x1b') || strings.ContainsRune(got, '\a') {
		t.Fatalf("review nudge still carries control bytes: %q", got)
	}
	if strings.Contains(got, "approved") || strings.Contains(got, "do not inject") {
		t.Fatalf("review nudge included an ineligible persisted review: %q", got)
	}
}

// The chat shows a PR event at the time the reviewer wrote it, read from the
// nudge text. A nudge can be delivered long after (held while the session
// waited on the user), so the delivery time is not the event time.
func TestPRObservation_ReviewNudgesCarryProviderTime(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	posted := time.Date(2026, 11, 16, 7, 54, 42, 0, time.FixedZone("IST", 5*3600+1800))
	submitted := time.Date(2026, 11, 16, 7, 54, 41, 0, time.UTC)
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", File: "telemetry.ts", Line: 12, Body: "fix this", CreatedAt: posted, AutoInjectReview: true}}
	st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "bob", State: domain.ReviewChangesRequest, Body: "change this", SubmittedAt: submitted, AutoInjectReview: true}}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	msgs := batchItems(msg.msgs)
	if len(msgs) != 2 {
		t.Fatalf("want comment and review nudges, got %v", msg.msgs)
	}
	// The time ends the first line, where older chat clients do not look; the
	// comment heading keeps the shape they parse.
	if first := strings.SplitN(msgs[0], "\n", 2)[0]; !strings.HasSuffix(first, " Newest comment posted at 2026-11-16T02:24:42Z.") {
		t.Fatalf("comment nudge first line missing UTC posted time: %q", first)
	}
	if !strings.Contains(msgs[0], "\n1. telemetry.ts:12 (@alice):\nfix this") {
		t.Fatalf("comment heading changed shape:\n%s", msgs[0])
	}
	if first := strings.SplitN(msgs[1], "\n", 2)[0]; first != "A changes-requested review from @bob is on your PR. Submitted at 2026-11-16T07:54:41Z." {
		t.Fatalf("review nudge first line missing submitted time: %q", first)
	}
}

type discussionStore struct {
	*fakeStore
	details    map[string]domain.PullRequestDetails
	detailsErr error
	onDetails  func()
	runs       []domain.ReviewRun
}

func (s *discussionStore) GetPRDetails(_ context.Context, prURL string) (domain.PullRequestDetails, bool, error) {
	if s.onDetails != nil {
		s.onDetails()
	}
	if s.detailsErr != nil {
		return domain.PullRequestDetails{}, false, s.detailsErr
	}
	d, ok := s.details[prURL]
	return d, ok, nil
}

func (s *discussionStore) ListReviewRunsBySession(context.Context, domain.SessionID) ([]domain.ReviewRun, error) {
	return s.runs, nil
}

func TestDraftFeedbackSurvivesReadinessChangesWithoutRepeating(t *testing.T) {
	now := time.Now().UTC()
	rec := working("mer-1")
	rec.CreatedAt, rec.AutoInjectReview = now, true
	st := &discussionStore{fakeStore: newFakeStore(), details: map[string]domain.PullRequestDetails{}}
	st.sessions[rec.ID] = rec
	st.prs[rec.ID] = []domain.PullRequest{{URL: "pr1", Draft: true, Author: "owner"}}
	st.details["pr1"] = domain.PullRequestDetails{Conversation: []domain.PullRequestConversationComment{
		{ID: "c1", Author: "alice", Body: "handle missing values", CreatedAt: now},
	}}
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "c2", Author: "alice", Body: "fix this line", AutoInjectReview: true}}
	st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", State: domain.ReviewChangesRequest, Author: "bob", Body: "add coverage", AutoInjectReview: true}}
	msg := &fakeMessenger{}
	m := New(st, msg)
	m.clock = func() time.Time { return now }
	o := ports.PRObservation{
		Fetched: true, URL: "pr1", CI: domain.CIFailing, Review: domain.ReviewChangesRequest, Mergeability: domain.MergeConflicting,
		Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "build broke"}},
	}
	for _, draft := range []bool{true, true, false, true} {
		o.Draft, st.prs[rec.ID][0].Draft = draft, draft
		if err := m.ApplyPRObservation(ctx, rec.ID, o); err != nil {
			t.Fatal(err)
		}
		got := strings.Join(msg.msgs, "\n")
		for _, want := range []string{"handle missing values", "fix this line", "add coverage", "build broke", "merge conflicts"} {
			if strings.Count(got, want) != 1 {
				t.Fatalf("draft=%v, want %q once in %q", draft, want, got)
			}
		}
	}
}

// Comment-only reviews and conversation comments reach the worker like
// changes-requested reviews do, except a bot's, the worker's own (posted as
// the PR author), AO's reviewer's, and anything from before the session.
func TestPRObservation_DiscussionFeedback(t *testing.T) {
	started := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	after, before := started.Add(time.Hour), started.Add(-time.Hour)
	setup := func(autoInject bool) (*Manager, *discussionStore, *fakeMessenger) {
		st := &discussionStore{fakeStore: newFakeStore(), details: map[string]domain.PullRequestDetails{}}
		msg := &fakeMessenger{}
		rec := working("mer-1")
		rec.CreatedAt, rec.AutoInjectReview = started, autoInject
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Author: "owner"}}
		st.reviews["pr1"] = []domain.PullRequestReview{
			{ID: "r1", Author: "owner", State: domain.ReviewNone, Body: "blocker: the cache races", URL: "https://github.com/o/r/pull/1#pullrequestreview-11", SubmittedAt: after, AutoInjectReview: autoInject},
			{ID: "r2", Author: "alice", State: domain.ReviewNone, Body: "  ", SubmittedAt: after, AutoInjectReview: autoInject},
			{ID: "r3", Author: "copilot[bot]", State: domain.ReviewNone, Body: "Reviewed 3 files", IsBot: true, SubmittedAt: after, AutoInjectReview: autoInject},
			{ID: "r4", Author: "owner", State: domain.ReviewNone, Body: "AO review findings", URL: "https://github.com/o/r/pull/1#pullrequestreview-44", SubmittedAt: after, AutoInjectReview: autoInject},
			{ID: "r5", Author: "alice", State: domain.ReviewNone, Body: "old note", SubmittedAt: before, AutoInjectReview: autoInject},
		}
		st.runs = []domain.ReviewRun{{PRURL: "pr1", Status: domain.ReviewRunCompleted, GithubReviewID: "44"}}
		st.details["pr1"] = domain.PullRequestDetails{Conversation: []domain.PullRequestConversationComment{
			{ID: "c1", Author: "bob", Body: "please also handle nil", URL: "https://github.com/o/r/pull/1#issuecomment-1", CreatedAt: after},
			{ID: "c2", Author: "ci-bot[bot]", IsBot: true, Body: "coverage 80%", CreatedAt: after},
			{ID: "c3", Author: "Owner", Body: "Fixed in abc123", CreatedAt: after},
			{ID: "c4", Author: "bob", Body: "before the session", CreatedAt: before},
		}}
		m := New(st, msg)
		// AO first looks at the PR's discussion as the session starts.
		m.clock = func() time.Time { return started }
		return m, st, msg
	}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewNone}
	// A terminal session gets its due items joined in one paste; count items.
	sent := func(f *fakeMessenger) []string { return feedbackItems(f.msgs) }

	m, st, msg := setup(true)
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 2 {
		t.Fatalf("want the owner's comment-only review and bob's comment, got %d:\n%s", len(sent(msg)), strings.Join(sent(msg), "\n---\n"))
	}
	for i, want := range []string{"A review comment from @owner is on your PR.", "A comment from @bob is on your PR."} {
		if !strings.HasPrefix(sent(msg)[i], want) || !strings.Contains(sent(msg)[i], "otherwise reply on the PR. Do not push only to acknowledge it.") {
			t.Fatalf("message %d = %q, want prefix %q and the reply instruction", i, sent(msg)[i], want)
		}
	}
	if !strings.Contains(sent(msg)[1], "https://github.com/o/r/pull/1#issuecomment-1") {
		t.Fatalf("comment message lacks its URL:\n%s", sent(msg)[1])
	}

	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 2 {
		t.Fatalf("an unchanged comment was sent again: %d messages", len(sent(msg)))
	}
	st.details["pr1"].Conversation[0].Body = "please also handle nil and empty"
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 3 || !strings.Contains(sent(msg)[2], "nil and empty") {
		t.Fatalf("an edited comment was not sent once more: %v", sent(msg))
	}
	// Two revisions of a comment are sent; later edits (a reporter's sticky
	// comment rewritten after each push, say) are not.
	st.details["pr1"].Conversation[0].Body = "rev 3"
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 3 {
		t.Fatalf("a third revision was sent: %v", sent(msg))
	}

	// A body that is only a command or a mention is for a tool, not the agent.
	d := st.details["pr1"]
	d.Conversation = append(d.Conversation,
		domain.PullRequestConversationComment{ID: "c7", Author: "carol", Body: "@coderabbitai review", CreatedAt: after},
		domain.PullRequestConversationComment{ID: "c8", Author: "carol", Body: "/retest", CreatedAt: after})
	st.details["pr1"] = d
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 3 {
		t.Fatalf("a command-only comment was sent: %v", sent(msg))
	}

	// After an upgrade AO first looks at the discussion now: what was already
	// there is history, and only what comes after it is sent.
	m, st, msg = setup(true)
	m.clock = func() time.Time { return after.Add(time.Hour) }
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 0 {
		t.Fatalf("feedback from before AO's first look was sent: %v", sent(msg))
	}
	st.details["pr1"] = domain.PullRequestDetails{Conversation: []domain.PullRequestConversationComment{
		{ID: "c9", Author: "bob", Body: "one more thing", CreatedAt: after.Add(2 * time.Hour)},
	}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if got := sent(msg); len(got) != 1 || !strings.Contains(got[0], "one more thing") {
		t.Fatalf("a comment after AO's first look was not sent: %v", got)
	}

	// A review AO's reviewer posted carries its marker before the pass records
	// its id; a person's review on the same PR is not held back by the pass.
	// An unmarked review from the PR author, whose account the reviewer posts
	// with, waits for the pass and is reported held meanwhile.
	m, st, msg = setup(true)
	st.runs = append(st.runs, domain.ReviewRun{PRURL: "pr1", Status: domain.ReviewRunRunning})
	st.reviews["pr1"] = append(st.reviews["pr1"],
		domain.PullRequestReview{ID: "r6", Author: "owner", State: domain.ReviewNone,
			Body: "findings\n\n" + domain.ReviewRunMarker("run-9"), SubmittedAt: after, AutoInjectReview: true},
		domain.PullRequestReview{ID: "r7", Author: "owner", State: domain.ReviewNone,
			Body: "unmarked findings", SubmittedAt: after, AutoInjectReview: true},
		domain.PullRequestReview{ID: "r8", Author: "alice", State: domain.ReviewNone,
			Body: "please rename it", SubmittedAt: after, AutoInjectReview: true})
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 2 || !strings.HasPrefix(sent(msg)[0], "A review comment from @alice") || strings.Contains(strings.Join(sent(msg), ""), "findings") {
		t.Fatalf("want alice's review and bob's comment during a pass, not the author's: %v", sent(msg))
	}
	if !m.HasHeldFeedback("pr1") {
		t.Fatal("the author's review held for the pass was not reported held")
	}
	// The pass records r7 as its review. The review sweep re-runs the held PR
	// from stored state, with no new observation: the author's own review goes
	// out and AO's does not.
	st.runs[len(st.runs)-1] = domain.ReviewRun{PRURL: "pr1", Status: domain.ReviewRunCompleted, GithubReviewID: "r7"}
	m.SweepReviewDoneNotices(ctx)
	if len(sent(msg)) != 3 || !strings.HasPrefix(sent(msg)[2], "A review comment from @owner") || strings.Contains(sent(msg)[2], "findings") {
		t.Fatalf("after the pass want only the owner's review added: %v", sent(msg))
	}
	if m.HasHeldFeedback("pr1") {
		t.Fatal("feedback still held after the pass recorded its review")
	}

	// A session that exits while a review is held drops the hold, so nothing
	// keeps re-running its PR.
	m, st, _ = setup(true)
	st.runs = append(st.runs, domain.ReviewRun{PRURL: "pr1", Status: domain.ReviewRunRunning})
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if !m.HasHeldFeedback("pr1") {
		t.Fatal("the owner's review during a pass was not held")
	}
	exited := st.sessions["mer-1"]
	exited.Activity.State = domain.ActivityExited
	st.sessions["mer-1"] = exited
	m.SweepReviewDoneNotices(ctx)
	if m.HasHeldFeedback("pr1") {
		t.Fatal("an exited session's PR is still held")
	}

	// A session waiting on input gets nothing; its queued feedback goes once
	// it can take it.
	m, st, msg = setup(true)
	rec := st.sessions["mer-1"]
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 0 {
		t.Fatalf("needs-input run sent %v, want nothing", sent(msg))
	}
	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 2 {
		t.Fatalf("resumed run sent %v, want both", sent(msg))
	}

	// A send the guard suppresses, because the session started waiting on input
	// after this run read it, goes on a later run.
	m, st, msg = setup(true)
	st.onDetails = func() {
		r := st.sessions["mer-1"]
		r.Activity.State = domain.ActivityWaitingInput
		st.sessions["mer-1"] = r
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 0 {
		t.Fatalf("suppressed run sent %v, want nothing", sent(msg))
	}
	st.onDetails = nil
	rec = st.sessions["mer-1"]
	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 2 {
		t.Fatalf("retry sent %v, want both", sent(msg))
	}

	// On a claimed PR the agent posts as the viewer, not the PR author: the
	// viewer's own comment is skipped and the author's comment is feedback.
	m, st, msg = setup(true)
	st.details["pr1"] = domain.PullRequestDetails{Conversation: []domain.PullRequestConversationComment{
		{ID: "c5", Author: "me", Body: "Fixed in abc123", CreatedAt: after},
		{ID: "c6", Author: "owner", Body: "please keep the old flag", CreatedAt: after},
	}}
	if err := m.applyPRObservation(ctx, "mer-1", o, &ports.SCMObservation{Viewer: "Me"}); err != nil {
		t.Fatal(err)
	}
	got := strings.Join(sent(msg), "\n---\n")
	if strings.Contains(got, "Fixed in abc123") || !strings.Contains(got, "please keep the old flag") {
		t.Fatalf("want the author's comment and not the viewer's own, got:\n%s", got)
	}

	// A failed conversation read still sends the rest and reports the error.
	m, st, msg = setup(true)
	st.detailsErr = errors.New("details unavailable")
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err == nil || !strings.Contains(err.Error(), "details unavailable") {
		t.Fatalf("err = %v, want the deferred details error", err)
	}
	if len(sent(msg)) != 1 || !strings.HasPrefix(sent(msg)[0], "A review comment from @owner") {
		t.Fatalf("a failed details read held back the review: %v", sent(msg))
	}

	m, _, msg = setup(false)
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(sent(msg)) != 0 {
		t.Fatalf("automatic review feedback is off, got %v", sent(msg))
	}
}

// feedbackItems splits terminal pastes back into their feedback items.
func feedbackItems(msgs []string) []string {
	var out []string
	for _, m := range msgs {
		header, rest, ok := strings.Cut(m, "\n\n")
		if !ok || !strings.Contains(header, " updates on ") {
			out = append(out, m)
			continue
		}
		out = append(out, strings.Split(rest, "\n\n---\n\n")...)
	}
	return out
}

func TestPRObservation_ReviewNudgesOmitUnknownProviderTime(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}
	st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "bob", State: domain.ReviewChangesRequest, Body: "change this", AutoInjectReview: true}}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	msgs := batchItems(msg.msgs)
	if len(msgs) != 2 {
		t.Fatalf("want comment and review nudges, got %v", msg.msgs)
	}
	if strings.Contains(msgs[0], "posted at") {
		t.Fatalf("comment nudge invented a posted time:\n%s", msgs[0])
	}
	if strings.Contains(msgs[1], "Submitted at") {
		t.Fatalf("review nudge invented a submitted time:\n%s", msgs[1])
	}
}

func TestSCMObservation_TerminalNotificationsUseProviderTime(t *testing.T) {
	observed := time.Date(2026, 11, 16, 8, 26, 0, 0, time.UTC)
	merged := time.Date(2026, 11, 16, 7, 54, 0, 0, time.UTC)
	closed := time.Date(2026, 11, 16, 7, 40, 0, 0, time.UTC)
	for _, tc := range []struct {
		name string
		pr   ports.SCMPRObservation
		want time.Time
	}{
		{name: "merged", pr: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/2", Number: 2, Merged: true, MergedAtProvider: merged}, want: merged},
		{name: "closed", pr: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/3", Number: 3, Closed: true, ClosedAtProvider: closed}, want: closed},
		{name: "merged without provider time", pr: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/4", Number: 4, Merged: true}, want: observed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			sink := &fakeNotificationSink{}
			m := New(st, nil, WithNotificationSink(sink))
			st.sessions["mer-1"] = working("mer-1")
			if err := m.ApplySCMObservation(ctx, "mer-1", ports.SCMObservation{Fetched: true, ObservedAt: observed, PR: tc.pr}); err != nil {
				t.Fatal(err)
			}
			if len(sink.intents) != 1 {
				t.Fatalf("intents = %d, want 1", len(sink.intents))
			}
			if got := sink.intents[0].CreatedAt; !got.Equal(tc.want) {
				t.Fatalf("CreatedAt = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestSCMObservationProjectsToExistingPRReactions(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "pr1", Number: 1},
		CI: ports.SCMCIObservation{
			Summary: string(domain.CIFailing),
			HeadSHA: "c1",
			FailedChecks: []ports.SCMCheckObservation{{
				Name: "build", Status: string(domain.PRCheckFailed), LogTail: "boom",
			}},
		},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "boom") {
		t.Fatalf("want SCM CI nudge with log tail, got %v", msg.msgs)
	}
}

func TestSCMObservation_MissingSessionIsIgnored(t *testing.T) {
	st := newFakeStore()
	m := New(st, nil)
	o := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "pr1", Number: 1},
	}
	if err := m.ApplySCMObservation(ctx, "missing-1", o); err != nil {
		t.Fatalf("ApplySCMObservation missing session: %v", err)
	}
}

func TestSCMObservationUsesPRHeadWhenCIHeadMissing(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "pr1", HeadSHA: "c1"},
		CI: ports.SCMCIObservation{
			Summary: string(domain.CIFailing),
			FailedChecks: []ports.SCMCheckObservation{{
				Name: "build", Status: string(domain.PRCheckFailed),
			}},
		},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	o.PR.HeadSHA = "c2"
	if err := m.ApplySCMObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("want separate CI nudges for distinct PR heads when CI head is absent, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

func TestPRObservation_MergeConflictNudgesAgent(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "merge conflicts") {
		t.Fatalf("want merge-conflict nudge, got %v", msg.msgs)
	}
}

// A session reviewing someone else's PR has the merge-conflict switch off and is
// never told to rebase that PR, even while CI fixing is on.
func TestPRObservation_ConflictSwitchOffSilencesMergeConflict(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.conflictPolicies = map[string]bool{"pr1": false}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("merge-conflict switch is off; want no merge-conflict nudge, got %v", msg.msgs)
	}

	// Turning the switch back on (taking the PR over) brings the nudge back, and
	// CI fixing being off does not hold it.
	st.prPolicies["pr1"] = false
	st.conflictPolicies["pr1"] = true
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "merge conflicts") {
		t.Fatalf("want merge-conflict nudge after the switch is back on, got %v", msg.msgs)
	}
}

// TestPRObservation_MergeConflictReArmsAfterConflictClears is the regression
// test for #4528: AO notified on the first conflict but never again, because
// the "merge-conflict:<url>" = "conflicting" signature sendOnce persists was
// never cleared. A PR rebased clean and then made conflicting again by a
// base-branch advance was silently swallowed as a duplicate.
func TestPRObservation_MergeConflictReArmsAfterConflictClears(t *testing.T) {
	cases := []struct {
		name               string
		state              domain.Mergeability
		providerMergeable  string
		providerMergeState string
	}{
		{name: string(domain.MergeMergeable), state: domain.MergeMergeable},
		{name: string(domain.MergeUnstable), state: domain.MergeUnstable},
		{name: "blocked_github_mergeable", state: domain.MergeBlocked, providerMergeable: "MERGEABLE", providerMergeState: "BLOCKED"},
		{name: "blocked_gitlab_can_be_merged", state: domain.MergeBlocked, providerMergeable: "can_be_merged", providerMergeState: "not_approved"},
		{name: "blocked_gitlab_detailed_mergeable", state: domain.MergeBlocked, providerMergeState: "mergeable"},
		{name: "unknown_github_behind_mergeable", state: domain.MergeUnknown, providerMergeable: "MERGEABLE", providerMergeState: "BEHIND"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager()
			st.sessions["mer-1"] = working("mer-1")
			apply := func(o ports.PRObservation) {
				t.Helper()
				if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
					t.Fatal(err)
				}
			}
			cleared := ports.PRObservation{
				Fetched:                  true,
				URL:                      "pr1",
				Mergeability:             tc.state,
				ProviderMergeable:        tc.providerMergeable,
				ProviderMergeStateStatus: tc.providerMergeState,
			}
			conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}

			apply(cleared)
			apply(conflicting)
			if len(msg.msgs) != 1 {
				t.Fatalf("first conflict should nudge once, got %v", msg.msgs)
			}
			apply(cleared)
			apply(conflicting)
			if len(msg.msgs) != 2 {
				t.Fatalf("conflict returning after %s should nudge again, got %d nudges: %v", tc.name, len(msg.msgs), msg.msgs)
			}
		})
	}
}

// TestPRObservation_ConsecutiveMergeConflictsStayDeduplicated pins the other
// half of #4528: the re-arm must not weaken the dedup that stops an unchanged
// conflict from re-nudging on every poll.
func TestPRObservation_ConsecutiveMergeConflictsStayDeduplicated(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	for range 3 {
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}); err != nil {
			t.Fatal(err)
		}
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("identical consecutive conflicts should nudge once, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

// TestPRObservation_UnknownMergeabilityDoesNotReArm keeps the re-arm off the
// transient GitHub reports while it recomputes mergeability after a push or a
// retarget. Treating unknown as "conflict resolved" would re-nudge on every
// unknown → conflicting flap of a conflict that never went away.
func TestPRObservation_UnknownMergeabilityDoesNotReArm(t *testing.T) {
	cases := []struct {
		name               string
		state              domain.Mergeability
		providerMergeable  string
		providerMergeState string
	}{
		{name: "unknown", state: domain.MergeUnknown},
		{name: "blocked_without_provider_signal", state: domain.MergeBlocked},
		{name: "blocked_github_unknown", state: domain.MergeBlocked, providerMergeable: "UNKNOWN", providerMergeState: "BLOCKED"},
		{name: "blocked_gitlab_checking", state: domain.MergeBlocked, providerMergeable: "checking", providerMergeState: "checking"},
		{name: "conflicting_even_with_stale_mergeable", state: domain.MergeConflicting, providerMergeable: "MERGEABLE", providerMergeState: "DIRTY"},
		{name: "empty", state: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager()
			st.sessions["mer-1"] = working("mer-1")
			conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
			middle := ports.PRObservation{
				Fetched:                  true,
				URL:                      "pr1",
				Mergeability:             tc.state,
				ProviderMergeable:        tc.providerMergeable,
				ProviderMergeStateStatus: tc.providerMergeState,
			}
			for _, obs := range []ports.PRObservation{conflicting, middle, conflicting} {
				if err := m.ApplyPRObservation(ctx, "mer-1", obs); err != nil {
					t.Fatal(err)
				}
			}
			if len(msg.msgs) != 1 {
				t.Fatalf("%q must not re-arm the conflict nudge, got %d nudges: %v", tc.name, len(msg.msgs), msg.msgs)
			}
		})
	}
}

// TestPRObservation_MergeConflictDedupSurvivesRestart covers both persistence
// directions of #4528 across a daemon restart, simulated by a fresh Manager
// over the same store: an unchanged conflict must stay quiet, and a conflict
// that cleared before the restart must be free to nudge again.
func TestPRObservation_MergeConflictDedupSurvivesRestart(t *testing.T) {
	conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}

	t.Run("unchanged conflict stays deduplicated", func(t *testing.T) {
		st := newFakeStore()
		st.sessions["mer-1"] = working("mer-1")
		first := New(st, &fakeMessenger{})
		if err := first.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}

		restarted := &fakeMessenger{}
		if err := New(st, restarted).ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if len(restarted.msgs) != 0 {
			t.Fatalf("restart must not replay an already-sent conflict nudge, got %v", restarted.msgs)
		}
	})

	t.Run("cleared conflict re-arms across restart", func(t *testing.T) {
		st := newFakeStore()
		st.sessions["mer-1"] = working("mer-1")
		first := New(st, &fakeMessenger{})
		if err := first.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if err := first.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}); err != nil {
			t.Fatal(err)
		}

		restarted := &fakeMessenger{}
		if err := New(st, restarted).ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if len(restarted.msgs) != 1 {
			t.Fatalf("a conflict returning after a restart should nudge, got %v", restarted.msgs)
		}
	})
}

// TestPRObservation_ReArmLeavesOtherDedupEntriesIntact guards the blast radius
// of the re-arm: it must delete only this PR's merge-conflict key, so a
// resolved conflict cannot replay the CI-failure nudge the same PR row holds.
func TestPRObservation_ReArmLeavesOtherDedupEntriesIntact(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.PRObservation{
		Fetched:      true,
		URL:          "pr1",
		CI:           domain.CIFailing,
		Checks:       []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		Mergeability: domain.MergeConflicting,
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || len(batchItems(msg.msgs)) != 2 {
		t.Fatalf("want a CI and a merge-conflict nudge in one paste, got %d: %v", len(msg.msgs), msg.msgs)
	}

	o.Mergeability = domain.MergeMergeable
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("re-arming the conflict must not replay the unchanged CI nudge, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

// TestPRObservation_ReArmSkipsStoreWriteWhenNothingArmed keeps a steadily
// mergeable PR off the write path: the re-arm persists only when it actually
// cleared an entry, so routine polls do not rewrite an unchanged payload.
func TestPRObservation_ReArmSkipsStoreWriteWhenNothingArmed(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = working("mer-1")
	for range 2 {
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}); err != nil {
			t.Fatal(err)
		}
	}
	if st.signatureWrites != 0 {
		t.Fatalf("mergeable polls with nothing armed wrote the signature payload %d times, want 0", st.signatureWrites)
	}
}

// TestPRObservation_ReArmRetriesAfterFailedPersist covers the failure ->
// successful observation -> restart -> conflict path. The re-arm's in-memory
// delete stands even when the durable write fails, so a naive implementation
// would see nothing armed on the next mergeable observation, take the early
// return, and never retry — leaving the stale "conflicting" signature on disk
// to suppress the nudge after a restart, recreating #4528.
func TestPRObservation_ReArmRetriesAfterFailedPersist(t *testing.T) {
	conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	mergeable := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}

	st := newFakeStore()
	st.sessions["mer-1"] = working("mer-1")
	m := New(st, &fakeMessenger{})
	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}

	st.signatureWriteErr = errors.New("db locked")
	if err := m.ApplyPRObservation(ctx, "mer-1", mergeable); err == nil {
		t.Fatal("a failed re-arm persist should surface to the observer")
	}

	// Persistence recovers. The next non-conflicting observation must retry the
	// durable write rather than short-circuit on the now-empty in-memory maps.
	st.signatureWriteErr = nil
	if err := m.ApplyPRObservation(ctx, "mer-1", mergeable); err != nil {
		t.Fatal(err)
	}

	restarted := &fakeMessenger{}
	if err := New(st, restarted).ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}
	if len(restarted.msgs) != 1 {
		t.Fatalf("a re-arm that retried its persist must survive a restart, got %v", restarted.msgs)
	}
}

// TestPRObservation_ReArmStillNudgesInProcessAfterFailedPersist pins the other
// half of the retry contract: the failed persist must not roll the in-memory
// re-arm back, or a conflict returning before the write succeeds would be
// deduplicated away inside the running daemon.
func TestPRObservation_ReArmStillNudgesInProcessAfterFailedPersist(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}

	st.signatureWriteErr = errors.New("db locked")
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}); err == nil {
		t.Fatal("a failed re-arm persist should surface to the observer")
	}
	st.signatureWriteErr = nil

	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("a conflict returning after a failed re-arm persist should still nudge, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

// TestPRObservation_ReArmStoreFailureSurfacesWithoutLosingNudges checks the
// deferred-error contract: a failed re-arm persist is reported, but only after
// the independent CI nudge queued in the same observation has been sent.
func TestPRObservation_ReArmStoreFailureSurfacesWithoutLosingNudges(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}); err != nil {
		t.Fatal(err)
	}

	st.signatureWriteErr = errors.New("db locked")
	err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{
		Fetched:      true,
		URL:          "pr1",
		CI:           domain.CIFailing,
		Checks:       []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		Mergeability: domain.MergeMergeable,
	})
	if err == nil {
		t.Fatal("a failed re-arm persist should surface to the observer")
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("the CI nudge must still be sent before the deferred re-arm error, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

func TestPRObservation_ExitedAgentIsNotNudged(t *testing.T) {
	m, st, msg := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityExited
	st.sessions["mer-1"] = rec

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("exited agent should not receive reaction nudges, got %v", msg.msgs)
	}
}

// TestPRObservation_ReArmClearsConflictWhileSessionExited is the regression
// test for the delivery-gate finding: a definitively-cleared observation must
// re-arm the merge-conflict dedup even when it arrives while the session is
// exited. Exited sessions are still polled, so the sequence
// conflicting -> exit -> mergeable -> restore -> conflicting must nudge on the
// final conflict; a re-arm placed behind the dead-session return would skip the
// clear and let the stale "conflicting" signature swallow the recurrence.
func TestPRObservation_ReArmClearsConflictWhileSessionExited(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	mergeable := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}

	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("first conflict should nudge, got %v", msg.msgs)
	}

	// The agent exits, then the PR is observed mergeable while exited. No nudge
	// is delivered (nowhere to write), but the re-arm bookkeeping must still run.
	exited := working("mer-1")
	exited.Activity.State = domain.ActivityExited
	st.sessions["mer-1"] = exited
	if err := m.ApplyPRObservation(ctx, "mer-1", mergeable); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("mergeable-while-exited must deliver nothing, got %v", msg.msgs)
	}

	// The agent is restored and the base advances into a fresh conflict. The
	// re-arm during the exited window must let this recurrence nudge again.
	st.sessions["mer-1"] = working("mer-1")
	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("a conflict returning after a clear-while-exited must nudge again, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

// TestPRObservation_ReArmClearsConflictSurvivesTerminatedRestore covers the
// terminated variant of the same hazard: a terminated session is excluded from
// polling, so the clear typically arrives on the first observation after
// restore. The re-arm still runs ahead of the dead-session return, so even a
// clear observed in the terminated window (before restore is reflected) drops
// the stale signature and a later conflict nudges again.
func TestPRObservation_ReArmClearsConflictSurvivesTerminatedRestore(t *testing.T) {
	conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	mergeable := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}

	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}

	// Session terminates; a mergeable observation lands before restore. It must
	// re-arm despite the terminated gate returning before any delivery.
	terminated := working("mer-1")
	terminated.IsTerminated = true
	st.sessions["mer-1"] = terminated
	if err := m.ApplyPRObservation(ctx, "mer-1", mergeable); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("mergeable-while-terminated must deliver nothing, got %v", msg.msgs)
	}

	// Restored, then a fresh conflict: the re-arm during the terminated window
	// must let it nudge again rather than dedup against the stale signature.
	st.sessions["mer-1"] = working("mer-1")
	if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("a conflict after a clear-while-terminated must nudge again, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

// TestPRObservation_MergeConflictReachesNeedsInputSession is the regression
// test for #2173: a session parked awaiting the human (waiting_input) must
// still receive a merge-conflict nudge, because the human sitting at that
// prompt may be exactly who needs to act (rebase it themselves, or redirect
// the agent) — unlike CI-failure/review-feedback nudges, which only the agent
// can act on and which correctly wait for it to resume (see the sibling test
// below). Two states are still refused: a session blocked on a live permission
// dialog, and a waiting_input session on a harness that cannot prove that
// prompt is a genuine idle composer rather than a masked permission decision
// (codex maps permission-request to waiting_input) — the harness-aware gate the
// urgent route consults, so an unsolicited paste never answers a hidden dialog.
func TestPRObservation_MergeConflictReachesNeedsInputSession(t *testing.T) {
	const safeHarness = domain.AgentHarness("claude-code")
	const ambiguousHarness = domain.AgentHarness("codex")
	urgentGate := func(h domain.AgentHarness) bool { return h == safeHarness }
	cases := []struct {
		name      string
		state     domain.ActivityState
		harness   domain.AgentHarness
		wantNudge bool
	}{
		{"waiting_input on a blocked-signalling harness reaches the agent", domain.ActivityWaitingInput, safeHarness, true},
		{"waiting_input on an ambiguous harness stays suppressed", domain.ActivityWaitingInput, ambiguousHarness, false},
		{"blocked stays suppressed", domain.ActivityBlocked, safeHarness, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager(WithUrgentNudgeGate(urgentGate))
			rec := working("mer-1")
			rec.Activity.State = tc.state
			rec.Harness = tc.harness
			st.sessions["mer-1"] = rec

			o := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
			if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
				t.Fatal(err)
			}
			gotNudge := len(msg.msgs) == 1
			if gotNudge != tc.wantNudge {
				t.Fatalf("nudge sent = %v (msgs=%v), want %v", gotNudge, msg.msgs, tc.wantNudge)
			}
			if gotNudge && !strings.Contains(msg.msgs[0], "merge conflicts") {
				t.Fatalf("want merge-conflict nudge, got %q", msg.msgs[0])
			}
		})
	}
}

// TestPRObservation_NeedsInputSessionStillWithholdsOtherNudges is the
// regression guard: the needs-input gate must keep suppressing CI-failure and
// review-feedback nudges exactly as before. Only the merge-conflict nudge
// gets the carve-out in TestPRObservation_MergeConflictReachesNeedsInputSession.
func TestPRObservation_NeedsInputSessionStillWithholdsOtherNudges(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityWaitingInput, domain.ActivityBlocked} {
		t.Run(string(state), func(t *testing.T) {
			m, st, msg := newManager()
			rec := working("mer-1")
			rec.Activity.State = state
			st.sessions["mer-1"] = rec
			st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}

			o := ports.PRObservation{
				Fetched: true,
				URL:     "pr1",
				CI:      domain.CIFailing,
				Checks:  []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
				Review:  domain.ReviewChangesRequest,
			}
			if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
				t.Fatal(err)
			}
			if len(msg.msgs) != 0 {
				t.Fatalf("needs-input session should not receive CI/review nudges, got %v", msg.msgs)
			}
		})
	}
}

// TestPRObservation_DeadSessionGetsNoNudgesOfAnyKind sanity-checks that the
// merge-conflict carve-out did not overreach: a genuinely dead session
// (terminated, or its pane already exited to a shell) still gets nothing at
// all, conflict included, since there is nowhere to deliver it.
func TestPRObservation_DeadSessionGetsNoNudgesOfAnyKind(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*domain.SessionRecord)
	}{
		{"terminated", func(r *domain.SessionRecord) { r.IsTerminated = true }},
		{"exited", func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityExited }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager()
			rec := working("mer-1")
			tc.mut(&rec)
			st.sessions["mer-1"] = rec
			st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", Author: "alice", Body: "fix this", AutoInjectReview: true}}

			o := ports.PRObservation{
				Fetched:      true,
				URL:          "pr1",
				CI:           domain.CIFailing,
				Checks:       []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
				Review:       domain.ReviewChangesRequest,
				Mergeability: domain.MergeConflicting,
			}
			if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
				t.Fatal(err)
			}
			if len(msg.msgs) != 0 {
				t.Fatalf("%s session should receive no nudges at all, including for a conflict, got %v", tc.name, msg.msgs)
			}
		})
	}
}

func TestPRObservation_NudgeIncludesPRIdentity(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.PRObservation{
		Fetched:      true,
		URL:          "https://github.com/o/r/pull/7",
		Number:       7,
		Title:        "Add auth",
		SourceBranch: "feat/x/auth",
		TargetBranch: "feat/x",
		CI:           domain.CIFailing,
		Checks:       []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one CI nudge, got %d: %v", len(msg.msgs), msg.msgs)
	}
	got := msg.msgs[0]
	if !strings.Contains(got, `PR #7 "Add auth" (feat/x/auth → feat/x)`) {
		t.Fatalf("nudge missing PR identity: %q", got)
	}
	if !strings.Contains(got, "PR: https://github.com/o/r/pull/7") {
		t.Fatalf("nudge missing PR URL: %q", got)
	}
}

func TestPRObservation_MergedStaysLiveWhenAutoTerminateDisabled(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State == domain.ActivityExited {
		t.Fatalf("merged PR should stay live when auto-terminate is disabled, got %+v", got)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("merged PR should not send nudge, got %v", msg.msgs)
	}
}

func TestPRObservation_MergedUsesConfiguredTerminator(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := exited("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 1 {
		t.Fatalf("terminator calls = %d, want 1", terminator.calls)
	}
}

// TestPRObservation_MergedOnStillWorkingAgentDoesNotTerminate is the RED test
// for #2879: an agent STILL CLIMBING (ActivityActive / `working`) with one PR
// merged must NOT be flag-terminated. The merge may be PR #1 of several and
// the agent is mid-traversal — likely about to push PR #2 in the same session.
// Flag-terminating here (is_terminated=true, #2811) drops the session from the
// SCM observer roster, so that follow-up PR is never attributed, never
// enriched, never nudged. Termination must wait until the agent has actually
// quiesced (ActivityExited or provably-idle). This test intentionally fails on
// current code, which terminates on PR-state alone (≥1 merged ∧ none open).
func TestPRObservation_MergedOnStillWorkingAgentDoesNotTerminate(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := working("mer-1") // ActivityActive: agent is STILL climbing (#2879)
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if st.sessions["mer-1"].IsTerminated {
		t.Fatalf("merged PR must NOT terminate a session whose agent is still ActivityActive (working), got %+v", st.sessions["mer-1"])
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls = %d, want 0 while the agent is still working", terminator.calls)
	}
}

func TestApplyActivitySignal_QuiescingCompletesDeferredMergeTermination(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := working("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls while active = %d, want 0", terminator.calls)
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityBlocked}); err != nil {
		t.Fatal(err)
	}
	m.deferredWG.Wait()
	if terminator.calls != 0 {
		t.Fatalf("terminator calls while blocked = %d, want 0", terminator.calls)
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	m.deferredWG.Wait()
	if terminator.calls != 1 {
		t.Fatalf("terminator calls after going idle = %d, want 1", terminator.calls)
	}
}

func TestMergeAdmissionAllowsReplacementActivity(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityIdle
	rec.TerminateOnPRMerge = true
	st.sessions[rec.ID] = rec
	st.prs[rec.ID] = []domain.PullRequest{{URL: "pr1", Merged: true}}
	if admitted, _, err := m.admitDeferredMergeTeardown(ctx, rec.ID, rec.ControllerOwner()); err != nil || !admitted {
		t.Fatalf("admitted=%v err=%v", admitted, err)
	}
	rec.Metadata.RuntimeLaunchID = "replacement"
	st.sessions[rec.ID] = rec
	if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{Valid: true, State: domain.ActivityActive, LaunchID: "replacement"}); err != nil {
		t.Fatal(err)
	}
	if st.sessions[rec.ID].Activity.State != domain.ActivityActive {
		t.Fatal("old teardown discarded the replacement's activity")
	}
}

func TestMergeArchiveOnFinishedWaitingInput(t *testing.T) {
	for _, tc := range []struct {
		name string
		prev domain.ActivityState
		want int
	}{
		{"idle notification after stop", domain.ActivityIdle, 1},
		{"input request during a later turn", domain.ActivityActive, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			terminator := &fakeCompletionTerminator{}
			m.SetCompletionTerminator(terminator)
			rec := working("mer-1")
			rec.TerminateOnPRMerge = true
			rec.Activity.State = tc.prev
			rec.Metadata.ConversationCheckpointState = domain.ConversationCheckpointComplete
			rec.Metadata.LatestAssistantUpdateAt = rec.Activity.LastActivityAt
			if tc.prev == domain.ActivityActive {
				rec.Metadata.LatestAssistantUpdateAt = rec.Activity.LastActivityAt.Add(-time.Minute)
			}
			st.sessions[rec.ID] = rec
			st.prs[rec.ID] = []domain.PullRequest{{URL: "pr1", Merged: true}}

			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput, Event: "notification"}); err != nil {
				t.Fatal(err)
			}
			m.deferredWG.Wait()
			if terminator.calls != tc.want {
				t.Fatalf("terminator calls before sweep = %d, want %d", terminator.calls, tc.want)
			}
		})
	}
}

func TestApplyActivitySignal_DeferredMergeRetriesTransientPRReadError(t *testing.T) {
	m, st, _ := newManager()
	m.deferredRetryDelay = 5 * time.Millisecond
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := working("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	// Fail the initial check inside ApplyActivitySignal and the first deferred attempt,
	// then succeed on the retry.
	var mu sync.Mutex
	failCount := 2
	origStore := st
	m.store = &flakyListPRsStore{
		fakeStore: origStore,
		listPRs: func(id domain.SessionID) ([]domain.PullRequest, error) {
			mu.Lock()
			defer mu.Unlock()
			if failCount > 0 {
				failCount--
				return nil, errors.New("sqlite busy")
			}
			return origStore.prs[id], nil
		},
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	m.deferredWG.Wait()
	if terminator.calls != 1 {
		t.Fatalf("terminator calls after transient error retry = %d, want 1", terminator.calls)
	}
}

type flakyListPRsStore struct {
	*fakeStore
	listPRs func(domain.SessionID) ([]domain.PullRequest, error)
}

func (s *flakyListPRsStore) ListPRsBySession(_ context.Context, id domain.SessionID) ([]domain.PullRequest, error) {
	return s.listPRs(id)
}

func TestPRObservation_MergedTerminationIsSuppressedDuringSessionMutation(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	m.SetSessionOperationGate(fixedSessionOperationGate(true))
	rec := working("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls = %d, want 0 during session mutation", terminator.calls)
	}
}

func TestPRObservation_MergedTeardownFailureStaysLiveForRetry(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{err: errors.New("transient teardown failure")}
	m.SetCompletionTerminator(terminator)
	rec := exited("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true})
	if err == nil || !strings.Contains(err.Error(), "transient teardown failure") {
		t.Fatalf("ApplyPRObservation err = %v, want teardown failure", err)
	}
	if st.sessions["mer-1"].IsTerminated {
		t.Fatalf("failed teardown must not hide a live session: %+v", st.sessions["mer-1"])
	}
}

func TestPRObservation_MergedRequiresConfiguredTerminator(t *testing.T) {
	m, st, _ := newManager()
	rec := exited("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true})
	if err == nil || !strings.Contains(err.Error(), "not configured") {
		t.Fatalf("ApplyPRObservation err = %v, want configuration error", err)
	}
	if st.sessions["mer-1"].IsTerminated {
		t.Fatalf("missing terminator must not mark the session terminated: %+v", st.sessions["mer-1"])
	}
}

// A session with one merged PR and one still-open PR must NOT terminate: the
// completion bar is "no open PR remains AND at least one merged".
func TestPRObservation_MergedWithOpenSiblingDoesNotTerminate(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := working("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{
		{URL: "pr1", Merged: true},
		{URL: "pr2"},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; got.IsTerminated {
		t.Fatalf("session with an open sibling PR must stay alive, got %+v", got)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls = %d, want 0", terminator.calls)
	}
}

// Once the last open PR merges (all PRs now merged), the session terminates.
func TestPRObservation_LastMergeTerminatesSession(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := exited("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{
		{URL: "pr1", Merged: true},
		{URL: "pr2", Merged: true},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr2", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 1 {
		t.Fatalf("terminator calls = %d, want 1", terminator.calls)
	}
}

// A closed PR that leaves the session with an open sibling and no merge does not
// terminate; closing the last PR with no merge also does not terminate (nothing
// shipped).
func TestPRObservation_ClosedWithoutMergeDoesNotTerminate(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := working("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Closed: true}}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Closed: true}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; got.IsTerminated {
		t.Fatalf("a closed-without-merge PR must not terminate the session, got %+v", got)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls = %d, want 0", terminator.calls)
	}
}

func TestMarkSpawned_RestoredMergedSessionArchivesOnItsNextMergeOnly(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)

	mergedAt := time.Now().Add(-time.Hour)
	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.IsTerminated = true
	rec.TerminateOnPRMerge = true
	rec.Metadata.EngagedAt = mergedAt.Add(time.Minute)
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true, StateChangedAt: mergedAt}}

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{RuntimeLaunchID: "launch-2", EngagedAt: rec.Metadata.EngagedAt}); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, LaunchID: "launch-2"}); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, LaunchID: "launch-2"}); err != nil {
		t.Fatal(err)
	}
	m.deferredWG.Wait()
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls after restore = %d, want 0", terminator.calls)
	}

	st.prs["mer-1"] = append(st.prs["mer-1"], domain.PullRequest{URL: "dropped", Closed: true, StateChangedAt: mergedAt.Add(2 * time.Minute)})
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "dropped", Closed: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls after another PR closed unmerged = %d, want 0", terminator.calls)
	}

	st.prs["mer-1"] = append(st.prs["mer-1"], domain.PullRequest{URL: "pr2", Merged: true, StateChangedAt: mergedAt.Add(2 * time.Minute)})
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr2", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 1 {
		t.Fatalf("terminator calls after the second PR merged = %d, want 1", terminator.calls)
	}
}

func TestPRObservation_RetriesMergeArchiveAfterTransientHold(t *testing.T) {
	m, st, _ := newManager()
	rec := exited("mer-1")
	rec.TerminateOnPRMerge = true
	st.sessions[rec.ID] = rec
	st.prs[rec.ID] = []domain.PullRequest{{URL: "pr1", Merged: true}}
	terminator := &fakeCompletionTerminator{holdOnce: true}
	m.SetCompletionTerminator(terminator)
	if err := m.ApplyPRObservation(ctx, rec.ID, ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	m.deferredWG.Wait()
	if terminator.calls != 1 {
		t.Fatalf("terminator calls before sweep = %d, want 1", terminator.calls)
	}
}

func TestPRObservation_MergedSessionStillInUseStaysOpen(t *testing.T) {
	mergedAt := time.Now().Add(-time.Hour)
	for name, tc := range map[string]struct {
		use   func(*domain.SessionRecord)
		holds bool
	}{
		"manual desktop merge":     {use: func(r *domain.SessionRecord) { r.Metadata.EngagedAt = mergedAt }},
		"prompted after the merge": {use: func(r *domain.SessionRecord) { r.Metadata.LatestUserPromptAt = mergedAt.Add(time.Minute) }},
		"pinned":                   {use: func(r *domain.SessionRecord) { r.IsPinned = true }},
		"waiting for an answer": {use: func(r *domain.SessionRecord) {
			r.Activity.State, r.Metadata.ConversationCheckpointState = domain.ActivityWaitingInput, domain.ConversationCheckpointPrompt
		}},
		"blocked":            {use: func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityBlocked }},
		"work still running": {use: func(*domain.SessionRecord) {}, holds: true},
	} {
		t.Run(name, func(t *testing.T) {
			m, st, _ := newManager()
			m.deferredRetryDelay = time.Millisecond
			terminator := &fakeCompletionTerminator{holds: tc.holds}
			m.SetCompletionTerminator(terminator)
			rec := exited("mer-1")
			rec.Kind = domain.KindWorker
			rec.TerminateOnPRMerge = true
			rec.Activity.State = domain.ActivityIdle
			rec.Metadata.LatestUserPromptAt = mergedAt.Add(-time.Minute)
			unused := rec
			unused.Activity.State, unused.Metadata.ConversationCheckpointState = domain.ActivityWaitingInput, domain.ConversationCheckpointComplete
			tc.use(&rec)
			st.sessions["mer-1"] = rec
			st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true, StateChangedAt: mergedAt}}

			if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
				t.Fatal(err)
			}
			m.deferredWG.Wait()
			if terminator.calls != 0 || m.teardownAdmitted["mer-1"] != nil {
				t.Fatalf("kills = %d, admitted = %v; want the session left open", terminator.calls, m.teardownAdmitted["mer-1"])
			}

			st.sessions["mer-1"], terminator.holds = unused, false
			m.ArchiveMergedWorkers(ctx, []domain.SessionRecord{unused})
			if terminator.calls != 1 {
				t.Fatalf("kills once nothing held it = %d, want 1", terminator.calls)
			}
		})
	}
}

func TestMergeArchiveWaitsForOverlappingDesktopMerges(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	rec := exited("mer-1")
	rec.Kind, rec.TerminateOnPRMerge = domain.KindWorker, true
	rec.Activity.State = domain.ActivityIdle
	st.sessions[rec.ID] = rec
	st.prs[rec.ID] = []domain.PullRequest{{URL: "pr1", Merged: true, StateChangedAt: time.Now()}}
	first, second := m.HoldMergeArchive(rec.ID), m.HoldMergeArchive(rec.ID)
	first()
	if err := m.ApplyPRObservation(context.Background(), rec.ID, ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatal("observer archived during a desktop merge")
	}
	second()
	m.ArchiveMergedWorkers(context.Background(), []domain.SessionRecord{rec})
	if terminator.calls != 1 {
		t.Fatal("archive remained blocked after both merges returned")
	}
}

func TestArchiveMergedWorkers_ArchivesASessionAbandonedAfterItsMerge(t *testing.T) {
	const day = 24 * time.Hour
	now := time.Now()
	for name, tc := range map[string]struct {
		mode     domain.SessionMode
		harness  domain.AgentHarness
		metadata domain.SessionMetadata
		want     int
	}{
		"last message over 7 days ago":    {domain.SessionModeChat, domain.HarnessClaudeCode, domain.SessionMetadata{}, 1},
		"orchestrator message 6 days ago": {domain.SessionModeChat, domain.HarnessClaudeCode, domain.SessionMetadata{LatestInteractionAt: now.Add(-6 * day)}, 0},
		"terminal relaunched, no new prompt": {domain.SessionModeTUI, domain.HarnessClaudeCode,
			domain.SessionMetadata{ConversationCheckpointState: domain.ConversationCheckpointEmpty}, 1},
		"terminal last messaged by the orchestrator": {domain.SessionModeTUI, domain.HarnessCodex,
			domain.SessionMetadata{ConversationCheckpointState: domain.ConversationCheckpointCoordination}, 1},
		"terminal agent that never reports prompts": {domain.SessionModeTUI, domain.HarnessAgy,
			domain.SessionMetadata{ConversationCheckpointState: domain.ConversationCheckpointEmpty}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			m, st, _ := newManager()
			terminator := &fakeCompletionTerminator{}
			m.SetCompletionTerminator(terminator)
			WithPromptReporting(activitydispatch.ReportsPrompts)(m)
			rec := exited("mer-1")
			rec.Kind, rec.Mode, rec.Harness, rec.Metadata = domain.KindWorker, tc.mode, tc.harness, tc.metadata
			rec.TerminateOnPRMerge = true
			rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
			rec.Metadata.LatestUserPromptAt = now.Add(-7*day - time.Minute)
			st.sessions["mer-1"] = rec
			st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true, StateChangedAt: now.Add(-30 * day)}}

			m.ArchiveMergedWorkers(ctx, []domain.SessionRecord{rec})
			if terminator.calls != tc.want {
				t.Fatalf("kills = %d, want %d", terminator.calls, tc.want)
			}
		})
	}
}

func TestMarkSpawned_RestoringOpenPRSessionKeepsAutoArchive(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)

	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.IsTerminated = true
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1"}}

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{RuntimeLaunchID: "launch-2"}); err != nil {
		t.Fatal(err)
	}
	if !st.sessions["mer-1"].TerminateOnPRMerge {
		t.Fatal("restoring a session with an open PR must keep auto-archive armed")
	}
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 1 {
		t.Fatalf("terminator calls once open PR merges = %d, want 1", terminator.calls)
	}
}

func TestPRObservation_ArchiveOnMergeSettingOffKeepsWorkerOpen(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	enabled := false
	m.SetArchiveOnMergeEnabled(func(context.Context) bool { return enabled })

	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}
	merged := ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}

	if err := m.ApplyPRObservation(ctx, "mer-1", merged); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatalf("terminator calls with the setting off = %d, want 0", terminator.calls)
	}
	enabled = true
	if err := m.ApplyPRObservation(ctx, "mer-1", merged); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 1 {
		t.Fatalf("terminator calls after turning the setting on = %d, want 1", terminator.calls)
	}
}

func TestDeferredMergeTeardown_SettingOffIsNotAdmitted(t *testing.T) {
	m, st, _ := newManager()
	m.SetCompletionTerminator(&fakeCompletionTerminator{})
	m.SetArchiveOnMergeEnabled(func(context.Context) bool { return false })

	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	admitted, retry, err := m.admitDeferredMergeTeardown(ctx, "mer-1", rec.ControllerOwner())
	if err != nil || admitted || retry || m.teardownAdmitted["mer-1"] != nil {
		t.Fatalf("admitted=%v retry=%v teardownAdmitted=%v, want none with the setting off", admitted, retry, m.teardownAdmitted["mer-1"])
	}
}

// admissionRecordingTerminator records whether each killed session was
// admitted for teardown when Kill ran.
type admissionRecordingTerminator struct {
	m        *Manager
	admitted []bool
}

func (*admissionRecordingTerminator) HoldsArchive(context.Context, domain.SessionID) bool {
	return false
}

func (a *admissionRecordingTerminator) KillMerged(_ context.Context, id domain.SessionID, _ domain.SessionControllerOwner) (bool, error) {
	a.m.mu.Lock()
	a.admitted = append(a.admitted, a.m.teardownAdmitted[id] != nil)
	a.m.mu.Unlock()
	return true, nil
}

func TestArchiveMergedWorkers_ArchivesOnlyIdleWorkersWithEveryPRMerged(t *testing.T) {
	m, st, _ := newManager()
	terminator := &admissionRecordingTerminator{m: m}
	m.SetCompletionTerminator(terminator)

	merged := domain.PullRequest{URL: "pr1", Merged: true}
	add := func(id domain.SessionID, kind domain.SessionKind, state domain.ActivityState, prs ...domain.PullRequest) domain.SessionRecord {
		rec := exited(id)
		rec.Kind = kind
		rec.TerminateOnPRMerge = true
		rec.Activity.State = state
		st.sessions[id] = rec
		st.prs[id] = prs
		return rec
	}
	sessions := []domain.SessionRecord{
		add("merged-idle", domain.KindWorker, domain.ActivityIdle, merged),
		add("merged-active", domain.KindWorker, domain.ActivityActive, merged),
		add("one-open", domain.KindWorker, domain.ActivityIdle, merged, domain.PullRequest{URL: "pr2"}),
		add("orchestrator", domain.KindOrchestrator, domain.ActivityIdle, merged),
	}

	m.ArchiveMergedWorkers(ctx, sessions)
	if len(terminator.admitted) != 1 || !terminator.admitted[0] {
		t.Fatalf("kills = %v, want one admitted kill (merged-idle only)", terminator.admitted)
	}
}

func TestDeferredMergeTeardown_AdmittedTeardownIsNotSkipped(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)
	m.SetArchiveOnMergeEnabled(func(context.Context) bool { return m.teardownAdmitted["mer-1"] == nil })

	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.TerminateOnPRMerge = true
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	m.ArchiveMergedWorkers(ctx, []domain.SessionRecord{rec})
	if terminator.calls != 1 {
		t.Fatalf("terminator calls = %d, want 1 once admitted", terminator.calls)
	}
}

type guardedSessionTerminator struct {
	st          *fakeStore
	id          domain.SessionID
	beforeAllow func()
	calls       int
	terminated  bool
}

func (*guardedSessionTerminator) HoldsArchive(context.Context, domain.SessionID) bool { return false }

func (*guardedSessionTerminator) KillMerged(context.Context, domain.SessionID, domain.SessionControllerOwner) (bool, error) {
	return false, errors.New("expected KillMergedIf")
}

func (g *guardedSessionTerminator) KillMergedIf(
	ctx context.Context,
	_ domain.SessionID,
	_ domain.SessionControllerOwner,
	allow func(context.Context, domain.SessionRecord) (bool, error),
) (bool, error) {
	g.calls++
	if g.beforeAllow != nil {
		g.beforeAllow()
	}
	ok, err := allow(ctx, g.st.sessions[g.id])
	if err != nil || !ok {
		return false, err
	}
	g.terminated = true
	return true, nil
}

func TestArchiveMergedRechecksUseInsideKillMergedIf(t *testing.T) {
	m, st, _ := newManager()
	mergedAt := m.clock().Add(-time.Minute)
	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.Mode = domain.SessionModeChat
	rec.TerminateOnPRMerge = true
	rec.Activity.State = domain.ActivityIdle
	st.sessions[rec.ID] = rec
	st.prs[rec.ID] = []domain.PullRequest{{URL: "pr1", Merged: true, StateChangedAt: mergedAt}}

	terminator := &guardedSessionTerminator{
		st: st,
		id: rec.ID,
		beforeAllow: func() {
			cur := st.sessions[rec.ID]
			cur.Metadata.LatestUserPromptAt = mergedAt.Add(time.Minute)
			st.sessions[rec.ID] = cur
		},
	}
	m.SetCompletionTerminator(terminator)

	m.ArchiveMergedWorkers(ctx, []domain.SessionRecord{rec})
	if terminator.calls != 1 || terminator.terminated {
		t.Fatalf("calls=%d terminated=%v, want 1 attempt refused inside KillMergedIf", terminator.calls, terminator.terminated)
	}
}

func TestArchiveMergedWorkers_LeavesAWorkerThatResumedAfterTheListRunning(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)

	rec := exited("mer-1")
	rec.Kind = domain.KindWorker
	rec.TerminateOnPRMerge = true
	rec.Activity.State = domain.ActivityIdle
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Merged: true}}
	listed := []domain.SessionRecord{rec}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit"}); err != nil {
		t.Fatal(err)
	}
	if st.sessions["mer-1"].Activity.State != domain.ActivityActive {
		t.Fatalf("activity after prompt = %s, want active", st.sessions["mer-1"].Activity.State)
	}

	m.ArchiveMergedWorkers(ctx, listed)
	if terminator.calls != 0 {
		t.Fatalf("terminator calls = %d, want 0 for a worker that resumed", terminator.calls)
	}
	if m.teardownAdmitted["mer-1"] != nil {
		t.Fatal("a refused teardown must not stay admitted")
	}
}

func TestPRObservation_OrchestratorNeverAutoArchivesOnMerge(t *testing.T) {
	m, st, _ := newManager()
	terminator := &fakeCompletionTerminator{}
	m.SetCompletionTerminator(terminator)

	rec := exited("mer-orch")
	rec.Kind = domain.KindOrchestrator
	rec.TerminateOnPRMerge = true
	st.sessions["mer-orch"] = rec
	st.prs["mer-orch"] = []domain.PullRequest{{URL: "pr1", Merged: true}}

	if err := m.ApplyPRObservation(ctx, "mer-orch", ports.PRObservation{Fetched: true, URL: "pr1", Merged: true}); err != nil {
		t.Fatal(err)
	}
	if terminator.calls != 0 {
		t.Fatalf("orchestrator terminator calls = %d, want 0", terminator.calls)
	}
}

// A PR stacked on an open parent (its target branch is the parent's source
// branch) is exempt from the merge-conflict nudge: conflicts there are expected
// until the parent merges.
func TestPRObservation_StackedChildConflictSuppressed(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{
		{URL: "parent", SourceBranch: "ao/x", TargetBranch: "main"},
		{URL: "child", SourceBranch: "ao/x/auth", TargetBranch: "ao/x"},
	}
	o := ports.PRObservation{Fetched: true, URL: "child", Mergeability: domain.MergeConflicting}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("stacked child conflict should be suppressed, got %v", msg.msgs)
	}
}

// The bottom-of-stack PR (not stacked on any open parent) still gets the
// merge-conflict nudge even when it has open stacked children.
func TestPRObservation_BottomOfStackConflictNudges(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{
		{URL: "parent", SourceBranch: "ao/x", TargetBranch: "main"},
		{URL: "child", SourceBranch: "ao/x/auth", TargetBranch: "ao/x"},
	}
	o := ports.PRObservation{Fetched: true, URL: "parent", Mergeability: domain.MergeConflicting}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "merge conflicts") {
		t.Fatalf("bottom-of-stack conflict should nudge, got %v", msg.msgs)
	}
}

// TestPRObservation_DedupSurvivesManagerRestart simulates a daemon restart by
// constructing a second Manager over the same store and asserts that an
// identical PR observation does not re-fire the nudge — the dedup signature
// must survive process restart, not just live in the Manager's maps.
func TestPRObservation_DedupSurvivesManagerRestart(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = working("mer-1")

	o := ports.PRObservation{
		Fetched: true,
		URL:     "https://github.com/o/r/pull/1",
		CI:      domain.CIFailing,
		Checks:  []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
	}

	first := &fakeMessenger{}
	m1 := New(st, first)
	if err := m1.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatalf("first ApplyPRObservation: %v", err)
	}
	if len(first.msgs) != 1 {
		t.Fatalf("first manager: want 1 nudge, got %d", len(first.msgs))
	}
	if got := st.signatures[o.URL]; got == "" {
		t.Fatalf("signature was not persisted; want a non-empty JSON payload for %q", o.URL)
	}

	// Simulate daemon restart: the second Manager has no in-memory state but
	// shares the same store, so it should hydrate seen/attempts from the
	// persisted payload and suppress the re-send.
	second := &fakeMessenger{}
	m2 := New(st, second)
	if err := m2.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatalf("second ApplyPRObservation: %v", err)
	}
	if len(second.msgs) != 0 {
		t.Fatalf("post-restart manager re-nudged on identical observation, got %d msgs: %v", len(second.msgs), second.msgs)
	}

	// And a genuinely new signature (different log tail) still fires — proving
	// the persisted state is per-signature, not a blanket "this PR was nudged".
	o2 := o
	o2.Checks = []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "different boom"}}
	if err := m2.ApplyPRObservation(ctx, "mer-1", o2); err != nil {
		t.Fatalf("third ApplyPRObservation: %v", err)
	}
	if len(second.msgs) != 1 {
		t.Fatalf("new signature should send, got %d msgs", len(second.msgs))
	}
}

func TestPRObservation_DedupPersistsAcrossPRs(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = working("mer-1")
	msg := &fakeMessenger{}
	m := New(st, msg)

	for _, url := range []string{"https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"} {
		o := ports.PRObservation{
			Fetched: true, URL: url, CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatalf("ApplyPRObservation for %s: %v", url, err)
		}
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("distinct PRs should each get one nudge, got %d", len(msg.msgs))
	}
	if _, ok := st.signatures["https://github.com/o/r/pull/1"]; !ok {
		t.Fatal("missing persisted signature for PR 1")
	}
	if _, ok := st.signatures["https://github.com/o/r/pull/2"]; !ok {
		t.Fatal("missing persisted signature for PR 2")
	}
}

func TestApplyTrackerFacts_TerminalStateMarksTerminated(t *testing.T) {
	for _, state := range []domain.NormalizedIssueState{domain.IssueDone, domain.IssueCancelled} {
		t.Run(string(state), func(t *testing.T) {
			m, st, msg := newManager()
			st.sessions["mer-1"] = working("mer-1")
			o := ports.TrackerObservation{
				Fetched: true,
				Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: state},
			}
			if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
				t.Fatalf("ApplyTrackerFacts: %v", err)
			}
			got := st.sessions["mer-1"]
			if !got.IsTerminated || got.Activity.State != domain.ActivityExited {
				t.Fatalf("want terminated/exited for state %q, got %+v", state, got)
			}
			if len(msg.msgs) != 0 {
				t.Fatalf("terminal state should not nudge, got %v", msg.msgs)
			}
		})
	}
}

func TestApplyTrackerFacts_TerminalStateIsSuppressedDuringSessionMutation(t *testing.T) {
	m, st, _ := newManager()
	m.SetSessionOperationGate(fixedSessionOperationGate(true))
	rec := working("mer-1")
	st.sessions["mer-1"] = rec
	o := ports.TrackerObservation{
		Fetched: true,
		Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: domain.IssueDone},
	}

	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("ApplyTrackerFacts: %v", err)
	}
	if got := st.sessions["mer-1"]; !reflect.DeepEqual(got, rec) {
		t.Fatalf("tracker observation mutated session during exclusive operation: got %+v, want %+v", got, rec)
	}
}

func TestLifecycleNudgeStartupGateUsesAdapterCapability(t *testing.T) {
	tests := []struct {
		name     string
		harness  domain.AgentHarness
		gate     bool
		wantSent bool
	}{
		{name: "startup-signaling adapter is gated", harness: domain.HarnessCursor, gate: true, wantSent: false},
		{name: "hookless adapter remains deliverable", harness: domain.HarnessAider, gate: false, wantSent: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			msg := &fakeMessenger{}
			m := New(st, msg, WithStartupSignalGate(func(harness domain.AgentHarness) bool {
				return harness == tt.harness && tt.gate
			}))
			st.sessions["mer-1"] = domain.SessionRecord{
				ID: "mer-1", Harness: tt.harness, Mode: domain.SessionModeTUI,
				Activity: domain.Activity{State: domain.ActivityIdle},
			}

			outcome, err := m.sendOnce(ctx, "mer-1", "", "tracker-comment:1", "1", "review this", 0, false, feedbackFacts{})
			if err != nil {
				t.Fatalf("sendOnce: %v", err)
			}
			if got := len(msg.msgs) == 1; got != tt.wantSent {
				t.Fatalf("sent = %v, want %v (outcome %v)", got, tt.wantSent, outcome)
			}
		})
	}
}

func TestApplyTrackerFacts_AssigneeChangedIsLogOnly(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	before := st.sessions["mer-1"]
	o := ports.TrackerObservation{
		Fetched: true,
		Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: domain.IssueOpen, Assignee: "someone-else"},
		Changed: ports.TrackerChanged{Assignee: true},
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("ApplyTrackerFacts: %v", err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("assignee-only change must not mutate the session row, got %+v", st.sessions["mer-1"])
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("assignee-only change must not nudge, got %v", msg.msgs)
	}
}

func TestApplyTrackerFacts_NewBotCommentNudges(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.TrackerObservation{
		Fetched: true,
		Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: domain.IssueOpen},
		Comments: []ports.TrackerCommentObservation{
			{ID: "human-1", Author: "alice", Body: "human chime-in, must NOT nudge", IsBot: false},
			{ID: "bot-1", Author: "ci-bot[bot]", Body: "please rerun the migration", IsBot: true},
		},
		Changed: ports.TrackerChanged{Comments: true},
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("ApplyTrackerFacts: %v", err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one bot-mention nudge, got %d: %v", len(msg.msgs), msg.msgs)
	}
	if !strings.Contains(msg.msgs[0], "please rerun the migration") {
		t.Fatalf("nudge should include the bot comment body, got %q", msg.msgs[0])
	}
	if strings.Contains(msg.msgs[0], "human chime-in") {
		t.Fatalf("nudge must not include human comments, got %q", msg.msgs[0])
	}
}

func TestApplyTrackerFacts_NudgeSuppressedOnRepeat(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.TrackerObservation{
		Fetched: true,
		Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: domain.IssueOpen},
		Comments: []ports.TrackerCommentObservation{
			{ID: "bot-1", Author: "ci-bot[bot]", Body: "please rerun the migration", IsBot: true},
		},
		Changed: ports.TrackerChanged{Comments: true},
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("first ApplyTrackerFacts: %v", err)
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("second ApplyTrackerFacts: %v", err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("repeat observation must dedup; got %d nudges: %v", len(msg.msgs), msg.msgs)
	}

	// A genuinely new bot comment still fires.
	o.Comments = append(o.Comments, ports.TrackerCommentObservation{ID: "bot-2", Author: "ci-bot[bot]", Body: "now check the seed", IsBot: true})
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("third ApplyTrackerFacts: %v", err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("new bot comment id should re-fire, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

func TestApplyTrackerFacts_BotCommentWithEmptyIDIsIgnored(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	// Bot comment lacks an ID — without one we cannot dedup, and the
	// zero-value signature collides with m.react.seen's empty default and
	// would silently suppress every future nudge for this issue. The
	// reducer must skip it entirely.
	o := ports.TrackerObservation{
		Fetched: true,
		Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: domain.IssueOpen},
		Comments: []ports.TrackerCommentObservation{
			{ID: "", Author: "ci-bot[bot]", Body: "no id, must be skipped", IsBot: true},
		},
		Changed: ports.TrackerChanged{Comments: true},
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("ApplyTrackerFacts: %v", err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("bot comment with empty ID must not nudge, got %v", msg.msgs)
	}
	// A subsequent, properly-formed bot comment must still nudge — the
	// earlier empty-ID entry must not have polluted the dedup signature.
	o.Comments = []ports.TrackerCommentObservation{
		{ID: "bot-1", Author: "ci-bot[bot]", Body: "now with an id", IsBot: true},
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("second ApplyTrackerFacts: %v", err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("follow-up bot comment with real ID should nudge, got %d: %v", len(msg.msgs), msg.msgs)
	}
}

func TestApplyTrackerFacts_NotFetchedIsNoop(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	before := st.sessions["mer-1"]
	if err := m.ApplyTrackerFacts(ctx, "mer-1", ports.TrackerObservation{Fetched: false}); err != nil {
		t.Fatalf("ApplyTrackerFacts: %v", err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("not-fetched observation must not mutate state")
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("not-fetched observation must not nudge")
	}
}

func TestApplyTrackerFacts_TerminatedSessionDoesNotRefireOrNudge(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited}}
	o := ports.TrackerObservation{
		Fetched: true,
		Issue:   ports.TrackerIssueObservation{URL: "https://github.com/o/r/issues/1", State: domain.IssueOpen},
		Comments: []ports.TrackerCommentObservation{
			{ID: "bot-1", Body: "x", IsBot: true},
		},
		Changed: ports.TrackerChanged{Comments: true},
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatalf("ApplyTrackerFacts: %v", err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("terminated session must not receive nudges, got %v", msg.msgs)
	}
}

func TestPRObservation_RetriesAfterMessengerFailure(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	msg.err = errors.New("temporary send failure")
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err == nil {
		t.Fatal("want send error")
	}
	msg.err = nil
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want retry to send once, got %v", msg.msgs)
	}
}

func TestActivity_FirstSignalStampsReceipt(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()}}
	// A same-state repeat (idle on an idle-seeded row) must still write: the
	// receipt itself is the durable fact that clears no_signal.
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.FirstSignalAt.IsZero() {
		t.Fatalf("first signal not stamped: %+v", got)
	}
	stamped := got.FirstSignalAt
	// Later signals must not move the receipt.
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: time.Now().Add(time.Minute)}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; !got.FirstSignalAt.Equal(stamped) {
		t.Fatalf("first signal moved: %v -> %v", stamped, got.FirstSignalAt)
	}
}

func TestActivity_SameStateRepeatAfterReceiptIsNoOp(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.FirstSignalAt = time.Now()
	st.sessions["mer-1"] = rec
	before := st.sessions["mer-1"]
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.sessions["mer-1"], before) {
		t.Fatalf("same-state repeat after receipt must not rewrite: %+v", st.sessions["mer-1"])
	}
}

func TestActivity_SameStatePersistsNewAgentSessionID(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.FirstSignalAt = time.Now()
	st.sessions["mer-1"] = rec
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, AgentSessionID: "cline-task-123",
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Metadata.AgentSessionID; got != "cline-task-123" {
		t.Fatalf("AgentSessionID = %q, want cline-task-123", got)
	}
}

func TestActivity_MissingAgentSessionIDDoesNotEraseExistingID(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Metadata.AgentSessionID = "existing-task"
	st.sessions["mer-1"] = rec
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Metadata.AgentSessionID; got != "existing-task" {
		t.Fatalf("AgentSessionID = %q, want existing-task", got)
	}
}

func TestMarkSpawnedClearsFirstSignalAndLeavesResumeIdentityUnverified(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.FirstSignalAt = time.Now().Add(-time.Hour)
	rec.Metadata.RuntimeLaunchID = "launch-old"
	rec.Metadata.AgentSessionID = "native-1"
	rec.Metadata.AgentSessionIDLaunchID = "launch-old"
	st.sessions["mer-1"] = rec
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{RuntimeLaunchID: "launch-new"}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if !got.FirstSignalAt.IsZero() {
		t.Fatalf("spawn/restore must clear the receipt, got %+v", got)
	}
	if got.Metadata.AgentSessionID != "native-1" || got.Metadata.AgentSessionIDLaunchID != "launch-old" {
		t.Fatalf("spawn/restore must retain the resume hint without re-proving it, got %+v", got.Metadata)
	}
	if got.Metadata.AgentSessionIDLaunchID == got.Metadata.RuntimeLaunchID {
		t.Fatalf("new launch unexpectedly inherited native identity proof: %+v", got.Metadata)
	}
}

type fakeNotificationSink struct {
	intents     []ports.NotificationIntent
	resolutions []ports.NotificationResolution
	err         error
}

func (f *fakeNotificationSink) Notify(_ context.Context, intent ports.NotificationIntent) error {
	f.intents = append(f.intents, intent)
	return f.err
}

func (f *fakeNotificationSink) Resolve(_ context.Context, res ports.NotificationResolution) error {
	f.resolutions = append(f.resolutions, res)
	return f.err
}

func TestActivity_WaitingInputTransitionEmitsNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	now := time.Date(2026, 6, 11, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", DisplayName: "checkout-flow", Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now.Add(-time.Minute)}, FirstSignalAt: now.Add(-time.Minute)}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput}); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 1 {
		t.Fatalf("intents = %d, want 1", len(sink.intents))
	}
	intent := sink.intents[0]
	if intent.Type != domain.NotificationNeedsInput || intent.SessionID != "mer-1" || intent.ProjectID != "mer" || intent.SessionDisplayName != "checkout-flow" {
		t.Fatalf("intent = %+v", intent)
	}
}

// The user answering the agent is what resolves a needs-input notification —
// there is no manual acknowledgement anywhere in the flow.
func TestActivity_LeavingNeedsInputResolvesNotification(t *testing.T) {
	for _, tt := range []struct {
		name string
		next domain.ActivityState
	}{
		{name: "answered", next: domain.ActivityActive},
		{name: "went idle", next: domain.ActivityIdle},
		{name: "agent exited", next: domain.ActivityExited},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			sink := &fakeNotificationSink{}
			m := New(st, nil, WithNotificationSink(sink))
			now := time.Date(2026, 6, 11, 10, 0, 0, 0, time.UTC)
			m.clock = func() time.Time { return now }
			st.sessions["mer-1"] = domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer",
				Activity:      domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Minute)},
				FirstSignalAt: now.Add(-time.Minute),
			}

			if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: tt.next}); err != nil {
				t.Fatal(err)
			}
			if len(sink.resolutions) != 1 {
				t.Fatalf("resolutions = %+v, want 1", sink.resolutions)
			}
			got := sink.resolutions[0]
			if got.Type != domain.NotificationNeedsInput || got.SessionID != "mer-1" || !got.ResolvedAt.Equal(now) {
				t.Fatalf("resolution = %+v", got)
			}
		})
	}
}

// An in-family escalation is still the same pause: nothing was answered, so
// there is nothing to resolve.
func TestActivity_WaitingInputToBlockedDoesNotResolve(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	now := time.Now()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer",
		Activity:      domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now},
		FirstSignalAt: now,
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityBlocked}); err != nil {
		t.Fatal(err)
	}
	if len(sink.resolutions) != 0 {
		t.Fatalf("resolutions = %+v, want none", sink.resolutions)
	}
}

// Terminating a paused session also clears its ping and its replies: nobody is
// waiting on the user, or to read the session, any more.
func TestMarkTerminated_ResolvesNeedsInputNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	now := time.Now()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer",
		Activity: domain.Activity{State: domain.ActivityBlocked, LastActivityAt: now},
	}

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(sink.resolutions) != 2 || sink.resolutions[0].Type != domain.NotificationNeedsInput ||
		sink.resolutions[1].Type != domain.NotificationTurnFinished || sink.resolutions[1].SessionID != "mer-1" {
		t.Fatalf("resolutions = %+v", sink.resolutions)
	}
}

func TestOverlappingChatRequestsOnlyRepeatForAnOwningBot(t *testing.T) {
	for _, owner := range []string{"", "bot"} {
		st := newFakeStore()
		sink := &fakeNotificationSink{}
		m := New(st, nil, WithNotificationSink(sink))
		st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", OwnerID: owner, Mode: domain.SessionModeChat,
			Metadata: domain.SessionMetadata{ControllerGeneration: "gen"}, Activity: domain.Activity{State: domain.ActivityActive}}
		for _, event := range []string{"chat.approval.requested", "chat.input.requested"} {
			if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput, Event: event, ControllerGeneration: "gen", ChatRequestID: event + "-id"}); err != nil {
				t.Fatal(err)
			}
		}
		if len(sink.intents) == 0 || sink.intents[0].BotOnly || sink.intents[0].ChatRequestID != "chat.approval.requested-id" {
			t.Fatalf("first request: %+v", sink.intents)
		}
		if owner == "" {
			if len(sink.intents) != 1 {
				t.Fatalf("unowned session: %+v", sink.intents)
			}
		} else if len(sink.intents) != 2 || !sink.intents[1].BotOnly || sink.intents[1].ChatRequestID != "chat.input.requested-id" {
			t.Fatalf("second request: %+v", sink.intents)
		}
	}
}

func TestActivity_WaitingInputSameStateDoesNotEmitNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	now := time.Now()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now}, FirstSignalAt: now}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput}); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("same-state waiting_input emitted %+v", sink.intents)
	}
}

func TestActivity_BlockedTransitionEmitsNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	now := time.Date(2026, 7, 2, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", DisplayName: "checkout-flow", Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now.Add(-time.Minute)}, FirstSignalAt: now.Add(-time.Minute)}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityBlocked}); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 1 {
		t.Fatalf("intents = %d, want 1 (blocked is a needs-input entry)", len(sink.intents))
	}
	if sink.intents[0].Type != domain.NotificationNeedsInput {
		t.Fatalf("intent type = %q, want needs_input", sink.intents[0].Type)
	}
}

func TestActivity_WaitingInputToBlockedDoesNotReNotify(t *testing.T) {
	// waiting_input -> blocked is an in-family escalation: the user was already
	// pinged once for this pause, so no second notification and no telemetry
	// entry/exit pair.
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	tele := &telemetrySink{}
	m := New(st, nil, WithNotificationSink(sink), WithTelemetry(tele))
	now := time.Date(2026, 7, 2, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now.Add(-time.Minute)}, FirstSignalAt: now.Add(-time.Minute)}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityBlocked}); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("in-family escalation emitted notification: %+v", sink.intents)
	}
	if len(tele.events) != 0 {
		t.Fatalf("in-family escalation emitted telemetry: %+v", tele.events)
	}
}

func TestActivity_BlockedEntryAndExitEmitTelemetry(t *testing.T) {
	st := newFakeStore()
	sink := &telemetrySink{}
	m := New(st, nil, WithTelemetry(sink))
	now := time.Unix(100, 0).UTC()
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: "mer",
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)},
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityBlocked, Timestamp: now}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Second)
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: now}); err != nil {
		t.Fatal(err)
	}

	if len(sink.events) != 2 {
		t.Fatalf("events = %#v, want entered/exited", sink.events)
	}
	if sink.events[0].Name != "ao.sessions.input_wait_started" || sink.events[1].Name != "ao.sessions.input_wait_ended" {
		t.Fatalf("event names = %#v (family events keep the waiting_input_* names)", []string{sink.events[0].Name, sink.events[1].Name})
	}
	if got := sink.events[0].Payload["state"]; got != "blocked" {
		t.Fatalf("entered payload state = %#v, want blocked", got)
	}
}

func TestSCMObservation_ReadyToMergeSuppressedWhileBlocked(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityBlocked
	st.sessions["mer-1"] = rec
	obs := ports.SCMObservation{
		Fetched:      true,
		PR:           ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("blocked session emitted ready notification: %+v", sink.intents)
	}
}

// blockOnNthGetStore wraps fakeStore and flips a session to ActivityBlocked on
// the Nth GetSession call, reproducing the reactions TOCTOU: the handler's
// entry guard (1st read) sees the session working, but a permission hook stores
// blocked before sendOnce's just-in-time re-read (2nd read).
type blockOnNthGetStore struct {
	*fakeStore
	id     domain.SessionID
	reads  int
	flipAt int
}

func (s *blockOnNthGetStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	s.reads++
	if s.reads == s.flipAt {
		if rec, ok := s.sessions[s.id]; ok {
			rec.Activity.State = domain.ActivityBlocked
			s.sessions[s.id] = rec
		}
	}
	return s.fakeStore.GetSession(ctx, id)
}

func TestSendOnce_NoNudgeWhenBlockedAppearsBeforeSend(t *testing.T) {
	// The entry guard in ApplyPRObservation reads the session working (read #1);
	// a permission dialog then stores blocked before sendOnce's just-in-time
	// re-read (read #2), which must suppress the paste+Enter into the dialog.
	st := newFakeStore()
	st.sessions["mer-1"] = working("mer-1")
	bst := &blockOnNthGetStore{fakeStore: st, id: "mer-1", flipAt: 2}
	msg := &fakeMessenger{}
	m := New(bst, msg)
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("nudge sent into a session that went blocked before send: %v", msg.msgs)
	}
}

// wedgedMessenger hangs every send to its wedged session until that send's
// context ends, like a pane write stuck on a hung agent, and reports every
// other delivery on sent.
type wedgedMessenger struct {
	wedged  domain.SessionID
	entered chan struct{}
	sent    chan domain.SessionID
}

func (w *wedgedMessenger) Send(ctx context.Context, id domain.SessionID, _ string) error {
	if id == w.wedged {
		close(w.entered)
		<-ctx.Done()
		return ctx.Err()
	}
	w.sent <- id
	return nil
}

// The SCM observer runs different sessions' reactions side by side, so one
// session's wedged nudge must not hold up another session's.
func TestSendOnce_WedgedSendDoesNotDelayAnotherSessionsNudge(t *testing.T) {
	st := newFakeStore()
	st.sessions["mer-1"] = working("mer-1")
	st.sessions["mer-2"] = working("mer-2")
	messenger := &wedgedMessenger{wedged: "mer-1", entered: make(chan struct{}), sent: make(chan domain.SessionID, 1)}
	m := New(st, messenger)
	conflicting := func(url string) ports.PRObservation {
		return ports.PRObservation{Fetched: true, URL: url, Mergeability: domain.MergeConflicting}
	}

	wedgedCtx, release := context.WithCancel(ctx)
	defer release()
	wedged := make(chan error, 1)
	go func() { wedged <- m.ApplyPRObservation(wedgedCtx, "mer-1", conflicting("pr1")) }()
	<-messenger.entered

	healthy := make(chan error, 1)
	go func() { healthy <- m.ApplyPRObservation(ctx, "mer-2", conflicting("pr2")) }()
	select {
	case err := <-healthy:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		release()
		t.Fatal("a wedged session's nudge held up another session's")
	}
	if got := <-messenger.sent; got != "mer-2" {
		t.Fatalf("delivered to %s, want mer-2", got)
	}
	release()
	if err := <-wedged; !errors.Is(err, context.Canceled) {
		t.Fatalf("wedged nudge err = %v, want context.Canceled", err)
	}
}

func TestPRObservation_NudgesSuppressedWhileBlocked(t *testing.T) {
	// A blocked session must not receive automated CI/review nudges: injected
	// text could interact with the pending permission dialog.
	m, st, msg := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityBlocked
	st.sessions["mer-1"] = rec
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("blocked session got nudged: %v", msg.msgs)
	}
}

func TestActivity_TerminatedSessionDoesNotEmitNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited}}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput}); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("terminated session emitted %+v", sink.intents)
	}
}

func TestSCMObservation_Notifications(t *testing.T) {
	for _, tc := range []struct {
		name string
		obs  ports.SCMObservation
		want domain.NotificationType
	}{
		{
			name: "ready",
			obs:  ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1, Title: "checkout"}, CI: ports.SCMCIObservation{Summary: string(domain.CIPassing)}, Review: ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)}, Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)}},
			want: domain.NotificationReadyToMerge,
		},
		{
			name: "merged",
			obs:  ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/2", Number: 2, Merged: true}},
			want: domain.NotificationPRMerged,
		},
		{
			name: "closed",
			obs:  ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/3", Number: 3, Closed: true}},
			want: domain.NotificationPRClosedUnmerged,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			sink := &fakeNotificationSink{}
			m := New(st, nil, WithNotificationSink(sink))
			st.sessions["mer-1"] = working("mer-1")
			if err := m.ApplySCMObservation(ctx, "mer-1", tc.obs); err != nil {
				t.Fatal(err)
			}
			if len(sink.intents) != 1 {
				t.Fatalf("intents = %d, want 1", len(sink.intents))
			}
			if got := sink.intents[0]; got.Type != tc.want || got.PRURL != tc.obs.PR.URL || got.PRNumber != tc.obs.PR.Number {
				t.Fatalf("intent = %+v, want type %s", got, tc.want)
			}
		})
	}
}

func TestSCMObservation_AnchoredBotReviewSuppressesReadyNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	st.sessions["mer-1"] = working("mer-1")
	obs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing)},
		Review: ports.SCMReviewObservation{
			Decision: string(domain.ReviewNone),
			Threads: []ports.SCMReviewThreadObservation{{
				ID: "thread-1", Path: "src/App.tsx", Line: 42, IsBot: true,
				Comments: []ports.SCMReviewCommentObservation{{ID: "bot-1", Author: "react-doctor[bot]", IsBot: true, Body: "avoid this pattern"}},
			}},
		},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)},
	}

	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("ready notification raced actionable bot feedback: %+v", sink.intents)
	}
}

func TestSCMObservation_PersistedAnchoredBotReviewSuppressesReadyNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	st.sessions["mer-1"] = working("mer-1")
	prURL := "https://github.com/o/r/pull/1"
	st.comments[prURL] = []domain.PullRequestComment{{
		ID: "bot-1", ThreadID: "thread-1", Author: "react-doctor[bot]", IsBot: true,
		File: "src/App.tsx", Line: 42, Body: "avoid this pattern", AutoInjectReview: true,
	}}
	obs := ports.SCMObservation{
		Fetched:      true,
		PR:           ports.SCMPRObservation{URL: prURL, Number: 1},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing)},
		Review:       ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)},
	}

	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("ready notification ignored persisted actionable bot feedback: %+v", sink.intents)
	}
	if len(sink.resolutions) != 1 || sink.resolutions[0].Type != domain.NotificationReadyToMerge {
		t.Fatalf("ready notification was not resolved from persisted actionable bot feedback: %+v", sink.resolutions)
	}
}

func TestSCMObservation_AnchoredBotReviewResolvesExistingReadyNotification(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	st.sessions["mer-1"] = working("mer-1")
	prURL := "https://github.com/o/r/pull/1"
	ready := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: prURL, Number: 1},
		CI:      ports.SCMCIObservation{Summary: string(domain.CIPassing)},
		Review:  ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)},
		Mergeability: ports.SCMMergeabilityObservation{
			State: string(domain.MergeMergeable),
		},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", ready); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 1 || sink.intents[0].Type != domain.NotificationReadyToMerge {
		t.Fatalf("initial intents = %+v, want one ready-to-merge notification", sink.intents)
	}

	st.comments[prURL] = []domain.PullRequestComment{{
		ID: "bot-1", ThreadID: "thread-1", Author: "react-doctor[bot]", IsBot: true,
		File: "src/App.tsx", Line: 42, Body: "avoid this pattern", AutoInjectReview: true,
	}}
	blocked := ready
	blocked.Review = ports.SCMReviewObservation{
		Decision: string(domain.ReviewApproved),
		Threads: []ports.SCMReviewThreadObservation{{
			ID: "thread-1", Path: "src/App.tsx", Line: 42, IsBot: true,
			Comments: []ports.SCMReviewCommentObservation{{ID: "bot-1", Author: "react-doctor[bot]", IsBot: true, Body: "avoid this pattern"}},
		}},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", blocked); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 1 {
		t.Fatalf("bot feedback emitted a competing intent: %+v", sink.intents)
	}
	if len(sink.resolutions) != 1 {
		t.Fatalf("resolutions = %+v, want existing ready notification resolved", sink.resolutions)
	}
	got := sink.resolutions[0]
	if got.Type != domain.NotificationReadyToMerge || got.SessionID != "mer-1" || got.PRURL != prURL {
		t.Fatalf("resolution = %+v", got)
	}
}

func TestSCMObservation_AnchoredBotReviewNudgesAgent(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{
		ID: "bot-1", ThreadID: "thread-1", Author: "react-doctor[bot]", IsBot: true,
		File: "src/App.tsx", Line: 42, Body: "avoid this pattern", AutoInjectReview: true,
	}}
	obs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "pr1"},
		Review: ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{{
			ID: "thread-1", Path: "src/App.tsx", Line: 42, IsBot: true,
			Comments: []ports.SCMReviewCommentObservation{{ID: "bot-1", Author: "react-doctor[bot]", IsBot: true, Body: "avoid this pattern"}},
		}}},
	}

	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "src/App.tsx:42") || !strings.Contains(msg.msgs[0], "avoid this pattern") {
		t.Fatalf("anchored bot feedback was not delivered through scm lifecycle: %v", msg.msgs)
	}
}

// fakeReviewThreads answers the send-time review re-read with fixed threads.
type fakeReviewThreads struct {
	review ports.SCMReviewObservation
	err    error
	calls  int
}

func (f *fakeReviewThreads) ReviewThreads(context.Context, ports.SCMObservation) (ports.SCMReviewObservation, error) {
	f.calls++
	return f.review, f.err
}

// The poll stored both threads unresolved. By send time the provider reports
// T1 resolved and leaves T2 out of its partial window: only T1 is dropped.
func TestSCMObservation_ReviewFeedbackSkipsThreadsResolvedSinceThePoll(t *testing.T) {
	m, st, msg := newManager()
	m.SetReviewThreadReader(&fakeReviewThreads{review: ports.SCMReviewObservation{Partial: true, Threads: []ports.SCMReviewThreadObservation{{ID: "T1", Resolved: true}}}})
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "1", ThreadID: "T1", Author: "alice", File: "a.go", Line: 1, Body: "resolved since", AutoInjectReview: true},
		{ID: "2", ThreadID: "T2", Author: "alice", File: "b.go", Line: 2, Body: "still open", AutoInjectReview: true},
	}
	obs := ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "pr1"}}

	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "still open") {
		t.Fatalf("relayed %v, want only the thread still open at the provider", msg.msgs)
	}
}

// One re-read reports T1 resolved; the next partial window leaves T1 out while
// the stored row still says unresolved. The stale comment stays unrelayed.
func TestSCMObservation_ReviewFeedbackKeepsResolutionAcrossPartialRereads(t *testing.T) {
	m, st, msg := newManager()
	threads := &fakeReviewThreads{review: ports.SCMReviewObservation{Partial: true, Threads: []ports.SCMReviewThreadObservation{{ID: "T1", Resolved: true}}}}
	m.SetReviewThreadReader(threads)
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", ThreadID: "T1", Author: "alice", File: "a.go", Line: 1, Body: "resolved since", AutoInjectReview: true}}
	obs := ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "pr1"}}

	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	threads.review = ports.SCMReviewObservation{Partial: true}
	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("relayed %v, want the thread seen resolved to stay dropped", msg.msgs)
	}
	if threads.calls != 2 {
		t.Fatalf("re-read threads %d times, want twice", threads.calls)
	}
}

// blockingReviewThreads stalls the re-read until its context ends.
type blockingReviewThreads struct{}

func (blockingReviewThreads) ReviewThreads(ctx context.Context, _ ports.SCMObservation) (ports.SCMReviewObservation, error) {
	<-ctx.Done()
	return ports.SCMReviewObservation{}, ctx.Err()
}

// A stalled re-read gives up on its own timeout, leaving the poll's context
// live for the sends, which fall back to the stored threads.
func TestSCMObservation_ReviewFeedbackRereadHasItsOwnTimeout(t *testing.T) {
	prev := reviewThreadRereadTimeout
	reviewThreadRereadTimeout = 50 * time.Millisecond
	t.Cleanup(func() { reviewThreadRereadTimeout = prev })
	m, st, msg := newManager()
	m.SetReviewThreadReader(blockingReviewThreads{})
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", ThreadID: "T1", Author: "alice", File: "a.go", Line: 1, Body: "fix this", AutoInjectReview: true}}
	obs := ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "pr1"}}

	pollCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	started := time.Now()
	if err := m.ApplySCMObservation(pollCtx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed >= time.Second {
		t.Fatalf("re-read held the poll for %v, want about %v", elapsed, reviewThreadRereadTimeout)
	}
	if pollCtx.Err() != nil {
		t.Fatalf("re-read spent the poll budget: %v", pollCtx.Err())
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "fix this") {
		t.Fatalf("relayed %v, want the stored feedback after the re-read timed out", msg.msgs)
	}
}

// Delivered feedback is not re-read on later polls, and a failed re-read
// relays the stored threads as before.
func TestSCMObservation_ReviewFeedbackRereadOnlyWhileDue(t *testing.T) {
	m, st, msg := newManager()
	threads := &fakeReviewThreads{err: errors.New("github unavailable")}
	m.SetReviewThreadReader(threads)
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{{ID: "1", ThreadID: "T1", Author: "alice", File: "a.go", Line: 1, Body: "fix this", AutoInjectReview: true}}
	obs := ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: "pr1"}}

	for range 2 {
		if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
			t.Fatal(err)
		}
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "fix this") {
		t.Fatalf("relayed %v, want the stored feedback once", msg.msgs)
	}
	if threads.calls != 1 {
		t.Fatalf("re-read threads %d times, want once", threads.calls)
	}
}

// Merging the PR is what resolves a ready-to-merge ping. So is the PR ceasing
// to be mergeable — either way there is nothing left for the user to merge.
func TestSCMObservation_ResolvesReadyToMergeWhenNoLongerReady(t *testing.T) {
	ready := ports.SCMObservation{
		Fetched:      true,
		PR:           ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing)},
		Review:       ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)},
	}
	merged := ready
	merged.PR.Merged = true
	ciBroke := ready
	ciBroke.CI.Summary = string(domain.CIFailing)

	for _, tt := range []struct {
		name string
		obs  ports.SCMObservation
		want int
	}{
		{name: "still ready", obs: ready, want: 0},
		{name: "merged", obs: merged, want: 1},
		{name: "ci went red", obs: ciBroke, want: 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			sink := &fakeNotificationSink{}
			m := New(st, nil, WithNotificationSink(sink))
			st.sessions["mer-1"] = working("mer-1")

			if err := m.ApplySCMObservation(ctx, "mer-1", tt.obs); err != nil {
				t.Fatal(err)
			}
			if len(sink.resolutions) != tt.want {
				t.Fatalf("resolutions = %+v, want %d", sink.resolutions, tt.want)
			}
			if tt.want == 0 {
				return
			}
			got := sink.resolutions[0]
			if got.Type != domain.NotificationReadyToMerge || got.PRURL != tt.obs.PR.URL {
				t.Fatalf("resolution = %+v", got)
			}
		})
	}
}

func TestSCMObservation_NotReadyWhenCIOrReviewBlocks(t *testing.T) {
	for _, obs := range []ports.SCMObservation{
		{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1}, CI: ports.SCMCIObservation{Summary: string(domain.CIFailing)}, Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)}},
		{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1}, CI: ports.SCMCIObservation{Summary: string(domain.CIPending)}, Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)}},
		{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1}, CI: ports.SCMCIObservation{Summary: string(domain.CIUnknown)}, Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)}},
		{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1}, Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)}},
		{Fetched: true, PR: ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1}, CI: ports.SCMCIObservation{Summary: string(domain.CIPassing)}, Review: ports.SCMReviewObservation{Decision: string(domain.ReviewChangesRequest)}, Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)}},
	} {
		st := newFakeStore()
		sink := &fakeNotificationSink{}
		m := New(st, nil, WithNotificationSink(sink))
		st.sessions["mer-1"] = working("mer-1")
		if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
			t.Fatal(err)
		}
		if len(sink.intents) != 0 {
			t.Fatalf("blocked PR emitted %+v", sink.intents)
		}
	}
}

func TestSCMObservation_ReadyToMergeSuppressedWhileWaitingInput(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	obs := ports.SCMObservation{
		Fetched:      true,
		PR:           ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable)},
	}
	if err := m.ApplySCMObservation(ctx, "mer-1", obs); err != nil {
		t.Fatal(err)
	}
	if len(sink.intents) != 0 {
		t.Fatalf("waiting-input session emitted ready notification: %+v", sink.intents)
	}
}

func TestActivity_WorkerIdleDoesNotNudgeOrchestrator(t *testing.T) {
	m, st, msg := newManager()
	now := time.Now()
	st.sessions["mer-orch"] = domain.SessionRecord{ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, FirstSignalAt: now}
	st.sessions["mer-8"] = domain.SessionRecord{ID: "mer-8", ProjectID: "mer", Kind: domain.KindWorker, DisplayName: "husky-setup", Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}, FirstSignalAt: now}

	if err := m.ApplyActivitySignal(ctx, "mer-8", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-8"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("worker activity = %q, want idle", got)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("orchestrator nudges = %d, want 0", len(msg.msgs))
	}
}

func TestActivity_OrchestratorIdleDoesNotNudge(t *testing.T) {
	m, st, msg := newManager()
	now := time.Now()
	st.sessions["mer-orch"] = domain.SessionRecord{ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}, FirstSignalAt: now}

	if err := m.ApplyActivitySignal(ctx, "mer-orch", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-orch"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("orchestrator activity = %q, want idle", got)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("orchestrator idle self-nudged: %d, want 0", len(msg.msgs))
	}
}

func TestActivity_WorkerWaitingToIdleDoesNotNudge(t *testing.T) {
	m, st, msg := newManager()
	now := time.Now()
	st.sessions["mer-orch"] = domain.SessionRecord{ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, FirstSignalAt: now}
	st.sessions["mer-8"] = domain.SessionRecord{ID: "mer-8", ProjectID: "mer", Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: now}, FirstSignalAt: now}

	if err := m.ApplyActivitySignal(ctx, "mer-8", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("waiting_input->idle nudged: %d, want 0", len(msg.msgs))
	}
}

func TestActivity_WorkerIdleOrchestratorBlockedSuppressed(t *testing.T) {
	m, st, msg := newManager()
	now := time.Now()
	st.sessions["mer-orch"] = domain.SessionRecord{ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityBlocked, LastActivityAt: now}, FirstSignalAt: now}
	st.sessions["mer-8"] = domain.SessionRecord{ID: "mer-8", ProjectID: "mer", Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}, FirstSignalAt: now}

	if err := m.ApplyActivitySignal(ctx, "mer-8", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("nudged a blocked orchestrator: %d, want 0", len(msg.msgs))
	}
}

func TestActivity_WorkerIdleOrchestratorActiveDefersNoNudge(t *testing.T) {
	m, st, msg := newManager()
	now := time.Now()
	st.sessions["mer-orch"] = domain.SessionRecord{ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}, FirstSignalAt: now}
	st.sessions["mer-8"] = domain.SessionRecord{ID: "mer-8", ProjectID: "mer", Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}, FirstSignalAt: now}

	if err := m.ApplyActivitySignal(ctx, "mer-8", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("nudged a busy orchestrator: %d, want 0", len(msg.msgs))
	}
}

// fakeLifecycleContainerReaper is a minimal ports.ContainerReaper test double.
type fakeLifecycleContainerReaper struct {
	sessions []domain.SessionID
	removed  int
	err      error
}

func (f *fakeLifecycleContainerReaper) ReapSessionContainers(_ context.Context, id domain.SessionID) (int, error) {
	f.sessions = append(f.sessions, id)
	return f.removed, f.err
}

// fakeProjectConfigLoader is a minimal projectConfigLoader test double.
type fakeProjectConfigLoader struct {
	projects map[string]domain.ProjectRecord
	err      error
}

func (f *fakeProjectConfigLoader) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	if f.err != nil {
		return domain.ProjectRecord{}, false, f.err
	}
	rec, ok := f.projects[id]
	return rec, ok, nil
}

func newManagerWithContainerReaper(cr ports.ContainerReaper, pl projectConfigLoader) (*Manager, *fakeStore, *fakeMessenger) {
	st := newFakeStore()
	msg := &fakeMessenger{}
	m := New(st, msg, WithContainerReaper(cr, pl))
	return m, st, msg
}

// TestMarkTerminated_ReapsContainers is the #2652 regression for hooking the
// shared teardown path: MarkTerminated must reap the terminated session's
// containers, covering every terminal-state path (Kill, daemon shutdown,
// Cleanup, RetireForReplacement, tracker-driven termination) through this one
// choke point rather than only explicit ao session kill.
func TestMarkTerminated_ReapsContainers(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{removed: 2}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{
		"mer": {ID: "mer", Config: domain.ProjectConfig{}},
	}}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(cr.sessions) != 1 || cr.sessions[0] != "mer-1" {
		t.Fatalf("expected container reap for mer-1, got %v", cr.sessions)
	}
}

func TestMarkTerminated_ReapsStandaloneSessionContainers(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{}
	// A standalone session has no project config to load. Make any accidental
	// lookup fail so the test proves the default reap-enabled policy bypasses it.
	pl := &fakeProjectConfigLoader{err: errors.New("standalone has no project")}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	rec := working("standalone-1")
	rec.ProjectID = ""
	st.sessions[rec.ID] = rec

	if err := m.MarkTerminated(ctx, rec.ID); err != nil {
		t.Fatal(err)
	}
	if len(cr.sessions) != 1 || cr.sessions[0] != rec.ID {
		t.Fatalf("expected container reap for standalone session %q, got %v", rec.ID, cr.sessions)
	}
}

func TestMarkTerminated_ReapsContainersAgainWhenAlreadyTerminated(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{
		"mer": {ID: "mer", Config: domain.ProjectConfig{}},
	}}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(cr.sessions) != 2 {
		t.Fatalf("container reap calls = %v, want retry on repeated termination", cr.sessions)
	}
}

// TestMarkTerminated_ContainerReapFailureDoesNotFailTermination asserts the
// best-effort contract: a container reaper error must never fail
// MarkTerminated, matching every other best-effort teardown step in AO.
func TestMarkTerminated_ContainerReapFailureDoesNotFailTermination(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{err: errors.New("docker rm: permission denied")}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{
		"mer": {ID: "mer", Config: domain.ProjectConfig{}},
	}}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatalf("a container reap failure must not fail MarkTerminated: %v", err)
	}
	got := st.sessions["mer-1"]
	if !got.IsTerminated {
		t.Fatal("session must still be marked terminated despite the reap failure")
	}
	if len(cr.sessions) != 1 {
		t.Fatalf("expected container reap to still be attempted, got %v", cr.sessions)
	}
}

// TestMarkTerminated_SkipsReapWhenProjectDisables covers the project-level
// opt-out: ContainerReap.Disabled must suppress the reap without affecting
// termination.
func TestMarkTerminated_SkipsReapWhenProjectDisables(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{
		"mer": {ID: "mer", Config: domain.ProjectConfig{ContainerReap: domain.ContainerReapConfig{Disabled: true}}},
	}}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(cr.sessions) != 0 {
		t.Fatalf("expected no reap call when project disables container reap, got %v", cr.sessions)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("session must still be marked terminated when reap is disabled")
	}
}

// TestMarkTerminated_ProjectLoadErrorSkipsRatherThanReaps is the regression
// for failing open: a project-config load error must skip reaping rather than
// guess and reap anyway. This package's stated bias throughout is to spare on
// ambiguity, never to reap on it.
func TestMarkTerminated_ProjectLoadErrorSkipsRatherThanReaps(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{}
	pl := &fakeProjectConfigLoader{err: errors.New("db unavailable")}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(cr.sessions) != 0 {
		t.Fatalf("a project-load error must skip reaping (spare on ambiguity), got calls: %v", cr.sessions)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("session must still be marked terminated when the project lookup fails")
	}
}

// TestMarkTerminated_NilReaperSkipsWithoutProjectLookup confirms nil wiring
// (the common case — most AO installs run without Docker) skips reaping
// cleanly without even attempting a project lookup.
func TestMarkTerminated_NilReaperSkipsWithoutProjectLookup(t *testing.T) {
	m, st, _ := newManager() // newManager wires no container reaper at all
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("session must still be marked terminated with no reaper wired")
	}
}

// TestMarkTerminated_MissingProjectSkipsRatherThanReaps is the regression for
// failing open on a missing project record: GetProject returning ok=false,
// err=nil is ambiguity (AO cannot know whether ContainerReap.Disabled would
// have applied), not a green light to reap. Must be treated the same as the
// error path.
func TestMarkTerminated_MissingProjectSkipsRatherThanReaps(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{}} // no "mer" entry: ok=false, err=nil
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	st.sessions["mer-1"] = working("mer-1")

	if err := m.MarkTerminated(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(cr.sessions) != 0 {
		t.Fatalf("a missing project record must skip reaping (spare on ambiguity), got calls: %v", cr.sessions)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("session must still be marked terminated when the project record is missing")
	}
}

// TestRuntimeObservation_ConfirmedDeathReapsContainers is the regression for
// the review finding that ApplyRuntimeObservation's reaper-driven terminal
// transition (crash/SIGKILL detected by the runtime reaper) bypassed
// MarkTerminated entirely and left containers unreaped. This confirms the
// container leg of #2652 now fires on this path too, not just explicit kill.
func TestRuntimeObservation_ConfirmedDeathReapsContainers(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{removed: 1}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{
		"mer": {ID: "mer", Config: domain.ProjectConfig{}},
	}}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	rec := working("mer-1")
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	st.sessions["mer-1"] = rec

	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeFailed}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if !got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("want terminated/exited, got %+v", got)
	}
	if len(cr.sessions) != 1 || cr.sessions[0] != "mer-1" {
		t.Fatalf("expected container reap for mer-1 on reaper-observed death, got %v", cr.sessions)
	}
}

// TestRuntimeObservation_WorkloadDeathAloneDoesNotReap confirms the
// non-terminal workload-dead branch (runtime alive, workload dead) does NOT
// trigger a container reap — only a confirmed session termination should.
func TestRuntimeObservation_WorkloadDeathAloneDoesNotReap(t *testing.T) {
	cr := &fakeLifecycleContainerReaper{}
	pl := &fakeProjectConfigLoader{projects: map[string]domain.ProjectRecord{
		"mer": {ID: "mer", Config: domain.ProjectConfig{}},
	}}
	m, st, _ := newManagerWithContainerReaper(cr, pl)
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-1"
	st.sessions["mer-1"] = rec

	if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{LaunchID: "launch-1", Runtime: ports.ProbeAlive, Workload: ports.ProbeDead}); err != nil {
		t.Fatal(err)
	}
	got := st.sessions["mer-1"]
	if got.IsTerminated {
		t.Fatal("workload death alone must not terminate the session")
	}
	if len(cr.sessions) != 0 {
		t.Fatalf("expected no reap call for a non-terminal transition, got %v", cr.sessions)
	}
}

// mergeMetadata is an explicit allowlist, so a field added to SessionMetadata
// without a line here is silently dropped on every spawn and restore. That
// happened to the chat resume handle: the provider still held the conversation,
// but AO forgot its id, so no restart could ever resume it — and nothing failed
// loudly, the column was just empty.
func TestMarkSpawnedPersistsChatControllerFacts(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{
			RuntimeHandleID: "stale-tui-runtime",
			RuntimeLaunchID: "stale-tui-generation",
		},
	}
	m := New(st, nil)

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{
		WorkspacePath:            "/ws",
		ProviderConversationID:   "thread-abc",
		ControllerGeneration:     "gen-1",
		LatestAssistantUpdateAt:  time.Unix(100, 0),
		NativeIdentityObservedAt: time.Unix(101, 0),
	}); err != nil {
		t.Fatalf("MarkSpawned: %v", err)
	}

	got, _, err := st.GetSession(ctx, "mer-1")
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if got.Metadata.ProviderConversationID != "thread-abc" {
		t.Fatalf("provider conversation id = %q; without it a restart cannot resume",
			got.Metadata.ProviderConversationID)
	}
	if got.Metadata.ControllerGeneration != "gen-1" {
		t.Fatalf("controller generation = %q", got.Metadata.ControllerGeneration)
	}
	if !got.Metadata.LatestAssistantUpdateAt.Equal(time.Unix(100, 0)) || !got.Metadata.NativeIdentityObservedAt.Equal(time.Unix(101, 0)) {
		t.Fatalf("spawn dropped native history provenance: %+v", got.Metadata)
	}
	if got.Metadata.RuntimeHandleID != "" || got.Metadata.RuntimeLaunchID != "" {
		t.Fatalf("Chat spawn retained terminal ownership metadata: %+v", got.Metadata)
	}

	// A relaunch rotates the generation: the new value must replace the old, or
	// events from the superseded controller could not be told apart.
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{
		WorkspacePath:          "/ws",
		ProviderConversationID: "thread-abc",
		ControllerGeneration:   "gen-2",
	}); err != nil {
		t.Fatalf("second MarkSpawned: %v", err)
	}
	got, _, _ = st.GetSession(ctx, "mer-1")
	if got.Metadata.ControllerGeneration != "gen-2" {
		t.Fatalf("generation = %q after relaunch, want it rotated to gen-2", got.Metadata.ControllerGeneration)
	}
}

// Model is the same allowlist omission as the chat resume handle above, one
// field over: it is declared on SessionMetadata, has its own sessions.model
// column, and is read back by the API — but mergeMetadata never copied it, so
// every `ao spawn --model X` persisted an empty model and the session reported
// no model at all.
func TestMarkSpawnedPersistsResolvedModelAndEffort(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	m := New(st, nil)

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{
		WorkspacePath: "/ws",
		Model:         "sonnet",
		Effort:        "high",
	}); err != nil {
		t.Fatalf("MarkSpawned: %v", err)
	}

	got, _, err := st.GetSession(ctx, "mer-1")
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if got.Metadata.Model != "sonnet" {
		t.Fatalf("model = %q, want %q; a spawn's resolved model must survive the merge",
			got.Metadata.Model, "sonnet")
	}
	if got.Metadata.Effort != "high" {
		t.Fatalf("effort = %q, want %q; a spawn's resolved effort must survive the merge",
			got.Metadata.Effort, "high")
	}

	// Merged rather than assigned: a relaunch that resolves no explicit model
	// must leave the recorded one alone instead of blanking it.
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws"}); err != nil {
		t.Fatalf("second MarkSpawned: %v", err)
	}
	got, _, _ = st.GetSession(ctx, "mer-1")
	if got.Metadata.Model != "sonnet" {
		t.Fatalf("model = %q after a relaunch that resolved none, want it preserved", got.Metadata.Model)
	}
	if got.Metadata.Effort != "high" {
		t.Fatalf("effort = %q after a relaunch that resolved none, want it preserved", got.Metadata.Effort)
	}
}

func TestMarkChatSpawnedKeepsPreviousOwnerWhenAtomicBoundaryCommitFails(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	previous := domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{
			ProviderConversationID: "thread-source",
			ControllerGeneration:   "generation-source",
		},
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Unix(1, 0)},
	}
	st.sessions[previous.ID] = previous
	commitErr := errors.New("provider boundary transaction failed")
	st.chatSpawnErr = commitErr
	m := New(st, nil)
	boundary := domain.ConversationBranch{
		ID: "fresh-provider-boundary", ConversationID: "conversation-1", SessionID: previous.ID,
		ProviderConversationID: "thread-fresh", ParentBranchID: "source-provider-boundary",
		ProviderScopeID: "fresh-provider-boundary", CreatedAt: time.Unix(2, 0),
	}

	err := m.MarkChatSpawned(ctx, previous.ID, domain.SessionMetadata{
		ProviderConversationID: "thread-fresh",
		ControllerGeneration:   "generation-fresh",
	}, boundary)
	if !errors.Is(err, commitErr) {
		t.Fatalf("MarkChatSpawned error = %v, want atomic commit failure", err)
	}
	got := st.sessions[previous.ID]
	if got.Metadata.ProviderConversationID != previous.Metadata.ProviderConversationID ||
		got.Metadata.ControllerGeneration != previous.Metadata.ControllerGeneration {
		t.Fatalf("owner after failed boundary commit = handle %q generation %q, want %q/%q",
			got.Metadata.ProviderConversationID, got.Metadata.ControllerGeneration,
			previous.Metadata.ProviderConversationID, previous.Metadata.ControllerGeneration)
	}
	if len(st.chatSpawnCalls) != 0 {
		t.Fatalf("committed Chat boundaries after failure = %+v", st.chatSpawnCalls)
	}
}

func TestMarkChatSpawnedCommitsReservedBoundaryWithLifecycleOwner(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	source := domain.SessionImportSource{NativeID: "thread-fresh", ConfigDir: "/provider", Prepared: true}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat, IsTerminated: true,
		Metadata: domain.SessionMetadata{ImportSource: &source},
	}
	m := New(st, nil)
	boundary := domain.ConversationBranch{
		ID: "fresh-provider-boundary", ConversationID: "conversation-1", SessionID: "mer-1",
		ProviderConversationID: "thread-fresh", ParentBranchID: "source-provider-boundary",
		ProviderScopeID: "fresh-provider-boundary", CreatedAt: time.Unix(2, 0),
	}

	adopted := source
	adopted.Adopted = true
	if err := m.MarkChatSpawned(ctx, "mer-1", domain.SessionMetadata{
		ProviderConversationID: "thread-fresh",
		ControllerGeneration:   "generation-fresh",
		ImportSource:           &adopted,
	}, boundary); err != nil {
		t.Fatalf("MarkChatSpawned: %v", err)
	}
	if len(st.chatSpawnCalls) != 1 || st.chatSpawnCalls[0].ID != boundary.ID {
		t.Fatalf("committed Chat boundaries = %+v, want %q", st.chatSpawnCalls, boundary.ID)
	}
	got := st.sessions["mer-1"]
	if got.IsTerminated || got.Activity.State != domain.ActivityIdle ||
		got.Metadata.ProviderConversationID != "thread-fresh" ||
		got.Metadata.ControllerGeneration != "generation-fresh" ||
		got.NeedsImportResume() || source.Adopted {
		t.Fatalf("committed Chat owner = %+v", got)
	}
	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{WorkspacePath: "/workspace"}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; got.Metadata.ImportSource == nil || got.NeedsImportResume() {
		t.Fatal("ordinary relaunch lost imported session adoption")
	}
}

func TestActivitySignalRejectsStaleChatControllerGenerationAcrossHandoff(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{ControllerGeneration: "chat-generation-2"},
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	m := New(st, nil)

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, ControllerGeneration: "chat-generation-1",
	}); err != nil {
		t.Fatalf("stale signal: %v", err)
	}
	if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("stale generation changed activity to %q", got)
	}

	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, ControllerGeneration: "chat-generation-2",
	}); err != nil {
		t.Fatalf("current signal: %v", err)
	}
	if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityActive {
		t.Fatalf("current generation left activity at %q", got)
	}

	rec := st.sessions["mer-1"]
	rec.Mode = domain.SessionModeTUI
	rec.Activity.State = domain.ActivityIdle
	st.sessions["mer-1"] = rec
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, ControllerGeneration: "chat-generation-2",
	}); err != nil {
		t.Fatalf("post-handoff stale signal: %v", err)
	}
	if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("old Chat controller changed TUI activity to %q", got)
	}
}

func TestActivitySignalFencesChatByControllerGenerationDespiteStaleRuntimeMetadata(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{
			RuntimeHandleID:                  "stale-tui-runtime",
			RuntimeLaunchID:                  "stale-tui-generation",
			ControllerGeneration:             "chat-generation",
			AgentSessionID:                   "native-current",
			LatestUserPrompt:                 "trusted terminal prompt",
			LatestAssistantUpdate:            "trusted terminal answer",
			ConversationCheckpointState:      domain.ConversationCheckpointComplete,
			ConversationCheckpointGeneration: "stale-tui-generation",
			ConversationCheckpointNativeID:   "native-current",
		},
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	m := New(st, nil)

	for _, signal := range []ports.ActivitySignal{
		{Valid: true, State: domain.ActivityActive, LaunchID: "stale-tui-generation"},
		{Valid: true, State: domain.ActivityActive, ControllerGeneration: "foreign-generation"},
		{Valid: true, State: domain.ActivityIdle, Event: "stop", LaunchID: "stale-tui-generation", AgentSessionID: "native-current", LatestAssistantUpdate: "late terminal answer"},
	} {
		if err := m.ApplyActivitySignal(ctx, "mer-1", signal); err != nil {
			t.Fatalf("reject non-owner signal: %v", err)
		}
		if got := st.sessions["mer-1"].Activity.State; got != domain.ActivityIdle {
			t.Fatalf("non-owner signal changed activity to %q", got)
		}
		if got := st.sessions["mer-1"].Metadata.LatestAssistantUpdate; got != "trusted terminal answer" {
			t.Fatalf("non-owner signal changed checkpoint to %q", got)
		}
	}

	for _, state := range []domain.ActivityState{domain.ActivityActive, domain.ActivityIdle} {
		if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
			Valid: true, State: state, ControllerGeneration: "chat-generation",
		}); err != nil {
			t.Fatalf("apply current Chat signal %q: %v", state, err)
		}
		if got := st.sessions["mer-1"].Activity.State; got != state {
			t.Fatalf("current Chat signal left activity at %q, want %q", got, state)
		}
	}
}

func TestActivitySignalRetryPreservesCursorPermissionCorrelation(t *testing.T) {
	st := &activityRevisionConflictStore{fakeStore: newFakeStore()}
	seedSignaled(st.fakeStore, "mer-1", domain.ActivityActive)
	m := New(st, nil)
	mustApply(t, m, "mer-1", sig(domain.ActivityBlocked, "before-shell-execution", "git push", ""))

	// Finishing the approved tool removes its in-memory correlation before the
	// durable write. A revision miss must restore that correlation for the retry,
	// or the real completion is suppressed and the UI remains stuck on approval.
	st.conflictNext = true
	mustApply(t, m, "mer-1", sig(domain.ActivityActive, "after-shell-execution", "git push", ""))
	if st.conflictNext {
		t.Fatal("test did not exercise a conflicting activity projection")
	}
	if got := stateOf(st.fakeStore, "mer-1"); got != domain.ActivityActive {
		t.Fatalf("state after approved tool and revision retry = %q, want active", got)
	}
}

// TestEmitTelemetryStampsRequestID covers the shared lifecycle emit path: an
// HTTP-driven activity signal must tag its events with the request id so the
// lifecycle rows join to the request, while reaper/poller ticks (a plain
// background context) must keep an empty request id.
func TestEmitTelemetryStampsRequestID(t *testing.T) {
	cases := []struct {
		name string
		ctx  context.Context
		want string
	}{
		{
			name: "request scoped",
			ctx:  context.WithValue(context.Background(), middleware.RequestIDKey, "req-1"),
			want: "req-1",
		},
		{name: "background context", ctx: context.Background(), want: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			sink := &telemetrySink{}
			m := New(st, nil, WithTelemetry(sink))
			now := time.Unix(100, 0).UTC()
			m.clock = func() time.Time { return now }
			st.sessions["mer-1"] = domain.SessionRecord{
				ID:        "mer-1",
				ProjectID: "mer",
				Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now.Add(-time.Minute)},
			}

			signal := ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput, Timestamp: now}
			if err := m.ApplyActivitySignal(tc.ctx, "mer-1", signal); err != nil {
				t.Fatal(err)
			}
			if len(sink.events) == 0 {
				t.Fatal("no telemetry events emitted")
			}
			for _, ev := range sink.events {
				if ev.RequestID != tc.want {
					t.Fatalf("%s RequestID = %q, want %q", ev.Name, ev.RequestID, tc.want)
				}
			}
		})
	}
}

// Each unresolved comment gets its own dedup slot. Sharing one key per PR made
// every poll re-send whichever comments were not the most recent signature
// written, and made them share the reviewMaxNudge budget so a PR with more
// comments than that could never deliver the last of them.
func TestPRObservation_ReviewCommentNudgesDedupPerComment(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	comments := make([]domain.PullRequestComment, 0, reviewMaxNudge+2)
	for i := range reviewMaxNudge + 2 {
		id := fmt.Sprintf("%d", i+1)
		// Every comment shares one thread: the observer expands a thread into
		// one row per comment, so this is the routine shape whenever a worker
		// replies to a review comment without resolving it. Keying on the
		// thread would collapse them all back into one dedup slot.
		comments = append(comments, domain.PullRequestComment{
			ID: id, ThreadID: "T1", Author: "alice", File: "foo.go", Line: i + 1,
			Body: "finding " + id, AutoInjectReview: true,
		})
	}
	st.comments["pr1"] = comments
	o := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}

	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || len(batchItems(msg.msgs)) != len(comments) {
		t.Fatalf("first poll sent %d pastes, want every comment (%d) in one", len(msg.msgs), len(comments))
	}
	for _, c := range comments {
		if !slices.ContainsFunc(msg.msgs, func(m string) bool { return strings.Contains(m, "finding "+c.ID) }) {
			t.Fatalf("comment %s never nudged; the attempt budget is shared", c.ID)
		}
	}

	sent := len(msg.msgs)
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != sent {
		t.Fatalf("second poll re-sent %d nudges for unchanged comments:\n%v",
			len(msg.msgs)-sent, msg.msgs[sent:])
	}
}

func TestScopedPostAgentRefreshesIdleProofWithoutStateTransition(t *testing.T) {
	for _, tc := range []struct {
		name, launch, native string
		newer, wantAdvance   bool
	}{
		{"completed turn", "launch-1", "native-1", true, true},
		{"unscoped hook", "", "native-1", true, false},
		{"stale generation", "launch-old", "native-1", true, false},
		{"missing native identity", "launch-1", "", true, false},
		{"duplicate boundary", "launch-1", "native-1", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			at := time.Now().Add(-time.Minute)
			rec := domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Harness: domain.HarnessVibe, Mode: domain.SessionModeTUI,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: at}, FirstSignalAt: at,
				Metadata: domain.SessionMetadata{RuntimeLaunchID: "launch-1", AgentSessionID: "native-1", AgentSessionIDLaunchID: "launch-1"}}
			st.sessions["mer-1"] = rec
			observed := at
			if tc.newer {
				observed = at.Add(time.Second)
			}
			err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, Event: "post-agent", LaunchID: tc.launch, AgentSessionID: tc.native, Timestamp: observed})
			if err != nil {
				t.Fatal(err)
			}
			got := st.sessions["mer-1"].Activity
			if got.State != domain.ActivityIdle {
				t.Fatalf("state = %q", got.State)
			}
			want := at
			if tc.wantAdvance {
				want = observed
			}
			if !got.LastActivityAt.Equal(want) {
				t.Fatalf("idle proof = %v, want %v", got.LastActivityAt, want)
			}
		})
	}
}

func TestActivity_ClaudeSessionEndKeepsTheResumedConversation(t *testing.T) {
	m, st, _ := newManager()
	rec := working("mer-1")
	rec.Harness = domain.HarnessClaudeCode
	rec.Metadata.AgentSessionID = "resumed-1"
	st.sessions["mer-1"] = rec
	if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{
		Valid: true, State: domain.ActivityExited, Event: "session-end", AgentSessionID: "startup-2",
		TranscriptPath: "/x/startup-2.jsonl",
	}); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].Metadata; got.AgentSessionID != "resumed-1" || got.NativeTranscriptPath != "" {
		t.Fatalf("metadata = %q %q, want resumed-1 and no transcript path", got.AgentSessionID, got.NativeTranscriptPath)
	}
}

// Hooks post from their own processes, so a turn's user-prompt-submit can reach
// AO after the Stop that ended it, as when AO delivers a message just as the
// previous turn stops (#6686). The session must stay idle at its last turn end
// instead of reading as working for good; a prompt that fired after that Stop
// still starts a turn.
func TestActivity_LatePromptDoesNotUndoALaterStop(t *testing.T) {
	for _, tc := range []struct {
		name      string
		promptAt  time.Duration
		wantState domain.ActivityState
	}{
		{name: "prompt fired before the last Stop, arrives after it", promptAt: 35500 * time.Millisecond, wantState: domain.ActivityIdle},
		{name: "prompt fired after the last Stop", promptAt: 40 * time.Second, wantState: domain.ActivityActive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("mer-1")
			rec.Metadata.RuntimeLaunchID = "launch-current"
			rec.Metadata.AgentSessionID = "native-current"
			rec.Metadata.AgentSessionIDLaunchID = "launch-current"
			base := time.Now().UTC().Truncate(time.Second)
			rec.Activity.LastActivityAt = base
			st.sessions[rec.ID] = rec
			signal := func(state domain.ActivityState, event string, at time.Duration) ports.ActivitySignal {
				return ports.ActivitySignal{Valid: true, State: state, Event: event,
					LaunchID: "launch-current", AgentSessionID: "native-current", Timestamp: base.Add(at)}
			}
			for _, s := range []ports.ActivitySignal{
				signal(domain.ActivityActive, "user-prompt-submit", 30*time.Second),
				signal(domain.ActivityIdle, "stop", 35*time.Second),
				// AO's delivery is answered and that turn ends too.
				signal(domain.ActivityIdle, "stop", 38*time.Second),
				// The delivered turn's prompt hook, arriving last.
				signal(domain.ActivityActive, "user-prompt-submit", tc.promptAt),
			} {
				if err := m.ApplyActivitySignal(ctx, rec.ID, s); err != nil {
					t.Fatal(err)
				}
			}
			got, _, err := st.GetSession(ctx, rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got.Activity.State != tc.wantState {
				t.Fatalf("activity = %s at %s, want %s", got.Activity.State, got.Activity.LastActivityAt.Sub(base), tc.wantState)
			}
			if tc.wantState == domain.ActivityIdle && !got.Activity.LastActivityAt.Equal(base.Add(38*time.Second)) {
				t.Fatalf("idle since %s, want the last Stop at 38s", got.Activity.LastActivityAt.Sub(base))
			}
		})
	}
}

// A late prompt cannot change the idle state, but it was still submitted: the
// delivery it carries is recorded as accepted.
func TestActivity_LatePromptStillAcceptsItsDelivery(t *testing.T) {
	m, st, _ := newManager()
	semantic := &fakeSemanticDeliveryActivityStore{fakeStore: st}
	m.store = semantic
	rec := working("mer-1")
	rec.Metadata.RuntimeLaunchID = "launch-current"
	rec.Metadata.AgentSessionID = "native-current"
	rec.Metadata.AgentSessionIDLaunchID = "launch-current"
	base := time.Now().UTC().Truncate(time.Second)
	rec.Activity.LastActivityAt = base
	st.sessions[rec.ID] = rec
	signal := func(state domain.ActivityState, event, prompt string, at time.Duration, coordination string) ports.ActivitySignal {
		return ports.ActivitySignal{Valid: true, State: state, Event: event, LaunchID: "launch-current",
			AgentSessionID: "native-current", LatestUserPrompt: prompt, CoordinationID: coordination, Timestamp: base.Add(at)}
	}
	for _, s := range []ports.ActivitySignal{
		signal(domain.ActivityActive, "user-prompt-submit", "review notice", 36*time.Second, ""),
		signal(domain.ActivityIdle, "stop", "", 38*time.Second, ""),
		// A delayed duplicate of that prompt, carrying its delivery: older than
		// the Stop and the recorded prompt, it changes neither the state nor any
		// metadata.
		signal(domain.ActivityActive, "user-prompt-submit", "review notice", 35*time.Second, "session-send:review-notice"),
	} {
		if err := m.ApplyActivitySignal(ctx, rec.ID, s); err != nil {
			t.Fatal(err)
		}
	}
	if got := st.sessions[rec.ID].Activity.State; got != domain.ActivityIdle {
		t.Fatalf("activity = %s, want idle", got)
	}
	if !slices.Contains(semantic.accepted, "session-send:review-notice") {
		t.Fatalf("accepted deliveries = %q, want the late prompt's", semantic.accepted)
	}
}

func TestReplyRecordedOnTurnEnd(t *testing.T) {
	for _, tc := range []struct {
		event string
		state domain.ActivityState
	}{
		{"stop", domain.ActivityIdle},
		{"chat.turn.completed", domain.ActivityIdle},
		{"chat.turn.failed", domain.ActivityIdle},
		{"permission-request", domain.ActivityWaitingInput},
	} {
		t.Run(tc.event, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("mer-1")
			rec.Metadata.RuntimeLaunchID = "launch-1"
			st.sessions[rec.ID] = rec
			at := time.Now().Add(time.Second).UTC()
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: tc.state, Event: tc.event, LaunchID: "launch-1", Timestamp: at,
			}); err != nil {
				t.Fatal(err)
			}
			if len(st.replies) != 1 || !st.replies[0].Equal(at) {
				t.Fatalf("replies = %v, want one at %v", st.replies, at)
			}
		})
	}
}

func TestReplyNotRecordedForNonTurnEnds(t *testing.T) {
	for _, tc := range []struct {
		name  string
		from  domain.ActivityState
		event string
		state domain.ActivityState
	}{
		{"idle repeat", domain.ActivityIdle, "session-start", domain.ActivityIdle},
		{"agent exited", domain.ActivityActive, "process-exit", domain.ActivityExited},
		{"interrupted", domain.ActivityActive, "chat.interrupt.reconciled", domain.ActivityIdle},
		{"chat turn interrupted", domain.ActivityActive, "chat.turn.interrupted", domain.ActivityIdle},
		{"terminal interrupt", domain.ActivityActive, "interrupt", domain.ActivityIdle},
		{"provider settled", domain.ActivityActive, "chat.provider.idle", domain.ActivityIdle},
		{"turn started", domain.ActivityIdle, "user-prompt-submit", domain.ActivityActive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			rec := working("mer-1")
			rec.Activity.State = tc.from
			rec.Metadata.RuntimeLaunchID = "launch-1"
			st.sessions[rec.ID] = rec
			if err := m.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{
				Valid: true, State: tc.state, Event: tc.event, LaunchID: "launch-1", Timestamp: time.Now().Add(time.Second),
			}); err != nil {
				t.Fatal(err)
			}
			if st.sessions[rec.ID].Activity.State != tc.state {
				t.Fatalf("signal not applied: state %s", st.sessions[rec.ID].Activity.State)
			}
			if len(st.replies) != 0 {
				t.Fatalf("replies = %v, want none", st.replies)
			}
		})
	}
}

// A cut comment body says so, pointing the agent at the link.
func TestConversationCommentMessageNotesATruncatedBody(t *testing.T) {
	msg := formatConversationCommentMessage(domain.PullRequestConversationComment{Author: "bob", Body: "start", BodyTruncated: true, URL: "https://x/1"})
	if !strings.Contains(msg, "start\n(truncated, see the link)") {
		t.Fatalf("message lacks the truncation note:\n%s", msg)
	}
	if strings.Contains(formatConversationCommentMessage(domain.PullRequestConversationComment{Author: "bob", Body: "whole"}), "truncated") {
		t.Fatal("a whole body was marked truncated")
	}
}
