package orchestratorevent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/prwatch"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	needs "github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
)

const workerPR = "acme/web#7"

// countedPRs is GitHub as the PR watcher sees it, counting the requests made.
type countedPRs struct {
	watchedPRs
	requests int
	threads  *ports.WatchedThreads
}

func (p *countedPRs) FetchWatchedThreads(_ context.Context, refs []domain.PRWatchRef, _ string) (ports.WatchedPRThreads, ports.WatchAllowance, error) {
	p.requests++
	if p.threads == nil {
		return nil, ports.WatchAllowance{}, nil
	}
	return ports.WatchedPRThreads{refs[0].Key(): *p.threads}, ports.WatchAllowance{}, nil
}

func (p *countedPRs) FetchWatchedPRs(ctx context.Context, refs []domain.PRWatchRef, spend func(ports.WatchAllowance) bool) (ports.WatchedPRs, error) {
	p.requests++
	return p.watchedPRs.FetchWatchedPRs(ctx, refs, spend)
}

type prRig struct {
	*flow
	github  *countedPRs
	watcher *prwatch.Watcher
	svc     *FollowUps
	h       *HealthLoop
	worker  domain.SessionID
	pr      domain.PullRequest
}

// newPRRig has a worker that opened acme/web#7, whose checks still run.
func newPRRig(t *testing.T) *prRig {
	t.Helper()
	r := &prRig{flow: newFlow(t), github: &countedPRs{}}
	r.editConfig(func(c *domain.ProjectConfig) {
		c.Identity = &domain.OrchestratorIdentity{Objective: "Fix issues", PRWatch: true}
	})
	r.watcher = prwatch.New(prwatch.Deps{Provider: r.github, Store: r.store, Now: func() time.Time { return r.now }})
	r.svc = r.followUps()
	r.svc.SetPRWatching(r.watcher.Baseline)
	r.h = r.healthLoop(domain.OrchestratorModeV2)
	r.settle(r.h)
	r.worker = r.session(domain.KindWorker)
	r.editWorker(func(s *domain.SessionRecord) {
		s.Metadata.Branch = "fix-7"
		s.AutoInjectCI, s.AutoInjectReview = true, true
	})
	r.pr = domain.PullRequest{URL: "https://github.com/acme/web/pull/7", SessionID: r.worker, Number: 7, HeadSHA: "one", Provider: "github", Host: "github.com", Repo: "acme/web"}
	r.observe(domain.CIPending, domain.ReviewNone, domain.MergeUnknown)
	return r
}

func (r *prRig) editWorker(edit func(*domain.SessionRecord)) {
	r.t.Helper()
	rec, ok, err := r.store.GetSession(r.ctx, r.worker)
	if err != nil || !ok {
		r.t.Fatalf("worker: %v %v", ok, err)
	}
	edit(&rec)
	if err := r.store.UpdateSession(r.ctx, rec); err != nil {
		r.t.Fatal(err)
	}
}

// observe stores what the SCM observer read of the worker's PR.
func (r *prRig) observe(ci domain.CIState, review domain.ReviewDecision, merge domain.Mergeability) {
	r.t.Helper()
	r.pr.CI, r.pr.Review, r.pr.Mergeability, r.pr.UpdatedAt = ci, review, merge, r.now
	if err := r.store.WriteSCMObservation(r.ctx, r.pr, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		r.t.Fatal(err)
	}
}

// look runs the watcher and the wakes it leads to, wait after the last look, and checks how many wakes there were so far.
func (r *prRig) look(wait time.Duration, wantWakes int, when string) {
	r.t.Helper()
	r.now = r.now.Add(wait)
	if err := r.watcher.Pass(r.ctx); err != nil {
		r.t.Fatal(err)
	}
	for range 3 {
		r.now = r.now.Add(time.Minute)
		r.settle(r.h)
	}
	if len(r.delivery.sent) != wantWakes {
		r.t.Fatalf("%s: %d wakes, want %d: %+v", when, len(r.delivery.sent), wantWakes, r.delivery.sent)
	}
}

func (r *prRig) lastWakeHas(want string) {
	r.t.Helper()
	if last := r.delivery.sent[len(r.delivery.sent)-1].message; !strings.Contains(last, want) {
		r.t.Fatalf("wake is missing %q:\n%s", want, last)
	}
}

func (r *prRig) watch(event domain.FollowUpEvent, by domain.FollowUpRequester, instruction string) domain.OrchestratorFollowUp {
	r.t.Helper()
	f, err := r.svc.Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), PR: workerPR, State: string(event), Instruction: instruction, RequestedBy: by})
	if err != nil {
		r.t.Fatal(err)
	}
	return f
}

func (r *prRig) openPRWatches() []domain.OrchestratorFollowUp {
	r.t.Helper()
	open, err := r.svc.List(r.ctx, r.orchestratorID(), false)
	if err != nil {
		r.t.Fatal(err)
	}
	var out []domain.OrchestratorFollowUp
	for _, f := range open {
		if f.ForPR() {
			out = append(out, f)
		}
	}
	return out
}

func TestOrchestratorWatchesOnAWorkersPRJoinItsTracking(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	auto := r.openPRWatches()
	if len(auto) != 1 || auto[0].MatchEvent != domain.PRWatchNeedsUser {
		t.Fatalf("watches = %+v, want the worker's PR followed once", auto)
	}
	own := domain.FollowUpRequestedByOrchestrator
	ci := r.watch(domain.PRWatchCIFinished, own, "send failures to the worker")
	again := r.watch(domain.PRWatchCIFinished, own, "send failures to the worker")
	push := r.watch(domain.PRWatchNewCommits, own, "test the new commit")
	if ci.ID != auto[0].ID || again.ID != ci.ID || push.ID != ci.ID {
		t.Fatalf("watches %s, %s, %s, want all to be %s", ci.ID, again.ID, push.ID, auto[0].ID)
	}
	if push.Instruction != "send failures to the worker\ntest the new commit" {
		t.Fatalf("instruction = %q", push.Instruction)
	}
	r.watch(domain.PRWatchClosed, own, "start the next task")
	if _, err := r.svc.Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), WorkerID: r.worker, State: "done", Instruction: "read the result", RequestedBy: own}); err != nil {
		t.Fatal(err)
	}
	if shown, err := r.svc.ListProject(r.ctx, "proj"); err != nil || len(shown) != 0 {
		t.Fatalf("shown to the user = %+v, %v; want none", shown, err)
	}
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "checks failed")
	r.pr.HeadSHA = "two"
	r.observe(domain.CIPending, domain.ReviewNone, domain.MergeUnknown)
	r.look(time.Minute, 0, "fix pushed")
	r.pr.Merged = true
	r.observe(domain.CIPassing, domain.ReviewNone, domain.MergeUnknown)
	r.look(time.Minute, 1, "merged")
	r.lastWakeHas("start the next task")
	if r.github.requests != 0 || len(r.openPRWatches()) != 0 {
		t.Fatalf("%d GitHub requests, open %+v; want neither", r.github.requests, r.openPRWatches())
	}
}

func TestAWorkersPRWakesOnceWhenAPersonHasToAct(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "red")
	r.pr.HeadSHA = "two"
	r.observe(domain.CIPending, domain.ReviewNone, domain.MergeUnknown)
	r.look(time.Minute, 0, "fixed")
	r.observe(domain.CIPassing, domain.ReviewNone, domain.MergeUnknown)
	r.look(time.Minute, 0, "green, GitHub still computing")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, 1, "approved")
	r.lastWakeHas("It is ready to merge: its checks passed, it is approved and nothing blocks it.")
	for range 5 {
		r.look(time.Hour, 1, "looked at again")
	}
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeUnknown)
	r.look(time.Minute, 1, "GitHub computing again")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, 1, "still the same")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeConflicting)
	r.look(time.Minute, 1, "conflict the worker handles")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, 2, "ready again")
	if r.github.requests != 0 {
		t.Fatalf("%d GitHub requests, want none", r.github.requests)
	}
}

func TestAWorkersPRThatNeedsApprovalIsToldForReviewAndForMerge(t *testing.T) {
	r := newPRRig(t)
	r.editWorker(func(s *domain.SessionRecord) { s.Activity.State = domain.ActivityActive })
	r.observe(domain.CIPassing, domain.ReviewRequired, domain.MergeBlocked)
	r.look(time.Minute, 0, "worker still busy")
	r.editWorker(func(s *domain.SessionRecord) { s.Activity.State = domain.ActivityIdle })
	r.look(time.Minute, 1, "needs a review")
	r.lastWakeHas("It is ready for review")
	r.observe(domain.CIFailing, domain.ReviewRequired, domain.MergeBlocked)
	r.look(time.Minute, 1, "a CI round")
	r.observe(domain.CIPassing, domain.ReviewRequired, domain.MergeBlocked)
	r.look(time.Minute, 1, "back to waiting for the same review")
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, 2, "approved")
	r.lastWakeHas("It is ready to merge")
}

func TestAStuckWorkersPRIsTold(t *testing.T) {
	r := newPRRig(t)
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "red")
	r.look(20*time.Minute, 0, "still within its time")
	r.look(needs.StuckAfter, 1, "idle on it")
	r.lastWakeHas("It looks stuck: its checks fail")
	r.look(time.Hour, 1, "still stuck")
}

func TestABlockedReportStandsForTheStuckPR(t *testing.T) {
	r := newPRRig(t)
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "red")
	r.report(r.worker, domain.ReportStuck, "CI needs a secret I can't set")
	r.look(time.Minute, 1, "blocked report")
	r.look(time.Hour, 1, "the PR says nothing new")
}

func TestABlockedReportBeforeTheProblemWasSeenStandsForIt(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	r.report(r.worker, domain.ReportStuck, "CI will fail without a secret I can't set")
	r.look(time.Minute, 1, "blocked report")
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 1, "red")
	r.look(time.Hour, 1, "the PR says nothing new")
}

func TestAWatchOnAWorkersPRIsRefusedWhilePRWatchingIsOff(t *testing.T) {
	r := newPRRig(t)
	r.svc = r.followUps()
	_, err := r.svc.Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), PR: workerPR, State: string(domain.PRWatchNeedsUser), Instruction: "x", RequestedBy: domain.FollowUpRequestedByUser})
	if err == nil || !strings.Contains(err.Error(), "PRs can't be watched now") {
		t.Fatalf("err = %v, want PR watching unavailable", err)
	}
}

func TestARefusedReplacementKeepsTheWatch(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	watch := r.openPRWatches()[0]
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatchLimit = 1 })
	other := watch
	other.ID, other.RelatedRef, other.MatchEvent, other.CreatedAt = domain.NewFollowUpID(), "acme/web#8", domain.PRWatchClosed, r.now
	r.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatchLimit = 2 })
	if _, err := r.store.CreateOrchestratorFollowUp(r.ctx, other); err != nil {
		t.Fatal(err)
	}
	r.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatchLimit = 1 })
	users := watch
	users.ID, users.RequestedBy, users.CreatedAt = domain.NewFollowUpID(), domain.FollowUpRequestedByUser, r.now
	if _, err := r.store.AttachNeedsUserWatch(r.ctx, users); err == nil {
		t.Fatal("replacement was accepted past the limit")
	}
	if got := r.followUp(watch.ID).Status; got != domain.FollowUpOpen {
		t.Fatalf("watch is %s after its replacement was refused, want open", got)
	}
}

func TestAnEndedWorkersPRWaitsForItsOpenComments(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ports.WatchedCIPassed,
		Needs: needs.Facts{Review: needs.ReviewApproved, Merge: needs.MergeMergeable, CommentsUnread: true}}
	r.github.threads = &ports.WatchedThreads{Actionable: 1, Read: 1, Total: 1}
	r.look(6*time.Minute, 0, "approved with an open comment")
	r.github.threads = &ports.WatchedThreads{Read: 1, Total: 1}
	r.look(6*time.Minute, 1, "the comment is resolved")
	r.lastWakeHas("It is ready to merge")
}

func TestANeedOutlivesTheWorker(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	watch := r.openPRWatches()[0]
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatch = false })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ports.WatchedCIFailed, CIRun: "1"}
	r.look(time.Minute, 0, "red just after the worker ended")
	if r.github.requests == 0 || r.openPRWatches()[0].ID != watch.ID {
		t.Fatalf("%d GitHub requests, watches %+v; want the same watch looked at on GitHub", r.github.requests, r.openPRWatches())
	}
	r.look(needs.ReleaseGrace, 1, "nobody took it over")
	r.lastWakeHas("no worker is on it any more")
}

func TestAWatchOnAPRNoWorkerIsOnStillPollsGitHub(t *testing.T) {
	r := newPRRig(t)
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ports.WatchedCIFailed, CIRun: "1"}
	r.watch(domain.PRWatchNewCommits, domain.FollowUpRequestedByOrchestrator, "test it again")
	r.watch(domain.PRWatchNeedsUser, domain.FollowUpRequestedByUser, "tell the user when it can merge")
	r.look(time.Hour, 0, "someone else's red PR")
	r.github.pr.HeadSHA = "two"
	r.look(time.Hour, 1, "pushed")
	r.lastWakeHas("test it again")
	r.github.pr.CI, r.github.pr.CIRun = ports.WatchedCIPassed, ""
	r.github.pr.Needs = needs.Facts{Review: needs.ReviewApproved, Merge: needs.MergeMergeable}
	r.look(time.Hour, 2, "ready")
	r.lastWakeHas("tell the user when it can merge")
}

func TestAUsersCIWatchOnAWorkersPRKeepsItsEvent(t *testing.T) {
	r := newPRRig(t)
	watch := r.watch(domain.PRWatchCIFinished, domain.FollowUpRequestedByUser, "tell the user whether CI passed")
	if shown, err := r.svc.ListProject(r.ctx, "proj"); err != nil || len(shown) != 1 || shown[0].ID != watch.ID {
		t.Fatalf("shown to the user = %+v, %v; want their watch only", shown, err)
	}
	r.look(time.Minute, 0, "checks running")
	if r.github.requests != 0 {
		t.Fatalf("%d GitHub requests while checks run, want none", r.github.requests)
	}
	r.observe(domain.CIPassing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 1, "CI finished")
	r.lastWakeHas("CI finished and passed.")
	if r.github.requests != 0 {
		t.Fatalf("%d GitHub requests for a pass, want none", r.github.requests)
	}
}

func TestAUsersCIWatchSetAgainOnAWorkersPRWaitsForANewResult(t *testing.T) {
	r := newPRRig(t)
	r.editWorker(func(s *domain.SessionRecord) { s.Activity.State = domain.ActivityActive })
	set := func() { r.watch(domain.PRWatchCIFinished, domain.FollowUpRequestedByUser, "tell the user about CI") }
	see := func(stored domain.CIState, ci, run string) {
		r.observe(stored, domain.ReviewNone, domain.MergeBlocked)
		r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ci, CIRun: run}
	}
	see(domain.CIFailing, ports.WatchedCIFailed, "1")
	set()
	r.look(5*time.Minute, 1, "first failure")
	set()
	r.look(5*time.Minute, 1, "same failure again")
	see(domain.CIPending, ports.WatchedCIPending, "")
	r.look(5*time.Minute, 1, "a rerun that started")
	see(domain.CIFailing, ports.WatchedCIFailed, "2")
	r.look(5*time.Minute, 2, "a rerun that failed on the same commit")
	set()
	r.look(5*time.Minute, 2, "same failed rerun again")
	see(domain.CIPassing, ports.WatchedCIPassed, "")
	r.look(5*time.Minute, 3, "a rerun that passed")
}

func TestWatchesSetBeforeAWorkerTookThePRAreFolded(t *testing.T) {
	r := newPRRig(t)
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ports.WatchedCIPending}
	old := r.watch(domain.PRWatchCIFinished, domain.FollowUpRequestedByOrchestrator, "review it when green")
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = false })
	r.observe(domain.CIFailing, domain.ReviewNone, domain.MergeBlocked)
	r.look(time.Minute, 0, "red, with a worker on it")
	open := r.openPRWatches()
	if len(open) != 1 || open[0].MatchEvent != domain.PRWatchNeedsUser || open[0].Instruction != "review it when green" || r.followUp(old.ID).Status != domain.FollowUpSatisfied {
		t.Fatalf("open %+v, old %s; want one needs_user watch with the old instruction", open, r.followUp(old.ID).Status)
	}
}

func TestAReviewOnlyWorkerLeavesWatchesAlone(t *testing.T) {
	r := newPRRig(t)
	r.editWorker(func(s *domain.SessionRecord) { s.AutoInjectCI, s.AutoInjectReview = false, false })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one"}
	if f := r.watch(domain.PRWatchAddressed, domain.FollowUpRequestedByOrchestrator, "review it again"); f.MatchEvent != domain.PRWatchAddressed {
		t.Fatalf("event = %s, want addressed kept on someone else's PR", f.MatchEvent)
	}
	r.look(time.Minute, 0, "waiting for the author")
	if open := r.openPRWatches(); len(open) != 1 {
		t.Fatalf("watches = %+v, want only the review's", open)
	}
}

func TestAnInstructionThatNoLongerFitsIsRefusedAndNothingIsLost(t *testing.T) {
	r := newPRRig(t)
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	long := strings.Repeat("a", domain.MaxReportTextCharacters-10)
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ports.WatchedCIPending}
	early := r.watch(domain.PRWatchNewCommits, domain.FollowUpRequestedByOrchestrator, "test the new commit")
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = false })
	joined := r.watch(domain.PRWatchNeedsUser, domain.FollowUpRequestedByOrchestrator, long)
	_, err := r.svc.Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), PR: workerPR, State: string(domain.PRWatchCIFinished), Instruction: "send failures to the worker", RequestedBy: domain.FollowUpRequestedByOrchestrator})
	if err == nil || !strings.Contains(err.Error(), "over 1000 characters") {
		t.Fatalf("err = %v, want the limit", err)
	}
	r.look(time.Minute, 0, "checks running")
	if got := r.followUp(joined.ID); got.Status != domain.FollowUpOpen || got.Instruction != long {
		t.Fatalf("watch = %+v, want it unchanged", got)
	}
	if got := r.followUp(early.ID); got.Status != domain.FollowUpOpen {
		t.Fatalf("earlier watch is %s, want it kept open", got.Status)
	}
	r.pr.HeadSHA = "two"
	r.observe(domain.CIPending, domain.ReviewNone, domain.MergeUnknown)
	r.look(time.Minute, 1, "pushed")
	r.lastWakeHas("test the new commit")
}

func TestCommentsLeftAfterTheWorkerEndedAreFound(t *testing.T) {
	r := newPRRig(t)
	r.observe(domain.CIPassing, domain.ReviewApproved, domain.MergeMergeable)
	r.look(time.Minute, 1, "ready to merge")
	r.look(time.Minute, 1, "told once")
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", UpdatedAt: "1", CI: ports.WatchedCIPassed,
		Needs: needs.Facts{Review: needs.ReviewApproved, Merge: needs.MergeMergeable, CommentsUnread: true}}
	r.github.threads = &ports.WatchedThreads{}
	r.look(time.Minute, 1, "worker ended")
	before := r.github.requests
	r.look(10*time.Minute, 1, "nothing changed")
	if got := r.github.requests - before; got != 1 {
		t.Fatalf("%d requests for an unchanged PR, want no thread read", got)
	}
	r.github.pr.UpdatedAt, r.github.threads = "2", &ports.WatchedThreads{Total: 1, Read: 1, Actionable: 1}
	r.look(10*time.Minute, 2, "a reviewer commented")
	r.lastWakeHas("review comments are still open, and no worker is on it any more")
}

func TestCommentsLeftJustBeforeTheWorkerEndedAreToldAfterTheGrace(t *testing.T) {
	r := newPRRig(t)
	r.look(time.Minute, 0, "checks running")
	r.editWorker(func(s *domain.SessionRecord) { s.IsTerminated = true })
	r.github.pr = ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", UpdatedAt: "1", CI: ports.WatchedCIPending, Needs: needs.Facts{CommentsUnread: true}}
	r.github.threads = &ports.WatchedThreads{Total: 1, Read: 1, Actionable: 1}
	r.look(time.Minute, 0, "within the grace")
	r.look(needs.ReleaseGrace, 1, "nobody took it over")
	r.lastWakeHas("review comments are still open")
}
