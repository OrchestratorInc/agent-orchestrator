package store_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// Turning a project's "Auto review PRs" setting on or off reaches its live
// workers that still follow the project, whether the settings save or a whole
// config write (UpsertProject, then FollowProjectAutoReview) changes it. A
// session whose own toggle was set, an orchestrator and a terminated worker
// keep their value.
func TestProjectAutoReviewChangeReachesFollowingWorkers(t *testing.T) {
	for _, path := range []string{"settings", "config"} {
		t.Run(path, func(t *testing.T) {
			ctx := context.Background()
			s := newTestStore(t)
			seedProject(t, s, "rev")
			create := func(mutate func(*domain.SessionRecord)) domain.SessionID {
				t.Helper()
				rec := sampleRecord("rev")
				if mutate != nil {
					mutate(&rec)
				}
				created, err := s.CreateSession(ctx, rec)
				if err != nil {
					t.Fatal(err)
				}
				return created.ID
			}
			following := create(nil)
			explicitOff := create(nil)
			if ok, err := s.SetSessionAutoReview(ctx, explicitOff, false, sampleRecord("rev").UpdatedAt); err != nil || !ok {
				t.Fatalf("set explicit toggle: ok=%v err=%v", ok, err)
			}
			orchestrator := create(func(r *domain.SessionRecord) { r.Kind = domain.KindOrchestrator })
			terminated := create(func(r *domain.SessionRecord) { r.IsTerminated = true })

			setProjectAutoReview(t, s, path, "rev", true)
			assertAutoReview(t, s, map[domain.SessionID]bool{following: true, explicitOff: false, orchestrator: false, terminated: false})

			// Turning it off again reaches the same sessions.
			setProjectAutoReview(t, s, path, "rev", false)
			assertAutoReview(t, s, map[domain.SessionID]bool{following: false, explicitOff: false, orchestrator: false, terminated: false})

			// A session turned on for itself stays on when the project turns off.
			if ok, err := s.SetSessionAutoReview(ctx, following, true, sampleRecord("rev").UpdatedAt); err != nil || !ok {
				t.Fatalf("set explicit toggle: ok=%v err=%v", ok, err)
			}
			setProjectAutoReview(t, s, path, "rev", true)
			setProjectAutoReview(t, s, path, "rev", false)
			assertAutoReview(t, s, map[domain.SessionID]bool{following: true, explicitOff: false})
		})
	}
}

// Saving unrelated project settings leaves session toggles alone.
func TestProjectSettingsSaveWithoutAutoReviewChangeKeepsSessions(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	seedProject(t, s, "rev")
	rec := sampleRecord("rev")
	rec.AutoReviewEnabled = true
	session, err := s.CreateSession(ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	setProjectAutoReview(t, s, "settings", "rev", false)
	assertAutoReview(t, s, map[domain.SessionID]bool{session.ID: true})
}

func setProjectAutoReview(t *testing.T, s *sqlite.Store, path, id string, enabled bool) {
	t.Helper()
	ctx := context.Background()
	project, ok, err := s.GetProject(ctx, id)
	if err != nil || !ok {
		t.Fatalf("get project: ok=%v err=%v", ok, err)
	}
	project.Config.AutoReview = enabled
	switch path {
	case "settings":
		if ok, err := s.UpdateProjectSettings(ctx, id, "Rev", project.Config); err != nil || !ok {
			t.Fatalf("update project settings: ok=%v err=%v", ok, err)
		}
	default:
		if err := s.UpsertProject(ctx, project); err != nil {
			t.Fatalf("upsert project: %v", err)
		}
		if err := s.FollowProjectAutoReview(ctx, id, enabled); err != nil {
			t.Fatalf("follow project auto review: %v", err)
		}
	}
}

func assertAutoReview(t *testing.T, s *sqlite.Store, want map[domain.SessionID]bool) {
	t.Helper()
	for id, enabled := range want {
		got, ok, err := s.GetSession(context.Background(), id)
		if err != nil || !ok {
			t.Fatalf("get session %s: ok=%v err=%v", id, ok, err)
		}
		if got.AutoReviewEnabled != enabled {
			t.Errorf("session %s (%s, terminated=%v) autoReviewEnabled = %v, want %v", id, got.Kind, got.IsTerminated, got.AutoReviewEnabled, enabled)
		}
	}
}
