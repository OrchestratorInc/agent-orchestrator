package orchestratorevent

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// stateRig is the project "proj" on one computer.
type stateRig struct {
	*States
	t       *testing.T
	store   *sqlite.Store
	now     time.Time
	mode    domain.OrchestratorMode
	prs     bool
	changed int
	// followUps makes each follow-up a second younger than the one before.
	followUps int
}

func newStateRig(t *testing.T, config domain.ProjectConfig) *stateRig {
	t.Helper()
	r := &stateRig{t: t, store: sqlitetest.MustOpen(t), now: time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC), mode: domain.OrchestratorModeV2, prs: true}
	if err := r.store.UpsertProject(context.Background(), domain.ProjectRecord{ID: "proj", Path: "/r/proj", RegisteredAt: r.now, Config: config}); err != nil {
		t.Fatal(err)
	}
	r.States = NewStates(StateDeps{
		Store: r.store, Mode: func(context.Context) domain.OrchestratorMode { return r.mode },
		ZoneName: func(context.Context) string { return "Asia/Kolkata" }, Zone: time.UTC,
		WatchesPRs: func() bool { return r.prs }, Now: func() time.Time { return r.now },
		Changed: func(context.Context, domain.ProjectID) { r.changed++ },
	})
	return r
}

func (r *stateRig) state() (domain.OrchestratorState, []string) {
	r.t.Helper()
	state, leftOut, err := r.State(context.Background(), "proj")
	if err != nil {
		r.t.Fatal(err)
	}
	return state, leftOut
}

func (r *stateRig) replace(state domain.OrchestratorState) (domain.OrchestratorState, []string) {
	r.t.Helper()
	out, leftOut, err := r.Replace(context.Background(), "proj", state)
	if err != nil {
		r.t.Fatal(err)
	}
	return out, leftOut
}

func (r *stateRig) followUp(f domain.OrchestratorFollowUp) domain.OrchestratorFollowUp {
	r.t.Helper()
	r.followUps++
	f.ProjectID, f.Status, f.CreatedAt = "proj", domain.FollowUpOpen, r.now.Add(time.Duration(r.followUps)*time.Second)
	made, err := r.store.CreateOrchestratorFollowUp(context.Background(), f.WithDefaults())
	if err != nil {
		r.t.Fatal(err)
	}
	return made
}

func (r *stateRig) stored() (domain.ProjectConfig, []domain.OrchestratorFollowUp) {
	r.t.Helper()
	project, _, err := r.store.GetProject(context.Background(), "proj")
	if err != nil {
		r.t.Fatal(err)
	}
	followUps, err := r.store.ListOrchestratorFollowUps(context.Background(), "proj")
	if err != nil {
		r.t.Fatal(err)
	}
	return project.Config, followUps
}

// carried is a state as it arrives: through JSON.
func carried(t *testing.T, state domain.OrchestratorState) domain.OrchestratorState {
	t.Helper()
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	var out domain.OrchestratorState
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func sameState(t *testing.T, what string, got, want domain.OrchestratorState) {
	t.Helper()
	a, _ := json.MarshalIndent(got, "", " ")
	b, _ := json.MarshalIndent(want, "", " ")
	if string(a) != string(b) {
		t.Errorf("%s:\n%s\nwant:\n%s", what, a, b)
	}
}

func fullState(t *testing.T) *stateRig {
	t.Helper()
	created := time.Date(2026, 12, 20, 8, 0, 0, 0, time.UTC)
	r := newStateRig(t, domain.ProjectConfig{
		Identity:          &domain.OrchestratorIdentity{Name: "Weber", Objective: "Keep CI green.", ObjectiveRules: "Watch main.", PRWatch: true, PRWatchLimit: 7, WorkersRunOn: "cloud", SetUp: true},
		OrchestratorRules: "Ask before merging.", DoneReports: domain.DoneReportsLog, SilentWorkers: domain.SilentWorkersWake,
		Routines: []domain.OrchestratorRoutine{
			{ID: "rt_1", Name: "CI", Schedule: "0 9 * * *", Timezone: "Europe/Paris", Instruction: "Check CI.", RunAs: domain.RoutineRunAsWorker, CreatedAt: created},
			{ID: "rt_2", Name: "Brief", Schedule: "0 18 * * 5", Instruction: "Write the brief.", OnlyIfChanged: new(false), DeliversDigest: true, CreatedAt: created, Paused: true},
		},
	})
	ctx := context.Background()
	if err := r.store.PutOrchestratorRoutineRun(ctx, domain.OrchestratorRoutineRun{RoutineID: "rt_1", ProjectID: "proj", LastRunAt: r.now.Add(-2 * time.Hour), LastResult: domain.RoutineRunWoke, UpdatedAt: r.now}); err != nil {
		t.Fatal(err)
	}
	worker, err := r.store.CreateSession(ctx, domain.SessionRecord{ProjectID: "proj", Kind: domain.KindWorker, Harness: domain.HarnessCodex, CreatedAt: r.now, UpdatedAt: r.now})
	if err != nil {
		t.Fatal(err)
	}
	r.followUp(domain.OrchestratorFollowUp{ID: "fu_time", Kind: domain.FollowUpTimer, Instruction: "Look at the release.", DueAt: r.now.Add(time.Hour)})
	r.followUp(domain.OrchestratorFollowUp{ID: "fu_pr", Kind: domain.FollowUpEventWatch, TargetKind: domain.FollowUpTargetPR, RelatedRef: "acme/web#7", MatchEvent: domain.PRWatchClosed, Instruction: "Announce it."})
	r.followUp(domain.OrchestratorFollowUp{ID: "fu_worker", Kind: domain.FollowUpEventWatch, TargetSessionID: worker.ID, MatchState: "done", Instruction: "Review its work."})
	return r
}

func TestAnOrchestratorsStateArrivesOnce(t *testing.T) {
	from := fullState(t)
	sent, leftOut := from.state()
	if len(sent.Routines) != 2 || len(sent.FollowUps) != 2 || !reflect.DeepEqual(leftOut, []string{"Review its work."}) {
		t.Fatalf("sent %+v, left out %q", sent, leftOut)
	}
	if sent.Routines[1].Timezone != "Asia/Kolkata" || sent.Routines[1].NextRunAt != nil || sent.Routines[0].NextRunAt == nil {
		t.Errorf("routines %+v", sent.Routines)
	}

	to := newStateRig(t, domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Its name here"}})
	to.now = from.now.Add(time.Minute)
	got, leftOut := to.replace(carried(t, sent))
	sameState(t, "what arrived", got, sent)
	if len(leftOut) != 0 {
		t.Errorf("left out %q", leftOut)
	}
	config, followUps := to.stored()
	if config.Identity.Name != "Its name here" || !config.Identity.SetUp {
		t.Errorf("identity %+v", config.Identity)
	}

	to.now = to.now.Add(time.Hour)
	again, _ := to.replace(carried(t, sent))
	sameState(t, "a second time", again, sent)
	configAgain, followUpsAgain := to.stored()
	if !reflect.DeepEqual(configAgain, config) || !reflect.DeepEqual(followUpsAgain, followUps) {
		t.Errorf("the second time changed what is stored:\n%+v\n%+v\nwas\n%+v\n%+v", configAgain, followUpsAgain, config, followUps)
	}
	if to.changed != 2 {
		t.Errorf("told of %d changes", to.changed)
	}
}

func TestARoutineThatWasMissedOnTheWayRunsOnce(t *testing.T) {
	missed := time.Date(2026, 12, 25, 9, 0, 0, 0, time.UTC)
	routine := domain.CarriedRoutine{Name: "CI", Schedule: "0 9 * * *", Timezone: "UTC", Instruction: "Check CI.", RunAs: domain.RoutineRunAsWorker, NextRunAt: &missed}
	to := newStateRig(t, domain.ProjectConfig{})
	got, _ := to.replace(domain.OrchestratorState{Routines: []domain.CarriedRoutine{routine}})
	if next := got.Routines[0].NextRunAt; next == nil || !next.Equal(missed) {
		t.Errorf("runs next at %v, want %v", next, missed)
	}
	id := to.routines()[0].ID
	if err := to.store.PutOrchestratorRoutineRun(context.Background(), domain.OrchestratorRoutineRun{RoutineID: id, ProjectID: "proj", LastRunAt: to.now, LastResult: domain.RoutineRunWoke, UpdatedAt: to.now}); err != nil {
		t.Fatal(err)
	}
	got, _ = to.replace(domain.OrchestratorState{Routines: []domain.CarriedRoutine{routine}})
	if next := got.Routines[0].NextRunAt; next == nil || !next.Equal(missed.AddDate(0, 0, 1)) {
		t.Errorf("after it ran, and the same state once more, it runs next at %v", next)
	}
	if now := to.routines()[0].ID; now != id {
		t.Errorf("the routine %s became %s", id, now)
	}

	later := to.now.Add(time.Minute)
	routine.LastRunAt = &later
	got, _ = to.replace(domain.OrchestratorState{Routines: []domain.CarriedRoutine{routine}})
	if last := got.Routines[0].LastRunAt; last == nil || !last.Equal(later) {
		t.Errorf("ran last at %v, want %v", last, later)
	}
	earlier := to.now.Add(-time.Hour)
	routine.LastRunAt = &earlier
	got, _ = to.replace(domain.OrchestratorState{Routines: []domain.CarriedRoutine{routine}})
	if last := got.Routines[0].LastRunAt; last == nil || !last.Equal(later) {
		t.Errorf("an older time moved the last run back to %v", last)
	}
}

func (r *stateRig) routines() []domain.OrchestratorRoutine {
	config, _ := r.stored()
	return config.Routines
}

func TestAFollowUpThatFiredIsNotSetAgain(t *testing.T) {
	due := time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)
	state := domain.OrchestratorState{FollowUps: []domain.CarriedFollowUp{{Kind: domain.FollowUpTimer, Instruction: "Look.", DueAt: &due, CreatedAt: due.Add(-time.Hour)}}}
	to := newStateRig(t, domain.ProjectConfig{})
	to.replace(state)
	_, followUps := to.stored()
	if len(followUps) != 1 {
		t.Fatalf("follow-ups %+v", followUps)
	}
	if ok, err := to.store.CloseOrchestratorFollowUp(context.Background(), followUps[0].ID, domain.FollowUpCanceled, to.now); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if got, _ := to.replace(state); len(got.FollowUps) != 0 {
		t.Errorf("set again: %+v", got.FollowUps)
	}
}

func TestAPartOfTheStateThatIsLeftOutStays(t *testing.T) {
	r := fullState(t)
	before, _ := r.state()
	got, _ := r.replace(domain.OrchestratorState{})
	sameState(t, "nothing given", got, before)
	got, _ = r.replace(domain.OrchestratorState{Routines: []domain.CarriedRoutine{}, FollowUps: []domain.CarriedFollowUp{}, Settings: domain.CarriedSettings{WorkersRunOn: new("")}})
	if len(got.Routines) != 0 || len(got.FollowUps) != 0 || *got.Settings.WorkersRunOn != "" || *got.Settings.Objective != "Keep CI green." {
		t.Errorf("state %+v", got)
	}
	if _, leftOut := r.state(); !reflect.DeepEqual(leftOut, []string{"Review its work."}) {
		t.Errorf("the follow-up about a worker here is gone: %q", leftOut)
	}
}

func TestAPRWatchThatCannotBeKeptIsNamed(t *testing.T) {
	sent, _ := fullState(t).state()
	to := newStateRig(t, domain.ProjectConfig{})
	to.prs = false
	got, leftOut := to.replace(sent)
	if len(got.FollowUps) != 1 || !reflect.DeepEqual(leftOut, []string{"Announce it."}) {
		t.Errorf("kept %+v, left out %q", got.FollowUps, leftOut)
	}
}

func TestAStateThatBreaksARuleChangesNothing(t *testing.T) {
	due := time.Date(2027, 3, 1, 0, 0, 0, 0, time.UTC)
	prWatch := func(s *domain.OrchestratorState) int {
		return slices.IndexFunc(s.FollowUps, func(f domain.CarriedFollowUp) bool { return f.PR != "" })
	}
	for name, change := range map[string]func(*domain.OrchestratorState){
		"schedule":          func(s *domain.OrchestratorState) { s.Routines[0].Schedule = "often" },
		"time zone":         func(s *domain.OrchestratorState) { s.Routines[0].Timezone = "Mars/Base" },
		"a year of waiting": func(s *domain.OrchestratorState) { s.FollowUps[1-prWatch(s)].DueAt = &due },
		"no instruction":    func(s *domain.OrchestratorState) { s.FollowUps[0].Instruction = " " },
		"a user and a PR":   func(s *domain.OrchestratorState) { s.FollowUps[prWatch(s)].User = true },
		"PR watch limit":    func(s *domain.OrchestratorState) { s.Settings.PRWatchLimit = new(1000) },
		"done reports":      func(s *domain.OrchestratorState) { s.Settings.DoneReports = new("maybe") },
		"rules for no goal": func(s *domain.OrchestratorState) { s.Settings.Objective = new("") },
		"more watched PRs": func(s *domain.OrchestratorState) {
			s.Settings.PRWatchLimit = new(1)
			second := s.FollowUps[prWatch(s)]
			second.PR = "acme/web#8"
			s.FollowUps = append(s.FollowUps, second)
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := fullState(t)
			before, _ := r.state()
			bad := carried(t, before)
			bad.Settings.OrchestratorRules = new("Changed.")
			change(&bad)
			_, _, err := r.Replace(context.Background(), "proj", bad)
			var refusal *apierr.Error
			if !errors.As(err, &refusal) || refusal.Code != StateRefusedCode {
				t.Errorf("err = %v", err)
			}
			after, _ := r.state()
			sameState(t, "after the refusal", after, before)
		})
	}
}

func TestWhenAStateIsNotTaken(t *testing.T) {
	ctx := context.Background()
	for code, prepare := range map[string]func(*stateRig) domain.ProjectID{
		"PROJECT_NOT_FOUND":        func(*stateRig) domain.ProjectID { return "gone" },
		"ORCHESTRATOR_V2_REQUIRED": func(r *stateRig) domain.ProjectID { r.mode = domain.OrchestratorModeV1; return "proj" },
		"SESSION_MOVING": func(r *stateRig) domain.ProjectID {
			boss, err := r.store.CreateSession(ctx, domain.SessionRecord{ProjectID: "proj", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex, CreatedAt: r.now, UpdatedAt: r.now})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := r.store.SetSessionMoveStarted(ctx, boss.ID, "m1", r.now); err != nil {
				t.Fatal(err)
			}
			return "proj"
		},
	} {
		r := fullState(t)
		project := prepare(r)
		_, _, err := r.Replace(ctx, project, domain.OrchestratorState{Routines: []domain.CarriedRoutine{}})
		var refusal *apierr.Error
		if !errors.As(err, &refusal) || refusal.Code != code {
			t.Errorf("err = %v, want %s", err, code)
		}
		if got := r.routines(); len(got) != 2 {
			t.Errorf("%s: %d routines left", code, len(got))
		}
	}
}

// What moves is removed here in the write that records the move, and only then.
func TestAMoveTakesTheRoutinesAndFollowUpsAlong(t *testing.T) {
	ctx := context.Background()
	r := fullState(t)
	boss, err := r.store.CreateSession(ctx, domain.SessionRecord{ProjectID: "proj", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex, CreatedAt: r.now, UpdatedAt: r.now,
		Activity: domain.Activity{State: domain.ActivityExited, LastActivityAt: r.now}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.CreateReport(ctx, domain.ReportRecord{ID: "r1", SessionID: "proj-1", ProjectID: "proj", State: domain.ReportBlocked, Note: "Need a key.",
		CreatedAt: r.now, AvailableAt: r.now, RepeatCount: 1, DeliveryState: domain.ReportPending}); err != nil {
		t.Fatal(err)
	}
	move := domain.SessionMove{MoveID: "m1", OrgID: "org", SessionID: "c-boss", At: r.now}
	if ok, err := r.store.MarkOrchestratorMoved(ctx, boss.ID, move, r.now); err != nil || ok {
		t.Fatalf("marked %v, %v without a move in progress", ok, err)
	}
	if config, followUps := r.stored(); len(config.Routines) != 2 || len(followUps) != 3 {
		t.Fatalf("a move that did not happen left %d routines and %d follow-ups", len(config.Routines), len(followUps))
	}
	if _, err := r.store.SetSessionMoveStarted(ctx, boss.ID, "m1", r.now); err != nil {
		t.Fatal(err)
	}
	if ok, err := r.store.MarkOrchestratorMoved(ctx, boss.ID, move, r.now); err != nil || !ok {
		t.Fatal(ok, err)
	}
	config, followUps := r.stored()
	open := slices.DeleteFunc(followUps, func(f domain.OrchestratorFollowUp) bool { return f.Status != domain.FollowUpOpen })
	if len(config.Routines) != 0 || len(open) != 0 || config.OrchestratorRules != "Ask before merging." {
		t.Errorf("left %d routines, %d follow-ups and the rules %q", len(config.Routines), len(open), config.OrchestratorRules)
	}
	report, _, err := r.store.GetLatestReportBySession(ctx, "proj-1")
	if err != nil || report.DeliveryState != domain.ReportAbandoned {
		t.Errorf("the report nobody heard is %s, %v", report.DeliveryState, err)
	}
}

func TestAMatchedPRWatchArrivesAsWhatHappened(t *testing.T) {
	r := fullState(t)
	if ok, err := r.store.MatchPRWatch(context.Background(), "fu_pr", "merged by a teammate", "seen", r.now); err != nil || !ok {
		t.Fatal(ok, err)
	}
	state, _ := r.state()
	i := slices.IndexFunc(state.FollowUps, func(f domain.CarriedFollowUp) bool { return strings.HasPrefix(f.Instruction, "Announce it.") })
	if i < 0 || state.FollowUps[i].Kind != domain.FollowUpTimer || state.FollowUps[i].PR != "" || !strings.Contains(state.FollowUps[i].Instruction, "acme/web#7: merged by a teammate") {
		t.Errorf("follow-ups %+v", state.FollowUps)
	}
}
