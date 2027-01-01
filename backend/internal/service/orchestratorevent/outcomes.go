package orchestratorevent

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// When a wake counts as ended. A wake whose turn is known ends with that turn; these cover the rest.
const (
	// WakeSettle is how long after a wake with no known turn starts its orchestrator must have gone idle before the wake counts as ended.
	WakeSettle = 30 * time.Second
	// WakeAbandonAfter ends a wake whose turn never seems to end.
	WakeAbandonAfter = 2 * time.Hour
	maxStatusWorkers = 15
	// maxStatusPRWatches keeps a wake short however many PRs are watched.
	maxStatusPRWatches = 15
)

// OutcomeStore is what wake outcomes read and write.
type OutcomeStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ChatWork(ctx context.Context, id domain.SessionID) (domain.ChatWork, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListOpenUserFollowUps(ctx context.Context) ([]domain.OrchestratorFollowUp, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	RearmOrchestratorFollowUp(ctx context.Context, id string, dueAt time.Time) (bool, error)
	SetReportsWakeKey(ctx context.Context, ids []string, wakeKey string) error
	CreateOrchestratorDigestItem(ctx context.Context, item domain.OrchestratorDigestItem) (bool, error)
	ListPendingOrchestratorDigestItems(ctx context.Context) ([]domain.OrchestratorDigestItem, error)
	MarkOrchestratorDigestItemsDelivered(ctx context.Context, ids []string, deliveredIn string, at time.Time) (int, error)
	ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error)
	WakeTurnReply(ctx context.Context, turnID string) (domain.TurnState, string, error)
	WakeTurnUser(ctx context.Context, turnID string) (endedIn string, joined bool, said []string, err error)
	TurnFromSubagent(ctx context.Context, turnID string) (bool, error)
	OpenQuestionText(ctx context.Context, turnID string) (string, error)
	PutOrchestratorOpenWake(ctx context.Context, key string, session domain.SessionID, data string, openedAt time.Time) error
	DeleteOrchestratorOpenWake(ctx context.Context, key string) error
	ListOrchestratorOpenWakes(ctx context.Context) ([]string, error)
}

// OutcomeDeps configures Outcomes. Attended, Poke, Now, Logger and NewKey are optional.
type OutcomeDeps struct {
	Store OutcomeStore
	Mode  func(context.Context) domain.OrchestratorMode
	// Record shows an orchestrator message in its chat.
	Record   func(context.Context, domain.SessionID, domain.OrchestratorMessage) error
	Attended func() bool
	// Notify sends the notification of a tell the user wants one for.
	Notify func(context.Context, ports.NotificationIntent) error
	// Notifications is which messages notify the user; nil uses the defaults. All of them reach the chat.
	Notifications func(context.Context) domain.OrchestratorNotifications
	// Poke makes the health loop look at follow-ups now.
	Poke   func()
	Now    func() time.Time
	Logger *slog.Logger
	NewKey func() string
	// ArtifactDir is a session's default artifact directory, where a routine's handed-over files are linked from.
	ArtifactDir func(domain.SessionID) string
}

// Outcomes builds every V2 wake, tracks it until the orchestrator says how it ended, and applies that outcome.
type Outcomes struct {
	d  OutcomeDeps
	mu sync.Mutex
	// open holds, per orchestrator, its delivered wakes that have no outcome yet, oldest first.
	open     map[domain.SessionID][]*openWake
	held     []heldTell
	lastUser map[domain.ProjectID]time.Time
	away     bool
	// repos holds, per orchestrator, the repo names it was last told; absent means not told since the daemon started.
	repos map[domain.SessionID][]string
	// wakeTurns holds when each wake's turn was registered, so TurnReplied leaves that turn's reply to its wake.
	wakeTurns map[string]time.Time
	// repliedTurns holds when TurnReplied ended each turn's digest-marked reply, so a wake registering late for that
	// turn leaves the reply alone.
	repliedTurns map[string]time.Time
	// wakeSkipped holds when a wake left its turn's reply to TurnReplied, so a write that then fails is still retried.
	wakeSkipped map[string]time.Time
	// unclaimed holds, by turn, digest-marked replies TurnReplied could not end, tried again on the next health tick.
	unclaimed map[string]unclaimedReply
	// restored is set once the open wakes recorded before a restart are back in open.
	restored bool
}

// unclaimedReply is a digest-marked reply of a turn no wake owned when it ended; byUser marks one the user's message led,
// and taken one whose turn's wake has since left it to TurnReplied.
type unclaimedReply struct {
	wake   openWake
	line   string
	byUser bool
	taken  bool
}

type openWake struct {
	Key         string
	ProjectID   domain.ProjectID
	SessionID   domain.SessionID
	TriggerKind domain.WakeTriggerKind
	TriggerRef  string
	ReportIDs   []string
	EventIDs    []string
	Reasons     []string
	Facts       []string
	StartedAt   time.Time
	// TurnID is the orchestrator turn the wake started, read for its final reply when the wake ends.
	TurnID string
	// RoutineResults are the results of routine workers in the wake, shown in full under its tell.
	RoutineResults []string
	// Routines are the names of the routines in the wake; a held tell sent after a restart has none.
	Routines []string
	// NeedsUser marks a tell of plain facts about workers that need the user.
	NeedsUser bool
	// userJoined marks a wake the user's message joined: the chat shows what it says from then on.
	userJoined bool
	// answeredUser marks one that then wrote the user a reply.
	answeredUser bool
	// openQuestion is what the question card it left unanswered says.
	openQuestion string
}

type heldTell struct {
	wake    openWake
	message string
	since   time.Time
	// digestID is the digest line that stands in for the tell if the daemon restarts before it is released.
	digestID string
}

// NewOutcomes constructs Outcomes.
func NewOutcomes(d OutcomeDeps) *Outcomes {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	if d.NewKey == nil {
		d.NewKey = func() string { return "wk_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16] }
	}
	return &Outcomes{
		d: d, open: map[domain.SessionID][]*openWake{}, lastUser: map[domain.ProjectID]time.Time{}, repos: map[domain.SessionID][]string{},
		wakeTurns: map[string]time.Time{}, repliedTurns: map[string]time.Time{}, wakeSkipped: map[string]time.Time{}, unclaimed: map[string]unclaimedReply{},
	}
}

func (o *Outcomes) v2(ctx context.Context) bool {
	return o.d.Mode != nil && o.d.Mode(ctx).WithDefault() == domain.OrchestratorModeV2
}

// ComposeWake renders a V2 wake: why it woke, what is new, a status snapshot, and the required ending.
func (o *Outcomes) ComposeWake(ctx context.Context, in reportsvc.WakeInput) (reportsvc.Wake, bool) {
	if !o.v2(ctx) {
		return reportsvc.Wake{}, false
	}
	key := o.d.NewKey()
	if in.DeliveryID != "" {
		sum := sha256.Sum256([]byte(in.DeliveryID))
		key = "wk_" + hex.EncodeToString(sum[:8])
	}
	var b strings.Builder
	if !in.UserTurn {
		fmt.Fprintf(&b, "Why you woke: %s\nWake key: %s\n\n", o.why(in), key)
	}
	b.WriteString("What's new:")
	news := 0
	if !in.UserTurn {
		if orchestrator, ok := o.liveOrchestrator(ctx, in.ProjectID); ok {
			if note := o.RepoNote(ctx, orchestrator); note != "" {
				b.WriteString("\n\n" + note)
				news++
			}
		}
	}
	for _, e := range in.Events {
		b.WriteString("\n\n" + e.Text)
		news++
	}
	if in.Trigger.Text != "" {
		b.WriteString("\n\n" + in.Trigger.Text)
		news++
	}
	if len(in.Batch.Reports) > 0 {
		b.WriteString("\n\n" + in.Batch.RenderByWorker())
		news++
	}
	if news == 0 {
		b.WriteString(" nothing else since your last wake.")
	}
	if in.UserTurn {
		b.WriteString("\n\n" + orchestratorv2.UserTurnNote)
		return reportsvc.Wake{Key: key, Text: b.String(), Input: in}, true
	}
	b.WriteString("\n\nStatus:\n" + o.status(ctx, in.ProjectID))
	if in.Trigger.Kind == domain.WakeTriggerSubagent {
		b.WriteString("\n\n" + orchestratorv2.SubagentNote)
	}
	b.WriteString("\n\n" + orchestratorv2.TaggedWakeEnding)
	return reportsvc.Wake{Key: key, Text: b.String(), Input: in}, true
}

func (o *Outcomes) why(in reportsvc.WakeInput) string {
	var parts []string
	add := func(text string) {
		if text != "" && !slices.Contains(parts, text) {
			parts = append(parts, text)
		}
	}
	add(in.Trigger.Why)
	for _, e := range in.Events {
		add(e.Why)
	}
	for _, r := range in.Batch.Reports {
		if r.FilterDecision != domain.ReportFilterWake && r.FilterDecision != "" {
			continue
		}
		add(reportWhy(r, in.Batch.FollowUps[r.ID]))
	}
	if len(parts) == 0 {
		return "Reports came in."
	}
	return strings.Join(parts, " ")
}

func unconfirmedCompletion(worker string) string {
	return worker + " ended without reporting. Completion is unconfirmed."
}

func silentDoneWarning(r domain.ReportRecord, fired []domain.OrchestratorFollowUp) string {
	if r.State != domain.ReportSilent || r.FilterReason != domain.ReportReasonWatchFired {
		return ""
	}
	if slices.ContainsFunc(fired, func(w domain.OrchestratorFollowUp) bool { return w.MatchState == string(domain.ReportDone) }) {
		return unconfirmedCompletion(plainReportName(r))
	}
	return ""
}

func reportWhy(r domain.ReportRecord, fired []domain.OrchestratorFollowUp) string {
	name := plainReportName(r)
	switch r.FilterReason {
	case domain.ReportReasonWatchFired:
		if warning := silentDoneWarning(r, fired); warning != "" {
			return warning
		}
		if len(fired) > 0 && fired[0].Conditional() {
			return fmt.Sprintf("%s confirmed what you were waiting for: %s.", name, strings.TrimSuffix(fired[0].Instruction, "."))
		}
		return fmt.Sprintf("%s %s. Your watch on %s was waiting for this.", name, stateVerb(r.State), name)
	case domain.ReportReasonTimerSatisfied:
		return fmt.Sprintf("%s %s. Your timer on %s was waiting for this, so it closed early.", name, stateVerb(r.State), name)
	}
	switch r.State {
	case domain.ReportNeedsInput, domain.ReportStuck, domain.ReportBlocked, domain.ReportDone, domain.ReportSilent:
		return fmt.Sprintf("%s %s.", name, stateVerb(r.State))
	}
	return ""
}

func stateVerb(state domain.ReportState) string {
	switch state {
	case domain.ReportDone:
		return "finished"
	case domain.ReportNeedsInput:
		return "needs input"
	case domain.ReportStuck:
		return "is stuck"
	case domain.ReportBlocked:
		return "is blocked"
	case domain.ReportSilent:
		return "stopped without reporting"
	case domain.ReportWaiting:
		return "is waiting"
	default:
		return "reported progress"
	}
}

func plainReportName(r domain.ReportRecord) string {
	return cmp.Or(strings.TrimSpace(r.SessionDisplayName), string(r.SessionID))
}

// status is one line per worker with its latest state, then the open follow-ups.
func (o *Outcomes) status(ctx context.Context, projectID domain.ProjectID) string {
	sessions, err := o.d.Store.ListSessions(ctx, projectID)
	if err != nil {
		return "- (status unavailable)"
	}
	now := o.d.Now().UTC()
	var lines []string
	workers := 0
	for _, rec := range sessions {
		if rec.Kind != domain.KindWorker || rec.IsTerminated || rec.IsTaskPreparation || rec.RequestedOutput == domain.RequestedOutputRoutine {
			continue
		}
		workers++
		if workers > maxStatusWorkers {
			continue
		}
		line := "- " + statusLink(projectID, rec)
		if rec.StartedByUser {
			line += " (started by the user)"
		}
		line += ": " + activityText(rec)
		if latest, ok, err := o.d.Store.GetLatestReportBySession(ctx, rec.ID); err == nil && ok {
			line += fmt.Sprintf("; last report %s %s ago", cmp.Or(string(latest.State), "information"), shortDuration(now.Sub(latest.CreatedAt)))
		}
		if rec.ParentSessionID != "" && !rec.StartedByUser {
			if work, err := o.d.Store.ChatWork(ctx, rec.ID); err == nil && !work.UserWrote.IsZero() {
				line += fmt.Sprintf("; the user wrote to it %s ago", shortDuration(now.Sub(work.UserWrote)))
			}
		}
		lines = append(lines, line)
	}
	if workers > maxStatusWorkers {
		lines = append(lines, fmt.Sprintf("- and %d more workers (ao session ls)", workers-maxStatusWorkers))
	}
	if workers == 0 {
		lines = append(lines, "- No workers running.")
	}
	if repos, err := o.d.Store.ListWorkspaceRepos(ctx, string(projectID)); err == nil {
		lines = append(lines, "Repos: "+repoList(repoNames(repos)))
	}
	followUps, err := o.d.Store.ListOrchestratorFollowUps(ctx, projectID)
	if err == nil {
		var open []string
		prs := 0
		for _, f := range followUps {
			if f.Status != domain.FollowUpOpen {
				continue
			}
			if f.ForPR() {
				prs++
				if prs > maxStatusPRWatches {
					continue
				}
			}
			open = append(open, "- "+followUpSummary(f))
		}
		if prs > maxStatusPRWatches {
			open = append(open, fmt.Sprintf("- and %d more PR watches (ao follow-up list)", prs-maxStatusPRWatches))
		}
		if len(open) > 0 {
			lines = append(lines, "Open follow-ups:")
			lines = append(lines, open...)
		}
	}
	return strings.Join(lines, "\n")
}

func statusLink(projectID domain.ProjectID, rec domain.SessionRecord) string {
	label := cmp.Or(strings.TrimSpace(rec.DisplayName), string(rec.ID))
	label = strings.NewReplacer("\\", "\\\\", "[", "\\[", "]", "\\]", "\n", " ").Replace(label)
	return "[" + label + "](ao://sessions/" + url.PathEscape(string(projectID)) + "/" + url.PathEscape(string(rec.ID)) + ")"
}

func activityText(rec domain.SessionRecord) string {
	switch {
	case rec.ProvisionState.IsProvisioning():
		return "starting"
	case rec.Activity.State == domain.ActivityActive:
		return "working"
	case rec.Activity.State == domain.ActivityWaitingInput || rec.Activity.State == domain.ActivityBlocked:
		return "waiting for input"
	case rec.Activity.State == domain.ActivityExited:
		return "exited"
	default:
		return "idle"
	}
}

func followUpSummary(f domain.OrchestratorFollowUp) string {
	due := ""
	if !f.DueAt.IsZero() {
		due = " at " + f.DueAt.Local().Format("15:04 Jan 2")
	}
	switch {
	case f.ForPR():
		return fmt.Sprintf("%s: PR watch on %s for %s: %s", f.ID, f.RelatedRef, f.MatchEvent, f.Instruction)
	case f.ForUser() && f.FireMode == domain.FollowUpUnlessEventBy:
		return fmt.Sprintf("%s: with the user, unless they have %s by%s: %s", f.ID, userEventText(f.MatchEvent), due, f.Instruction)
	case f.ForUser() && f.Kind == domain.FollowUpEventWatch:
		return fmt.Sprintf("%s: with the user, when they %s: %s", f.ID, strings.TrimSuffix(userEventDoneText(f.MatchEvent), "d"), f.Instruction)
	case f.ForUser():
		return fmt.Sprintf("%s: with the user%s: %s", f.ID, due, f.Instruction)
	case f.Kind == domain.FollowUpEventWatch:
		return fmt.Sprintf("%s: watch on %s for %s: %s", f.ID, f.TargetSessionID, f.MatchState, f.Instruction)
	case f.TargetSessionID != "":
		return fmt.Sprintf("%s: timer%s on %s: %s", f.ID, due, f.TargetSessionID, f.Instruction)
	default:
		return fmt.Sprintf("%s: timer%s: %s", f.ID, due, f.Instruction)
	}
}

// WakeDelivered records a wake the orchestrator accepted; a user's turn is logged at once, any other waits for its outcome.
func (o *Outcomes) WakeDelivered(ctx context.Context, w reportsvc.Wake, target domain.SessionID, turnID string) {
	in := w.Input
	wake := &openWake{
		Key: w.Key, ProjectID: in.ProjectID, SessionID: target, TriggerKind: cmp.Or(in.Trigger.Kind, domain.WakeTriggerWorkerReport),
		TriggerRef: in.Trigger.Ref, Facts: slices.Clone(in.Trigger.Facts), StartedAt: o.d.Now().UTC(), TurnID: turnID,
		Routines: slices.Clone(in.Trigger.Routines),
	}
	for _, r := range in.Batch.Reports {
		wake.ReportIDs = append(wake.ReportIDs, r.ID)
		if r.FilterReason != "" && !slices.Contains(wake.Reasons, r.FilterReason) {
			wake.Reasons = append(wake.Reasons, r.FilterReason)
		}
		if r.FilterDecision == domain.ReportFilterRideAlong || r.FromSubagent || isQuestionReport(r.ID) {
			continue
		}
		note := cmp.Or(strings.TrimSpace(r.Note), strings.TrimSpace(r.Message))
		switch r.State {
		case domain.ReportSilent:
			if warning := silentDoneWarning(r, in.Batch.FollowUps[r.ID]); warning != "" {
				wake.Facts = append(wake.Facts, warning)
			}
		case domain.ReportNeedsInput:
			wake.Facts = append(wake.Facts, plainReportName(r)+" needs your input"+factSuffix(note))
		case domain.ReportStuck:
			wake.Facts = append(wake.Facts, plainReportName(r)+" is stuck"+factSuffix(note))
		case domain.ReportDone:
			holder := o.routineFileHolder(ctx, r.SessionID, target)
			if result := routineResultText(r, holder, o.artifactDir(ctx, holder)); r.SessionHidden && result != "" {
				wake.RoutineResults = append(wake.RoutineResults, result)
				if name := routineName(r.SessionDisplayName); name != "" && !slices.Contains(wake.Routines, name) {
					wake.Routines = append(wake.Routines, name)
				}
			}
		case domain.ReportBlocked:
			wake.Facts = append(wake.Facts, plainReportName(r)+" is blocked"+factSuffix(note))
		}
	}
	for _, e := range in.Events {
		wake.EventIDs = append(wake.EventIDs, e.Key)
		if e.Fallback != "" && !slices.Contains(wake.Facts, e.Fallback) {
			wake.Facts = append(wake.Facts, e.Fallback)
		}
	}
	if wake.TriggerRef == "" && len(wake.ReportIDs) > 0 {
		wake.TriggerRef = wake.ReportIDs[0]
	}
	if err := o.d.Store.SetReportsWakeKey(ctx, wake.ReportIDs, wake.Key); err != nil {
		o.d.Logger.Warn("orchestrator wake: record wake key", "wakeKey", wake.Key, "error", err)
	}
	if in.UserTurn {
		o.log(*wake, wakeResult{Outcome: domain.WakeOutcomeReply, Reason: "user's own turn", DowngradedBy: domain.WakeDowngradeNone})
		return
	}
	o.mu.Lock()
	if wake.TurnID != "" {
		o.wakeTurns[wake.TurnID] = wake.StartedAt
		delete(o.unclaimed, wake.TurnID)
	}
	o.open[target] = append(o.open[target], wake)
	o.mu.Unlock()
	o.record(ctx, wake)
	// A short turn can end before its wake is registered here, when its turn-end call found nothing to end:
	// the health loop looks again now rather than at its next tick.
	if wake.TurnID != "" && o.d.Poke != nil {
		o.d.Poke()
	}
}

func factSuffix(note string) string {
	if note == "" {
		return "."
	}
	if i := strings.IndexByte(note, '\n'); i >= 0 {
		note = note[:i]
	}
	if strings.HasSuffix(note, "?") || strings.HasSuffix(note, "!") {
		return ": " + note
	}
	return ": " + strings.TrimSuffix(note, ".") + "."
}

type wakeResult struct {
	Outcome      domain.WakeOutcome
	Reason       string
	Message      string
	DigestItemID string
	DowngradedBy domain.WakeDowngrade
	Held         bool
}

// record keeps an open wake across a restart.
func (o *Outcomes) record(ctx context.Context, w *openWake) {
	data, err := json.Marshal(w)
	if err == nil {
		err = o.d.Store.PutOrchestratorOpenWake(ctx, w.Key, w.SessionID, string(data), w.StartedAt)
	}
	if err != nil {
		o.d.Logger.Warn("orchestrator wake: record open wake", "wakeKey", w.Key, "error", err)
	}
}

func (o *Outcomes) forget(ctx context.Context, key string) {
	if err := o.d.Store.DeleteOrchestratorOpenWake(ctx, key); err != nil {
		o.d.Logger.Warn("orchestrator wake: forget ended wake", "wakeKey", key, "error", err)
	}
}

// restore puts back, once, the open wakes recorded before the daemon restarted.
func (o *Outcomes) restore(ctx context.Context) {
	o.mu.Lock()
	done := o.restored
	o.mu.Unlock()
	if done {
		return
	}
	rows, err := o.d.Store.ListOrchestratorOpenWakes(ctx)
	if err != nil {
		o.d.Logger.Warn("orchestrator wake: restore open wakes", "error", err)
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.restored {
		return
	}
	o.restored = true
	for _, row := range rows {
		var w openWake
		if err := json.Unmarshal([]byte(row), &w); err != nil || w.Key == "" {
			continue
		}
		if slices.ContainsFunc(o.open[w.SessionID], func(open *openWake) bool { return open.Key == w.Key }) {
			continue
		}
		if w.TurnID != "" {
			o.wakeTurns[w.TurnID] = w.StartedAt
		}
		o.open[w.SessionID] = append(o.open[w.SessionID], &w)
	}
	for id, wakes := range o.open {
		slices.SortStableFunc(wakes, func(a, b *openWake) int { return a.StartedAt.Compare(b.StartedAt) })
		o.open[id] = wakes
	}
}

func (o *Outcomes) reopen(w *openWake) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.open[w.SessionID] = append([]*openWake{w}, o.open[w.SessionID]...)
}

func (o *Outcomes) take(sessionID domain.SessionID, key string) *openWake {
	o.mu.Lock()
	defer o.mu.Unlock()
	wakes := o.open[sessionID]
	for i, w := range wakes {
		if w.Key == key {
			if wakes = slices.Delete(wakes, i, i+1); len(wakes) == 0 {
				delete(o.open, sessionID)
			} else {
				o.open[sessionID] = wakes
			}
			return w
		}
	}
	return nil
}

// tell messages the user, unless a guardrail turns it into a digest line or holds it.
func (o *Outcomes) tell(ctx context.Context, wake openWake, message string, res *wakeResult) error {
	project, _, err := o.d.Store.GetProject(ctx, string(wake.ProjectID))
	if err != nil {
		return err
	}
	if wake.TriggerKind == domain.WakeTriggerSubagent {
		// The orchestrator started that work itself, usually to answer the user, and a pause does not stop it.
		return o.sendTell(ctx, wake, message)
	}
	now := o.d.Now().UTC()
	paused := project.Config.Paused
	switch {
	case paused && project.Config.Digest.Enabled:
		res.Outcome, res.DowngradedBy = domain.WakeOutcomeDigest, domain.WakeDowngradePaused
	case paused, o.userActive(ctx, wake, now):
		// With no digest to leave it to, a tell waits out the pause rather than being lost.
		res.DowngradedBy, res.Held = domain.WakeDowngradeQuietWindow, true
		if paused {
			res.DowngradedBy = domain.WakeDowngradePaused
		}
		// Its stand-in row is written even with the digest off, so a restart cannot lose it, nor the routine
		// results shown under the tell, kept apart from the message so the digest shows only the headline.
		digestID, err := o.createDigestItem(ctx, heldStandInID(wake), wake.ProjectID, wake.Key, message, strings.Join(wake.RoutineResults, "\n\n"))
		if err != nil {
			return err
		}
		o.mu.Lock()
		o.held = append(o.held, heldTell{wake: wake, message: message, since: now, digestID: digestID})
		o.mu.Unlock()
		return nil
	}
	if res.Outcome == domain.WakeOutcomeDigest {
		res.DigestItemID, err = o.queue(ctx, wake.ProjectID, wake.Key, saidOrResults(message, wake.RoutineResults))
		return err
	}
	return o.sendTell(ctx, wake, message)
}

// userActive reports a user who sent the orchestrator a chat message inside the quiet window.
// The session's latest prompt time is not used: daemon wakes move it too.
func (o *Outcomes) userActive(_ context.Context, wake openWake, now time.Time) bool {
	o.mu.Lock()
	last := o.lastUser[wake.ProjectID]
	o.mu.Unlock()
	return !last.IsZero() && now.Sub(last) < domain.TellQuietWindow
}

// sendTell shows the tell in the chat on the wake's turn, then notifies the user if they want it. Both are keyed by
// the wake, so retrying after an error repeats neither.
func (o *Outcomes) sendTell(ctx context.Context, wake openWake, message string) error {
	text, detail := tellParts(wake, message)
	if o.d.Record != nil {
		if err := o.d.Record(ctx, wake.SessionID, domain.OrchestratorMessage{
			Kind: domain.OrchestratorMessageTell, Text: text, Detail: detail, Full: fullTell(wake, message, text, detail), WakeKey: wake.Key, TurnID: wake.TurnID,
		}); err != nil {
			return errors.Errorf("show tell in chat: %w", err)
		}
	}
	return o.notifyTell(ctx, wake, message)
}

// saidOrResults is what a tell says: the routine results it passes on when the message is only an ellipsis.
func saidOrResults(message string, results []string) string {
	if joined := strings.TrimSpace(strings.Join(results, "\n\n")); joined != "" && isPlaceholder(message) {
		return joined
	}
	return message
}

// tellParts splits a tell into its headline and the rest, with the routine results the wake passes on.
func tellParts(wake openWake, message string) (text, detail string) {
	if said := saidOrResults(message, wake.RoutineResults); said != message {
		return domain.SplitTell(said)
	}
	text, detail = domain.SplitTell(message)
	return text, strings.TrimSpace(strings.Join(append([]string{detail}, wake.RoutineResults...), "\n\n"))
}

// fullTell is a tell as written, with the routine results after it, or "" when its headline and the rest already read so.
func fullTell(wake openWake, message, text, detail string) string {
	full := saidOrResults(message, wake.RoutineResults)
	if full == message {
		full = strings.TrimSpace(strings.Join(append([]string{strings.TrimSpace(message)}, wake.RoutineResults...), "\n\n"))
	}
	if full == strings.TrimSpace(text+"\n\n"+detail) {
		return ""
	}
	return full
}

func (o *Outcomes) notifyTell(ctx context.Context, wake openWake, message string) error {
	if o.d.Notify == nil {
		return nil
	}
	intent, notify, err := o.tellNotification(ctx, wake, message)
	if err != nil || !notify {
		return err
	}
	return o.d.Notify(ctx, intent)
}

// tellNotification is the notification a tell sends, if the user wants one: when a worker needs them and the
// orchestrator gave no answer, or when it passes on a routine's result. Any other tell, questions included, only
// shows in the chat; a question that blocks work is a question card, which raises needs input.
func (o *Outcomes) tellNotification(ctx context.Context, wake openWake, message string) (ports.NotificationIntent, bool, error) {
	wants := domain.DefaultOrchestratorNotifications()
	if o.d.Notifications != nil {
		wants = o.d.Notifications(ctx)
	}
	routine := wake.TriggerKind == domain.WakeTriggerRoutine || len(wake.RoutineResults) > 0
	wanted := routine && wants.Routines
	if wake.NeedsUser {
		wanted = wants.NeedsYou
	}
	if !wanted {
		return ports.NotificationIntent{}, false, nil
	}
	project, _, err := o.d.Store.GetProject(ctx, string(wake.ProjectID))
	if err != nil {
		return ports.NotificationIntent{}, false, err
	}
	message = domain.NameSessionLinks(ctx, message, o.d.Store.GetSession)
	wake.RoutineResults = slices.Clone(wake.RoutineResults)
	for i, result := range wake.RoutineResults {
		wake.RoutineResults[i] = domain.NameSessionLinks(ctx, result, o.d.Store.GetSession)
	}
	key, name := "orchestrator_message:"+wake.Key, cmp.Or(project.DisplayName, "Orchestrator")
	if wake.NeedsUser {
		return ports.OrchestratorQuestion(wake.SessionID, wake.ProjectID, name, saidOrResults(message, wake.RoutineResults), key), true, nil
	}
	text, detail := tellParts(wake, message)
	return ports.NotificationIntent{
		Type: domain.NotificationOrchestratorMessage, SessionID: wake.SessionID, ProjectID: wake.ProjectID, SourceKey: key,
		Title: name + " · " + cmp.Or(strings.Join(wake.Routines, ", "), "Routine"),
		Body:  strings.TrimSpace(text + "\n\n" + detail),
	}, true, nil
}

func routineName(workerName string) string {
	return strings.TrimSpace(strings.TrimPrefix(workerName, domain.RoutineWorkerNamePrefix))
}

func (o *Outcomes) queue(ctx context.Context, projectID domain.ProjectID, wakeKey, text string) (string, error) {
	if on, err := o.digestOn(ctx, projectID); err != nil || !on {
		return "", err
	}
	return o.createDigestItem(ctx, newDigestID(), projectID, wakeKey, text, "")
}

// heldDigestPrefix marks the row standing in for a tell held through the quiet window.
const heldDigestPrefix = "dgh_"

// heldNeedsUser and heldRoutine follow heldDigestPrefix when the held tell notifies as one, so a restart keeps that.
// Neither can start a digest key, which is hex.
const (
	heldNeedsUser = "u_"
	heldRoutine   = "r_"
)

func heldStandInID(wake openWake) string {
	switch {
	case wake.NeedsUser:
		return heldDigestPrefix + heldNeedsUser + newDigestKey()
	case wake.TriggerKind == domain.WakeTriggerRoutine:
		return heldDigestPrefix + heldRoutine + newDigestKey()
	default:
		return heldDigestPrefix + newDigestKey()
	}
}

func isHeldStandIn(item domain.OrchestratorDigestItem) bool {
	return strings.HasPrefix(item.ID, heldDigestPrefix)
}

// tellOnly reports a held tell's stand-in that carries routine results: the digest, which shows only its line, never
// takes it, so the results reach the user under the tell.
func tellOnly(item domain.OrchestratorDigestItem) bool {
	return isHeldStandIn(item) && item.Detail != ""
}

func (o *Outcomes) createDigestItem(ctx context.Context, id string, projectID domain.ProjectID, wakeKey, text, detail string) (string, error) {
	_, err := o.d.Store.CreateOrchestratorDigestItem(ctx, domain.OrchestratorDigestItem{
		ID: id, ProjectID: projectID, WakeKey: wakeKey, Text: strings.TrimSpace(text), Detail: strings.TrimSpace(detail), CreatedAt: o.d.Now().UTC(),
	})
	if err != nil {
		return "", err
	}
	return id, nil
}

// DeliverDigest sends a project's waiting digest items as one "While you were away" message.
func (o *Outcomes) DeliverDigest(ctx context.Context, projectID domain.ProjectID, why string) error {
	items, err := o.pendingDigest(ctx)
	if err != nil {
		return err
	}
	return o.deliverDigest(ctx, projectID, items[projectID], why)
}

func (o *Outcomes) pendingDigest(ctx context.Context) (map[domain.ProjectID][]domain.OrchestratorDigestItem, error) {
	items, err := o.d.Store.ListPendingOrchestratorDigestItems(ctx)
	if err != nil {
		return nil, err
	}
	out := map[domain.ProjectID][]domain.OrchestratorDigestItem{}
	for _, item := range items {
		out[item.ProjectID] = append(out[item.ProjectID], item)
	}
	return out, nil
}

func (o *Outcomes) deliverDigest(ctx context.Context, projectID domain.ProjectID, items []domain.OrchestratorDigestItem, why string) error {
	items = slices.DeleteFunc(slices.Clone(items), tellOnly)
	if len(items) == 0 {
		return nil
	}
	ids := make([]string, len(items))
	for i, item := range items {
		ids[i] = item.ID
	}
	// With the digest off, lines left from when it was on are dropped, so turning it on never shows a backlog.
	// A held tell's stand-in stays: it is sent as a tell once the quiet window ends.
	if on, err := o.digestOn(ctx, projectID); err != nil || !on {
		if err != nil {
			return err
		}
		var drop []string
		for _, item := range items {
			if !isHeldStandIn(item) {
				drop = append(drop, item.ID)
			}
		}
		if len(drop) == 0 {
			return nil
		}
		_, err := o.d.Store.MarkOrchestratorDigestItemsDelivered(ctx, drop, "digest-off", o.d.Now().UTC())
		return err
	}
	sessions, err := o.d.Store.ListSessions(ctx, projectID)
	if err != nil {
		return err
	}
	orchestrator, ok := newestLiveOrchestrator(sessions)
	if !ok {
		return nil
	}
	lines := make([]string, len(items))
	for i, item := range items {
		lines[i] = item.Text
	}
	// The digest is only a chat message: it batches what didn't need the user, so it never notifies.
	// It is written first, under a key fixed by the batch, so a failed write keeps the items pending
	// and a retry rewrites the same row.
	deliveredIn := "orchestrator_digest:" + items[0].ID
	if o.d.Record != nil {
		if err := o.d.Record(ctx, orchestrator.ID, domain.OrchestratorMessage{
			ID: deliveredIn, Kind: domain.OrchestratorMessageDigest, Text: "While you were away", Items: lines,
		}); err != nil {
			return errors.Errorf("show digest in chat: %w", err)
		}
	}
	n, err := o.d.Store.MarkOrchestratorDigestItemsDelivered(ctx, ids, deliveredIn, o.d.Now().UTC())
	if err != nil {
		return err
	}
	o.d.Logger.Info("orchestrator digest delivered", "projectID", projectID, "items", n, "why", why)
	return nil
}

// sendOrphanedHeld sends, as tells, held tells whose stand-in outlived the daemon that held them, when the
// digest is off; with it on, the stand-in reaches the user in the digest. A pause keeps them waiting, as on release.
func (o *Outcomes) sendOrphanedHeld(ctx context.Context, items []domain.OrchestratorDigestItem, held map[string]bool, now time.Time) error {
	var errs []error
	for _, item := range items {
		if !isHeldStandIn(item) || held[item.ID] || now.Sub(item.CreatedAt) < domain.TellQuietWindow {
			continue
		}
		// A user writing again since the restart keeps it waiting, as the quiet window would have.
		if o.userActive(ctx, openWake{ProjectID: item.ProjectID}, now) {
			continue
		}
		project, _, err := o.d.Store.GetProject(ctx, string(item.ProjectID))
		if err != nil {
			errs = append(errs, err)
			continue
		}
		// With the digest on, the digest takes the stand-in, except one with routine results, which is sent as a tell.
		if project.Config.Digest.Enabled && !tellOnly(item) {
			continue
		}
		// A pause, as on a normal release, turns it into a digest line, or keeps it waiting when there is no digest.
		if project.Config.Paused {
			if project.Config.Digest.Enabled {
				errs = append(errs, o.toDigestLine(ctx, item.ProjectID, item.WakeKey, saidOrResults(item.Text, []string{item.Detail}), item.ID, now))
			}
			continue
		}
		sessions, err := o.d.Store.ListSessions(ctx, item.ProjectID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		orchestrator, ok := newestLiveOrchestrator(sessions)
		if !ok {
			continue
		}
		wake := openWake{Key: item.WakeKey, ProjectID: item.ProjectID, SessionID: orchestrator.ID}
		if item.Detail != "" {
			wake.RoutineResults = []string{item.Detail}
		}
		wake.NeedsUser = strings.HasPrefix(item.ID, heldDigestPrefix+heldNeedsUser)
		if strings.HasPrefix(item.ID, heldDigestPrefix+heldRoutine) {
			wake.TriggerKind = domain.WakeTriggerRoutine
		}
		if err := o.sendTell(ctx, wake, item.Text); err != nil {
			errs = append(errs, err)
			continue
		}
		if _, err := o.d.Store.MarkOrchestratorDigestItemsDelivered(ctx, []string{item.ID}, "tell:"+item.WakeKey, now); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// toDigestLine queues a held tell's headline as a digest line and retires its stand-in. The line's ID comes from
// the stand-in's, so a retry after a failed retire, or a restart between the two, adds no second line.
func (o *Outcomes) toDigestLine(ctx context.Context, projectID domain.ProjectID, wakeKey, text, standIn string, now time.Time) error {
	if on, err := o.digestOn(ctx, projectID); err != nil {
		return err
	} else if on {
		if _, err := o.createDigestItem(ctx, "dg_"+strings.TrimPrefix(standIn, heldDigestPrefix), projectID, wakeKey, text, ""); err != nil {
			return err
		}
	}
	_, err := o.d.Store.MarkOrchestratorDigestItemsDelivered(ctx, []string{standIn}, "digest-line", now)
	return err
}

func newestLiveOrchestrator(sessions []domain.SessionRecord) (domain.SessionRecord, bool) {
	var selected domain.SessionRecord
	for _, rec := range sessions {
		if rec.Kind != domain.KindOrchestrator || rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
			continue
		}
		if selected.ID == "" || rec.CreatedAt.After(selected.CreatedAt) {
			selected = rec
		}
	}
	return selected, selected.ID != ""
}

// UserMessage hears a message the user is sending an orchestrator. It returns the note to send with it and
// accepted, to call once the message is accepted: only then does it count as the user's reply, and the repo
// note as told when noteSent.
func (o *Outcomes) UserMessage(ctx context.Context, orchestrator domain.SessionRecord) (string, func(noteSent bool)) {
	if !o.v2(ctx) || orchestrator.ProjectID == "" {
		return "", func(bool) {}
	}
	note, names := o.repoNote(ctx, orchestrator)
	return note, func(noteSent bool) {
		now := o.d.Now().UTC()
		o.mu.Lock()
		o.lastUser[orchestrator.ProjectID] = now
		if noteSent && names != nil {
			o.repos[orchestrator.ID] = names
		}
		o.mu.Unlock()
		if err := o.DeliverDigest(ctx, orchestrator.ProjectID, "user message"); err != nil {
			o.d.Logger.Warn("orchestrator digest on user message", "projectID", orchestrator.ProjectID, "error", err)
		}
		if err := o.userEvent(ctx, orchestrator.ProjectID, now, domain.FollowUpUserReplied, domain.FollowUpQuestionAnswered); err != nil {
			o.d.Logger.Warn("orchestrator user follow-ups on user message", "projectID", orchestrator.ProjectID, "error", err)
		}
	}
}

// RepoNote says what changed in an orchestrator's repos since it was last told, or lists them when it has not
// been told since the daemon started; "" when nothing changed. Repos can change while it works, and its prompt
// only catches up on a restart, so its next message carries the change. The note counts as told.
func (o *Outcomes) RepoNote(ctx context.Context, orchestrator domain.SessionRecord) string {
	note, names := o.repoNote(ctx, orchestrator)
	if names != nil {
		o.mu.Lock()
		o.repos[orchestrator.ID] = names
		o.mu.Unlock()
	}
	return note
}

// repoNote is RepoNote without marking it told; names is nil when the repos could not be read.
func (o *Outcomes) repoNote(ctx context.Context, orchestrator domain.SessionRecord) (string, []string) {
	repos, err := o.d.Store.ListWorkspaceRepos(ctx, string(orchestrator.ProjectID))
	if err != nil {
		o.d.Logger.Warn("orchestrator repo note", "projectID", orchestrator.ProjectID, "error", err)
		return "", nil
	}
	names := repoNames(repos)
	if names == nil {
		names = []string{}
	}
	o.mu.Lock()
	told, known := o.repos[orchestrator.ID]
	o.mu.Unlock()
	if known && slices.Equal(told, names) {
		return "", names
	}
	current := "Your repos now: " + repoList(names) + ". REPOS.md lists them, and workers you start get a checkout of each."
	if !known {
		return current, names
	}
	var changes []string
	if added := missingFrom(told, names); len(added) > 0 {
		changes = append(changes, "added "+strings.Join(added, ", "))
	}
	if removed := missingFrom(names, told); len(removed) > 0 {
		changes = append(changes, "removed "+strings.Join(removed, ", "))
	}
	return "The user changed your repos: " + strings.Join(changes, "; ") + ". " + current, names
}

func (o *Outcomes) liveOrchestrator(ctx context.Context, projectID domain.ProjectID) (domain.SessionRecord, bool) {
	sessions, err := o.d.Store.ListSessions(ctx, projectID)
	if err != nil {
		return domain.SessionRecord{}, false
	}
	return newestLiveOrchestrator(sessions)
}

func repoNames(repos []domain.WorkspaceRepoRecord) []string {
	names := make([]string, 0, len(repos))
	for _, repo := range repos {
		if repo.Name != domain.RootWorkspaceRepoName {
			names = append(names, repo.Name)
		}
	}
	slices.Sort(names)
	return names
}

func repoList(names []string) string {
	if len(names) == 0 {
		return "none yet (ask the user to add one in your panel)"
	}
	return strings.Join(names, ", ")
}

// missingFrom lists names in b that are not in a.
func missingFrom(a, b []string) []string {
	var out []string
	for _, name := range b {
		if !slices.Contains(a, name) {
			out = append(out, name)
		}
	}
	return out
}

// userEvent closes each nudge waiting on one of events as satisfied, and fires each user watch for one.
func (o *Outcomes) userEvent(ctx context.Context, projectID domain.ProjectID, at time.Time, events ...domain.FollowUpEvent) error {
	open, err := o.d.Store.ListOpenUserFollowUps(ctx)
	if err != nil {
		return err
	}
	fired := false
	var errs []error
	for _, f := range open {
		if (projectID != "" && f.ProjectID != projectID) || !slices.Contains(events, f.MatchEvent) || !f.CreatedAt.Before(at) {
			continue
		}
		switch f.FireMode {
		case domain.FollowUpUnlessEventBy:
			_, err := o.d.Store.CloseOrchestratorFollowUp(ctx, f.ID, domain.FollowUpSatisfied, at)
			errs = append(errs, err)
		case domain.FollowUpOnEvent:
			if f.DueAt.IsZero() {
				_, err := o.d.Store.RearmOrchestratorFollowUp(ctx, f.ID, at)
				errs = append(errs, err)
				fired = true
			}
		}
	}
	if fired && o.d.Poke != nil {
		o.d.Poke()
	}
	return errors.Join(errs...)
}

// HealthTick ends wakes whose turn ended without an outcome, releases held tells, delivers due digests and notices the user coming back.
func (o *Outcomes) HealthTick(ctx context.Context, projects []domain.ProjectRecord, sessions []domain.SessionRecord, now time.Time) error {
	returned := false
	if o.d.Attended != nil {
		attended := o.d.Attended()
		o.mu.Lock()
		returned = attended && o.away
		o.away = !attended
		o.mu.Unlock()
	}
	errs := []error{o.sweepWakes(ctx, sessions, now), o.endUnclaimed(ctx, now), o.releaseHeld(ctx, now)}
	if returned {
		errs = append(errs, o.userEvent(ctx, "", now, domain.FollowUpUserReturned))
	}
	pending, err := o.pendingDigest(ctx)
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	o.mu.Lock()
	held := map[string]bool{}
	for _, h := range o.held {
		held[h.digestID] = true
	}
	o.mu.Unlock()
	for _, items := range pending {
		errs = append(errs, o.sendOrphanedHeld(ctx, items, held, now))
	}
	for _, project := range projects {
		id := domain.ProjectID(project.ID)
		items := pending[id]
		if len(items) == 0 {
			continue
		}
		var why string
		switch {
		case returned:
			why = "user returned"
		case len(items) >= domain.DigestMaxItems:
			why = "max items"
		case now.Sub(items[0].CreatedAt) >= domain.DigestMaxAge:
			why = "max age"
		default:
			continue
		}
		errs = append(errs, o.deliverDigest(ctx, id, items, why))
	}
	return errors.Join(errs...)
}

func (o *Outcomes) sweepWakes(ctx context.Context, sessions []domain.SessionRecord, now time.Time) error {
	byID := map[domain.SessionID]domain.SessionRecord{}
	for _, rec := range sessions {
		byID[rec.ID] = rec
	}
	return o.endWakes(ctx, "", byID, now)
}

// TurnEnded ends an orchestrator's wakes whose turn just finished, so its reply reaches the user at once
// rather than at the next health tick.
func (o *Outcomes) TurnEnded(ctx context.Context, rec domain.SessionRecord) {
	if rec.Kind != domain.KindOrchestrator {
		return
	}
	if err := o.endWakes(ctx, rec.ID, map[domain.SessionID]domain.SessionRecord{rec.ID: rec}, o.d.Now().UTC()); err != nil {
		o.d.Logger.Warn("orchestrator wake: end at turn end", "sessionID", rec.ID, "error", err)
	}
}

// TurnReplied hears the final reply of a turn an orchestrator completed. One marked with DigestMarker on a turn no
// wake owns, such as an answer to a review's result, ends at once like a wake's: its line goes to the digest, or is
// dropped with the digest off, and one with a question is told in the chat, held like a wake's tell unless the user's
// own message led the turn. The chat hides the reply itself either way.
func (o *Outcomes) TurnReplied(ctx context.Context, rec domain.SessionRecord, turnID, reply string, byUser bool) {
	if rec.Kind != domain.KindOrchestrator || turnID == "" || !o.v2(ctx) {
		return
	}
	line, digest := digestLine(reply)
	if !digest {
		return
	}
	o.claimResent(ctx, rec.ID, turnID)
	r := unclaimedReply{
		wake:   openWake{Key: o.d.NewKey(), ProjectID: rec.ProjectID, SessionID: rec.ID, StartedAt: o.d.Now().UTC(), TurnID: turnID},
		line:   line,
		byUser: byUser,
	}
	// Its wake may not be registered yet, and what a subagent found is never held.
	if sub, err := o.d.Store.TurnFromSubagent(ctx, turnID); err != nil {
		o.d.Logger.Warn("orchestrator digest reply: read what started its turn", "turnID", turnID, "error", err)
	} else if sub {
		r.wake.TriggerKind = domain.WakeTriggerSubagent
	}
	if err := o.endReply(ctx, r); err != nil {
		o.d.Logger.Warn("orchestrator digest reply outside a wake", "sessionID", rec.ID, "turnID", turnID, "error", err)
	}
}

// claimResent registers turnID for the open wake whose stopped input it was sent again with, so its reply is that wake's.
func (o *Outcomes) claimResent(ctx context.Context, session domain.SessionID, turnID string) {
	o.mu.Lock()
	var open []openWake
	for _, w := range o.open[session] {
		if w.TurnID != "" && w.TurnID != turnID {
			open = append(open, *w)
		}
	}
	o.mu.Unlock()
	for _, w := range open {
		endedIn, _, _, err := o.d.Store.WakeTurnUser(ctx, w.TurnID)
		if err != nil {
			o.d.Logger.Warn("orchestrator wake: read where its turn was sent again", "sessionID", session, "error", err)
		}
		if err != nil || endedIn != turnID {
			continue
		}
		o.mu.Lock()
		o.wakeTurns[turnID] = w.StartedAt
		o.mu.Unlock()
		return
	}
}

// endReply ends r unless a wake owns its turn, recording the turn so a wake registering for it later leaves the reply.
// On failure the record is taken back: a wake still open ends the reply itself, else r waits for the next health tick.
func (o *Outcomes) endReply(ctx context.Context, r unclaimedReply) error {
	turnID := r.wake.TurnID
	o.mu.Lock()
	if _, owned := o.wakeTurns[turnID]; owned && !r.taken {
		o.mu.Unlock()
		return nil
	}
	o.repliedTurns[turnID] = r.wake.StartedAt
	o.mu.Unlock()
	err := o.endUnclaimedReply(ctx, r)
	if err == nil {
		return nil
	}
	o.mu.Lock()
	delete(o.repliedTurns, turnID)
	_, owned := o.wakeTurns[turnID]
	if _, skipped := o.wakeSkipped[turnID]; skipped {
		delete(o.wakeSkipped, turnID)
		r.taken = true
	}
	if (r.taken || !owned) && o.d.Now().Sub(r.wake.StartedAt) < WakeAbandonAfter {
		o.unclaimed[turnID] = r
	}
	o.mu.Unlock()
	return err
}

// leaveToTurnReplied reports a turn whose digest-marked reply TurnReplied has ended or is ending, and records that its
// wake left the reply alone.
func (o *Outcomes) leaveToTurnReplied(turnID string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if _, ended := o.repliedTurns[turnID]; !ended {
		return false
	}
	o.wakeSkipped[turnID] = o.d.Now().UTC()
	return true
}

// endUnclaimed tries the replies TurnReplied could not end again, and forgets turns too old for a wake or reply to come.
func (o *Outcomes) endUnclaimed(ctx context.Context, now time.Time) error {
	o.mu.Lock()
	due := make([]unclaimedReply, 0, len(o.unclaimed))
	for _, r := range o.unclaimed {
		due = append(due, r)
	}
	clear(o.unclaimed)
	for _, turns := range []map[string]time.Time{o.wakeTurns, o.repliedTurns, o.wakeSkipped} {
		for turnID, at := range turns {
			if now.Sub(at) >= 2*WakeAbandonAfter {
				delete(turns, turnID)
			}
		}
	}
	o.mu.Unlock()
	var errs []error
	for _, r := range due {
		if err := o.endReply(ctx, r); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (o *Outcomes) endUnclaimedReply(ctx context.Context, r unclaimedReply) error {
	on, err := o.digestOn(ctx, r.wake.ProjectID)
	if err != nil {
		return err
	}
	outcome, tells := "dropped", !on || domain.MentionsQuestion(r.line)
	switch {
	case r.line == "":
		outcome = "silent"
	case tells && r.byUser:
		outcome = "told"
		if err := o.sendTell(ctx, r.wake, r.line); err != nil {
			return err
		}
	case tells:
		res := wakeResult{Outcome: domain.WakeOutcomeTell}
		if err := o.tell(ctx, r.wake, r.line, &res); err != nil {
			return err
		}
		switch {
		case res.Held:
			outcome = "held"
		case res.Outcome == domain.WakeOutcomeDigest:
			outcome = "digest"
		default:
			outcome = "told"
		}
	default:
		id, err := o.queue(ctx, r.wake.ProjectID, r.wake.Key, r.line)
		if err != nil {
			return err
		}
		if id != "" {
			outcome = "digest"
		}
	}
	o.d.Logger.Info("orchestrator digest reply outside a wake", "sessionID", r.wake.SessionID, "turnID", r.wake.TurnID, "outcome", outcome)
	return nil
}

// endWakes ends the open wakes whose turn is over, of the one orchestrator only names or, with only empty, of all.
func (o *Outcomes) endWakes(ctx context.Context, only domain.SessionID, sessions map[domain.SessionID]domain.SessionRecord, now time.Time) error {
	o.restore(ctx)
	var open []openWake
	o.mu.Lock()
	for id, wakes := range o.open {
		if only != "" && id != only {
			continue
		}
		for _, w := range wakes {
			open = append(open, *w)
		}
	}
	o.mu.Unlock()
	var errs []error
	for _, w := range open {
		ended, answered, reply, err := o.wakeEnded(ctx, w, sessions, now)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if !ended {
			continue
		}
		// Taken first, so a turn end and a health tick never both end it; the taken wake has the latest retry state.
		taken := o.take(w.SessionID, w.Key)
		if taken == nil {
			continue
		}
		w = *taken
		began := w.TurnID
		reason := "final reply"
		if !answered {
			reply, reason = strings.Join(w.Facts, " "), "turn gave no answer"
			if reply == "" && len(w.RoutineResults) > 0 {
				reply = "…"
			}
			w.NeedsUser = len(w.Facts) > 0
		} else if err := o.readUser(ctx, &w); err != nil {
			o.reopen(taken)
			errs = append(errs, err)
			continue
		} else if !w.userJoined {
			reply = orchestratorv2.CorrectWakeReply(reply)
		}
		if _, err := o.endWake(ctx, w, reply, reason); err != nil {
			if now.Sub(w.StartedAt) >= WakeAbandonAfter {
				o.d.Logger.Warn("orchestrator wake: gave up ending it", "wakeKey", w.Key, "error", err)
				o.forget(ctx, w.Key)
				continue
			}
			// Tried again on the next pass rather than lost, from the turn it began in, which the user may have joined.
			w.TurnID = began
			o.reopen(&w)
			errs = append(errs, err)
			continue
		}
		o.forget(ctx, w.Key)
	}
	return errors.Join(errs...)
}

// readUser finds the turn a wake really ended in and whether the user's message joined it.
func (o *Outcomes) readUser(ctx context.Context, w *openWake) error {
	if w.TurnID == "" {
		return nil
	}
	endedIn, joined, said, err := o.d.Store.WakeTurnUser(ctx, w.TurnID)
	if err != nil {
		return err
	}
	o.mu.Lock()
	w.TurnID = endedIn
	o.wakeTurns[endedIn] = w.StartedAt
	delete(o.unclaimed, endedIn)
	o.mu.Unlock()
	w.userJoined = joined
	w.answeredUser = slices.ContainsFunc(said, func(text string) bool {
		tag, answer := splitTag(text)
		return tag != DigestMarker && tag != orchestratorv2.SilentTag && !isPlaceholder(answer)
	})
	w.openQuestion, err = o.d.Store.OpenQuestionText(ctx, endedIn)
	return err
}

// wakeEnded reports whether a wake's turn is over, whether the orchestrator answered it, and what it ended the
// turn by saying. Only a completed turn answers: one that failed, was stopped, was never recorded (a terminal
// has no turns) or outlived its session does not.
func (o *Outcomes) wakeEnded(ctx context.Context, w openWake, sessions map[domain.SessionID]domain.SessionRecord, now time.Time) (ended, answered bool, reply string, err error) {
	if w.TurnID != "" {
		state, reply, err := o.d.Store.WakeTurnReply(ctx, w.TurnID)
		if err != nil || state != "" {
			return state != "", state == domain.TurnStateCompleted, reply, err
		}
	}
	rec, ok := sessions[w.SessionID]
	gone := !ok || rec.IsTerminated || rec.Activity.State == domain.ActivityExited
	settled := w.TurnID == "" && rec.Activity.State == domain.ActivityIdle && now.Sub(w.StartedAt) >= WakeSettle && !rec.Activity.LastActivityAt.Before(w.StartedAt)
	return gone || settled || now.Sub(w.StartedAt) >= WakeAbandonAfter, false, "", nil
}

// DigestMarker starts a final reply the orchestrator wants in the user's digest rather than shown now.
const DigestMarker = orchestratorv2.DigestMarker

// endWake applies how a wake ended: the orchestrator's final reply is told to the user, a reply starting with
// DigestMarker becomes a digest line (told now while the user's digest is off), and no reply keeps the wake silent.
// Another tag that opens it is applied and removed; text that only repeats a question card left unanswered is not
// told, and a silent one is when the user's message joined the wake and got no other answer. A tell's guardrails
// still apply: it is held while the user is writing, and digested, or held with the digest off, while paused.
// reason is logged with a tell.
func (o *Outcomes) endWake(ctx context.Context, w openWake, reply, reason string) (wakeResult, error) {
	res := wakeResult{Outcome: domain.WakeOutcomeSilent, Reason: "ended with no reply", DowngradedBy: domain.WakeDowngradeNone}
	reply = withoutLeadingDots(reply)
	tag, text := splitTag(reply)
	switch {
	case isPlaceholder(text) && (len(w.RoutineResults) == 0 || tag == orchestratorv2.SilentTag):
		res.Reason = "ended with only an ellipsis"
		o.log(w, res)
		return res, nil
	case tag == orchestratorv2.SilentTag && w.userJoined && !w.answeredUser && text != "":
		return o.endUserWake(ctx, w, text, true)
	case tag == orchestratorv2.SilentTag:
		res.Reason = strings.TrimSpace(tag + " " + text)
		o.log(w, res)
		return res, nil
	case !w.userJoined && (tag == "" || tag == orchestratorv2.AskTag) && repeatsCard(text, w.openQuestion):
		res.Reason = "its question card is still open"
		o.log(w, res)
		return res, nil
	case tag == orchestratorv2.NowTag, tag == orchestratorv2.AskTag:
		reply, reason = text, tag
		w.NeedsUser = tag == orchestratorv2.AskTag
	}
	line, digest := digestLine(reply)
	if digest && isPlaceholder(text) {
		// Kept, so the routine results take its place wherever it goes.
		line = text
	}
	if digest && o.leaveToTurnReplied(w.TurnID) {
		res.Reason = "digest reply already ended with its turn"
		o.log(w, res)
		return res, nil
	}
	if digest && line != "" && !domain.MentionsQuestion(line) {
		on, err := o.digestOn(ctx, w.ProjectID)
		if err != nil {
			return res, err
		}
		if !on {
			// With no digest to keep it for later, the text would be lost.
			if w.userJoined {
				return o.endUserWake(ctx, w, line, true)
			}
			reply, reason, digest = line, "digest is off", false
		}
	}
	hidden := digest
	if digest && domain.MentionsQuestion(line) {
		// A question always reaches the chat, wherever it stands and whatever it is marked as.
		reply, digest = line, false
	}
	if w.userJoined && reply != "" && (!digest || (!w.answeredUser && line != "")) {
		return o.endUserWake(ctx, w, cmp.Or(line, reply), hidden)
	}
	if digest {
		if line != "" {
			var err error
			line = saidOrResults(line, w.RoutineResults)
			res = wakeResult{Outcome: domain.WakeOutcomeDigest, Reason: "digest marker", Message: line, DowngradedBy: domain.WakeDowngradeNone}
			if res.DigestItemID, err = o.queue(ctx, w.ProjectID, w.Key, line); err != nil {
				return res, err
			}
		}
	} else if reply != "" {
		res = wakeResult{Outcome: domain.WakeOutcomeTell, Reason: reason, Message: reply, DowngradedBy: domain.WakeDowngradeNone}
		if err := o.tell(ctx, w, reply, &res); err != nil {
			return res, err
		}
	}
	o.log(w, res)
	return res, nil
}

// endUserWake ends a wake the user's message joined: the chat already shows its reply, so only what it cannot show is told,
// and at once, since the user is waiting for it.
func (o *Outcomes) endUserWake(ctx context.Context, w openWake, reply string, hidden bool) (wakeResult, error) {
	res := wakeResult{Outcome: domain.WakeOutcomeReply, Reason: "the user's message joined it", Message: reply, DowngradedBy: domain.WakeDowngradeNone}
	if hidden || !w.answeredUser || len(w.RoutineResults) > 0 {
		if err := o.sendTell(ctx, w, reply); err != nil {
			return res, err
		}
	} else if w.NeedsUser {
		if err := o.notifyTell(ctx, w, reply); err != nil {
			return res, err
		}
	}
	o.log(w, res)
	return res, nil
}

func splitTag(reply string) (tag, text string) {
	tag, text = orchestratorv2.SplitReplyTag(withoutLeadingDots(reply))
	return tag, withoutLeadingDots(text)
}

func repeatsCard(text, card string) bool { return orchestratorv2.RepeatsCard(text, card) }

// placeholder is a reply of only an ellipsis, with any emphasis around it.
var placeholder = regexp.MustCompile(`^[\s*_]*(?:\.{3}|…)[.…]*[\s*_]*$`)

var leadingDots = regexp.MustCompile(`^(?:\s*[*_]*(?:\.{3}|…)[.…]*[*_]*[ \t]*\r?\n(?:[ \t]*\r?\n)+)+`)

// withoutLeadingDots is what a reply says after paragraphs of only an ellipsis, which an agent can write as a block of its own first.
func withoutLeadingDots(reply string) string {
	reply = strings.TrimSpace(domain.KeepDotsInCode(reply))
	return strings.TrimSpace(leadingDots.ReplaceAllString(reply, ""))
}

// isPlaceholder reports text an agent writes to end a wake it has nothing to say in, though no tag says so.
func isPlaceholder(text string) bool {
	return placeholder.MatchString(text)
}

// digestLine reports a reply that starts with DigestMarker and the text after it, or "" for a placeholder.
func digestLine(reply string) (string, bool) {
	tag, text := splitTag(reply)
	if tag != DigestMarker {
		return "", false
	}
	if isPlaceholder(text) {
		return "", true
	}
	return text, true
}

func (o *Outcomes) releaseHeld(ctx context.Context, now time.Time) error {
	o.mu.Lock()
	held := o.held
	o.held = nil
	o.mu.Unlock()
	keep := func(h heldTell) {
		o.mu.Lock()
		o.held = append(o.held, h)
		o.mu.Unlock()
	}
	if len(held) == 0 {
		return nil
	}
	items, err := o.d.Store.ListPendingOrchestratorDigestItems(ctx)
	if err != nil {
		for _, h := range held {
			keep(h)
		}
		return err
	}
	pending := map[string]bool{}
	for _, item := range items {
		pending[item.ID] = true
	}
	var errs []error
	for _, h := range held {
		if o.heldTellWaits(ctx, h, pending, now, keep, &errs) {
			continue
		}
		if err := o.sendTell(ctx, h.wake, h.message); err != nil {
			keep(h)
			errs = append(errs, err)
			continue
		}
		if h.digestID != "" {
			if _, err := o.d.Store.MarkOrchestratorDigestItemsDelivered(ctx, []string{h.digestID}, "tell:"+h.wake.Key, now); err != nil {
				errs = append(errs, err)
			}
		}
		o.d.Logger.Info("orchestrator tell released after the quiet window", "wakeKey", h.wake.Key, "heldFor", now.Sub(h.since).Round(time.Second).String())
	}
	return errors.Join(errs...)
}

// heldTellWaits applies the release guards to a held tell: it is kept while the user is
// active, dropped when a digest already told the user, and while the project is paused left to the digest, or kept
// until the unpause with the digest off. It reports whether the tell is not sent now.
func (o *Outcomes) heldTellWaits(ctx context.Context, h heldTell, pending map[string]bool, now time.Time, keep func(heldTell), errs *[]error) bool {
	if o.userActive(ctx, h.wake, now) {
		keep(h)
		return true
	}
	// A digest delivered meanwhile already told the user.
	if h.digestID != "" && !pending[h.digestID] {
		return true
	}
	// A pause applies again on release: it leaves the tell to its digest line.
	project, _, err := o.d.Store.GetProject(ctx, string(h.wake.ProjectID))
	if err != nil {
		keep(h)
		*errs = append(*errs, err)
		return true
	}
	if project.Config.Paused {
		if !project.Config.Digest.Enabled {
			keep(h)
			return true
		}
		o.d.Logger.Info("orchestrator held tell not sent: paused", "wakeKey", h.wake.Key)
		if len(h.wake.RoutineResults) > 0 {
			// The digest does not take a stand-in with routine results, so its headline joins it as a line.
			*errs = append(*errs, o.toDigestLine(ctx, h.wake.ProjectID, h.wake.Key, saidOrResults(h.message, h.wake.RoutineResults), h.digestID, now))
		}
		return true
	}
	return false
}

// OpenWakeReports lists the reports of wakes still waiting for an outcome, which retention must keep.
func (o *Outcomes) OpenWakeReports() map[string]bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	out := map[string]bool{}
	for _, wakes := range o.open {
		for _, w := range wakes {
			for _, id := range w.ReportIDs {
				out[id] = true
			}
		}
	}
	for _, h := range o.held {
		for _, id := range h.wake.ReportIDs {
			out[id] = true
		}
	}
	return out
}

type wakeLogLine struct {
	WakeKey               string             `json:"wake_key"`
	ProjectID             domain.ProjectID   `json:"project_id"`
	OrchestratorSessionID domain.SessionID   `json:"orchestrator_session_id"`
	TriggerKind           string             `json:"trigger_kind"`
	TriggerRef            string             `json:"trigger_ref"`
	ReportIDs             []string           `json:"report_ids"`
	EventIDs              []string           `json:"event_ids"`
	FilterReasons         []string           `json:"filter_reasons"`
	Outcome               domain.WakeOutcome `json:"outcome"`
	Reason                string             `json:"reason"`
	Message               string             `json:"message"`
	DigestItemID          string             `json:"digest_item_id"`
	DowngradedBy          string             `json:"downgraded_by"`
	Held                  bool               `json:"held,omitempty"`
	TokensIn              int64              `json:"tokens_in"`
	TokensOut             int64              `json:"tokens_out"`
	StartedAt             time.Time          `json:"started_at"`
	EndedAt               time.Time          `json:"ended_at"`
}

// log writes the wake's one structured line at outcome time.
func (o *Outcomes) log(w openWake, res wakeResult) {
	line := wakeLogLine{
		WakeKey: w.Key, ProjectID: w.ProjectID, OrchestratorSessionID: w.SessionID, TriggerKind: string(w.TriggerKind), TriggerRef: w.TriggerRef,
		ReportIDs: nonNil(w.ReportIDs), EventIDs: nonNil(w.EventIDs), FilterReasons: nonNil(w.Reasons),
		Outcome: res.Outcome, Reason: res.Reason, Message: res.Message,
		DigestItemID: res.DigestItemID, DowngradedBy: string(cmp.Or(res.DowngradedBy, domain.WakeDowngradeNone)),
		Held: res.Held, StartedAt: w.StartedAt, EndedAt: o.d.Now().UTC(),
	}
	data, err := json.Marshal(line)
	if err != nil {
		return
	}
	o.d.Logger.Info("orchestrator wake", "wake", json.RawMessage(data))
}

func nonNil(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}

// digestOn reports whether the project shows the user a digest; off by default.
func (o *Outcomes) digestOn(ctx context.Context, projectID domain.ProjectID) (bool, error) {
	project, _, err := o.d.Store.GetProject(ctx, string(projectID))
	if err != nil {
		return false, err
	}
	return project.Config.Digest.Enabled, nil
}

// routineFileHolder is the orchestrator holding a routine worker's handed-over files: its parent, which a
// replacement orchestrator that the report was delivered to is not; target when the parent is not known.
func (o *Outcomes) routineFileHolder(ctx context.Context, worker, target domain.SessionID) domain.SessionID {
	if session, ok, err := o.d.Store.GetSession(ctx, worker); err == nil && ok && session.ParentSessionID != "" {
		return session.ParentSessionID
	}
	return target
}

// artifactDir is a session's artifact directory, or "" when it is not known.
func (o *Outcomes) artifactDir(ctx context.Context, id domain.SessionID) string {
	if session, ok, err := o.d.Store.GetSession(ctx, id); err == nil && ok && session.Metadata.ArtifactDir != "" {
		return session.Metadata.ArtifactDir
	}
	if o.d.ArtifactDir != nil {
		return o.d.ArtifactDir(id)
	}
	return ""
}

// routineResultText is a routine worker's result as the user reads it under a tell: its note and the links of what it made.
// A file handed to the orchestrator, a copy in its artifact directory dir, links there; any other file is named only.
func routineResultText(r domain.ReportRecord, orchestrator domain.SessionID, dir string) string {
	parts := []string{strings.TrimSpace(cmp.Or(r.Note, r.Message))}
	for _, output := range r.Outputs {
		switch output.Kind {
		case domain.ReportOutputPRCreated, domain.ReportOutputPRReviewed:
			parts = append(parts, "- PR: "+output.Reference)
		case domain.ReportOutputArtifact:
			parts = append(parts, "- File: "+routineFileLink(r.ProjectID, orchestrator, dir, output))
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

// routineFileLink links a file only by where it is, never by its label, which the reporter chose.
func routineFileLink(project domain.ProjectID, orchestrator domain.SessionID, dir string, output domain.ReportOutput) string {
	rel, ok := "", false
	if filepath.IsAbs(output.Reference) {
		rel, ok = sessionartifacts.RelPath(dir, output.Reference)
	}
	if ok {
		_, err := os.Lstat(output.Reference)
		ok = err == nil
	}
	if !ok || project == "" || orchestrator == "" {
		return filepath.Base(output.Reference)
	}
	segments := strings.Split(rel, "/")
	for i, segment := range segments {
		segments[i] = url.PathEscape(segment)
	}
	label := strings.NewReplacer("\\", "\\\\", "[", "\\[", "]", "\\]").Replace(rel)
	return "[" + label + "](ao://sessions/" + url.PathEscape(string(project)) + "/" + url.PathEscape(string(orchestrator)) + "/artifacts/" + strings.Join(segments, "/") + ")"
}
