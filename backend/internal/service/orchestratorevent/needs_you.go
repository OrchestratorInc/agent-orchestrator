package orchestratorevent

import (
	"cmp"
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
	rules "github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
)

// NeedsYouStore is what NeedsYou reads. It writes nothing: what the user dealt with follows from their messages in the chat.
type NeedsYouStore interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	ListProjectPendingInteractions(ctx context.Context, project domain.ProjectID) ([]domain.OpenInteraction, error)
	ListSettledInteractions(ctx context.Context, id domain.SessionID, since time.Time) ([]domain.SettledInteraction, error)
	FailedLatestTurns(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.FailedTurn, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	ListReportsByProject(ctx context.Context, project domain.ProjectID) ([]domain.ReportRecord, error)
	ListOrchestratorFollowUps(ctx context.Context, project domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListWorkerPRs(ctx context.Context, project domain.ProjectID) ([]ports.WorkerPR, error)
	GetPR(ctx context.Context, url string) (domain.PullRequest, bool, error)
	GetReport(ctx context.Context, id string) (domain.ReportRecord, bool, error)
	WakeTurnEnded(ctx context.Context, turnID string) (bool, error)
	RequestShown(ctx context.Context, id domain.SessionID, requestID string) (bool, error)
	ListChatEntries(ctx context.Context, id domain.SessionID, since time.Time) ([]domain.ChatEntry, error)
	ChatWork(ctx context.Context, id domain.SessionID) (domain.ChatWork, error)
}

// NeedsYou lists what waits for the user in an orchestrator's project.
type NeedsYou struct {
	store NeedsYouStore
	mode  func(context.Context) domain.OrchestratorMode
	now   func() time.Time
	// connectors are the connectors agents ask the user to add, which no chat stores.
	connectors func(context.Context) []domain.OpenInteraction
}

// SetConnectorRequests adds the connectors agents ask the user to add. Call it before the first List.
func (n *NeedsYou) SetConnectorRequests(list func(context.Context) []domain.OpenInteraction) {
	n.connectors = list
}

// NewNeedsYou constructs NeedsYou. now defaults to time.Now.
func NewNeedsYou(store NeedsYouStore, mode func(context.Context) domain.OrchestratorMode, now func() time.Time) *NeedsYou {
	if now == nil {
		now = time.Now
	}
	return &NeedsYou{store: store, mode: mode, now: now}
}

// need is an open item with what ties the orchestrator's messages to it.
type need struct {
	domain.NeedsYouItem
	// source is the news that wakes the orchestrator about it, as wakeSources names it.
	source string
	// prLinks and workerLink are how a message names it. A message that also names one of the worker's PRs is about the PR.
	prLinks    []string
	workerLink string
	workerPRs  []string
	// others are when the worker's other items waited that only its link names. SettledAt is zero while one still waits.
	others      []domain.SettledInteraction
	askedAt     int64
	undismissed bool
	// handled is set while the orchestrator still works on the news.
	handled bool
	// aside is a request the worker itself does not wait on: a connector it asked for, or a subagent's.
	aside bool
	// direct is set for the user's own business with a worker, which the orchestrator does not handle.
	direct bool
}

// List returns a project's open items: permission requests first, then the longest wait first.
func (n *NeedsYou) List(ctx context.Context, projectID domain.ProjectID) ([]domain.NeedsYouItem, error) {
	needs, chat, err := n.open(ctx, projectID)
	if err != nil {
		return nil, err
	}
	out := []domain.NeedsYouItem{}
	for _, item := range needs {
		if !chat.dealtWith(item) {
			out = append(out, item.NeedsYouItem)
		}
	}
	slices.SortStableFunc(out, func(a, b domain.NeedsYouItem) int {
		return cmp.Or(
			cmp.Compare(rank(a.Kind != domain.NeedsYouPermission), rank(b.Kind != domain.NeedsYouPermission)),
			cmp.Compare(rank(a.Since.IsZero()), rank(b.Since.IsZero())),
			a.Since.Compare(b.Since),
			cmp.Compare(a.ID, b.ID),
		)
	})
	return out, nil
}

// open is every need nothing else handles, with the chat that tells which ones the user dealt with.
func (n *NeedsYou) open(ctx context.Context, projectID domain.ProjectID) ([]need, chatReading, error) {
	project, ok, err := n.store.GetProject(ctx, string(projectID))
	if err != nil {
		return nil, chatReading{}, err
	}
	if !ok {
		return nil, chatReading{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	sessions, err := n.store.ListSessions(ctx, projectID)
	if err != nil {
		return nil, chatReading{}, err
	}
	orchestrator, hasOrchestrator := newestLiveOrchestrator(sessions)
	workers := map[domain.SessionID]domain.SessionRecord{}
	for _, rec := range sessions {
		if rec.Kind == domain.KindWorker && !rec.IsTaskPreparation && rec.RequestedOutput != domain.RequestedOutputRoutine {
			workers[rec.ID] = rec
		}
	}
	reports, err := n.store.ListReportsByProject(ctx, projectID)
	if err != nil {
		return nil, chatReading{}, err
	}
	followUps, err := n.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return nil, chatReading{}, err
	}

	needs, err := n.asks(ctx, project, orchestrator, workers, workersSubagents(sessions, workers))
	if err != nil {
		return nil, chatReading{}, err
	}
	asking := map[domain.SessionID]bool{}
	for _, item := range needs {
		asking[item.SessionID] = asking[item.SessionID] || !item.aside
	}
	prs, prLinks, err := n.pullRequests(ctx, projectID, workers, followUps)
	if err != nil {
		return nil, chatReading{}, err
	}
	failures, err := n.failures(ctx, workers, asking, reports, followUps, hasOrchestrator && !project.Config.Paused)
	if err != nil {
		return nil, chatReading{}, err
	}
	for _, item := range failures {
		asking[item.SessionID] = true
	}
	needs = append(needs, failures...)
	for _, item := range prs {
		if item.Kind != domain.NeedsYouStuck || !asking[item.SessionID] {
			needs = append(needs, item)
		}
	}

	var entries []domain.ChatEntry
	if since, ok := oldestNews(needs); ok {
		if entries, err = n.store.ListChatEntries(ctx, cmp.Or(orchestrator.ID, lastOrchestrator(sessions)), since); err != nil {
			return nil, chatReading{}, err
		}
	}
	chat := newChatReading(entries, reports, followUps)
	linked := map[domain.SessionID][]need{}
	for _, item := range needs {
		if item.workerLink != "" {
			linked[item.SessionID] = append(linked[item.SessionID], item)
		}
	}
	settled := map[domain.SessionID][]domain.SettledInteraction{}
	for id, items := range linked {
		if since, ok := oldestNews(items); ok && len(entries) > 0 {
			if settled[id], err = n.store.ListSettledInteractions(ctx, id, since); err != nil {
				return nil, chatReading{}, err
			}
		}
	}
	out := []need{}
	for _, item := range needs {
		item.workerPRs, item.others = prLinks[item.SessionID], slices.Clone(settled[item.SessionID])
		for _, other := range linked[item.SessionID] {
			if other.ID != item.ID {
				item.others = append(item.others, domain.SettledInteraction{CreatedAt: other.Since})
			}
		}
		if !item.handled && (item.Kind != domain.NeedsYouStuck || item.direct || !hasOrchestrator || n.overdue(item.Since) || !chat.working(item.source)) {
			out = append(out, item)
		}
	}
	return out, chat, nil
}

func (n *NeedsYou) overdue(since time.Time) bool {
	return !n.now().Before(since.Add(WorkerQuestionWait))
}

// lastOrchestrator is the last orchestrator a project had, running or not: its chat still says what the user dealt with.
func lastOrchestrator(sessions []domain.SessionRecord) domain.SessionID {
	var newest domain.SessionRecord
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && (newest.ID == "" || rec.CreatedAt.After(newest.CreatedAt)) {
			newest = rec
		}
	}
	return newest.ID
}

func rank(last bool) int {
	if last {
		return 1
	}
	return 0
}

func oldestNews(needs []need) (time.Time, bool) {
	var oldest time.Time
	for _, item := range needs {
		if !item.undismissed && !item.Since.IsZero() && (oldest.IsZero() || item.Since.Before(oldest)) {
			oldest = item.Since
		}
	}
	return oldest, !oldest.IsZero()
}

func workerNeed(rec domain.SessionRecord, kind domain.NeedsYouKind, id, text string, since time.Time) need {
	return need{
		NeedsYouItem: domain.NeedsYouItem{
			ID: string(kind) + ":" + id, Kind: kind, Title: firstSentence(text), Text: strings.TrimSpace(text),
			SessionID: rec.ID, SessionName: cmp.Or(rec.DisplayName, string(rec.ID)), Since: since,
		},
		workerLink: sessionLinkURL(rec),
	}
}

func sessionLinkURL(rec domain.SessionRecord) string {
	return "ao://sessions/" + url.PathEscape(string(rec.ProjectID)) + "/" + url.PathEscape(string(rec.ID))
}

// workersSubagents are the live subagents working for a worker, each with that worker.
func workersSubagents(sessions []domain.SessionRecord, workers map[domain.SessionID]domain.SessionRecord) map[domain.SessionID]subagentOf {
	byID := map[domain.SessionID]domain.SessionRecord{}
	for _, rec := range sessions {
		byID[rec.ID] = rec
	}
	out := map[domain.SessionID]subagentOf{}
	for _, rec := range sessions {
		if rec.Kind != domain.KindSubagent || rec.IsTerminated {
			continue
		}
		owner := rec
		for seen := map[domain.SessionID]bool{}; owner.Kind == domain.KindSubagent && !seen[owner.ID]; {
			seen[owner.ID] = true
			owner = byID[owner.ParentSessionID]
		}
		if worker, ok := workers[owner.ID]; ok {
			out[rec.ID] = subagentOf{worker: worker, tab: rec.IsTabChat()}
		}
	}
	return out
}

type subagentOf struct {
	worker domain.SessionRecord
	// tab is a chat the user opened beside the worker's, whose questions are theirs. Any other subagent asks its parent.
	tab bool
}

// asks are the open permission requests and questions of the orchestrator and its workers. A subagent's show as its worker's.
func (n *NeedsYou) asks(ctx context.Context, project domain.ProjectRecord, orchestrator domain.SessionRecord, workers map[domain.SessionID]domain.SessionRecord, subagents map[domain.SessionID]subagentOf) ([]need, error) {
	open, err := n.store.ListProjectPendingInteractions(ctx, domain.ProjectID(project.ID))
	if err != nil {
		return nil, err
	}
	inChats := len(open)
	if n.connectors != nil {
		open = append(open, n.connectors(ctx)...)
	}
	var out []need
	for i, ask := range open {
		rec, ok := workers[ask.SessionID]
		sub, isSub := subagents[ask.SessionID]
		if isSub && (sub.tab || ask.Kind == domain.ActivityKindApproval) {
			rec, ok = sub.worker, true
		}
		own := orchestrator.ID != "" && ask.SessionID == orchestrator.ID
		if own {
			rec = orchestrator
		} else if !ok {
			continue
		}
		connector := i >= inChats
		if connector && rec.IsTerminated {
			continue
		}
		kind, title, text, more := domain.NeedsYouPermission, "", ask.Summary, 0
		if ask.Kind == domain.ActivityKindUserInput {
			kind, text = domain.NeedsYouQuestion, questionText(ask)
			title, more = questionTitle(ask.Detail, ask.Summary)
		}
		item := workerNeed(rec, kind, ask.ID, text, ask.CreatedAt)
		item.Title, item.More = cmp.Or(title, item.Title), more
		item.undismissed, item.aside = kind == domain.NeedsYouPermission, isSub || connector
		if !isSub {
			if item.handled, err = n.withOrchestrator(ctx, project, orchestrator, rec, ask); err != nil {
				return nil, err
			}
			if !connector {
				item.ActivityID = ask.ID
			}
		}
		if own {
			item.FromOrchestrator, item.askedAt, item.workerLink = true, ask.Sequence, ""
		}
		out = append(out, item)
	}
	terminals := []domain.SessionRecord{orchestrator}
	for _, rec := range workers {
		terminals = append(terminals, rec)
	}
	for _, rec := range terminals {
		if rec.ID == "" || rec.IsTerminated || rec.Mode == domain.SessionModeChat {
			continue
		}
		kind := domain.NeedsYouPermission
		switch {
		case rec.Activity.State == domain.ActivityBlocked:
		case rec.Activity.State == domain.ActivityWaitingInput && rec.MidTurnForMergeArchive():
			kind = domain.NeedsYouQuestion
		default:
			continue
		}
		item := workerNeed(rec, kind, string(rec.ID), "", rec.Activity.LastActivityAt)
		item.FromOrchestrator, item.undismissed = rec.ID == orchestrator.ID, kind == domain.NeedsYouPermission
		out = append(out, item)
	}
	return out, nil
}

// questionText is a question card's questions without their choices.
func questionText(ask domain.OpenInteraction) string {
	fields := questionFields(ask.Detail)
	questions := make([]string, 0, len(fields))
	for _, field := range fields {
		questions = append(questions, field.Description)
	}
	return cmp.Or(strings.TrimSpace(strings.Join(questions, "\n")), ask.Summary)
}

var sentenceEnd = regexp.MustCompile(`[.!?]\s|[。！？]|\n`)

func firstSentence(text string) string {
	text = strings.TrimSpace(text)
	if end := sentenceEnd.FindStringIndex(text); end != nil {
		text = strings.TrimSpace(text[:end[1]])
	}
	return text
}

// failures are the live workers that failed or reported blocked and that nothing is handling. A worker that already asks
// the user something is left out.
func (n *NeedsYou) failures(ctx context.Context, workers map[domain.SessionID]domain.SessionRecord, asking map[domain.SessionID]bool, reports []domain.ReportRecord, followUps []domain.OrchestratorFollowUp, delivers bool) ([]need, error) {
	var ids []domain.SessionID
	for id, rec := range workers {
		if !rec.IsTerminated && !asking[id] && rec.Activity.State != domain.ActivityActive {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	failed, err := n.store.FailedLatestTurns(ctx, ids)
	if err != nil {
		return nil, err
	}
	turns, err := n.store.ListWorkerTurns(ctx)
	if err != nil {
		return nil, err
	}
	latest := map[domain.SessionID]domain.ReportRecord{}
	for _, r := range reports {
		if r.State != domain.ReportSilent {
			latest[r.SessionID] = r
		}
	}
	timers := map[domain.SessionID]time.Time{}
	for _, f := range followUps {
		if f.Status == domain.FollowUpOpen && f.Kind == domain.FollowUpTimer && f.TargetSessionID != "" && f.CreatedAt.After(timers[f.TargetSessionID]) {
			timers[f.TargetSessionID] = f.CreatedAt
		}
	}
	var out []need
	for _, id := range ids {
		rec := workers[id]
		var item need
		report, reported := latest[id]
		turn, turnFailed := failed[id]
		switch {
		case rec.ProvisionState == domain.SessionProvisionFailed:
			item = workerNeed(rec, domain.NeedsYouFailed, string(id), rec.ProvisionError, startedAt(rec))
		case turnFailed && !turn.Resumes:
			item = workerNeed(rec, domain.NeedsYouFailed, string(id), turn.Error, turn.At)
			if strings.Contains(turn.Error, `{"`) {
				item.Title = ""
			}
		case reported && report.State.Blocking() && !isQuestionReport(report.ID) && !turnFailed && !turns[id].StartedAt.After(report.CreatedAt):
			if asked, err := n.store.RequestShown(ctx, id, domain.ReportQuestionPrefix+report.ID); err != nil {
				return nil, err
			} else if asked {
				continue
			}
			work, err := n.store.ChatWork(ctx, id)
			if err != nil {
				return nil, err
			}
			if work.UserWaits || work.LastWrote.After(report.CreatedAt) {
				continue
			}
			item = workerNeed(rec, domain.NeedsYouStuck, string(id), cmp.Or(report.Note, report.Message), report.CreatedAt)
			item.source, item.direct = "report:"+report.ID, report.UserKnows()
			waiting := report.DeliveryState == domain.ReportPending || report.DeliveryState == domain.ReportClaimed
			item.handled = delivers && waiting && !n.overdue(report.CreatedAt) && !rec.StartedByUser && !item.direct && report.FilterDecision != domain.ReportFilterHold
		default:
			continue
		}
		item.handled = item.handled || timers[id].After(item.Since)
		out = append(out, item)
	}
	return out, nil
}

// startedAt is when a session's last start-up step began.
func startedAt(rec domain.SessionRecord) time.Time {
	at := rec.CreatedAt
	for _, step := range rec.ProvisionSteps {
		if step.StartedAt != nil && step.StartedAt.After(at) {
			at = *step.StartedAt
		}
	}
	return at
}

// pullRequests are the workers' PRs that are ready for the user or stuck, and how each worker's open PRs are named. What a
// PR is ready for and since when is what its needs_user watch saw. Without a watch neither the wait nor a reply is known.
func (n *NeedsYou) pullRequests(ctx context.Context, projectID domain.ProjectID, workers map[domain.SessionID]domain.SessionRecord, followUps []domain.OrchestratorFollowUp) ([]need, map[domain.SessionID][]string, error) {
	watches := map[string]domain.OrchestratorFollowUp{}
	for _, f := range followUps {
		if ref, ok := domain.ParsePRWatchRef(f.RelatedRef); ok && f.ForPR() && f.MatchEvent == domain.PRWatchNeedsUser {
			if following(watches[ref.Key()]) && !following(f) {
				continue
			}
			watches[ref.Key()] = f
		}
	}
	tracked, err := n.store.ListWorkerPRs(ctx, projectID)
	if err != nil {
		return nil, nil, err
	}
	var out []need
	links := map[domain.SessionID][]string{}
	add := func(pr domain.PullRequest, watch domain.OrchestratorFollowUp, state rules.Attention) {
		rec, ok := workers[pr.SessionID]
		if !ok {
			return
		}
		names := []string{pr.URL}
		key := pr.URL
		if ref, ok := domain.ParsePRWatchRef(pr.URL); ok {
			names, key = []string{ref.URL(), ref.String()}, ref.Key()
		}
		links[rec.ID] = append(links[rec.ID], names...)
		var kind domain.NeedsYouKind
		var since time.Time
		stuck := state.StuckSince()
		switch {
		case state.Ready == rules.ReadyReview:
			kind, since = domain.NeedsYouReview, state.ReadyAt
		case state.Ready == rules.ReadyMerge:
			kind, since = domain.NeedsYouMerge, state.ReadyAt
		case !stuck.IsZero() && !stuck.After(n.now()):
			kind, since = domain.NeedsYouStuck, stuck
		default:
			return
		}
		// A watch that ended knows only what it saw: not since when a later change waits.
		if seen := watchSeen(watch).Needs; watch.ID == "" || (!following(watch) && !since.Equal(seen.ReadyAt) && !since.Equal(seen.StuckSince())) {
			since = time.Time{}
		}
		item := workerNeed(rec, kind, pr.URL, pr.Title, since)
		item.Title, item.PRURL, item.source, item.prLinks, item.workerLink = strings.TrimSpace(pr.Title), pr.URL, "pr:"+key, names, ""
		item.handled = kind == domain.NeedsYouStuck && watch.Status == domain.FollowUpOpen && !watch.DueAt.IsZero()
		out = append(out, item)
	}
	seen := map[string]bool{}
	for _, t := range tracked {
		if t.Watched.Merged || t.Watched.Closed {
			continue
		}
		ref, ok := domain.ParsePRWatchRef(t.Stored.URL)
		watch := domain.OrchestratorFollowUp{}
		if ok {
			seen[ref.Key()], watch = true, watches[ref.Key()]
		}
		// Without a watch nothing remembers how long its head has had no checks.
		before := rules.Seen{NoChecks: t.Watched.HeadSHA}
		if watch.ID != "" {
			before = watchSeen(watch)
		}
		now := rules.Judge(string(domain.PRWatchNeedsUser), before, t.Watched, ports.WatchedThreads{}, false, n.now().UTC())
		add(t.Stored, watch, now.Seen.Needs)
	}
	for key, watch := range watches {
		if seen[key] || !following(watch) {
			continue
		}
		ref, _ := domain.ParsePRWatchRef(watch.RelatedRef)
		pr, ok, err := n.store.GetPR(ctx, ref.URL())
		if err != nil {
			return nil, nil, err
		}
		if ok && !pr.Merged && !pr.Closed {
			add(pr, watch, watchSeen(watch).Needs)
		}
	}
	return out, links, nil
}

func following(watch domain.OrchestratorFollowUp) bool {
	return watch.Status == domain.FollowUpOpen || watch.Status == domain.FollowUpFired
}

func watchSeen(f domain.OrchestratorFollowUp) rules.Seen {
	var seen rules.Seen
	if f.PRSeen == "" || json.Unmarshal([]byte(f.PRSeen), &seen) != nil {
		return rules.Seen{}
	}
	return seen
}

// chatReading is the orchestrator's chat as far as it says what the user dealt with.
type chatReading struct {
	entries []domain.ChatEntry
	// sources are the news each of the orchestrator's own turns was woken with.
	sources map[string]map[string]bool
	// userFrom is where the user's own message first joined a turn.
	userFrom map[string]int64
	running  map[string]bool
	// kept is the last thing a turn said before the user joined it, by turn, when nothing answered them: the chat shows it once the turn ends.
	kept map[string]string
}

func newChatReading(entries []domain.ChatEntry, reports []domain.ReportRecord, followUps []domain.OrchestratorFollowUp) chatReading {
	c := chatReading{sources: map[string]map[string]bool{}, userFrom: map[string]int64{}, running: map[string]bool{}, kept: map[string]string{}}
	joined := map[string]string{}
	sent := map[string]bool{}
	// A queued message sent into a running turn is stored twice: it answers what was there when written, and joins the turn at its last copy.
	joinedAt := map[string]int64{}
	for _, e := range entries {
		if e.Author == domain.ChatEntryUser && e.ClientID != "" {
			joinedAt[e.ClientID] = e.Sequence
		}
	}
	for _, e := range entries {
		if e.QueuedTurnID != "" {
			joined[e.QueuedTurnID] = e.TurnID
		}
		if e.Running {
			c.running[e.TurnID] = true
		}
		if e.Author == domain.ChatEntryUser {
			if _, ok := c.userFrom[e.TurnID]; !ok && e.TurnID != "" && (e.ClientID == "" || e.Sequence == joinedAt[e.ClientID]) {
				c.userFrom[e.TurnID] = e.Sequence
			}
			if e.ClientID != "" && sent[e.ClientID] {
				continue
			}
			sent[e.ClientID] = true
		}
		c.entries = append(c.entries, e)
	}
	c.keepUnanswered()
	add := func(turn, source string) {
		if turn == "" {
			return
		}
		turn = cmp.Or(joined[turn], turn)
		if c.sources[turn] == nil {
			c.sources[turn] = map[string]bool{}
		}
		c.sources[turn][source] = true
	}
	for _, r := range reports {
		add(r.DeliveredTurnID, "report:"+r.ID)
	}
	for _, f := range followUps {
		source := "follow-up:" + f.ID
		if ref, ok := domain.ParsePRWatchRef(f.RelatedRef); ok && f.ForPR() {
			source = "pr:" + ref.Key()
		}
		if f.FiredReportID == "" {
			add(f.FiredTurnID, source)
		}
	}
	return c
}

func (c chatReading) keepUnanswered() {
	typed, answered := map[string]bool{}, map[string]bool{}
	for _, e := range c.entries {
		from, joined := c.userFrom[e.TurnID]
		switch {
		case !joined || c.running[e.TurnID]:
		case e.Author == domain.ChatEntryUser:
			typed[e.TurnID] = typed[e.TurnID] || !strings.HasPrefix(e.ClientID, ports.ChatInputAnswerPrefix)
		case e.Author == domain.ChatEntrySystem:
		case e.Sequence > from:
			answered[e.TurnID] = true
		case e.Author == domain.ChatEntryAgent && !isDigest(e):
			c.kept[e.TurnID] = e.ID
		}
	}
	for turn := range c.kept {
		if !typed[turn] || answered[turn] {
			delete(c.kept, turn)
		}
	}
}

func isDigest(e domain.ChatEntry) bool {
	return strings.HasPrefix(strings.TrimSpace(strings.ToLower(e.Links)), orchestratorv2.DigestMarker)
}

// working reports whether the orchestrator is still in the turn this news woke it for.
func (c chatReading) working(source string) bool {
	for turn := range c.running {
		if source != "" && c.sources[turn][source] {
			return true
		}
	}
	return false
}

// shown reports whether the chat shows an orchestrator's entry. What it writes in a turn it was woken for is hidden until
// the user joins; the daemon tells the rest.
func (c chatReading) shown(e domain.ChatEntry) bool {
	if e.Author == domain.ChatEntryTold {
		return true
	}
	if isDigest(e) {
		return false
	}
	from, ok := c.userFrom[e.TurnID]
	return e.Author == domain.ChatEntryAgent && ok && (from < e.Sequence || c.kept[e.TurnID] == e.ID)
}

// about reports whether an orchestrator's entry is surely about the item: it links to it, or nothing else woke its turn.
func (c chatReading) about(item need, e domain.ChatEntry) bool {
	if (e.Author != domain.ChatEntryTold && e.Author != domain.ChatEntryAgent) || !e.CreatedAt.After(item.Since) {
		return false
	}
	if mentions(e.Links, item.prLinks...) {
		return true
	}
	if item.workerLink != "" && mentions(e.Links, item.workerLink) && !mentions(e.Links, item.workerPRs...) {
		return !slices.ContainsFunc(item.others, func(other domain.SettledInteraction) bool {
			return other.CreatedAt.Before(e.CreatedAt) && (other.SettledAt.IsZero() || !other.SettledAt.Before(e.CreatedAt))
		})
	}
	_, joined := c.userFrom[e.TurnID]
	news := c.sources[e.TurnID]
	return item.source != "" && !joined && len(news) == 1 && news[item.source]
}

// dealtWith reports whether the user replied or reacted to a message about the item, or wrote their next message directly
// after one.
func (c chatReading) dealtWith(item need) bool {
	if item.undismissed || item.Since.IsZero() {
		return false
	}
	about := map[string]bool{}
	raised := -1
	for i, e := range c.entries {
		if c.about(item, e) {
			about[e.ID] = true
			if raised < 0 && item.askedAt == 0 && !e.OffBranch && c.shown(e) {
				raised = i
			}
		}
	}
	for _, e := range c.entries {
		if e.Author == domain.ChatEntryUser && slices.ContainsFunc(e.Quotes, func(id string) bool { return about[id] }) {
			return true
		}
	}
	after, turn, since, unseen := item.askedAt, "", item.Since, false
	if raised >= 0 {
		e := c.entries[raised]
		after, turn, since, unseen = e.Sequence, e.TurnID, e.CreatedAt, c.kept[e.TurnID] == e.ID
	} else if after == 0 {
		return false
	}
	adjacent := true
	for _, e := range c.entries {
		if e.Sequence <= after || e.OffBranch {
			continue
		}
		if e.Author == domain.ChatEntryUser {
			if !adjacent || (unseen && e.TurnID == turn) || e.CreatedAt.Before(since) || len(e.Quotes) > 0 || strings.HasPrefix(e.ClientID, ports.ChatInputAnswerPrefix) {
				continue
			}
			return true
		}
		if !c.shown(e) {
			continue
		}
		if about[e.ID] {
			adjacent, turn, since, unseen = true, e.TurnID, e.CreatedAt, c.kept[e.TurnID] == e.ID
		} else if turn == "" || e.TurnID != turn {
			adjacent = false
		}
	}
	return false
}

// mentions reports whether text holds one of the names whole: a PR's number or a session's ID must not go on.
func mentions(text string, names ...string) bool {
	text = strings.ToLower(text)
	for _, name := range names {
		name = strings.ToLower(name)
		for rest := text; name != ""; {
			at := strings.Index(rest, name)
			if at < 0 {
				break
			}
			whole := (at == 0 || strings.Contains(name, "://") || !inName(rest[at-1])) && (at+len(name) == len(rest) || !inName(rest[at+len(name)]))
			if whole {
				return true
			}
			rest = rest[at+len(name):]
		}
	}
	return false
}

func inName(c byte) bool {
	return c == '-' || c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z')
}
