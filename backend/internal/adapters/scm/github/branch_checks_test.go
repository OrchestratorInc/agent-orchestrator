package github

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A rerun replaces the run it repeats, so a check that failed and then passed
// on the same head reads as passing; one still running is neither.
func TestBranchCheckSetKeepsEachChecksLatestRun(t *testing.T) {
	got := branchCheckSet([]restCommitCheckRun{
		{ID: 1, HeadSHA: "base1", Name: "Backend Tests (others)", Status: "completed", Conclusion: "failure"},
		{ID: 5, HeadSHA: "base1", Name: "Build", Status: "completed", Conclusion: "failure"},
		{ID: 7, HeadSHA: "base1", Name: "Build", Status: "completed", Conclusion: "success"},
		{ID: 9, HeadSHA: "base1", Name: "Lint", Status: "in_progress"},
	})
	want := ports.SCMBranchCheckSet{HeadSHA: "base1", Checks: []ports.SCMBranchCheck{
		{Name: "Backend Tests (others)", RunID: "1", Failed: true},
		{Name: "Build", RunID: "7", Passed: true},
		{Name: "Lint", RunID: "9"},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("set = %+v, want %+v", got, want)
	}
}

// A test reporter titles each failure annotation with the failing test; the
// runner's own "exit code 1" note has no title and warnings are not failures.
func TestFailingTestTitlesReadsTitledFailureAnnotations(t *testing.T) {
	got, _, err := failingTestTitles([]byte(`[
		{"annotation_level":"warning","title":"","message":"Node.js 20 is deprecated."},
		{"annotation_level":"failure","title":"","message":"Process completed with exit code 1."},
		{"annotation_level":"failure","title":"Immybot.Backend.Web.Common.UnitTests.Labs.LabsServiceTests.EverySwitchDeclaresItsLabsScopesOnItsFeatureOptionsMember","message":"Assert.All() Failure"}
	]`))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"Immybot.Backend.Web.Common.UnitTests.Labs.LabsServiceTests.EverySwitchDeclaresItsLabsScopesOnItsFeatureOptionsMember"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("titles = %v, want %v", got, want)
	}
}

// A run with more failure annotations than one page names them on a later
// page too: missing one there would judge a PR's own failure inherited.
func TestFetchCheckRunFailuresReadsEveryPage(t *testing.T) {
	f := newFakeGH(t)
	f.on(http.MethodGet, "/repos/octocat/hello/check-runs/77/annotations", func(w http.ResponseWriter, r *http.Request) {
		var page []map[string]string
		switch r.URL.Query().Get("page") {
		case "1":
			for i := range githubAnnotationsPageSize {
				page = append(page, map[string]string{"annotation_level": "failure", "title": fmt.Sprintf("T%d", i+1)})
			}
		case "2":
			page = append(page, map[string]string{"annotation_level": "failure", "title": "NEW"})
		}
		_ = json.NewEncoder(w).Encode(page)
	})
	got, err := newProviderForTest(t, f).FetchCheckRunFailures(t.Context(), detailsTestRepo, "77")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != githubAnnotationsPageSize+1 || got[len(got)-1] != "NEW" {
		t.Fatalf("titles = %d, last %q; want every page read, ending with NEW", len(got), got[len(got)-1])
	}
}

// A merge's second parent is the merged branch's own commit: its checks ran on
// that branch, so the history follows first parents only.
func TestFirstParentChainSkipsMergedBranchCommits(t *testing.T) {
	commits := []restHistoryCommit{
		{SHA: "bf28"}, {SHA: "cd8c"}, {SHA: "31d4"}, {SHA: "7083"},
	}
	commits[0].Parents = []struct {
		SHA string `json:"sha"`
	}{{SHA: "cd8c"}, {SHA: "other"}}
	commits[1].Parents = []struct {
		SHA string `json:"sha"`
	}{{SHA: "7083"}, {SHA: "31d4"}}
	got := firstParentChain(commits, 10)
	if want := []string{"bf28", "cd8c", "7083"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("chain = %v, want %v", got, want)
	}
	if got := firstParentChain(commits, 2); !reflect.DeepEqual(got, []string{"bf28", "cd8c"}) {
		t.Fatalf("depth 2 chain = %v", got)
	}
}
