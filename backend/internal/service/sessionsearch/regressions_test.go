package sessionsearch_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/sessionsearch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
)

// The tests in this file each pin a bug the real-data end-to-end run found.
// They run against the real store: the controller tests stub the service,
// which is how all of these got through.

// seedChatSessionAt is seedChatSession with the session's own start time.
func seedChatSessionAt(t *testing.T, store *sqlite.Store, projectID, sessionID, conversationID string, createdAt time.Time) domain.SessionRecord {
	t.Helper()
	ctx := context.Background()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: projectID, Path: "/tmp/" + projectID, RegisteredAt: createdAt}); err != nil {
		t.Fatalf("UpsertProject: %v", err)
	}
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ID: domain.SessionID(sessionID), ProjectID: domain.ProjectID(projectID), Kind: domain.KindWorker,
		Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: createdAt},
		Metadata: domain.SessionMetadata{
			WorkspacePath: "/tmp/" + projectID, ProviderConversationID: "thread-" + sessionID,
			ControllerGeneration: "generation-" + sessionID,
		},
		CreatedAt: createdAt, UpdatedAt: createdAt,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := store.CreateConversation(ctx, conversationID, domain.ConversationScopeSession,
		domain.ProjectID(projectID), session.ID, createdAt); err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	return session
}

// userMessageAt is appendUserMessage at a given time.
func userMessageAt(t *testing.T, store *sqlite.Store, session domain.SessionRecord, conversationID, messageID, text string, at time.Time) {
	t.Helper()
	turn := "turn-" + messageID
	created, err := store.AppendUserMessage(context.Background(), conversationID, session.ID, "generation-"+string(session.ID),
		domain.ConversationMessage{ID: messageID, Origin: domain.MessageOriginHuman, Text: text, ClientMessageID: "client-" + messageID},
		turn, at)
	if err != nil || !created {
		t.Fatalf("AppendUserMessage %s: created=%v err=%v", messageID, created, err)
	}
	if err := store.BindTurnToProvider(context.Background(), turn, "provider-"+turn, at); err != nil {
		t.Fatalf("BindTurnToProvider %s: %v", turn, err)
	}
}

func sessionIDs(results []domain.SessionSearchResult) []string {
	ids := make([]string, 0, len(results))
	for _, result := range results {
		ids = append(ids, result.SessionID)
	}
	return ids
}

// ids renders sessions' store-assigned ids, which tests compare against.
func ids(sessions ...domain.SessionRecord) string {
	out := make([]string, 0, len(sessions))
	for _, session := range sessions {
		out = append(out, string(session.ID))
	}
	return strings.Join(out, ",")
}

func searchWith(t *testing.T, svc *sessionsearch.Service, raw string, params domain.SessionSearchParams) domain.SessionSearchResponse {
	t.Helper()
	response, err := svc.Search(context.Background(), domain.ParseSessionSearchQuery(raw), params)
	if err != nil {
		t.Fatalf("Search(%q): %v", raw, err)
	}
	return response
}

// The palette sends q="" with sort=recent the moment Cmd+K opens, and the
// CLI sends --sort. Both were overwritten by the parser's
// default, so recents came back empty (total 168, zero rows) and "newest
// first" was ignored.
func TestSortFromTheRequestIsNotOverwrittenByTheParser(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	older := seedChatSessionAt(t, f.store, "proj", "sess-older", "conv-older", testNow.Add(-48*time.Hour))
	for _, id := range []string{"older-1", "older-2", "older-3"} {
		userMessageAt(t, f.store, older, "conv-older", id, "deploy the gateway", testNow.Add(-48*time.Hour))
	}
	newer := seedChatSessionAt(t, f.store, "proj", "sess-newer", "conv-newer", testNow.Add(-time.Hour))
	userMessageAt(t, f.store, newer, "conv-newer", "newer-msg", "one deploy note", testNow.Add(-time.Hour))
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	recents := searchWith(t, f.svc, "", domain.SessionSearchParams{Sort: domain.SessionSearchSortRecent, Limit: 8})
	if got := sessionIDs(recents.Results); strings.Join(got, ",") != ids(newer, older) {
		t.Fatalf("Cmd+K recents = %v (total %d), want both sessions newest first", got, recents.Total)
	}
	if recents.Sort != domain.SessionSearchSortRecent {
		t.Fatalf("sort = %q, want recent", recents.Sort)
	}

	relevant := searchWith(t, f.svc, "deploy", domain.SessionSearchParams{})
	if got := sessionIDs(relevant.Results); strings.Join(got, ",") != ids(older, newer) {
		t.Fatalf("relevance order = %v, want the session that says deploy three times first", got)
	}
	newest := searchWith(t, f.svc, "deploy", domain.SessionSearchParams{Sort: domain.SessionSearchSortRecent})
	if got := sessionIDs(newest.Results); strings.Join(got, ",") != ids(newer, older) || newest.Sort != domain.SessionSearchSortRecent {
		t.Fatalf("newest-first order = %v (sort %q), want the newer session first", got, newest.Sort)
	}
	// A typed operator still wins over the request.
	typed := searchWith(t, f.svc, "deploy sort:relevance", domain.SessionSearchParams{Sort: domain.SessionSearchSortRecent})
	if got := sessionIDs(typed.Results); strings.Join(got, ",") != ids(older, newer) {
		t.Fatalf("typed sort:relevance = %v, want relevance order", got)
	}
}

// Every Chat session's title document was dated by the indexing pass, so a
// session whose NAME matched looked newest under sort:recent and passed any
// after: filter, however old it was.
func TestTitleDocumentsAreDatedByTheirSession(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	old := seedChatSessionAt(t, f.store, "proj", "sess-old", "conv-old", testNow.Add(-30*24*time.Hour))
	renameForSearch(t, f, old, "Quokka migration review")
	userMessageAt(t, f.store, old, "conv-old", "old-msg", "an unrelated note", testNow.Add(-30*24*time.Hour))
	recent := seedChatSessionAt(t, f.store, "proj", "sess-recent", "conv-recent", testNow.Add(-2*time.Hour))
	userMessageAt(t, f.store, recent, "conv-recent", "recent-msg", "the quokka migration landed", testNow.Add(-2*time.Hour))
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	if got := sessionIDs(search(t, f.svc, "quokka sort:recent").Results); strings.Join(got, ",") != ids(recent, old) {
		t.Fatalf("sort:recent = %v, want the session active two hours ago before the one named a month ago", got)
	}
	after := testNow.Add(-24 * time.Hour).Format("2006-01-02")
	if got := sessionIDs(search(t, f.svc, "quokka after:"+after).Results); strings.Join(got, ",") != ids(recent) {
		t.Fatalf("after:%s = %v, want only the recent session; the old one matches by name only", after, got)
	}
}

type fakePRs map[string]string

func (p fakePRs) SessionSearchSessionForPR(_ context.Context, url string) (string, bool, error) {
	session, ok := p[url]
	return session, ok, nil
}

// A pasted PR URL resolved to its session and then fell through to a browse
// that ignored the session filter: every session, newest first. It now lists
// the PR's session first, then the others that mention it; a PR no AO session
// owns still finds the sessions that discuss it.
func TestPastedPRURLListsItsSessionFirstThenMentions(t *testing.T) {
	store := newFixture(t, sessionsearch.TranscriptRoots{}).store
	const url = "https://github.com/acme/widgets/pull/6553"
	owner := seedChatSession(t, store, "proj", "sess-owner", "conv-owner")
	appendUserMessage(t, store, owner, "conv-owner", "owner-msg", "owner-turn", "implement the widget cache")
	tester := seedChatSession(t, store, "proj", "sess-tester", "conv-tester")
	appendUserMessage(t, store, tester, "conv-tester", "tester-msg", "tester-turn", "runtime-validate "+url+" at its head")
	other := seedChatSession(t, store, "proj", "sess-other", "conv-other")
	appendUserMessage(t, store, other, "conv-other", "other-msg", "other-turn", "unrelated work on pull requests")
	svc := sessionsearch.New(sessionsearch.Options{
		Store: store, Namer: store, Now: func() time.Time { return testNow },
		PRs: fakePRs{url: string(owner.ID)},
	})
	if _, err := svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	got := searchWith(t, svc, url, domain.SessionSearchParams{Limit: 8})
	if listed := sessionIDs(got.Results); strings.Join(listed, ",") != ids(owner, tester) || got.Total != 2 {
		t.Fatalf("pasted PR URL = %v (total %d), want its session then the one mentioning it, and nothing else", listed, got.Total)
	}
	unknown := searchWith(t, svc, "https://github.com/acme/widgets/pull/6553/files", domain.SessionSearchParams{})
	if len(unknown.Results) == 0 {
		t.Fatal("a PR URL with a trailing path segment must still be recognized")
	}
	// PR 6553 of another repository is another PR: the mention above is not it.
	otherRepo := searchWith(t, svc, "https://github.com/other/repo/pull/6553", domain.SessionSearchParams{})
	if len(otherRepo.Results) != 0 {
		t.Fatalf("other repository's PR = %v, want nothing: only acme/widgets/pull/6553 was mentioned", sessionIDs(otherRepo.Results))
	}
	// A PR no AO session owns still finds the sessions that mention it.
	unowned := sessionsearch.New(sessionsearch.Options{Store: store, Namer: store, Now: func() time.Time { return testNow }, PRs: fakePRs{}})
	if listed := sessionIDs(searchWith(t, unowned, url, domain.SessionSearchParams{}).Results); strings.Join(listed, ",") != ids(tester) {
		t.Fatalf("unowned PR = %v, want the session that mentions it", listed)
	}
}

// A filter with no words is a browse, and the browse dropped every filter but
// project, harness, dates and status: "path:x" or "!word" alone
// listed every session.
func TestBrowseAppliesEveryFilter(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	editor := seedChatSession(t, f.store, "proj", "sess-editor", "conv-editor")
	appendUserMessage(t, f.store, editor, "conv-editor", "editor-msg", "editor-turn", "add the status route")
	addActivity(t, f.store, "conv-editor", "editor-turn", domain.ConversationActivity{
		ID: "editor-change", Kind: domain.ActivityKindFileChange, Status: domain.ActivityStatusCompleted,
		Detail: []byte(`{"files":[{"path":"src/routes/status.js"}]}`),
	})
	lister := seedChatSession(t, f.store, "proj", "sess-lister", "conv-lister")
	appendUserMessage(t, f.store, lister, "conv-lister", "lister-msg", "lister-turn", "what is in the tree")
	addCommandActivity(t, f.store, "conv-lister", "lister-turn", "lister-ls", "ls src",
		"src/routes src/lib src/routes/status.js", domain.ActivityStatusCompleted)
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	// path: means sessions that changed the file, not ones that printed it.
	if got := sessionIDs(search(t, f.svc, "status path:src/routes").Results); strings.Join(got, ",") != ids(editor) {
		t.Fatalf("path: with words = %v, want only the session that edited it", got)
	}
	if got := sessionIDs(search(t, f.svc, "path:src/routes").Results); strings.Join(got, ",") != ids(editor) {
		t.Fatalf("path: alone = %v, want only the session that edited it", got)
	}
	if got := sessionIDs(search(t, f.svc, "path:src/rou").Results); strings.Join(got, ",") != ids(editor) {
		t.Fatalf("path: prefix = %v, want the last part to match as a prefix", got)
	}
	if got := sessionIDs(search(t, f.svc, "!tree project:proj").Results); strings.Join(got, ",") != ids(editor) {
		t.Fatalf("exclusion browse = %v, want the session without the word", got)
	}
	after := testNow.Add(-time.Hour).Format(time.RFC3339)
	if got := search(t, f.svc, "project:proj after:"+after[:10]); len(got.Results) != 2 {
		t.Fatalf("date browse = %v, want both sessions (created %s)", sessionIDs(got.Results), testNow)
	}
}

// "· N matches" on a row must be the number of stops find in chat then steps
// through. It counted reviewer-chat matches find in chat excludes, left out the
// title find in chat included, and stopped counting at the 2,000-candidate cap.
func TestRowMatchCountEqualsFindBarStops(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-count", "conv-count")
	renameForSearch(t, f, session, "Gzip negotiation")
	for i := range 3 {
		appendUserMessage(t, f.store, session, "conv-count", fmt.Sprintf("msg-%d", i), fmt.Sprintf("turn-%d", i),
			fmt.Sprintf("gzip negotiation step %d", i))
	}
	addCommandActivity(t, f.store, "conv-count", "turn-0", "cmd-0", "curl -H 'Accept-Encoding: gzip'",
		"content-encoding: gzip", domain.ActivityStatusCompleted)
	review := domain.Review{ID: "review-count", SessionID: session.ID, ProjectID: session.ProjectID,
		Harness: domain.ReviewerCodex, CreatedAt: testNow, UpdatedAt: testNow}
	if err := f.store.UpsertReview(ctx, review); err != nil {
		t.Fatalf("UpsertReview: %v", err)
	}
	conversation, err := f.store.CreateReviewConversation(ctx, "conv-count-review", review.ID, session.ProjectID, session.ID, testNow)
	if err != nil {
		t.Fatalf("CreateReviewConversation: %v", err)
	}
	if claimed, err := f.store.ClaimReviewChatController(ctx, review.ID, "review-provider", "review-generation", testNow); err != nil || !claimed {
		t.Fatalf("ClaimReviewChatController: claimed=%v err=%v", claimed, err)
	}
	if created, err := f.store.AppendReviewUserMessage(ctx, conversation.ID, session.ID, review.ID, "review-generation",
		domain.ConversationMessage{ID: "review-msg", Text: "gzip looks fine", Origin: domain.MessageOriginHuman},
		"review-turn", testNow); err != nil || !created {
		t.Fatalf("AppendReviewUserMessage: created=%v err=%v", created, err)
	}
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	row := search(t, f.svc, "gzip")
	if len(row.Results) != 1 {
		t.Fatalf("results = %+v", row.Results)
	}
	// The reviewer chat matches too, but the row opens the session's own
	// transcript, where its count and find in chat are.
	if row.Results[0].ReviewID != "" || row.Results[0].MessageID == "review-msg" {
		t.Fatalf("row = %+v, want the session's own transcript, not its reviewer chat", row.Results[0])
	}
	// Three messages; the command is shown with the first, so it is not
	// counted on its own; the title and the reviewer chat are not counted.
	if row.Results[0].SessionMatches != 3 {
		t.Fatalf("row says %d matches, want 3", row.Results[0].SessionMatches)
	}
}

// A long session gathered hundreds of weak matches on common words and beat
// the session named exactly what was typed (the orchestrator, which relays
// every worker's messages, and a 600-message review). The tail now counts a
// handful of a session's other matches.
func TestALongSessionDoesNotOutrankTheOneNamedForTheQuery(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	named := seedChatSession(t, f.store, "proj", "sess-named", "conv-named")
	renameForSearch(t, f, named, "Status endpoint review")
	appendUserMessage(t, f.store, named, "conv-named", "named-msg", "named-turn", "please look at the status route draft")
	hub := seedChatSession(t, f.store, "proj", "sess-hub", "conv-hub")
	renameForSearch(t, f, hub, "Orchestrator")
	words := []string{"status", "review", "endpoint"}
	for i := range 120 {
		appendUserMessage(t, f.store, hub, "conv-hub", fmt.Sprintf("hub-%d", i), fmt.Sprintf("hub-turn-%d", i),
			fmt.Sprintf("worker %d reports %s on its queue item and waits for the next grant", i, words[i%len(words)]))
	}
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	if got := sessionIDs(search(t, f.svc, "status endpoint review").Results); strings.Join(got, ",") != ids(named, hub) {
		t.Fatalf("results = %v, want the session named for the query first", got)
	}
}

func recordInteraction(t *testing.T, f fixture, session domain.SessionRecord, at time.Time) {
	t.Helper()
	if err := f.store.RecordSessionInteraction(context.Background(), session.ID, "", at); err != nil {
		t.Fatalf("RecordSessionInteraction %s: %v", session.ID, err)
	}
}

func TestRecentSessionsAreOrderedByLastUse(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	now := time.Now().UTC()
	inUse := seedChatSessionAt(t, f.store, "proj", "sess-in-use", "conv-in-use", now.AddDate(0, -2, 0))
	untouched := seedChatSessionAt(t, f.store, "proj", "sess-untouched", "conv-untouched", now.AddDate(0, 0, -3))
	recordInteraction(t, f, inUse, now.Add(-time.Hour))
	typedIn := seedChatSessionAt(t, f.store, "proj", "sess-typed-in", "conv-typed-in", now.AddDate(0, -2, 0))
	recordInteraction(t, f, typedIn, now.AddDate(0, 0, -5))
	userMessageAt(t, f.store, typedIn, "conv-typed-in", "typed-in-msg", "carry on", now.Add(-2*time.Hour))

	recents := searchWith(t, f.svc, "", domain.SessionSearchParams{Sort: domain.SessionSearchSortRecent})
	if got := strings.Join(sessionIDs(recents.Results), ","); got != ids(inUse, typedIn, untouched) {
		t.Fatalf("recents = %s, want the sessions used one and two hours ago before the newer, untouched one", got)
	}
	if got := recents.Results[0].LastUsedAt; !got.Equal(now.Add(-time.Hour).Truncate(time.Second)) {
		t.Fatalf("lastUsedAt = %s, want an hour ago: the palette merges machines' recents by it", got)
	}
}

func TestSessionRankingPrefersFocusedAndRecentSessions(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	now := time.Now().UTC()
	hub := seedChatSessionAt(t, f.store, "proj", "sess-hub", "conv-hub", now.AddDate(0, -2, 0))
	for i := range 200 {
		text := fmt.Sprintf("worker %d finished its queue item", i)
		if i%20 == 0 {
			text = fmt.Sprintf("worker %d reports the keyboard toolbar flickers", i)
		}
		userMessageAt(t, f.store, hub, "conv-hub", fmt.Sprintf("hub-%d", i), text, now.AddDate(0, -2, 0))
	}
	stale := seedChatSessionAt(t, f.store, "proj", "sess-stale", "conv-stale", now.AddDate(0, -2, 0))
	userMessageAt(t, f.store, stale, "conv-stale", "stale-msg", "the keyboard hides the toolbar", now.AddDate(0, -2, 0))
	recent := seedChatSessionAt(t, f.store, "proj", "sess-recent", "conv-recent", now.AddDate(0, -2, 0))
	userMessageAt(t, f.store, recent, "conv-recent", "recent-msg", "the keyboard hides the toolbar", now.AddDate(0, -2, 0))
	recordInteraction(t, f, recent, now.Add(-time.Hour))
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	got := search(t, f.svc, "keyboard toolbar")
	if strings.Join(sessionIDs(got.Results), ",") != ids(recent, stale, hub) {
		t.Fatalf("results = %v, want recent, then stale, then the long session that mentions it in passing", sessionIDs(got.Results))
	}
}

func TestEveryAlternativeOfALongQueryFindsItsSessions(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	first := seedChatSession(t, f.store, "proj", "sess-first", "conv-first")
	appendUserMessage(t, f.store, first, "conv-first", "first-msg", "first-turn", "word00 is here")
	last := seedChatSession(t, f.store, "proj", "sess-last", "conv-last")
	appendUserMessage(t, f.store, last, "conv-last", "last-msg", "last-turn", "word31 is here")
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	words := make([]string, 32)
	for i := range words {
		words[i] = fmt.Sprintf("'word%02d", i)
	}
	if got := strings.Join(sessionIDs(search(t, f.svc, strings.Join(words, " OR ")).Results), ","); got != ids(first, last) {
		t.Fatalf("results = %s, want the sessions holding the first and the last word", got)
	}
}

func TestAMistypedNameStillFindsItsSession(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	named := seedChatSession(t, f.store, "proj", "sess-named", "conv-named")
	renameForSearch(t, f, named, "Redesign the onboarding header")
	other := seedChatSession(t, f.store, "proj", "sess-other", "conv-other")
	renameForSearch(t, f, other, "Release checklist")
	appendUserMessage(t, f.store, other, "conv-other", "other-msg", "other-turn", "check the header on the release page")
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	for _, query := range []string{"onbaording header", "onboardng", "onbozrd"} {
		results := search(t, f.svc, query).Results
		if len(results) == 0 || results[0].SessionID != string(named.ID) {
			t.Fatalf("%q = %v, want the onboarding session first", query, sessionIDs(results))
		}
	}
	if results := search(t, f.svc, `"onbaording"`).Results; len(results) != 0 {
		t.Fatalf("a quoted word matched %v, want it searched exactly as typed", sessionIDs(results))
	}
}

func TestACorrectlySpelledWordIsNotReplacedByASimilarName(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	similar := seedChatSession(t, f.store, "proj", "sess-similar", "conv-similar")
	renameForSearch(t, f, similar, "Fix pricing logic")
	said := seedChatSession(t, f.store, "proj", "sess-said", "conv-said")
	renameForSearch(t, f, said, "Release checklist")
	appendUserMessage(t, f.store, said, "conv-said", "said-msg", "said-turn", "check the login page before the release")
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	results := search(t, f.svc, "login").Results
	if got := strings.Join(sessionIDs(results), ","); got != ids(said, similar) {
		t.Fatalf("results = %s, want the session that says login before the one named for logic", got)
	}
	if results[1].NamedForQuery {
		t.Fatal("a session named for a similar word is marked as named for the query")
	}
}

// Found on the MacBook Pro's archive: "amp smoke test" put the
// session named "Amp ChatGPT AO smoke test" 8th, and its exact name put it 3rd.
// Amp transcripts are not indexed, so its name was all it had, and the bounded
// tail still let long sessions mentioning the words hundreds of times win. A
// session named for the query now comes first. Only a name someone gave counts:
// a session whose name is its own id is not "named" for the words in the id.
func TestASessionNamedForTheQueryLeadsEvenWithNothingButItsName(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	named := seedChatSession(t, f.store, "proj", "sess-amp", "conv-amp")
	renameForSearch(t, f, named, "Amp ChatGPT AO smoke test")
	busy := seedChatSession(t, f.store, "proj", "sess-busy", "conv-busy")
	renameForSearch(t, f, busy, "Diagnose update blocker")
	for i := range 60 {
		appendUserMessage(t, f.store, busy, "conv-busy", fmt.Sprintf("busy-%d", i), fmt.Sprintf("busy-turn-%d", i),
			fmt.Sprintf("fresh amp tui smoke session %d: the smoke test passed", i))
	}
	// Ids are assigned per project, so this one is amp-smoke-test-1, and its
	// name is that id.
	idNamed := seedChatSession(t, f.store, "amp-smoke-test", "unused", "conv-id")
	renameForSearch(t, f, idNamed, string(idNamed.ID))
	appendUserMessage(t, f.store, idNamed, "conv-id", "id-msg", "id-turn", "check the release notes")
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	for _, query := range []string{"amp smoke test", "Amp ChatGPT AO smoke test"} {
		results := search(t, f.svc, query).Results
		got := sessionIDs(results)
		if len(got) == 0 || got[0] != string(named.ID) {
			t.Fatalf("%q = %v, want the session named for the query first", query, got)
		}
		// The result says so, so a merge across machines can keep it first.
		for _, result := range results {
			if want := result.SessionID == string(named.ID); result.NamedForQuery != want {
				t.Fatalf("%q: %s namedForQuery = %v, want %v", query, result.SessionID, result.NamedForQuery, want)
			}
		}
	}

	// Review: a recency sort or a list of single messages still says which
	// session is named for the query, though neither ranks by it.
	for name, params := range map[string]domain.SessionSearchParams{
		"recent":  {Sort: domain.SessionSearchSortRecent},
		"message": {Group: domain.SessionSearchGroupMessage},
	} {
		results := searchWith(t, f.svc, "amp smoke test", params).Results
		sawNamed := false
		for _, result := range results {
			want := result.SessionID == string(named.ID)
			sawNamed = sawNamed || want
			if result.NamedForQuery != want {
				t.Fatalf("%s: %s namedForQuery = %v, want %v", name, result.SessionID, result.NamedForQuery, want)
			}
		}
		if !sawNamed {
			t.Fatalf("%s: the named session is missing from %v", name, sessionIDs(results))
		}
	}
}

// Main added deleting sessions (`ao session delete`, and archived-session
// retention). The index is not linked to sessions, so a deleted session's text
// stayed searchable and its rows kept appearing. Deleting a session now takes
// its documents and sources with it.
func TestADeletedSessionLeavesTheIndex(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-gone", "conv-gone")
	appendUserMessage(t, f.store, session, "conv-gone", "gone-msg", "gone-turn", "rotate the hmac secret before friday")
	kept := seedChatSession(t, f.store, "proj", "sess-kept", "conv-kept")
	appendUserMessage(t, f.store, kept, "conv-kept", "kept-msg", "kept-turn", "rotate the logging key")
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	if got := sessionIDs(search(t, f.svc, "hmac").Results); len(got) != 1 || got[0] != string(session.ID) {
		t.Fatalf("before delete: hmac = %v, want the session", got)
	}

	session.IsTerminated = true
	if err := f.store.UpdateSession(ctx, session); err != nil {
		t.Fatalf("archive: %v", err)
	}
	if deleted, err := f.store.DeleteTerminatedSession(ctx, session.ID); err != nil || !deleted {
		t.Fatalf("delete = %v, %v", deleted, err)
	}

	if got := search(t, f.svc, "hmac").Results; len(got) != 0 {
		t.Fatalf("after delete: hmac = %v, want nothing from a deleted session", sessionIDs(got))
	}
	// Only the session that was kept is still indexed.
	if got := sessionIDs(search(t, f.svc, "rotate").Results); len(got) != 1 || got[0] != string(kept.ID) {
		t.Fatalf("after delete: rotate = %v, want only the kept session", got)
	}
	coverage, err := f.svc.Coverage(ctx)
	if err != nil {
		t.Fatalf("Coverage: %v", err)
	}
	if want := int64(1); coverage.IndexedSources != want {
		t.Fatalf("indexed sources = %d, want %d: the deleted session's source must go too", coverage.IndexedSources, want)
	}
	// Deleting the session only recorded it; the next sweep removes its
	// documents in short transactions, so nothing of it stays in the index.
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if count, err := f.store.CountSessionSearchDocsForSource(ctx, sessionsearch.ChatSourceKey(string(session.ID))); err != nil || count != 0 {
		t.Fatalf("documents left for the deleted session = %d (err %v)", count, err)
	}
	if orphans, err := f.store.SessionSearchOrphanSessions(ctx, 10); err != nil || len(orphans) != 0 {
		t.Fatalf("deleted sessions still pending cleanup = %v (err %v)", orphans, err)
	}
}

// Tool details are provider JSON. Indexed raw, snippets showed escapes such as
// "<" and a literal "\n", and the keys used up the detail budget.
func TestToolDetailsAreIndexedAsText(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	session := seedChatSession(t, f.store, "proj", "sess-tool", "conv-tool")
	appendUserMessage(t, f.store, session, "conv-tool", "tool-msg", "tool-turn", "render the workspace")
	addActivity(t, f.store, "conv-tool", "tool-turn", domain.ConversationActivity{
		ID: "tool-1", Kind: domain.ActivityKindMCPTool, Status: domain.ActivityStatusCompleted,
		Detail: []byte("{\"server\":\"ao\",\"tool\":\"html_preview\",\"arguments\":{\"query\":\"\\u003cChatWorkspace quokka /\\u003e\\nnext line\"}}"),
	})
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	results := searchWith(t, f.svc, "quokka", domain.SessionSearchParams{Group: domain.SessionSearchGroupMessage})
	var snippet string
	for _, result := range results.Results {
		if result.Kind == domain.SessionSearchKindTool {
			snippet = result.Snippet
		}
	}
	if !strings.Contains(snippet, "<ChatWorkspace") {
		t.Fatalf("tool snippet = %q, want the decoded text", snippet)
	}
	for _, raw := range []string{"\\u003c", "\\n", "\"arguments\""} {
		if strings.Contains(snippet, raw) {
			t.Fatalf("tool snippet = %q still shows raw JSON (%s)", snippet, raw)
		}
	}
}

// One-character words are dropped; a query of nothing else answers at once
// instead of expanding "c*" over the whole index.
func TestOneCharacterQueriesAnswerWithoutAPrefixScan(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	session := seedChatSession(t, f.store, "proj", "sess-c", "conv-c")
	appendUserMessage(t, f.store, session, "conv-c", "c-msg", "c-turn", "compile the C++ code with clang")
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	if got := search(t, f.svc, "C++"); len(got.Results) != 0 {
		t.Fatalf("C++ = %v, want no prefix match on c", sessionIDs(got.Results))
	}
	if got := sessionIDs(search(t, f.svc, "C++ clang").Results); strings.Join(got, ",") != ids(session) {
		t.Fatalf("C++ clang = %v, want the session found by its real word", got)
	}
}

// A fresh daemon answered "ready" with nothing indexed until its first pass
// (started 5 s after boot) finished, so Cmd+K showed "no results" with no
// "still indexing" note.
func TestCoverageIsBackfillingUntilTheFirstPassCompletes(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	session := seedChatSession(t, f.store, "proj", "sess-fresh", "conv-fresh")
	appendUserMessage(t, f.store, session, "conv-fresh", "fresh-msg", "fresh-turn", "fresh content")
	before, err := f.svc.Coverage(context.Background())
	if err != nil {
		t.Fatalf("Coverage: %v", err)
	}
	if before.State != "backfilling" {
		t.Fatalf("state before the first pass = %q, want backfilling", before.State)
	}
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	after, err := f.svc.Coverage(context.Background())
	if err != nil {
		t.Fatalf("Coverage: %v", err)
	}
	if after.State != "ready" || after.IndexedDocs == 0 {
		t.Fatalf("after the first pass = %+v, want ready with documents", after)
	}
}

// On 126 real Claude Code transcripts, searching for a rare word found the
// right session within five results 87% of the time but first only 67%. In 68 of the 87 misses, the session ranked first
// held only a longer word sharing the stem ("rebased" for "rebasing"), which
// the match admits so word forms are found. The word as typed now ranks first;
// widened forms still match, after it.
func TestTheWordAsTypedOutranksItsWidenedForms(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	busy := seedChatSession(t, f.store, "proj", "sess-busy", "conv-busy")
	for i := range 40 {
		appendUserMessage(t, f.store, busy, "conv-busy", fmt.Sprintf("busy-%d", i), fmt.Sprintf("busy-turn-%d", i),
			fmt.Sprintf("rebased worker %d onto main and rebased again after review", i))
	}
	exact := seedChatSession(t, f.store, "proj", "sess-exact", "conv-exact")
	appendUserMessage(t, f.store, exact, "conv-exact", "exact-widened", "exact-turn-1", "rebased it, rebased it again, then rebased once more")
	appendUserMessage(t, f.store, exact, "conv-exact", "exact-typed", "exact-turn-2", "we were rebasing the release branch when it broke")
	if _, err := f.svc.IndexAll(context.Background()); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}

	got := search(t, f.svc, "rebasing")
	if strings.Join(sessionIDs(got.Results), ",") != ids(exact, busy) {
		t.Fatalf("results = %s, want the session holding the word as typed first", describe(got.Results))
	}
	// The row opens on the message holding the word as typed, not on the one
	// that matches it most often in a widened form.
	if got.Results[0].MessageID != "exact-typed" {
		t.Fatalf("top row = %q, want the message that says \"rebasing\"", got.Results[0].MessageID)
	}
	// Word forms still match: a session that only says "rebased" is still found.
	if len(got.Results) != 2 {
		t.Fatalf("results = %s, want the widened session still listed", describe(got.Results))
	}
}

// Found in review: the sweep's stamp counted rows and their times, and a
// rollback changes neither. It only marks the discarded turns. After indexing
// and then rolling back, every sweep skipped the conversation and the agent's
// forgotten turn stayed searchable. This goes through Sweep, the production
// path; IndexChat alone bypasses the skip.
func TestSweepDropsARolledBackTurn(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-rollback", "conv-rollback")
	appendUserMessage(t, f.store, session, "conv-rollback", "keep-msg", "turn-keep", "keep zzKeepNeedle in mind")
	settleAssistantMessage(t, f.store, "conv-rollback", "keep-reply", "turn-keep", "noted")
	appendUserMessage(t, f.store, session, "conv-rollback", "drop-msg", "turn-drop", "try zzDropNeedle instead")
	addCommandActivity(t, f.store, "conv-rollback", "turn-drop", "cmd-drop", "go test ./...", "FAIL zzDropOutput", domain.ActivityStatusCompleted)
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	if len(search(t, f.svc, "zzDropNeedle").Results) != 1 || len(search(t, f.svc, "zzDropOutput").Results) != 1 {
		t.Fatalf("the turn was not indexed before the rollback")
	}

	if _, err := f.store.RollbackTurns(ctx, "conv-rollback", "turn-drop", testNow.Add(time.Minute)); err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	for _, word := range []string{"zzDropNeedle", "zzDropOutput"} {
		if got := search(t, f.svc, word).Results; len(got) != 0 {
			t.Fatalf("%s still searchable after a rollback: %s", word, describe(got))
		}
	}
	if len(search(t, f.svc, "zzKeepNeedle").Results) != 1 {
		t.Fatalf("the kept turn went missing")
	}
}

// Found in review: activities were read from the raw table, so a rolled-back
// turn's command output and file changes were indexed even by a full reindex,
// and path: matched an edit that was undone.
func TestReindexSkipsActivitiesOfARolledBackTurn(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-undone", "conv-undone")
	appendUserMessage(t, f.store, session, "conv-undone", "keep-msg", "turn-keep", "the kept turn")
	settleAssistantMessage(t, f.store, "conv-undone", "keep-reply", "turn-keep", "done")
	appendUserMessage(t, f.store, session, "conv-undone", "drop-msg", "turn-drop", "the undone turn")
	addCommandActivity(t, f.store, "conv-undone", "turn-drop", "cmd-drop", "make", "error zzUndoneOutput", domain.ActivityStatusCompleted)
	addActivity(t, f.store, "conv-undone", "turn-drop", domain.ConversationActivity{
		ID: "files-drop", Kind: domain.ActivityKindFileChange, Status: domain.ActivityStatusCompleted,
		Detail: []byte(`{"files":[{"path":"src/zzundone/file.go"}]}`),
	})
	if _, err := f.store.RollbackTurns(ctx, "conv-undone", "turn-drop", testNow.Add(time.Minute)); err != nil {
		t.Fatalf("RollbackTurns: %v", err)
	}
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	for _, query := range []string{"zzUndoneOutput", "path:zzundone"} {
		if got := search(t, f.svc, query).Results; len(got) != 0 {
			t.Fatalf("%s matched a rolled-back turn: %s", query, describe(got))
		}
	}
}

// Found in review: the content fingerprint hashed each message's length, so an
// equal-length edit of a queued prompt ("zzalpha" to "zzomega") compared equal
// and was never re-indexed: the old word stayed and the new one never appeared.
func TestSweepReindexesAnEqualLengthEdit(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-queued", "conv-queued")
	created, err := f.store.AppendUserMessage(ctx, "conv-queued", session.ID, "generation-"+string(session.ID),
		domain.ConversationMessage{ID: "queued-msg", Origin: domain.MessageOriginHuman, Text: "deploy zzalpha tonight", ClientMessageID: "client-queued"},
		"turn-queued", testNow)
	if err != nil || !created {
		t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
	}
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	if len(search(t, f.svc, "zzalpha").Results) != 1 {
		t.Fatalf("the queued prompt was not indexed")
	}
	if err := f.store.UpdateQueuedTurnMessage(ctx, "conv-queued", "turn-queued", "deploy zzomega tonight", "", 0,
		testNow.Add(time.Minute), domain.ConversationQueuedEditDelivery{}); err != nil {
		t.Fatalf("UpdateQueuedTurnMessage: %v", err)
	}
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if got := search(t, f.svc, "zzalpha").Results; len(got) != 0 {
		t.Fatalf("the edited-away word is still searchable: %s", describe(got))
	}
	if len(search(t, f.svc, "zzomega").Results) != 1 {
		t.Fatalf("the edited prompt was not re-indexed")
	}
}

// Found in review: a rename touches no message or activity, so neither the
// stamp nor the fingerprint saw it, and the old name stayed searchable.
func TestSweepPicksUpARename(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-rename", "conv-rename")
	renameForSearch(t, f, session, "Zzoldname investigation")
	appendUserMessage(t, f.store, session, "conv-rename", "rename-msg", "turn-rename", "look at the cache")
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	if _, err := f.store.RenameSession(ctx, session.ID, "Zznewname investigation", testNow.Add(time.Minute)); err != nil {
		t.Fatalf("RenameSession: %v", err)
	}
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if got := search(t, f.svc, "zznewname").Results; len(got) == 0 || got[0].SessionID != string(session.ID) {
		t.Fatalf("the new name is not searchable: %s", describe(got))
	}
	if got := search(t, f.svc, "zzoldname").Results; len(got) != 0 {
		t.Fatalf("the old name is still searchable: %s", describe(got))
	}
}

// Found in review: the stamp's update time is in whole seconds, so an edit in
// the same second as the last pass left the stamp unchanged and the sweep
// skipped it, keeping the old text searchable.
func TestSweepReindexesAnEditInTheSameSecond(t *testing.T) {
	f := newFixture(t, sessionsearch.TranscriptRoots{})
	ctx := context.Background()
	session := seedChatSession(t, f.store, "proj", "sess-same-second", "conv-same-second")
	created, err := f.store.AppendUserMessage(ctx, "conv-same-second", session.ID, "generation-"+string(session.ID),
		domain.ConversationMessage{ID: "queued-msg", Origin: domain.MessageOriginHuman, Text: "deploy zzfirst tonight", ClientMessageID: "client-queued"},
		"turn-queued", testNow)
	if err != nil || !created {
		t.Fatalf("AppendUserMessage: created=%v err=%v", created, err)
	}
	if _, err := f.svc.IndexAll(ctx); err != nil {
		t.Fatalf("IndexAll: %v", err)
	}
	if err := f.store.UpdateQueuedTurnMessage(ctx, "conv-same-second", "turn-queued", "deploy zzsecnd tonight", "", 0,
		testNow.Add(100*time.Millisecond), domain.ConversationQueuedEditDelivery{}); err != nil {
		t.Fatalf("UpdateQueuedTurnMessage: %v", err)
	}
	if _, err := f.svc.Sweep(ctx); err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if got := search(t, f.svc, "zzfirst").Results; len(got) != 0 {
		t.Fatalf("the edited-away word is still searchable: %s", describe(got))
	}
	if len(search(t, f.svc, "zzsecnd").Results) != 1 {
		t.Fatalf("an edit in the same second was not re-indexed")
	}
}
