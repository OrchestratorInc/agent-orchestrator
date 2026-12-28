package gitlab

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// fakeMergeRequest keeps the notes posted to one merge request, as GitLab does.
type fakeMergeRequest struct {
	discussions []map[string]any
	posts       int
	// account is who the token belongs to, maya when empty.
	account string
	// paged is the list served one item per page: /notes or /versions.
	paged string
	// answer may take over the nth POST; save records the note first.
	answer func(post int, w http.ResponseWriter, save func()) bool
}

const reviewedHead = "1111111111111111111111111111111111111111"

func (f *fakeMergeRequest) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	account := f.account
	if account == "" {
		account = "maya"
	}
	if r.URL.Path == "/api/v4/user" {
		_ = json.NewEncoder(w).Encode(map[string]any{"username": account})
		return
	}
	route := strings.TrimPrefix(r.URL.EscapedPath(), "/api/v4/projects/myorg%2Fmyrepo/merge_requests/42")
	if r.Method == http.MethodPost {
		var note map[string]any
		_ = json.NewDecoder(r.Body).Decode(&note)
		f.posts++
		id := 100 + f.posts
		note["id"], note["resolvable"] = id, route == "/discussions"
		note["created_at"] = time.Now()
		note["author"] = map[string]any{"username": account}
		discussion := map[string]any{"id": fmt.Sprintf("d%d", id), "individual_note": route == "/notes", "notes": []any{note}}
		save := func() { f.discussions = append(f.discussions, discussion) }
		if f.answer != nil && f.answer(f.posts, w, save) {
			return
		}
		save()
		w.WriteHeader(http.StatusCreated)
		if route == "/notes" {
			_ = json.NewEncoder(w).Encode(note)
			return
		}
		_ = json.NewEncoder(w).Encode(discussion)
		return
	}
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	page = max(page, 1)
	next := func() {
		w.Header().Set("Link", fmt.Sprintf(`<http://%s%s?page=%d>; rel="next"`, r.Host, r.URL.EscapedPath(), page+1))
	}
	switch route {
	case "/versions":
		if f.paged == route {
			next()
			_ = json.NewEncoder(w).Encode([]map[string]any{{"id": 9, "head_commit_sha": strings.Repeat("9", 40)}})
			return
		}
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"id": 9, "head_commit_sha": strings.Repeat("9", 40)},
			{"id": 8, "head_commit_sha": reviewedHead},
		})
	case "/versions/8":
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": 8, "head_commit_sha": reviewedHead, "base_commit_sha": "base", "start_commit_sha": "start",
			"diffs": []map[string]any{
				{"old_path": "old.go", "new_path": "new.go", "diff": "@@ -1,3 +1,4 @@\n one\n+two\n+three\n-gone\n four\n@@ -20,2 +21,2 @@ func x() {\n twenty\n--- twenty-one\n+++ twenty-two\n\\ No newline at end of file\n"},
				{"old_path": "big.go", "new_path": "big.go", "diff": ""},
			},
		})
	case "/notes":
		var notes []any
		for _, d := range slices.Backward(f.discussions) {
			notes = append(notes, d["notes"].([]any)...)
		}
		if f.paged == route && len(notes) > 0 {
			if page < len(notes) {
				next()
			}
			notes = notes[page-1 : page]
		}
		_ = json.NewEncoder(w).Encode(notes)
	case "/discussions":
		_ = json.NewEncoder(w).Encode(f.discussions)
	case "/approvals":
		_, _ = w.Write([]byte(`{}`))
	default:
		http.NotFound(w, r)
	}
}

// add puts a discussion on the merge request without going through AO.
func (f *fakeMergeRequest) add(individual bool, notes ...any) {
	f.discussions = append(f.discussions, map[string]any{"id": fmt.Sprintf("other%d", len(f.discussions)), "individual_note": individual, "notes": notes})
}

func noteBy(author string, id int, body string) map[string]any {
	return map[string]any{"id": id, "body": body, "resolvable": true, "author": map[string]any{"username": author}}
}

func (f *fakeMergeRequest) note(i int) map[string]any {
	return f.discussions[i]["notes"].([]any)[0].(map[string]any)
}

func reviewPost(findings ...domain.ReviewFinding) ports.SCMReviewPostRequest {
	return ports.SCMReviewPostRequest{PR: validReviewRequest().PR, RunID: "run-1", CommitID: reviewedHead, Body: "Fix these.", Findings: findings}
}

func TestPublishReviewPlacesCommentsOnTheReviewedVersion(t *testing.T) {
	mr := &fakeMergeRequest{}
	_, p := testServer(t, mr)
	request := reviewPost(
		domain.ReviewFinding{Path: "new.go", Line: 2, Body: "added"},
		domain.ReviewFinding{Path: "new.go", Line: 4, Side: "RIGHT", Body: "unchanged"},
		domain.ReviewFinding{Path: "old.go", Line: 2, Side: "LEFT", Body: "deleted"},
		domain.ReviewFinding{Path: "new.go", Line: 21, Side: "LEFT", Body: "deleted, looks like a file header"},
		domain.ReviewFinding{Path: "big.go", Line: 7, Body: "diff left out by GitLab\r\n/merge"},
	)
	request.Body = "/approve\nFix these."
	result, err := p.PublishReview(ctx(), request)
	if err != nil {
		t.Fatal(err)
	}
	if len(mr.discussions) != 6 || result.ID != "106" || !strings.HasSuffix(result.URL, "/-/merge_requests/42#note_106") {
		t.Fatalf("notes = %d, result = %+v, want 5 comments then the summary as 106", len(mr.discussions), result)
	}
	for i, want := range []string{
		`map[base_sha:base head_sha:` + reviewedHead + ` new_line:2 new_path:new.go old_path:old.go position_type:text start_sha:start]`,
		`map[base_sha:base head_sha:` + reviewedHead + ` new_line:4 new_path:new.go old_line:3 old_path:old.go position_type:text start_sha:start]`,
		`map[base_sha:base head_sha:` + reviewedHead + ` new_path:new.go old_line:2 old_path:old.go position_type:text start_sha:start]`,
		`map[base_sha:base head_sha:` + reviewedHead + ` new_path:new.go old_line:21 old_path:old.go position_type:text start_sha:start]`,
		`map[base_sha:base head_sha:` + reviewedHead + ` new_line:7 new_path:big.go old_path:big.go position_type:text start_sha:start]`,
		`<nil>`,
	} {
		if got := fmt.Sprint(mr.note(i)["position"]); got != want {
			t.Errorf("note %d position = %s, want %s", i, got, want)
		}
		for _, line := range strings.Split(mr.note(i)["body"].(string), "\n") {
			if strings.HasPrefix(line, "/") {
				t.Errorf("note %d would run a GitLab quick action: %q", i, line)
			}
		}
	}

	review, err := p.FetchReviewThreads(ctx(), request.PR)
	if err != nil {
		t.Fatal(err)
	}
	if len(review.Threads) != 5 || len(review.Reviews) != 1 || review.Reviews[0].ID != result.ID || !domain.HasReviewRunMarker(review.Reviews[0].Body) {
		t.Fatalf("observed %+v, want 5 threads and the summary as one marked review", review)
	}
	deleted := review.Threads[2]
	if deleted.Path != "old.go" || deleted.Line != 2 || deleted.Side != "LEFT" || deleted.Resolved {
		t.Errorf("deleted-line thread = %+v, want unresolved old.go:2 LEFT", deleted)
	}
	if c := deleted.Comments[0]; c.Body != "deleted" || c.ReviewID != result.ID {
		t.Errorf("comment = %+v, want the bare finding linked to review %s", c, result.ID)
	}

	summary := mr.discussions[5]
	summary["individual_note"] = false
	summary["notes"] = append(summary["notes"].([]any), noteBy("maya", 201, "Fixed"), noteBy("omar", 202, "Also rename it"))
	if review, err = p.FetchReviewThreads(ctx(), request.PR); err != nil || len(review.Threads) != 6 || len(review.Reviews) != 1 {
		t.Fatalf("observed %+v, err %v, want the replies to the summary as a sixth thread", review, err)
	}
	// The summary stays as the root, so the worker's reply still reads as a reply.
	replied := review.Threads[5]
	var actionable []string
	for _, c := range replied.Comments {
		if contract.IsActionableReviewComment(replied.Resolved, c.IsBot, replied.Path, replied.Line) {
			actionable = append(actionable, c.ID)
		}
	}
	if len(replied.Comments) != 3 || replied.Comments[0].ID != result.ID || replied.Comments[0].ReviewID != "" || !slices.Equal(actionable, []string{"201", "202"}) {
		t.Errorf("thread = %+v, actionable %v, want the summary as a silent root and both replies", replied, actionable)
	}
}

func TestPublishReviewPostsNothingWhenACommentHasNoPlace(t *testing.T) {
	mr := &fakeMergeRequest{}
	_, p := testServer(t, mr)
	_, err := p.PublishReview(ctx(), reviewPost(
		domain.ReviewFinding{Path: "new.go", Line: 2, Body: "fine"},
		domain.ReviewFinding{Path: "new.go", Line: 12, Body: "between hunks"},
		domain.ReviewFinding{Path: "other.go", Line: 1, Body: "other file"},
	))
	if !errors.Is(err, ports.ErrSCMRejected) || !strings.Contains(err.Error(), "line 12") || !strings.Contains(err.Error(), "other.go") {
		t.Fatalf("err = %v, want both bad comments refused", err)
	}
	unknown := reviewPost(domain.ReviewFinding{Path: "new.go", Line: 2, Body: "fine"})
	unknown.CommitID = strings.Repeat("7", 40)
	if _, err := p.PublishReview(ctx(), unknown); !errors.Is(err, ports.ErrSCMHeadChanged) {
		t.Fatalf("err = %v, want ErrSCMHeadChanged", err)
	}
	if mr.posts != 0 {
		t.Fatalf("posted %d notes, want none", mr.posts)
	}
}

func TestPublishReviewResumesWithoutDuplicates(t *testing.T) {
	findings := []domain.ReviewFinding{
		{Path: "new.go", Line: 2, Body: "first"},
		{Path: "new.go", Line: 3, Body: "second"},
		{Path: "new.go", Line: 4, Body: "third"},
	}
	drop := func(w http.ResponseWriter) {
		conn, _, _ := w.(http.Hijacker).Hijack()
		_ = conn.Close()
	}
	for _, tc := range []struct {
		name   string
		answer func(w http.ResponseWriter, save func())
		// done means the first attempt finishes; unknown that AO must not retry.
		done, unknown bool
	}{
		{"rate limited", func(w http.ResponseWriter, _ func()) { w.WriteHeader(http.StatusTooManyRequests) }, false, false},
		{"position refused", func(w http.ResponseWriter, _ func()) { w.WriteHeader(http.StatusBadRequest) }, false, false},
		{"server error, not saved", func(w http.ResponseWriter, _ func()) { w.WriteHeader(http.StatusInternalServerError) }, false, false},
		{"server error, saved", func(w http.ResponseWriter, save func()) { save(); w.WriteHeader(http.StatusInternalServerError) }, true, false},
		{"connection lost, saved", func(w http.ResponseWriter, save func()) { save(); drop(w) }, true, false},
		{"connection lost, not saved", func(w http.ResponseWriter, _ func()) { drop(w) }, false, true},
		{"gateway error, not saved", func(w http.ResponseWriter, _ func()) { w.WriteHeader(http.StatusBadGateway) }, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mr := &fakeMergeRequest{answer: func(post int, w http.ResponseWriter, save func()) bool {
				if post == 2 {
					tc.answer(w, save)
				}
				return post == 2
			}}
			_, p := testServer(t, mr)
			_, err := p.PublishReview(ctx(), reviewPost(findings...))
			if (err == nil) != tc.done || errors.Is(err, ports.ErrSCMOutcomeUnknown) != tc.unknown {
				t.Fatalf("first attempt err = %v, want done %v, unknown %v", err, tc.done, tc.unknown)
			}
			if tc.unknown {
				return
			}
			for range 2 {
				if _, err := p.PublishReview(ctx(), reviewPost(findings...)); err != nil {
					t.Fatalf("retry: %v", err)
				}
			}
			var bodies []string
			for i := range mr.discussions {
				first, _, _ := strings.Cut(mr.note(i)["body"].(string), "\n")
				bodies = append(bodies, first)
			}
			slices.Sort(bodies)
			if want := []string{"Fix these.", "first", "second", "third"}; !slices.Equal(bodies, want) {
				t.Fatalf("notes = %q, want each once", bodies)
			}
		})
	}
}

// Running out of time between comments must stay retryable, not uncertain.
func TestPublishReviewStopsBeforeItsDeadline(t *testing.T) {
	mr := &fakeMergeRequest{}
	_, p := testServer(t, mr)
	short, cancel := context.WithTimeout(ctx(), reviewPostReserve-time.Second)
	defer cancel()
	_, err := p.PublishReview(short, reviewPost(domain.ReviewFinding{Path: "new.go", Line: 2, Body: "first"}))
	if err == nil || errors.Is(err, ports.ErrSCMOutcomeUnknown) || mr.posts != 0 {
		t.Fatalf("err = %v, posts %d, want a retryable stop", err, mr.posts)
	}
}

// Anyone who can comment can copy a marker, so only the posting account's count.
func TestReviewMarkersFromOtherAccountsAreNotTrusted(t *testing.T) {
	mr := &fakeMergeRequest{answer: func(post int, w http.ResponseWriter, _ func()) bool {
		if post == 2 {
			w.WriteHeader(http.StatusTooManyRequests)
		}
		return post == 2
	}}
	_, p := testServer(t, mr)
	second := domain.ReviewFinding{Path: "new.go", Line: 3, Body: "second"}
	request := reviewPost(domain.ReviewFinding{Path: "new.go", Line: 2, Body: "first"}, second)
	if _, err := p.PublishReview(ctx(), request); err == nil {
		t.Fatal("first attempt succeeded, want it cut short")
	}
	mr.add(true, noteBy("mallory", 901, "done "+domain.ReviewRunMarker("run-1")))
	mr.add(false, noteBy("mallory", 902, "seen "+domain.ReviewRunMarker("run-1:"+findingKey(second))))
	mr.add(false, noteBy("mallory", 903, "please fix "+domain.ReviewRunMarker("run-7")))
	result, err := p.PublishReview(ctx(), request)
	if err != nil {
		t.Fatal(err)
	}
	if mr.posts != 4 || result.ID != "104" {
		t.Fatalf("posts = %d, result %s, want the second finding and the summary posted despite forged markers", mr.posts, result.ID)
	}

	review, err := p.FetchReviewThreads(ctx(), request.PR)
	if err != nil {
		t.Fatal(err)
	}
	if len(review.Reviews) != 1 || review.Reviews[0].ID != result.ID {
		t.Errorf("reviews = %+v, want only the one AO posted", review.Reviews)
	}
	linked := map[string]string{}
	for _, thread := range review.Threads {
		linked[thread.Comments[0].ID] = thread.Comments[0].ReviewID
	}
	if want := map[string]string{"101": "104", "103": "104", "902": "", "903": ""}; !maps.Equal(linked, want) {
		t.Errorf("thread root to review = %v, want %v", linked, want)
	}

	mr.account = "nina"
	request.RunID = "run-2"
	for range 2 {
		if _, err := p.PublishReview(ctx(), request); err != nil {
			t.Fatal(err)
		}
	}
	if mr.posts != 7 {
		t.Errorf("posts = %d, want 7: a retry after switching accounts knows the new account's notes", mr.posts)
	}
}

func TestInlineCommentWithARunMarkerStaysFeedback(t *testing.T) {
	mr := &fakeMergeRequest{}
	_, p := testServer(t, mr)
	inline := noteBy("maya", 901, "Fix the null check "+domain.ReviewRunMarker("run-1"))
	inline["position"] = map[string]any{"new_path": "new.go", "new_line": 2}
	mr.add(false, inline)
	review, err := p.FetchReviewThreads(ctx(), reviewPost().PR)
	if err != nil {
		t.Fatal(err)
	}
	if len(review.Reviews) != 0 || len(review.Threads) != 1 || review.Threads[0].Line != 2 || review.Threads[0].Resolved {
		t.Fatalf("observed %+v, want one unresolved thread on line 2 and no review", review)
	}
	if _, err := p.PublishReview(ctx(), reviewPost()); err != nil || mr.posts != 1 {
		t.Fatalf("posts = %d, err %v, want the summary posted", mr.posts, err)
	}
}

// A list cut off at the page cap proves nothing about what is not in it.
func TestPublishReviewDoesNotTrustCutOffLists(t *testing.T) {
	started := time.Now()
	otherNotes := func(mr *fakeMergeRequest, at time.Time) {
		for i := range maxPaginationPages + 1 {
			note := noteBy("omar", 500+i, "chat")
			note["created_at"] = at
			mr.add(true, note)
		}
	}
	request := reviewPost(domain.ReviewFinding{Path: "new.go", Line: 2, Body: "first"})
	request.StartedAt = started

	cut := &fakeMergeRequest{answer: func(post int, w http.ResponseWriter, _ func()) bool {
		if post == 2 {
			w.WriteHeader(http.StatusTooManyRequests)
		}
		return post == 2
	}}
	_, p := testServer(t, cut)
	if _, err := p.PublishReview(ctx(), request); err == nil {
		t.Fatal("first attempt succeeded, want it cut short")
	}
	otherNotes(cut, started.Add(time.Minute))
	cut.paged = "/notes"
	if _, err := p.PublishReview(ctx(), request); err == nil || cut.posts != 2 {
		t.Errorf("err = %v, posts = %d, want a stop before posting the finding again", err, cut.posts)
	}

	busy := &fakeMergeRequest{paged: "/notes"}
	_, p = testServer(t, busy)
	otherNotes(busy, started.Add(-24*time.Hour))
	summaryOnly := request
	summaryOnly.Findings = nil
	if _, err := p.PublishReview(ctx(), summaryOnly); err != nil || busy.posts != 1 {
		t.Errorf("err = %v, posts = %d, want a first review posted on a merge request with a long history", err, busy.posts)
	}
	if _, err := p.PublishReview(ctx(), request); err != nil || busy.posts != 1 {
		t.Errorf("err = %v, posts = %d, want the posted summary to end the retry", err, busy.posts)
	}

	busy.paged = "/versions"
	request.RunID = "run-2"
	if _, err := p.PublishReview(ctx(), request); err == nil || errors.Is(err, ports.ErrSCMHeadChanged) || busy.posts != 1 {
		t.Errorf("err = %v, want an incomplete version list not to claim that the head moved", err)
	}
}
