package orchestratorevent

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/needsyou"
	rules "github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

// NeedsYouStore is what NeedsYou reads. It writes nothing: what the user dealt with follows from their messages in the chat.
type NeedsYouStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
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

// NeedsYou lists what an orchestrator's workers wait on the user for. The orchestrator's own requests show in its chat and sidebar row.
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
	tie needsyou.Item
	// handled is set while the orchestrator still works on the news.
	handled bool
	// aside is a request the worker itself does not wait on: a connector it asked for, or a subagent's.
	aside bool
	// direct is set for the user's own business with a worker, which the orchestrator does not handle.
	direct bool
	// ask is the open question or request it shows.
	ask domain.OpenInteraction
	// report is a blocked report as the worker wrote it, for a card that shows links.
	report string
}

// visibleSession reads a session the caller may see, to name it in what they read.
func (n *NeedsYou) visibleSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, found, err := n.store.GetSession(ctx, id)
	if err != nil || !found || !access.SeesProject(ctx, string(rec.ProjectID)) {
		return domain.SessionRecord{}, false, err
	}
	return rec, true, nil
}

// List returns a project's open items: permission requests first, then the longest wait first.
func (n *NeedsYou) List(ctx context.Context, projectID domain.ProjectID) ([]domain.NeedsYouItem, error) {
	needs, chat, err := n.open(ctx, projectID)
	if err != nil {
		return nil, err
	}
	out := []domain.NeedsYouItem{}
	for _, item := range needs {
		if !chat.DealtWith(item.tie) {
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

// UserMessage lists the worker questions the user was asked with their message to the orchestrator, so it can pass an answer on.
func (n *NeedsYou) UserMessage(ctx context.Context, orchestrator domain.SessionRecord) (string, func(bool)) {
	done := func(bool) {}
	if !n.v2(ctx) || orchestrator.ProjectID == "" {
		return "", done
	}
	needs, _, err := n.open(ctx, orchestrator.ProjectID)
	if err != nil {
		slog.Default().Warn("orchestrator: list the workers' open questions", "projectID", orchestrator.ProjectID, "error", err)
		return "", done
	}
	var open []needsyou.OpenQuestion
	for _, item := range needs {
		if item.Kind == domain.NeedsYouQuestion && !item.aside && item.ask.RequestID != "" && !item.ask.AsksForReview() && !secretrequest.IsCard(item.ask.Detail) {
			open = append(open, needsyou.OpenQuestion{
				Worker: item.SessionName, Link: item.tie.WorkerLink, Since: item.Since, Schema: askSchema(item.ask.Detail), Summary: item.ask.Summary,
				AnswerWith: fmt.Sprintf("pending_respond (sessionId %s, requestId %s; pending_list has its schema)", item.SessionID, item.ask.RequestID),
			})
		}
	}
	return needsyou.OpenQuestionsNote(open), done
}

// open is every need nothing else handles, with the chat that tells which ones the user dealt with.
func (n *NeedsYou) open(ctx context.Context, projectID domain.ProjectID) ([]need, needsyou.Chat, error) {
	project, ok, err := n.store.GetProject(ctx, string(projectID))
	if err != nil {
		return nil, needsyou.Chat{}, err
	}
	if !ok {
		return nil, needsyou.Chat{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	sessions, err := n.store.ListSessions(ctx, projectID)
	if err != nil {
		return nil, needsyou.Chat{}, err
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
		return nil, needsyou.Chat{}, err
	}
	followUps, err := n.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return nil, needsyou.Chat{}, err
	}

	needs, err := n.asks(ctx, project, orchestrator, workers, workersSubagents(sessions, workers))
	if err != nil {
		return nil, needsyou.Chat{}, err
	}
	asking := map[domain.SessionID]bool{}
	for _, item := range needs {
		asking[item.SessionID] = asking[item.SessionID] || !item.aside
	}
	prs, prLinks, err := n.pullRequests(ctx, projectID, workers, followUps)
	if err != nil {
		return nil, needsyou.Chat{}, err
	}
	failures, err := n.failures(ctx, workers, asking, reports, followUps, hasOrchestrator && !project.Config.Paused)
	if err != nil {
		return nil, needsyou.Chat{}, err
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
			return nil, needsyou.Chat{}, err
		}
	}
	chat := needsyou.NewChat(entries, chatNews(reports, followUps))
	linked := map[domain.SessionID][]need{}
	for _, item := range needs {
		if item.tie.WorkerLink != "" {
			linked[item.SessionID] = append(linked[item.SessionID], item)
		}
	}
	settled := map[domain.SessionID][]domain.SettledInteraction{}
	for id, items := range linked {
		if since, ok := oldestNews(items); ok && len(entries) > 0 {
			if settled[id], err = n.store.ListSettledInteractions(ctx, id, since); err != nil {
				return nil, needsyou.Chat{}, err
			}
		}
	}
	out := []need{}
	for _, item := range needs {
		item.tie.WorkerPRs, item.tie.Others = prLinks[item.SessionID], slices.Clone(settled[item.SessionID])
		for _, other := range linked[item.SessionID] {
			if other.ID != item.ID {
				item.tie.Others = append(item.tie.Others, domain.SettledInteraction{CreatedAt: other.Since})
			}
		}
		if !item.handled && (item.Kind != domain.NeedsYouStuck || item.direct || !hasOrchestrator || n.overdue(item.Since) || !chat.Working(item.tie.Source)) {
			out = append(out, item)
		}
	}
	return out, chat, nil
}

func (n *NeedsYou) overdue(since time.Time) bool {
	return !n.now().Before(since.Add(needsyou.QuestionWait))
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
		if !item.tie.Undismissed && !item.Since.IsZero() && (oldest.IsZero() || item.Since.Before(oldest)) {
			oldest = item.Since
		}
	}
	return oldest, !oldest.IsZero()
}

func workerNeed(rec domain.SessionRecord, kind domain.NeedsYouKind, id, text string, since time.Time) need {
	return need{
		NeedsYouItem: domain.NeedsYouItem{
			ID: string(kind) + ":" + id, Kind: kind, Title: needsyou.FirstSentence(text), Text: strings.TrimSpace(text),
			SessionID: rec.ID, SessionName: cmp.Or(rec.DisplayName, string(rec.ID)), Since: since,
		},
		tie: needsyou.Item{Since: since, WorkerLink: sessionLinkURL(rec)},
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
	// tab is a chat the user opened beside the worker's, whose questions are theirs. Any other subagent asks its parent, but never for a secret.
	tab bool
}

// asks are the workers' open permission requests and questions. A subagent's show as its worker's.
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
		if isSub && (sub.tab || ask.Kind == domain.ActivityKindApproval || secretrequest.IsCard(ask.Detail)) {
			rec, ok = sub.worker, true
		}
		connector := i >= inChats
		if !ok || (connector && rec.IsTerminated) {
			continue
		}
		kind, title, text, more := domain.NeedsYouPermission, "", ask.Summary, 0
		if ask.Kind == domain.ActivityKindUserInput {
			schema, summary := namedQuestion(ctx, ask.Detail, ask.Summary, n.visibleSession)
			kind, text = domain.NeedsYouQuestion, needsyou.QuestionText(schema, summary)
			title, more = needsyou.QuestionTitle(schema, summary)
		}
		item := workerNeed(rec, kind, ask.ID, text, ask.CreatedAt)
		item.Title, item.More = cmp.Or(title, item.Title), more
		item.tie.Undismissed, item.aside, item.ask = true, isSub || connector, ask
		if !isSub {
			if item.handled, err = n.withOrchestrator(ctx, project, orchestrator, rec, ask); err != nil {
				return nil, err
			}
			if !connector {
				item.ActivityID = ask.ID
			}
		}
		out = append(out, item)
	}
	for _, rec := range workers {
		if rec.IsTerminated || rec.Mode == domain.SessionModeChat {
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
		item.tie.Undismissed = true
		out = append(out, item)
	}
	return out, nil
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
			said := strings.TrimSpace(cmp.Or(report.Note, report.Message))
			item = workerNeed(rec, domain.NeedsYouStuck, string(id), domain.NameSessionLinks(ctx, said, n.visibleSession), report.CreatedAt)
			item.report = said
			item.tie.Source, item.direct = "report:"+report.ID, report.UserKnows()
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
		item.Title, item.PRURL, item.tie.Source, item.tie.PRLinks, item.tie.WorkerLink = strings.TrimSpace(pr.Title), pr.URL, "pr:"+key, names, ""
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

// chatNews is what each of the orchestrator's own turns was woken with.
func chatNews(reports []domain.ReportRecord, followUps []domain.OrchestratorFollowUp) []needsyou.News {
	var news []needsyou.News
	for _, r := range reports {
		news = append(news, needsyou.News{TurnID: r.DeliveredTurnID, Source: "report:" + r.ID})
	}
	for _, f := range followUps {
		source := "follow-up:" + f.ID
		if ref, ok := domain.ParsePRWatchRef(f.RelatedRef); ok && f.ForPR() {
			source = "pr:" + ref.Key()
		}
		if f.FiredReportID == "" {
			news = append(news, needsyou.News{TurnID: f.FiredTurnID, Source: source})
		}
	}
	return news
}
