package report

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// ReportInterruptWindow is the durable per-worker urgent interruption limit.
const ReportInterruptWindow = 3 * time.Minute

// OrchestratorBusyRetry is how long a batch refused with ErrOrchestratorBusy
// waits before its next delivery attempt.
const OrchestratorBusyRetry = 30 * time.Second

// DefaultMaxDeliveryAttempts is the upper bound on delivery attempts for a
// report batch before transitioning it to a terminal failed state.
const DefaultMaxDeliveryAttempts = 10

// DefaultReportExpiry is the time-based backstop after which an undelivered
// report batch transitions to a terminal failed state.
const DefaultReportExpiry = 24 * time.Hour

// ErrReportDeliveryModeUnsupported reports a target without semantic delivery.
var ErrReportDeliveryModeUnsupported = errors.New("report delivery requires a semantic conversation")

// ErrOrchestratorBusy marks a Submit refused because the orchestrator cannot
// take the batch right now — its composer holds the operator's unsent draft —
// and should be retried later rather than immediately.
var ErrOrchestratorBusy = errors.New("orchestrator cannot take reports right now")

// ErrUnacknowledgedDelivery reports a delivery where the prompt was submitted to
// the agent runtime, but acceptance confirmation was not observed.
var ErrUnacknowledgedDelivery = errors.New("prompt submission was not observed")

// ErrDeliveryWithdrawn marks a wake whose queued message was cancelled before the agent saw it.
var ErrDeliveryWithdrawn = errors.New("the report's message was cancelled before it was sent")

// ErrDeliveryUnclear marks a recorded wake that ended without showing whether the agent got it. Sending it again could run it twice.
var ErrDeliveryUnclear = errors.New("it is unknown whether the agent got the report")

// ErrFailureNotSaved marks a failed batch whose reports could not be marked failed, so they stay claimed until a restart.
var ErrFailureNotSaved = errors.New("could not mark the reports failed")

func isUnacknowledged(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, ErrUnacknowledgedDelivery) || strings.Contains(err.Error(), "prompt submission was not observed")
}

// DeliveryStore is the durable report scheduling and routing boundary.
type DeliveryStore interface {
	ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error)
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	ListPendingReportSchedule(context.Context, int64) ([]domain.ReportRecord, error)
	ListPendingReportsOfDoneProjects(context.Context) ([]domain.ReportRecord, error)
	ClaimPendingReportBatch(context.Context, domain.ReportLane, string, time.Time) ([]domain.ReportRecord, error)
	AcknowledgeReportBatch(context.Context, domain.ProjectID, string, time.Time, string) (int, error)
	ReleaseReportBatch(context.Context, domain.ProjectID, string, time.Time, string) (int, error)
	DeferReportBatch(context.Context, domain.ProjectID, string, time.Time, string) (int, error)
	SetAsideReportBatch(context.Context, domain.ProjectID, string, string) (int, error)
	FailReportBatch(context.Context, domain.ProjectID, string, time.Time, string) (int, error)
	RetryUnacknowledgedReportBatch(context.Context, domain.ProjectID, string, time.Time, int, string) (int, error)
	AcquireReportInterrupt(context.Context, domain.SessionID, time.Time, time.Duration) (bool, time.Time, error)
}

// Delivery submits accepted semantic context and interrupts active work.
type Delivery interface {
	Submit(context.Context, domain.SessionID, string, string) (string, error)
	Interrupt(context.Context, domain.SessionID) error
}

// Coordinator delivers durable report batches to active orchestrators.
type Coordinator struct {
	store               DeliveryStore
	delivery            Delivery
	now                 func() time.Time
	newToken            func() string
	retryDelay          time.Duration
	maxDeliveryAttempts int
	expiry              time.Duration
	onBatchFailed       func(context.Context, PreparedBatch, error)
	held                func(context.Context, domain.ProjectID) bool
	artifactDir         func(domain.SessionID) string
	failureSeq          map[domain.ReportLane]int
	failureAckedSeq     map[domain.ReportLane]int
	wake                chan struct{}
	mu                  sync.Mutex
	// earlyHold pauses early flush for a project whose last attempt, early or
	// due, left its batch pending (busy orchestrator, failed submit, or coalesced
	// stuck deferral). Those deferrals cannot move a done row's later settlement
	// deadline, and early flush does not wait for a retry time, so without the
	// hold every wake would retry at once. Guarded by mu.
	earlyHold map[domain.ReportLane]time.Time
	// started prevents immediate retries of batches recovered after restart.
	started  time.Time
	events   DueEventSource
	composer WakeComposer
}

// DueEvent is a scheduled wake, such as a follow-up timer, that is due and goes out with the next message.
type DueEvent struct {
	Key  string
	Text string
	// Why says in one line why this event woke the orchestrator.
	Why string
	// Commit runs once the event's message is accepted into turnID.
	Commit func(ctx context.Context, turnID string) error
}

// WakeTrigger is what opened a wake that is not a report batch.
type WakeTrigger struct {
	Kind domain.WakeTriggerKind
	Ref  string
	// Routines are the names of the routines that opened it.
	Routines []string
	// Why says in one line why the orchestrator woke; Text is the event's own message.
	Why  string
	Text string
	// Facts are what the user must hear if the orchestrator ends the wake without an outcome.
	Facts []string
}

// WakeInput is everything one wake delivers.
type WakeInput struct {
	ProjectID domain.ProjectID
	Trigger   WakeTrigger
	Batch     PreparedBatch
	Events    []DueEvent
	UserTurn  bool
	// DeliveryID is the delivery's idempotency key; a retry of the same delivery keeps its wake key.
	DeliveryID string
}

// Wake is a rendered V2 wake.
type Wake struct {
	Key   string
	Text  string
	Input WakeInput
	// Target is the orchestrator a user's turn went to.
	Target domain.SessionID
}

// WakeComposer renders V2 wakes through one builder and records each delivered one.
type WakeComposer interface {
	// ComposeWake renders a wake; false leaves the coordinator's own text, as in V1.
	ComposeWake(ctx context.Context, in WakeInput) (Wake, bool)
	// WakeDelivered records a wake the orchestrator accepted. It must not call the coordinator.
	WakeDelivered(ctx context.Context, w Wake, target domain.SessionID, turnID string)
}

// SetWakeComposer makes V2 wakes render through composer.
func (c *Coordinator) SetWakeComposer(composer WakeComposer) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.composer = composer
}

func (c *Coordinator) composeWake(ctx context.Context, in WakeInput) (Wake, bool) {
	if c.composer == nil {
		return Wake{}, false
	}
	return c.composer.ComposeWake(ctx, in)
}

func (c *Coordinator) wakeDelivered(ctx context.Context, w Wake, ok bool, target domain.SessionID, turnID string) {
	if ok && c.composer != nil {
		c.composer.WakeDelivered(ctx, w, target, turnID)
	}
}

// DueEventSource lists a project's scheduled wakes that are due at a time.
type DueEventSource interface {
	DueEvents(ctx context.Context, projectID domain.ProjectID, at time.Time) ([]DueEvent, error)
}

// SetEventSource makes every message to a project's orchestrator carry the wakes due by then.
func (c *Coordinator) SetEventSource(src DueEventSource) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.events = src
}

func (c *Coordinator) dueEvents(ctx context.Context, lane domain.ReportLane) []DueEvent {
	if c.events == nil || lane.Target != "" {
		return nil
	}
	events, err := c.events.DueEvents(ctx, lane.ProjectID, c.now().UTC())
	if err != nil {
		return nil
	}
	return events
}

func withDueEvents(events []DueEvent, text string) (string, []string) {
	parts := make([]string, 0, len(events)+1)
	keys := make([]string, 0, len(events))
	for _, e := range events {
		parts = append(parts, e.Text)
		keys = append(keys, e.Key)
	}
	if text != "" {
		parts = append(parts, text)
	}
	return strings.Join(parts, "\n\n"), keys
}

// deliveryKey is one delivery identity for a set of parts, in any order, that a terminal delivery id accepts.
func deliveryKey(parts ...string) string {
	var kept []string
	for _, p := range parts {
		if p != "" {
			kept = append(kept, p)
		}
	}
	if len(kept) == 1 && validDeliveryKey(kept[0]) {
		return kept[0]
	}
	slices.Sort(kept)
	sum := sha256.Sum256([]byte(strings.Join(kept, "\x00")))
	return "delivery:" + hex.EncodeToString(sum[:16])
}

func validDeliveryKey(key string) bool {
	if key == "" || len(key) > 128 {
		return false
	}
	for _, r := range key {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != ':' && r != '-' && r != '_' {
			return false
		}
	}
	return true
}

func commitDueEvents(ctx context.Context, events []DueEvent, turnID string) {
	for _, e := range events {
		if e.Commit != nil {
			_ = e.Commit(ctx, turnID)
		}
	}
}

// CoordinatorDeps configures durable scheduling and delivery.
type CoordinatorDeps struct {
	Store               DeliveryStore
	Delivery            Delivery
	Now                 func() time.Time
	NewToken            func() string
	RetryDelay          time.Duration
	MaxDeliveryAttempts int
	Expiry              time.Duration
	// OnBatchFailed is notified when a report batch transitions to the terminal
	// failed state. It executes under the coordinator mutex; implementations
	// must not call Coordinator methods or perform blocking operations.
	OnBatchFailed func(context.Context, PreparedBatch, error)
	// Held reports a project whose orchestrator is paused: its reports wait and nothing wakes it.
	Held func(context.Context, domain.ProjectID) bool
	// ArtifactDir is a session's artifact directory. With it, a routine worker's text artifacts are read into its done report.
	ArtifactDir func(domain.SessionID) string
}

// NewCoordinator constructs an idle report delivery coordinator.
func NewCoordinator(d CoordinatorDeps) *Coordinator {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.NewToken == nil {
		d.NewToken = uuid.NewString
	}
	if d.RetryDelay <= 0 {
		d.RetryDelay = 5 * time.Second
	}
	if d.MaxDeliveryAttempts <= 0 {
		d.MaxDeliveryAttempts = DefaultMaxDeliveryAttempts
	}
	if d.Expiry == 0 {
		d.Expiry = DefaultReportExpiry
	} else if d.Expiry < 0 {
		d.Expiry = 0
	}
	return &Coordinator{
		store:               d.Store,
		delivery:            d.Delivery,
		now:                 d.Now,
		newToken:            d.NewToken,
		retryDelay:          d.RetryDelay,
		maxDeliveryAttempts: d.MaxDeliveryAttempts,
		expiry:              d.Expiry,
		onBatchFailed:       d.OnBatchFailed,
		held:                d.Held,
		artifactDir:         d.ArtifactDir,
		failureSeq:          make(map[domain.ReportLane]int),
		failureAckedSeq:     make(map[domain.ReportLane]int),
		wake:                make(chan struct{}, 1),
		earlyHold:           make(map[domain.ReportLane]time.Time),
		started:             d.Now().UTC(),
	}
}

// Exclusive runs fn with delivery paused, so nothing is claimed while fn runs. fn must not call the coordinator except Wake.
// Waiting for a delivery in progress ends with ctx.
func (c *Coordinator) Exclusive(ctx context.Context, fn func()) error {
	locked := make(chan struct{})
	go func() {
		c.mu.Lock()
		close(locked)
	}()
	select {
	case <-locked:
	case <-ctx.Done():
		go func() {
			<-locked
			c.mu.Unlock()
		}()
		return ctx.Err()
	}
	defer c.mu.Unlock()
	fn()
	return nil
}

// Wake asks the coordinator to inspect durable scheduling state.
func (c *Coordinator) Wake() {
	if c == nil {
		return
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// SessionActivityChanged wakes the coordinator when a session stops working:
// its activity left active or it was terminated. That is the moment a pending
// done batch may become eligible for an early flush. The wake is non-blocking.
func (c *Coordinator) SessionActivityChanged(state domain.ActivityState, terminated bool) {
	if terminated || state != domain.ActivityActive {
		c.Wake()
	}
}

// Start runs delivery until ctx is cancelled and returns its completion signal.
func (c *Coordinator) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() { defer close(done); c.run(ctx) }()
	return done
}

func (c *Coordinator) run(ctx context.Context) {
	for {
		delay, err := c.RunDue(ctx)
		if err != nil {
			delay = c.retryDelay
		}
		if delay < 0 {
			delay = time.Hour
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				<-timer.C
			}
			return
		case <-c.wake:
			if !timer.Stop() {
				<-timer.C
			}
		case <-timer.C:
		}
	}
}

// RunDue performs bounded due delivery and returns the delay until the next
// durable deadline. A pending done batch is flushed before its settlement
// deadline once no other worker of its project is still working (see
// nextEarlyFlush). Tests call it directly with fake time.
func (c *Coordinator) RunDue(ctx context.Context) (time.Duration, error) {
	if c == nil || c.store == nil || c.delivery == nil {
		return -1, errors.New("report coordinator dependencies are required")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	heldThisPass := map[domain.ProjectID]bool{}
	for {
		pending, err := c.store.ListPendingReportSchedule(ctx, 1)
		if err != nil {
			return c.retryDelay, err
		}
		if len(pending) == 0 {
			clear(c.earlyHold)
			return -1, nil
		}
		now := c.now().UTC()
		lane := pending[0].Lane()
		if pending[0].AvailableAt.After(now) {
			delay := pending[0].AvailableAt.Sub(now)
			early, ok, wait, err := c.nextEarlyFlush(ctx, now)
			if err != nil {
				return c.retryDelay, err
			}
			if !ok {
				if wait > 0 && wait < delay {
					delay = wait
				}
				return delay, nil
			}
			lane = early
		}
		if lane.Target == "" && c.isHeld(ctx, lane.ProjectID) {
			if heldThisPass[lane.ProjectID] {
				return c.retryDelay, errors.Errorf("held reports of paused project %s are still due", lane.ProjectID)
			}
			heldThisPass[lane.ProjectID] = true
			if err := c.holdLane(ctx, lane); err != nil {
				return c.retryDelay, err
			}
			continue
		}
		// Held until a batch of the lane is delivered (see deliverLane).
		c.earlyHold[lane] = now.Add(OrchestratorBusyRetry)
		if err := c.deliverLane(ctx, lane); err != nil {
			return c.retryDelay, err
		}
	}
}

// nextEarlyFlush returns a lane whose pending done batch may be delivered
// before its settlement deadline, or the shortest remaining debounce or hold
// among lanes that only wait for time. Lanes whose other workers are still
// working wait for an activity wake or the deadline.
func (c *Coordinator) nextEarlyFlush(ctx context.Context, now time.Time) (domain.ReportLane, bool, time.Duration, error) {
	pending, err := c.store.ListPendingReportsOfDoneProjects(ctx)
	if err != nil {
		return domain.ReportLane{}, false, 0, err
	}
	var lanes []domain.ReportLane
	byLane := map[domain.ReportLane][]domain.ReportRecord{}
	for _, report := range pending {
		if _, seen := byLane[report.Lane()]; !seen {
			lanes = append(lanes, report.Lane())
		}
		byLane[report.Lane()] = append(byLane[report.Lane()], report)
	}
	for lane := range c.earlyHold {
		if _, pending := byLane[lane]; !pending {
			delete(c.earlyHold, lane)
		}
	}
	var wait time.Duration
	for _, lane := range lanes {
		first := byLane[lane][0]
		if !claimsDone(byLane[lane]) {
			// The next claim would take another batch first, for example one
			// deferred until a retry time. It goes out when it is due.
			continue
		}
		flushAt, ok, err := c.earlyFlushAt(ctx, lane, byLane[lane])
		if err != nil {
			return domain.ReportLane{}, false, 0, err
		}
		if !ok {
			continue
		}
		if hold := c.earlyHold[lane]; hold.After(flushAt) {
			flushAt = hold
		}
		// A V2 gather window is a promise to the orchestrator: an early flush
		// never wakes it before the window closes.
		if gather := gatherDeadline(byLane[lane]); gather.After(flushAt) {
			flushAt = gather
		}
		// Only the original done settlement deadline may be shortened. An
		// attempted batch's earlier urgent row can hold a longer retry time.
		if first.DeliveryBatchID != "" && (first.State != domain.ReportDone || first.AvailableAt.After(first.SettlementDeadline)) && first.AvailableAt.After(flushAt) {
			flushAt = first.AvailableAt
		}
		// A batch that was already attempted may wait for a retry time that a
		// done row cannot store, so after a restart it waits out a full retry.
		if retry := c.started.Add(OrchestratorBusyRetry); first.DeliveryBatchID != "" && retry.After(flushAt) {
			flushAt = retry
		}
		if !flushAt.After(now) {
			return lane, true, 0, nil
		}
		if d := flushAt.Sub(now); wait == 0 || d < wait {
			wait = d
		}
	}
	return domain.ReportLane{}, false, wait, nil
}

func (c *Coordinator) isHeld(ctx context.Context, projectID domain.ProjectID) bool {
	return c.held != nil && c.held(ctx, projectID)
}

type reportHolder interface {
	HoldPendingProjectReports(ctx context.Context, projectID domain.ProjectID) (int, error)
}

func (c *Coordinator) holdLane(ctx context.Context, lane domain.ReportLane) error {
	holder, ok := c.store.(reportHolder)
	if !ok {
		return errors.New("report store cannot hold reports for a paused orchestrator")
	}
	n, err := holder.HoldPendingProjectReports(ctx, lane.ProjectID)
	if err == nil && n == 0 {
		err = errors.Errorf("no pending reports of paused project %s to hold", lane.ProjectID)
	}
	return err
}

// claimsDone reports whether the next claim for a project takes a done report.
// pending holds the project's pending reports in claim order: the first one
// names the batch a claim takes, and unbatched reports join a new batch.
func claimsDone(pending []domain.ReportRecord) bool {
	for _, report := range pending {
		if report.DeliveryBatchID == pending[0].DeliveryBatchID && settlesDone(report) {
			return true
		}
	}
	return false
}

// gatherDeadline is the latest V2 gather window among a lane's pending reports.
func gatherDeadline(pending []domain.ReportRecord) time.Time {
	var deadline time.Time
	for _, report := range pending {
		if report.FilterReason == domain.ReportReasonGather && report.AvailableAt.After(deadline) {
			deadline = report.AvailableAt
		}
	}
	return deadline
}

// settlesDone excludes a done the V2 filter set to ride along.
func settlesDone(report domain.ReportRecord) bool {
	return report.State == domain.ReportDone && report.FilterDecision != domain.ReportFilterRideAlong
}

// earlyFlushAt reports when a lane's pending done batch may flush early.
// Live workers of the lane that are active or provisioning hold the batch
// unless they have already reported done. Without a live recipient the batch
// keeps its deadline, so no retry loop starts early.
func (c *Coordinator) earlyFlushAt(ctx context.Context, lane domain.ReportLane, pending []domain.ReportRecord) (time.Time, bool, error) {
	if _, ok, err := c.recipient(ctx, lane); err != nil || !ok {
		return time.Time{}, false, err
	}
	recs, err := c.store.ListSessions(ctx, lane.ProjectID)
	if err != nil {
		return time.Time{}, false, err
	}
	reporters := map[domain.SessionID]bool{}
	var settled time.Time
	for _, report := range pending {
		if !settlesDone(report) {
			continue
		}
		reporters[report.SessionID] = true
		if report.CreatedAt.After(settled) {
			settled = report.CreatedAt
		}
	}
	// A subagent's result waits only for its siblings.
	fromSubagents := 0
	for _, rec := range recs {
		if reporters[rec.ID] && rec.Kind == domain.KindSubagent {
			fromSubagents++
		}
	}
	subagentsOnly := fromSubagents == len(reporters)
	for _, rec := range recs {
		if rec.IsTaskPreparation || rec.IsTabChat() || (rec.Kind != domain.KindWorker || subagentsOnly) && rec.Kind != domain.KindSubagent {
			continue
		}
		if rec.ParentSessionID != lane.Target && (lane.Target != "" || rec.Kind == domain.KindSubagent) {
			continue
		}
		if !rec.IsTerminated && (rec.Activity.State == domain.ActivityActive || rec.ProvisionState.IsProvisioning()) {
			if !reporters[rec.ID] {
				return time.Time{}, false, nil
			}
			continue
		}
		stopped := rec.Activity.LastActivityAt
		if subagentsOnly && !reporters[rec.ID] {
			// One that just stopped is about to report too.
			stopped = stopped.Add(2 * domain.SubagentFlushDebounce)
		}
		if stopped.After(settled) {
			settled = stopped
		}
	}
	if subagentsOnly {
		return settled.Add(domain.SubagentFlushDebounce), true, nil
	}
	return settled.Add(domain.ReportEarlyFlushDebounce), true, nil
}

func (c *Coordinator) deliverLane(ctx context.Context, lane domain.ReportLane) error {
	batch, err := c.claim(ctx, lane)
	if err != nil || len(batch.Reports) == 0 {
		return err
	}
	target, ok, err := c.recipient(ctx, lane)
	if err != nil {
		return c.release(ctx, batch, err)
	}
	// A subagent's result is its parent's business: it waits for the parent, not the orchestrator.
	if !ok || (lane.Target != "" && target.ID != lane.Target && batch.fromSubagent()) {
		return c.awaitRecipient(ctx, lane, batch)
	}
	return c.deliverTo(ctx, lane, batch, target)
}

func (c *Coordinator) awaitRecipient(ctx context.Context, lane domain.ReportLane, batch PreparedBatch) error {
	_, err := c.store.DeferReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC().Add(c.backoffDelay(batch)), fmt.Sprintf("project %s has no active orchestrator", lane.ProjectID))
	return err
}

func (c *Coordinator) deliverTo(ctx context.Context, lane domain.ReportLane, batch PreparedBatch, target domain.SessionRecord) error {
	// Terminal orchestrators queue typed input during a turn, and a Ctrl-C
	// there cancels the running turn or a prompt that was just submitted, so
	// stuck reports are delivered to them like any other report.
	if len(batch.stuckWorkers()) > 0 && domain.NormalizeSessionMode(target.Mode) == domain.SessionModeChat {
		interrupted := false
		var nextInterrupt time.Time
		for _, worker := range batch.stuckWorkers() {
			acquired, next, acquireErr := c.store.AcquireReportInterrupt(ctx, worker, c.now().UTC(), ReportInterruptWindow)
			if acquireErr != nil {
				return c.release(ctx, batch, acquireErr)
			}
			if acquired {
				if !interrupted {
					if interruptErr := c.delivery.Interrupt(ctx, target.ID); interruptErr != nil {
						return c.release(ctx, batch, interruptErr)
					}
					interrupted = true
				}
			} else if nextInterrupt.IsZero() || next.Before(nextInterrupt) {
				nextInterrupt = next
			}
		}
		if !interrupted && !batch.hasState(domain.ReportNeedsInput) {
			if c.isExpired(ctx, batch) {
				return c.fail(ctx, batch, errors.New("repeated stuck report expired"))
			}
			_, deferErr := c.store.DeferReportBatch(ctx, batch.ProjectID, batch.Token, nextInterrupt, "repeated stuck report coalesced inside interrupt window")
			return deferErr
		}
	}
	events := c.dueEvents(ctx, lane)
	message, keys := withDueEvents(events, batch.Render())
	var wake Wake
	composed := false
	delivery := deliveryKey(append(keys, batch.IdempotencyKey())...)
	rerouted := lane.Target != "" && target.ID != lane.Target && target.Kind == domain.KindOrchestrator && !batch.fromSubagent()
	if lane.Target == "" || rerouted {
		if wake, composed = c.composeWake(ctx, WakeInput{ProjectID: lane.ProjectID, Trigger: WakeTrigger{Kind: domain.WakeTriggerWorkerReport}, Batch: batch, Events: events, DeliveryID: delivery}); composed {
			message = wake.Text
		}
	} else if target.Kind == domain.KindOrchestrator && batch.fromSubagent() {
		if wake, composed = c.composeWake(ctx, WakeInput{ProjectID: lane.ProjectID, Trigger: WakeTrigger{Kind: domain.WakeTriggerSubagent}, Batch: batch, Events: events, DeliveryID: delivery}); composed {
			message = wake.Text
		}
	}
	turnID, err := c.delivery.Submit(ctx, target.ID, message, delivery)
	if errors.Is(err, ErrReportDeliveryModeUnsupported) && target.ID == lane.Target {
		if batch.fromSubagent() {
			return c.awaitRecipient(ctx, lane, batch)
		}
		orchestrator, found, lookupErr := c.activeOrchestrator(ctx, lane.ProjectID)
		switch {
		case lookupErr != nil:
			return c.release(ctx, batch, lookupErr)
		case !found:
			return c.awaitRecipient(ctx, lane, batch)
		case orchestrator.ID != target.ID:
			return c.deliverTo(ctx, lane, batch, orchestrator)
		}
	}
	if err != nil {
		if errors.Is(err, ErrOrchestratorBusy) {
			if c.isExpired(ctx, batch) {
				return c.fail(ctx, batch, err)
			}
			// Released, the batch would stay the earliest due and every retry would
			// stop RunDue before any other lane's reports. Back off instead.
			_, deferErr := c.store.DeferReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC().Add(OrchestratorBusyRetry), err.Error())
			return deferErr
		}
		if errors.Is(err, ErrDeliveryWithdrawn) && lane.Target == "" {
			commitDueEvents(ctx, events, "")
			_, setAsideErr := c.store.SetAsideReportBatch(ctx, batch.ProjectID, batch.Token, err.Error())
			return setAsideErr
		}
		if errors.Is(err, ErrDeliveryWithdrawn) || errors.Is(err, ErrDeliveryUnclear) {
			commitDueEvents(ctx, events, "")
			return c.fail(ctx, batch, err)
		}
		return c.retryLater(ctx, batch, err)
	}
	commitDueEvents(ctx, events, turnID)
	nAcked, err := c.store.AcknowledgeReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC(), turnID)
	if err != nil {
		return err
	}
	c.wakeDelivered(ctx, wake, composed, target.ID, turnID)
	if nAcked > 0 && batch.UndeliveredReports > 0 && batch.FailureCheckpoint > c.failureAckedSeq[lane] {
		c.failureAckedSeq[lane] = batch.FailureCheckpoint
	}
	// Accepted, so a separate pending batch need not wait out the hold.
	delete(c.earlyHold, lane)
	return nil
}

func (c *Coordinator) recipient(ctx context.Context, lane domain.ReportLane) (domain.SessionRecord, bool, error) {
	if lane.Target != "" {
		rec, found, err := c.store.GetSession(ctx, lane.Target)
		if err != nil {
			return domain.SessionRecord{}, false, err
		}
		if found && !rec.IsTerminated && rec.Activity.State != domain.ActivityExited {
			return rec, true, nil
		}
	}
	return c.activeOrchestrator(ctx, lane.ProjectID)
}

func (c *Coordinator) activeOrchestrator(ctx context.Context, projectID domain.ProjectID) (domain.SessionRecord, bool, error) {
	recs, err := c.store.ListSessions(ctx, projectID)
	if err != nil {
		return domain.SessionRecord{}, false, err
	}
	selected, ok := newestOrchestrator(recs)
	return selected, ok, nil
}

func newestOrchestrator(recs []domain.SessionRecord) (domain.SessionRecord, bool) {
	var selected domain.SessionRecord
	for _, rec := range recs {
		if rec.Kind != domain.KindOrchestrator || rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
			continue
		}
		if selected.ID == "" || rec.CreatedAt.After(selected.CreatedAt) {
			selected = rec
		}
	}
	return selected, selected.ID != ""
}

// PreparedBatch is a token-fenced durable batch awaiting acceptance.
type PreparedBatch struct {
	ProjectID          domain.ProjectID
	Target             domain.SessionID
	Token              string
	ID                 string
	Reports            []domain.ReportRecord
	UndeliveredReports int
	FailureCheckpoint  int
	// FollowUps holds, by report id, instructions of the watches each report fired.
	FollowUps map[string][]domain.OrchestratorFollowUp
	// wake is set when a V2 composer rendered the batch for a user's message.
	wake *Wake
}

func (c *Coordinator) claim(ctx context.Context, lane domain.ReportLane) (PreparedBatch, error) {
	token := c.newToken()
	reports, err := c.store.ClaimPendingReportBatch(ctx, lane, token, c.now().UTC())
	for i := range reports {
		session, found, lookupErr := c.store.GetSession(ctx, reports[i].SessionID)
		if lookupErr == nil && found {
			reports[i].SessionDisplayName = strings.TrimSpace(session.DisplayName)
			reports[i].FromSubagent = session.Kind == domain.KindSubagent
			reports[i].SessionHidden = session.RequestedOutput == domain.RequestedOutputRoutine
			if reports[i].SessionHidden && reports[i].State == domain.ReportDone {
				dirs := []string{c.sessionArtifactDir(session)}
				if parent, ok, err := c.store.GetSession(ctx, session.ParentSessionID); err == nil && ok && parent.Kind == domain.KindOrchestrator {
					dirs = append(dirs, c.sessionArtifactDir(parent))
				}
				reports[i].RoutineResult = routineResult(dirs, reports[i].Outputs)
			}
		}
	}
	batchID := ""
	var followUps map[string][]domain.OrchestratorFollowUp
	if len(reports) > 0 {
		batchID = reports[0].DeliveryBatchID
		followUps = c.firedFollowUps(ctx, reports)
	}
	undelivered := c.undeliveredReportsLocked(lane)
	checkpoint := c.failureSeq[lane]
	return PreparedBatch{
		ProjectID:          lane.ProjectID,
		Target:             lane.Target,
		Token:              token,
		ID:                 batchID,
		Reports:            reports,
		UndeliveredReports: undelivered,
		FailureCheckpoint:  checkpoint,
		FollowUps:          followUps,
	}, err
}

type firedFollowUpReader interface {
	FiredFollowUpsByReports(ctx context.Context, reportIDs []string) (map[string][]domain.OrchestratorFollowUp, error)
}

func (c *Coordinator) firedFollowUps(ctx context.Context, reports []domain.ReportRecord) map[string][]domain.OrchestratorFollowUp {
	reader, ok := c.store.(firedFollowUpReader)
	if !ok {
		return nil
	}
	var ids []string
	for _, report := range reports {
		if report.FilterDecision == domain.ReportFilterWake || report.FilterReason == domain.ReportHeldStopped {
			ids = append(ids, report.ID)
		}
	}
	fired, err := reader.FiredFollowUpsByReports(ctx, ids)
	if err != nil {
		return nil
	}
	return fired
}

// ErrNoActiveOrchestrator refuses an event wake for a project without a live orchestrator.
var ErrNoActiveOrchestrator = errors.New("project has no active orchestrator")

// ErrOrchestratorPaused refuses an event wake for a project whose orchestrator is paused.
var ErrOrchestratorPaused = errors.New("project orchestrator is paused")

// DeliverEvent wakes a project's orchestrator with an event, taking its pending reports along.
func (c *Coordinator) DeliverEvent(ctx context.Context, projectID domain.ProjectID, message, idempotencyKey string) error {
	return c.DeliverWake(ctx, projectID, WakeTrigger{Text: message}, idempotencyKey)
}

// DeliverWake wakes a project's orchestrator for trigger, taking its pending reports and due events along.
func (c *Coordinator) DeliverWake(ctx context.Context, projectID domain.ProjectID, trigger WakeTrigger, idempotencyKey string) error {
	if c == nil || c.store == nil || c.delivery == nil {
		return errors.New("report coordinator dependencies are required")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.isHeld(ctx, projectID) {
		return ErrOrchestratorPaused
	}
	target, ok, err := c.activeOrchestrator(ctx, projectID)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNoActiveOrchestrator
	}
	batch, err := c.claim(ctx, domain.ReportLane{ProjectID: projectID})
	if err != nil {
		return err
	}
	message := trigger.Text
	events := c.dueEvents(ctx, domain.ReportLane{ProjectID: projectID})
	text, keys := withDueEvents(events, message)
	// An event without text of its own adds nothing, so a RunDue retry of the same batch and due events keeps this key.
	if message != "" {
		keys = append(keys, idempotencyKey)
	}
	if len(batch.Reports) > 0 {
		text, keys = strings.TrimPrefix(text+"\n\n"+batch.Render(), "\n\n"), append(keys, batch.IdempotencyKey())
	}
	if text == "" {
		return nil
	}
	delivery := deliveryKey(keys...)
	wake, composed := c.composeWake(ctx, WakeInput{ProjectID: projectID, Trigger: trigger, Batch: batch, Events: events, DeliveryID: delivery})
	if composed {
		text = wake.Text
	}
	turnID, err := c.delivery.Submit(ctx, target.ID, text, delivery)
	if errors.Is(err, ErrDeliveryWithdrawn) {
		commitDueEvents(ctx, events, "")
		if len(batch.Reports) == 0 {
			return nil
		}
		_, setAsideErr := c.store.SetAsideReportBatch(ctx, batch.ProjectID, batch.Token, err.Error())
		return setAsideErr
	}
	if errors.Is(err, ErrDeliveryUnclear) {
		// The wake is not sent again, so neither are the events it carried.
		commitDueEvents(ctx, events, "")
	}
	if err != nil {
		if len(batch.Reports) == 0 {
			return err
		}
		if errors.Is(err, ErrDeliveryUnclear) {
			return c.fail(ctx, batch, err)
		}
		_, deferErr := c.store.DeferReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC(), err.Error())
		return errors.Join(err, deferErr)
	}
	commitDueEvents(ctx, events, turnID)
	if len(batch.Reports) > 0 {
		if _, err := c.store.AcknowledgeReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC(), turnID); err != nil {
			return err
		}
	}
	c.wakeDelivered(ctx, wake, composed, target.ID, turnID)
	return nil
}

// UndeliveredCount reports the number of failed reports awaiting notification for a project.
func (c *Coordinator) UndeliveredCount(projectID domain.ProjectID) int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.undeliveredReportsLocked(domain.ReportLane{ProjectID: projectID})
}

func (c *Coordinator) undeliveredReportsLocked(lane domain.ReportLane) int {
	diff := c.failureSeq[lane] - c.failureAckedSeq[lane]
	if diff <= 0 {
		return 0
	}
	return diff
}

// PreparePiggyback claims pending reports for the active Chat orchestrator.
// The caller must acknowledge only after its user message is durably accepted.
func (c *Coordinator) PreparePiggyback(ctx context.Context, target domain.SessionID) (PreparedBatch, error) {
	if c == nil || c.store == nil {
		return PreparedBatch{}, nil
	}
	rec, ok, err := c.store.GetSession(ctx, target)
	if err != nil || !ok {
		return PreparedBatch{}, err
	}
	if rec.Kind != domain.KindOrchestrator || rec.IsTerminated || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return PreparedBatch{}, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	batch, err := c.claim(ctx, domain.ReportLane{ProjectID: rec.ProjectID})
	if err != nil || len(batch.Reports) == 0 {
		return batch, err
	}
	if wake, ok := c.composeWake(ctx, WakeInput{ProjectID: rec.ProjectID, Trigger: WakeTrigger{Kind: domain.WakeTriggerUserPiggyback}, Batch: batch, UserTurn: true}); ok {
		wake.Target = target
		batch.wake = &wake
	}
	return batch, nil
}

// AcceptPiggyback acknowledges reports after the combined user turn is accepted.
func (c *Coordinator) AcceptPiggyback(ctx context.Context, batch PreparedBatch, turnID string) error {
	if len(batch.Reports) == 0 {
		return nil
	}
	ctx = context.WithoutCancel(ctx)
	nAcked, err := c.store.AcknowledgeReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC(), turnID)
	if err == nil {
		c.mu.Lock()
		if nAcked > 0 && batch.UndeliveredReports > 0 && batch.FailureCheckpoint > c.failureAckedSeq[batch.lane()] {
			c.failureAckedSeq[batch.lane()] = batch.FailureCheckpoint
		}
		if batch.wake != nil {
			c.wakeDelivered(ctx, *batch.wake, true, batch.wake.Target, turnID)
		}
		c.mu.Unlock()
	}
	return err
}

// ReleasePiggyback makes a batch retryable when the combined turn was refused,
// also when the refusal was the caller's cancelled request. It returns an
// error only when the batch could not be released.
func (c *Coordinator) ReleasePiggyback(ctx context.Context, batch PreparedBatch, cause error) error {
	if len(batch.Reports) == 0 {
		return nil
	}
	ctx = context.WithoutCancel(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.release(ctx, batch, cause); err != nil && !errors.Is(cause, err) {
		return err
	}
	return nil
}

func (c *Coordinator) release(ctx context.Context, batch PreparedBatch, cause error) error {
	if c.isExpired(ctx, batch) {
		return c.fail(ctx, batch, cause)
	}
	_, releaseErr := c.store.ReleaseReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC(), cause.Error())
	if releaseErr != nil {
		return errors.Join(cause, releaseErr)
	}
	return cause
}

// retryLater queues a refused submission behind every report that is already
// due. Schedule selection takes the earliest pending report across projects,
// so an orchestrator that keeps refusing must not hold that place.
func (c *Coordinator) retryLater(ctx context.Context, batch PreparedBatch, cause error) error {
	if c.isExpired(ctx, batch) {
		return c.fail(ctx, batch, cause)
	}
	retryAt := c.now().UTC().Add(c.backoffDelay(batch))
	if isUnacknowledged(cause) {
		n, err := c.store.RetryUnacknowledgedReportBatch(ctx, batch.ProjectID, batch.Token, retryAt, c.maxDeliveryAttempts, cause.Error())
		if err != nil {
			return errors.Join(cause, err)
		}
		c.recordFailedBatch(ctx, batch, cause, n)
		if n > 0 {
			return cause
		}
	} else if _, deferErr := c.store.DeferReportBatch(ctx, batch.ProjectID, batch.Token, retryAt, cause.Error()); deferErr != nil {
		return errors.Join(cause, deferErr)
	}
	if retryAt.After(c.earlyHold[batch.lane()]) && batch.hasState(domain.ReportDone) {
		c.earlyHold[batch.lane()] = retryAt
	}
	return cause
}

// backoffDelay calculates exponential backoff for transient delivery failures,
// growing through 1x, 2x, 4x, 8x, 16x, 32x and capped at 64x of RetryDelay.
func (c *Coordinator) backoffDelay(batch PreparedBatch) time.Duration {
	attempts := batch.maxAttempts()
	if attempts <= 1 {
		return c.retryDelay
	}
	shift := attempts - 1
	if shift > 6 {
		shift = 6
	}
	return c.retryDelay * time.Duration(1<<shift)
}

func (c *Coordinator) fail(ctx context.Context, batch PreparedBatch, cause error) error {
	n, failErr := c.store.FailReportBatch(ctx, batch.ProjectID, batch.Token, c.now().UTC(), cause.Error())
	if failErr != nil {
		return errors.Join(cause, ErrFailureNotSaved, failErr)
	}
	c.recordFailedBatch(ctx, batch, cause, n)
	return cause
}

func (c *Coordinator) recordFailedBatch(ctx context.Context, batch PreparedBatch, cause error, n int) {
	if n > 0 {
		c.failureSeq[batch.lane()] += n
		if c.onBatchFailed != nil {
			c.onBatchFailed(ctx, batch, cause)
		}
	}
}

func (c *Coordinator) isExpired(ctx context.Context, batch PreparedBatch) bool {
	if c == nil || c.expiry <= 0 || (batch.Target == "" && c.isHeld(ctx, batch.ProjectID)) {
		return false
	}
	now := c.now().UTC()
	for _, report := range batch.Reports {
		if report.FilterDecision == domain.ReportFilterRideAlong {
			continue
		}
		if !report.CreatedAt.IsZero() && now.Sub(report.CreatedAt) >= c.expiry {
			return true
		}
	}
	return false
}

func (b PreparedBatch) lane() domain.ReportLane {
	return domain.ReportLane{ProjectID: b.ProjectID, Target: b.Target}
}

func (b PreparedBatch) maxAttempts() int64 {
	var maxAttempts int64
	for _, report := range b.Reports {
		if report.DeliveryAttempts > maxAttempts {
			maxAttempts = report.DeliveryAttempts
		}
	}
	return maxAttempts
}

const (
	chatReportOpen  = "<ao-worker-reports>"
	chatReportClose = "</ao-worker-reports>"
)

// AppendToUserMessage places reports after the user's text in one semantic turn.
// The envelope lets AO's Chat UI hide daemon-authored context while preserving
// the exact prompt accepted by the provider for retry and recovery.
func (b PreparedBatch) AppendToUserMessage(message string) string {
	if len(b.Reports) == 0 {
		return message
	}
	text := b.Render()
	if b.wake != nil {
		text = b.wake.Text
	}
	return message + "\n\n" + chatReportOpen + "\n" + text + "\n" + chatReportClose
}

// AppendNoteToUserMessage adds Orchestrator's note to a user's message inside the hidden envelope,
// joining the reports already there.
func AppendNoteToUserMessage(message, note string) string {
	if note == "" {
		return message
	}
	if strings.HasSuffix(message, "\n"+chatReportClose) {
		return strings.TrimSuffix(message, chatReportClose) + note + "\n" + chatReportClose
	}
	return message + "\n\n" + chatReportOpen + "\n" + note + "\n" + chatReportClose
}

// IdempotencyKey returns the stable durable delivery identity.
func (b PreparedBatch) IdempotencyKey() string {
	if b.ID != "" {
		return b.ID
	}
	ids := make([]string, len(b.Reports))
	for i := range b.Reports {
		ids[i] = b.Reports[i].ID
	}
	sort.Strings(ids)
	sum := sha256.Sum256([]byte(strings.Join(ids, "\x00")))
	return "report-batch:" + hex.EncodeToString(sum[:16])
}

// userStartedLead heads the reports of tasks the user started themselves: context for the orchestrator only.
const userStartedLead = orchestratorv2.UserStartedLead

// Render formats compact attributed report context for an orchestrator. Reports of tasks the user started
// themselves come last, under their own lead, so the orchestrator reads them as context and not as news to pass on.
func (b PreparedBatch) Render() string {
	var out strings.Builder
	var own, users []domain.ReportRecord
	for _, report := range coalesceReports(b.Reports) {
		if report.UserKnows() {
			users = append(users, report)
		} else {
			own = append(own, report)
		}
	}
	if len(own) > 0 || len(users) == 0 {
		out.WriteString("Reports since your previous turn:")
		b.renderReports(&out, own)
	}
	if len(users) > 0 {
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		out.WriteString(userStartedLead)
		b.renderReports(&out, users)
	}
	if b.UndeliveredReports > 0 {
		if b.UndeliveredReports == 1 {
			out.WriteString("\n\nNote: 1 report could not be delivered.")
		} else {
			fmt.Fprintf(&out, "\n\nNote: %d reports could not be delivered.", b.UndeliveredReports)
		}
	}
	return out.String()
}

func (b PreparedBatch) renderReports(out *strings.Builder, reports []domain.ReportRecord) {
	for _, report := range reports {
		state := string(report.State)
		if state == "" {
			state = "information"
		}
		fmt.Fprintf(out, "\n\n[%s] %s", state, reportSessionLink(report))
		if report.RepeatCount > 1 {
			fmt.Fprintf(out, " (repeated %d times)", report.RepeatCount)
		}
		text := report.Note
		if text == "" {
			text = report.Message
		}
		if text != "" {
			out.WriteString("\n")
			out.WriteString(text)
		}
		for _, output := range report.Outputs {
			fmt.Fprintf(out, "\n%s: %s", output.Kind, output.Reference)
		}
		if report.RoutineResult != "" {
			out.WriteString("\n" + routineResultLead + "\n" + report.RoutineResult)
		}
		for _, f := range b.FollowUps[report.ID] {
			if f.Conditional() {
				fmt.Fprintf(out, "\nYou asked to be woken when: %s", f.Instruction)
			} else {
				fmt.Fprintf(out, "\nYour follow-up for this: %s", f.Instruction)
			}
		}
	}
}

func (c *Coordinator) sessionArtifactDir(session domain.SessionRecord) string {
	if dir := strings.TrimSpace(session.Metadata.ArtifactDir); dir != "" {
		return dir
	}
	if c.artifactDir == nil {
		return ""
	}
	return c.artifactDir(session.ID)
}

// RenderByWorker lists the batch's reports grouped by worker, in the order each worker first reported. Reports of
// tasks the user started themselves come last, under their own lead, as in Render.
func (b PreparedBatch) RenderByWorker() string {
	var own, users []domain.ReportRecord
	for _, report := range coalesceReports(b.Reports) {
		if report.UserKnows() {
			users = append(users, report)
		} else {
			own = append(own, report)
		}
	}
	var out strings.Builder
	b.renderByWorker(&out, own)
	if len(users) > 0 {
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		out.WriteString(userStartedLead + "\n\n")
		b.renderByWorker(&out, users)
	}
	if b.UndeliveredReports > 0 {
		fmt.Fprintf(&out, "\n\nNote: %d report(s) could not be delivered.", b.UndeliveredReports)
	}
	return out.String()
}

func (b PreparedBatch) renderByWorker(out *strings.Builder, reports []domain.ReportRecord) {
	var order []domain.SessionID
	byWorker := map[domain.SessionID][]domain.ReportRecord{}
	for _, report := range reports {
		if _, seen := byWorker[report.SessionID]; !seen {
			order = append(order, report.SessionID)
		}
		byWorker[report.SessionID] = append(byWorker[report.SessionID], report)
	}
	for i, worker := range order {
		if i > 0 {
			out.WriteString("\n\n")
		}
		reports := byWorker[worker]
		out.WriteString(reportSessionLink(reports[0]) + ":")
		for _, report := range reports {
			state := string(report.State)
			if state == "" {
				state = "information"
			}
			fmt.Fprintf(out, "\n- [%s]", state)
			if report.RepeatCount > 1 {
				fmt.Fprintf(out, " (repeated %d times)", report.RepeatCount)
			}
			if text := cmp.Or(report.Note, report.Message); text != "" {
				out.WriteString(" " + strings.ReplaceAll(text, "\n", "\n  "))
			}
			for _, output := range report.Outputs {
				fmt.Fprintf(out, "\n  %s: %s", output.Kind, output.Reference)
			}
			if report.RoutineResult != "" {
				out.WriteString("\n  " + routineResultLead + "\n" + report.RoutineResult)
			}
			for _, f := range b.FollowUps[report.ID] {
				if f.Conditional() {
					fmt.Fprintf(out, "\n  You asked to be woken when: %s", f.Instruction)
				} else {
					fmt.Fprintf(out, "\n  Your follow-up for this: %s", f.Instruction)
				}
			}
		}
	}
}

func reportDisplayNameOrID(r domain.ReportRecord) string {
	if name := strings.TrimSpace(r.SessionDisplayName); name != "" {
		return name
	}
	return string(r.SessionID)
}

// reportSessionLink is the markdown attribution a standalone report shows.
// Piggybacked copies stay inside the hidden user-message envelope.
func reportSessionLink(r domain.ReportRecord) string {
	if r.SessionHidden {
		return reportDisplayNameOrID(r) + " (hidden routine worker " + string(r.SessionID) + ")"
	}
	label := strings.NewReplacer("\\", "\\\\", "[", "\\[", "]", "\\]", "\n", " ").Replace(reportDisplayNameOrID(r))
	href := "ao://sessions/" + url.PathEscape(string(cmp.Or(r.ProjectID, domain.StandaloneLinkProject))) + "/" + url.PathEscape(string(r.SessionID))
	return "[" + label + "](" + href + ")"
}

func (b PreparedBatch) hasState(state domain.ReportState) bool {
	for _, report := range b.Reports {
		if report.State == state {
			return true
		}
	}
	return false
}

func (b PreparedBatch) fromSubagent() bool {
	return slices.ContainsFunc(b.Reports, func(report domain.ReportRecord) bool { return report.FromSubagent })
}

// stuckWorkers are the workers whose stuck report interrupts a chat orchestrator. An Orchestrator V2
// worker's stuck is stored as blocked, which never interrupts: it wakes the orchestrator after the gather
// window, and the V2 filter already collapses its repeats (cooledState), so coalesceReports and the
// needs_input deferral below have nothing of it to handle either.
func (b PreparedBatch) stuckWorkers() []domain.SessionID {
	seen := map[domain.SessionID]bool{}
	var out []domain.SessionID
	for _, report := range b.Reports {
		if report.State == domain.ReportStuck && !report.FromSubagent && report.FilterDecision != domain.ReportFilterRideAlong && !seen[report.SessionID] {
			seen[report.SessionID] = true
			out = append(out, report.SessionID)
		}
	}
	return out
}

func coalesceReports(in []domain.ReportRecord) []domain.ReportRecord {
	out := make([]domain.ReportRecord, 0, len(in))
	indexes := map[string]int{}
	for _, report := range in {
		key := reportKey(report)
		if report.State == domain.ReportStuck {
			if i, ok := indexes[key]; ok {
				out[i].RepeatCount += report.RepeatCount
				continue
			}
			indexes[key] = len(out)
		}
		out = append(out, report)
	}
	return out
}

func reportKey(report domain.ReportRecord) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s\x00%s\x00%s\x00%s", report.SessionID, report.State, report.Note, report.Message)
	for _, output := range report.Outputs {
		fmt.Fprintf(&b, "\x00%s\x00%s\x00%s", output.Kind, output.Reference, output.Label)
	}
	return b.String()
}
