package session

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// These fakes own only in-memory session rows. No provider, runtime, database,
// or workspace is opened, including in the 64-request contention case.
type orchestratorRestoreStore struct {
	Store
	mu        sync.Mutex
	rows      map[domain.SessionID]domain.SessionRecord
	getErr    error
	listErr   error
	listCalls atomic.Int32
}

func newOrchestratorRestoreStore() *orchestratorRestoreStore {
	base := newFakeStore()
	base.projects["project"] = domain.ProjectRecord{ID: "project"}
	return &orchestratorRestoreStore{Store: base, rows: make(map[domain.SessionID]domain.SessionRecord)}
}

func (s *orchestratorRestoreStore) put(rec domain.SessionRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rows[rec.ID] = rec
}

func (s *orchestratorRestoreStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, found := s.rows[id]
	return rec, found, s.getErr
}

func (s *orchestratorRestoreStore) ListSessions(_ context.Context, project domain.ProjectID) ([]domain.SessionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.listCalls.Add(1)
	var rows []domain.SessionRecord
	for _, rec := range s.rows {
		if project == "" || rec.ProjectID == project {
			rows = append(rows, rec)
		}
	}
	return rows, s.listErr
}

func (s *orchestratorRestoreStore) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	return s.ListSessions(ctx, "")
}

func (*orchestratorRestoreStore) ListPRFactsForSession(context.Context, domain.SessionID) ([]domain.PRFacts, error) {
	return nil, nil
}

func (*orchestratorRestoreStore) ListPRFactsForSessions(context.Context, []domain.SessionID) (map[domain.SessionID][]domain.PRFacts, error) {
	return nil, nil
}

func (*orchestratorRestoreStore) ListCurrentHeadReviewRunsForSession(context.Context, domain.SessionID) ([]domain.CurrentHeadReviewRun, error) {
	return nil, nil
}

func (*orchestratorRestoreStore) ListCurrentHeadReviewRunsForSessions(context.Context, []domain.SessionID) (map[domain.SessionID][]domain.CurrentHeadReviewRun, error) {
	return nil, nil
}

type orchestratorRestoreCommander struct {
	*fakeCommander
	store        *orchestratorRestoreStore
	restoreCalls atomic.Int32
	spawnCalls   atomic.Int32
	restoreHook  func(context.Context, domain.SessionID) error
	spawnHook    func()
}

func (m *orchestratorRestoreCommander) RestoreWithSettings(ctx context.Context, id domain.SessionID, _ RestoreSettings) (sessionmanager.RestoreResult, error) {
	m.restoreCalls.Add(1)
	if m.restoreHook != nil {
		if err := m.restoreHook(ctx, id); err != nil {
			return sessionmanager.RestoreResult{}, err
		}
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return sessionmanager.RestoreResult{}, err
	}
	if !found {
		return sessionmanager.RestoreResult{}, sessionmanager.ErrNotFound
	}
	if !rec.IsTerminated {
		return sessionmanager.RestoreResult{}, sessionmanager.ErrNotRestorable
	}
	rec.IsTerminated = false
	m.store.put(rec)
	return sessionmanager.RestoreResult{Session: rec, Mode: sessionmanager.RestoreModeNative}, nil
}

func (m *orchestratorRestoreCommander) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	m.spawnCalls.Add(1)
	if m.spawnHook != nil {
		m.spawnHook()
	}
	rec := archivedOrchestrator("new")
	rec.IsTerminated = false
	rec.ProjectID = cfg.ProjectID
	m.store.put(rec)
	return rec, 0, 0, nil
}

func (m *orchestratorRestoreCommander) RetireForReplacement(ctx context.Context, id domain.SessionID) error {
	rec, _, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	rec.IsTerminated = true
	m.store.put(rec)
	return nil
}

func archivedOrchestrator(id domain.SessionID) domain.SessionRecord {
	return domain.SessionRecord{ID: id, ProjectID: "project", Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, IsTerminated: true}
}

func orchestratorRestoreFixture() (*Service, *orchestratorRestoreStore, *orchestratorRestoreCommander) {
	store := newOrchestratorRestoreStore()
	manager := &orchestratorRestoreCommander{fakeCommander: &fakeCommander{}, store: store}
	return &Service{store: store, manager: manager}, store, manager
}

func requireOrchestratorConflict(t *testing.T, err error) *apierr.Error {
	t.Helper()
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Kind != apierr.KindConflict || apiError.Code != "ORCHESTRATOR_ALREADY_ACTIVE" {
		t.Fatalf("restore error = %v, want ORCHESTRATOR_ALREADY_ACTIVE conflict", err)
	}
	return apiError
}

func TestRestoreOrchestratorRejectsAnotherActiveOrchestrator(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeTUI, domain.SessionModeChat} {
		t.Run(string(mode), func(t *testing.T) {
			svc, store, manager := orchestratorRestoreFixture()
			old := archivedOrchestrator("old")
			old.Mode = mode
			store.put(old)
			active := archivedOrchestrator("current")
			active.IsTerminated = false
			// Exited is still an owned live session; a failed/unknown health
			// probe is not permission to create a second coordinator.
			active.Activity.State = domain.ActivityExited
			store.put(active)

			_, err := svc.RestoreWithSettings(t.Context(), old.ID, RestoreSettings{Model: "test-model"})
			conflict := requireOrchestratorConflict(t, err)
			if conflict.Details["sessionId"] != string(active.ID) {
				t.Fatalf("conflict details = %v, want the session to recover", conflict.Details)
			}
			if got := manager.restoreCalls.Load(); got != 0 {
				t.Fatalf("manager restore calls = %d, want zero", got)
			}
			preserved, _, _ := store.GetSession(context.Background(), old.ID)
			if !preserved.IsTerminated {
				t.Fatal("rejected restore changed the archived session")
			}
		})
	}
}

type movedRestoreCommander struct {
	*orchestratorRestoreCommander
	transferCommander
	move domain.SessionMovedTo
}

func (m *movedRestoreCommander) SessionMovedTo(_ context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error) {
	return m.move, id == "source" && m.move.HostID != "", nil
}

func TestRestoreOrchestratorMoveTakesPrecedenceOverReplacement(t *testing.T) {
	for _, tc := range []struct {
		name  string
		cloud *domain.SessionMove
		move  domain.SessionMovedTo
		code  string
		want  string
	}{
		{name: "another host", move: domain.SessionMovedTo{HostID: "host", Label: "Laptop", SessionID: "remote-7"}, code: "SESSION_MOVED", want: "Laptop as remote-7"},
		{name: "pending", move: domain.SessionMovedTo{HostID: "host", Label: "Laptop"}, code: "TRANSFER_PENDING", want: "Laptop"},
		{name: "cloud", cloud: &domain.SessionMove{SessionID: "cloud-7"}, code: "SESSION_MOVED", want: "cloud"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, store, manager := orchestratorRestoreFixture()
			svc.manager = &movedRestoreCommander{orchestratorRestoreCommander: manager, move: tc.move}
			source := archivedOrchestrator("source")
			source.MovedTo = tc.cloud
			store.put(source)
			replacement := archivedOrchestrator("replacement")
			replacement.IsTerminated = false
			store.put(replacement)

			_, err := svc.Restore(t.Context(), source.ID)
			var apiError *apierr.Error
			if !errors.As(err, &apiError) || apiError.Kind != apierr.KindConflict || apiError.Code != tc.code || !strings.Contains(apiError.Message, tc.want) {
				t.Fatalf("restore error = %v, want %s with %q", err, tc.code, tc.want)
			}
			if got := manager.restoreCalls.Load(); got != 0 {
				t.Fatalf("manager restore calls = %d, want zero", got)
			}
		})
	}
}

func TestRestoreOrchestratorConcurrentAdmission(t *testing.T) {
	for _, count := range []int{1, 4, 8, 16, 32, 40, 64} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			svc, store, manager := orchestratorRestoreFixture()
			start := make(chan struct{})
			results := make(chan error, count)
			for i := range count {
				id := domain.SessionID(fmt.Sprintf("archived-%d", i))
				store.put(archivedOrchestrator(id))
				go func() {
					<-start
					_, err := svc.Restore(context.Background(), id)
					results <- err
				}()
			}
			close(start)
			succeeded := 0
			for range count {
				if err := <-results; err == nil {
					succeeded++
				} else {
					requireOrchestratorConflict(t, err)
				}
			}
			if succeeded != 1 || manager.restoreCalls.Load() != 1 {
				t.Fatalf("%d requests: successful restores=%d, launches=%d; want one each", count, succeeded, manager.restoreCalls.Load())
			}
		})
	}
}

func TestRestoreOrchestratorSharesSpawnAdmission(t *testing.T) {
	for _, generic := range []bool{false, true} {
		t.Run(fmt.Sprintf("generic=%t", generic), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				svc, store, manager := orchestratorRestoreFixture()
				store.put(archivedOrchestrator("old"))
				entered := make(chan struct{})
				release := make(chan struct{})
				manager.spawnHook = func() { close(entered); <-release }
				spawned := make(chan error, 1)
				go func() {
					var err error
					if generic {
						_, _, _, err = svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "project", Kind: domain.KindOrchestrator})
					} else {
						_, err = svc.SpawnOrchestrator(context.Background(), "project", true, "", "")
					}
					spawned <- err
				}()
				select {
				case <-entered:
				case err := <-spawned:
					t.Fatalf("spawn ended before launch: %v", err)
				case <-time.After(5 * time.Second):
					t.Fatal("spawn did not reach launch")
				}
				before := store.listCalls.Load()
				restored := make(chan error, 1)
				go func() {
					_, err := svc.Restore(context.Background(), "old")
					restored <- err
				}()
				synctest.Wait()
				if store.listCalls.Load() != before || manager.restoreCalls.Load() != 0 {
					t.Error("restore checked admission or launched before spawn published")
				}
				close(release)
				if err := <-spawned; err != nil {
					t.Fatalf("spawn: %v", err)
				}
				requireOrchestratorConflict(t, <-restored)
				if manager.spawnCalls.Load() != 1 || manager.restoreCalls.Load() != 0 {
					t.Fatalf("spawn calls=%d restore calls=%d; want 1 and 0", manager.spawnCalls.Load(), manager.restoreCalls.Load())
				}
			})
		})
	}
}

func TestRestoreOrchestratorHoldsAdmissionUntilPublished(t *testing.T) {
	for _, operation := range []string{"generic", "orchestrator", "clean replacement"} {
		t.Run(operation, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				svc, store, manager := orchestratorRestoreFixture()
				store.put(archivedOrchestrator("old"))
				enteredRestore := make(chan struct{})
				releaseRestore := make(chan struct{})
				var releaseOnce sync.Once
				release := func() { releaseOnce.Do(func() { close(releaseRestore) }) }
				t.Cleanup(release)
				manager.restoreHook = func(context.Context, domain.SessionID) error {
					close(enteredRestore)
					<-releaseRestore
					return nil
				}
				restored := make(chan error, 1)
				go func() {
					_, err := svc.Restore(context.Background(), "old")
					restored <- err
				}()
				select {
				case <-enteredRestore:
				case err := <-restored:
					t.Fatalf("restore ended before launch: %v", err)
				case <-time.After(5 * time.Second):
					t.Fatal("restore did not reach launch")
				}
				spawned := make(chan domain.Session, 1)
				spawnErrors := make(chan error, 1)
				go func() {
					var session domain.Session
					var err error
					if operation == "generic" {
						session, _, _, err = svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "project", Kind: domain.KindOrchestrator})
					} else {
						session, err = svc.SpawnOrchestrator(context.Background(), "project", operation == "clean replacement", "", "")
					}
					spawned <- session
					spawnErrors <- err
				}()
				synctest.Wait()
				if manager.spawnCalls.Load() != 0 {
					t.Error("spawn bypassed an in-flight restore before its session was published")
				}
				release()
				if err := <-restored; err != nil {
					t.Fatalf("restore: %v", err)
				}
				if err := <-spawnErrors; err != nil {
					t.Fatalf("spawn: %v", err)
				}
				got := <-spawned
				wantID, wantSpawns := domain.SessionID("old"), int32(0)
				if operation == "clean replacement" {
					wantID, wantSpawns = "new", 1
				}
				if got.ID != wantID || manager.spawnCalls.Load() != wantSpawns {
					t.Fatalf("spawn returned %s with %d launches; want %s with %d", got.ID, manager.spawnCalls.Load(), wantID, wantSpawns)
				}
			})
		})
	}
}

func TestRestoreOrchestratorAdmissionLeavesOtherRestoresUnchanged(t *testing.T) {
	for _, name := range []string{"worker", "other project", "newer terminated", "same live session", "missing session"} {
		t.Run(name, func(t *testing.T) {
			svc, store, manager := orchestratorRestoreFixture()
			old, newer := archivedOrchestrator("old"), archivedOrchestrator("newer")
			newer.IsTerminated = false
			wantCode := ""
			switch name {
			case "worker":
				old.Kind = domain.KindWorker
			case "other project":
				newer.ProjectID = "other"
			case "newer terminated":
				newer.IsTerminated = true
			case "same live session":
				old.IsTerminated = false
				newer.IsTerminated = true
				wantCode = "SESSION_NOT_RESTORABLE"
			case "missing session":
				wantCode = "SESSION_NOT_FOUND"
			}
			if name != "missing session" {
				store.put(old)
			}
			store.put(newer)
			got, err := svc.Restore(context.Background(), old.ID)
			if wantCode == "" {
				if err != nil || got.Session.ID != old.ID || got.Mode != RestoreModeViewNative {
					t.Fatalf("restore = %+v, %v; want original session with native mode", got, err)
				}
			} else {
				var apiError *apierr.Error
				if !errors.As(err, &apiError) || apiError.Code != wantCode {
					t.Fatalf("restore error = %v, want %s", err, wantCode)
				}
			}
			if got := manager.restoreCalls.Load(); got != 1 {
				t.Fatalf("manager restore calls = %d, want one", got)
			}
		})
	}
}

func TestRestoreOrchestratorAdmissionReleasesAfterFailure(t *testing.T) {
	for _, launchErr := range []error{errors.New("launch failed"), context.Canceled, context.DeadlineExceeded} {
		t.Run(launchErr.Error(), func(t *testing.T) {
			svc, store, manager := orchestratorRestoreFixture()
			store.put(archivedOrchestrator("failed"))
			store.put(archivedOrchestrator("retry"))
			manager.restoreHook = func(_ context.Context, id domain.SessionID) error {
				if id == "failed" {
					return launchErr
				}
				return nil
			}
			if _, err := svc.Restore(context.Background(), "failed"); err == nil {
				t.Fatal("failed launch reported success")
			}
			if _, err := svc.Restore(context.Background(), "retry"); err != nil {
				t.Fatalf("retry after failed launch: %v", err)
			}
			if got := manager.restoreCalls.Load(); got != 2 {
				t.Fatalf("manager restore calls = %d, want failed launch plus retry", got)
			}
		})
	}
}

func TestRestoreOrchestratorAdmissionFailsClosedOnStoreErrors(t *testing.T) {
	for _, read := range []string{"get", "list"} {
		t.Run(read, func(t *testing.T) {
			svc, store, manager := orchestratorRestoreFixture()
			store.put(archivedOrchestrator("old"))
			storageErr := errors.New("storage unavailable")
			if read == "get" {
				store.getErr = storageErr
			} else {
				store.listErr = storageErr
			}
			if _, err := svc.Restore(context.Background(), "old"); !errors.Is(err, storageErr) {
				t.Fatalf("restore error = %v, want storage failure", err)
			}
			if got := manager.restoreCalls.Load(); got != 0 {
				t.Fatalf("manager restore calls = %d after unverified admission", got)
			}
			store.getErr, store.listErr = nil, nil
			if _, err := svc.Restore(context.Background(), "old"); err != nil {
				t.Fatalf("retry after storage recovery: %v", err)
			}
		})
	}
}

func TestRestoreOrchestratorAdmissionDoesNotLaunchCancelledRequest(t *testing.T) {
	svc, store, manager := orchestratorRestoreFixture()
	store.put(archivedOrchestrator("old"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := svc.Restore(ctx, "old"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled restore error = %v, want cancellation", err)
	}
	if got := manager.restoreCalls.Load(); got != 0 {
		t.Fatalf("manager restore calls = %d, want zero after cancellation", got)
	}
	if _, err := svc.Restore(context.Background(), "old"); err != nil {
		t.Fatalf("retry after cancellation: %v", err)
	}
}

func TestRestoreOrchestratorCancelledWhileWaiting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		svc, store, manager := orchestratorRestoreFixture()
		store.put(archivedOrchestrator("holder"))
		store.put(archivedOrchestrator("waiter"))
		entered, release := make(chan struct{}), make(chan struct{})
		manager.restoreHook = func(_ context.Context, id domain.SessionID) error {
			if id == "holder" {
				close(entered)
				<-release
			}
			return nil
		}
		restore := func(ctx context.Context, id domain.SessionID) <-chan error {
			result := make(chan error, 1)
			go func() {
				_, err := svc.Restore(ctx, id)
				result <- err
			}()
			return result
		}
		holder := restore(t.Context(), "holder")
		select {
		case <-entered:
		case err := <-holder:
			t.Fatalf("holder ended before launch: %v", err)
		}
		before := store.listCalls.Load()

		ctx, cancel := context.WithCancel(t.Context())
		canceled := restore(ctx, "waiter")
		timed, stop := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer stop()
		expired := restore(timed, "waiter")
		synctest.Wait()
		cancel()
		synctest.Wait()
		check := func(result <-chan error, want error) {
			t.Helper()
			select {
			case err := <-result:
				if !errors.Is(err, want) {
					t.Errorf("queued restore error = %v, want %v", err, want)
				}
			default:
				t.Errorf("restore still queued after %v", want)
			}
		}
		check(canceled, context.Canceled)
		<-timed.Done()
		synctest.Wait()
		check(expired, context.DeadlineExceeded)
		if store.listCalls.Load() != before || manager.restoreCalls.Load() != 1 {
			t.Error("queued restore checked admission or launched while holder was blocked")
		}

		close(release)
		if err := <-holder; err != nil {
			t.Fatalf("holder: %v", err)
		}
		_, err := svc.Restore(t.Context(), "waiter")
		requireOrchestratorConflict(t, err)
	})
}
