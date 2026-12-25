package orchestratorfindings

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

var ciNow = time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)

// tried is one time a job ran, in minutes after the run began.
type tried struct {
	job, result string
	from, to    int
}

// ciTestRun is a run of ci.yml that began at a minute of 2026-03-01. Each attempt names the jobs it ran and, as GitHub
// does, lists the others as copies.
func ciTestRun(event, branch, sha string, minute int, attempts ...[]tried) *ciRun {
	run := &ciRun{
		Path: ".github/workflows/ci.yml", Event: event, Status: "completed", Conclusion: "success", HeadSHA: sha, HeadBranch: branch,
		Attempts: len(attempts), URL: fmt.Sprintf("https://github.com/acme/web/actions/runs/%s-%d-%s", event, minute, sha),
		CreatedAt: ciNow.Add(-24*time.Hour + time.Duration(minute)*time.Minute), read: true,
	}
	var checks ciCheckRuns
	var listed []tried
	for _, attempt := range attempts {
		for _, old := range listed {
			if !slices.ContainsFunc(attempt, func(j tried) bool { return j.job == old.job }) {
				attempt = append(attempt, old)
			}
		}
		listed = attempt
		for _, j := range attempt {
			id := int64(len(checks.Nodes) + 1)
			checks.Nodes = append(checks.Nodes, ciCheckRun{
				id, j.job, j.result, run.CreatedAt.Add(time.Duration(j.from) * time.Minute), run.CreatedAt.Add(time.Duration(j.to) * time.Minute), fmt.Sprintf("%s/job/%d", run.URL, id),
			})
		}
	}
	run.addJobs(&checks)
	if slices.ContainsFunc(listed, func(j tried) bool { return j.result != "SUCCESS" }) {
		run.Conclusion = "failure"
	}
	return run
}

func ciTestRepo(runs ...*ciRun) *ciRepo {
	slices.SortStableFunc(runs, func(a, b *ciRun) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return &ciRepo{Env: Env{Now: ciNow}, result: &Result{}, name: "acme/web", key: "acme/web", page: "https://github.com/acme/web", defaultBranch: "main", listed: runs, runs: runs}
}

// times makes n runs, a hundred minutes apart.
func times(n int, run func(i, minute int) *ciRun) []*ciRun {
	runs := make([]*ciRun, n)
	for i := range runs {
		runs[i] = run(i, 100*i)
	}
	return runs
}

func wantCIFindings(t *testing.T, got []ciFinding, want ...string) {
	t.Helper()
	var keys []string
	for _, f := range got {
		if _, err := f.Clean(); err != nil {
			t.Errorf("%s: %v", f.Key, err)
		}
		keys = append(keys, strings.TrimPrefix(f.Key, "acme/web#"))
	}
	slices.Sort(keys)
	if !slices.Equal(keys, want) {
		t.Fatalf("found %q, want %q", keys, want)
	}
}

// together makes runs on two commits in which n jobs fail at once and pass when run again.
func together(n int, name string) []*ciRun {
	var failed, passed []tried
	for i := range n {
		failed = append(failed, tried{fmt.Sprint(name, i), "FAILURE", 0, 1})
		passed = append(passed, tried{fmt.Sprint(name, i), "SUCCESS", 10, 11})
	}
	return times(2, func(i, at int) *ciRun { return ciTestRun("push", "main", fmt.Sprint(name, i), at, failed, passed) })
}

func one(jobs ...tried) []tried { return jobs }

func TestOnlyProofMakesACheckFlaky(t *testing.T) {
	fail, pass := tried{"test", "FAILURE", 1, 5}, tried{"test", "SUCCESS", 1, 5}
	again := tried{"test", "SUCCESS", 20, 25}
	sha := func(i int) string { return fmt.Sprint("sha", i) }
	pr := func(i int) string { return fmt.Sprint("pr", i) }
	for name, tc := range map[string]struct {
		runs []*ciRun
		want []string
	}{
		"a rerun passed, on two commits": {times(2, func(i, at int) *ciRun {
			return ciTestRun("pull_request", pr(i), sha(i), at, one(fail), one(again))
		}), []string{"flaky:ci.yml:test"}},
		"a rerun failed after a pass": {times(2, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(pass), one(tried{"test", "FAILURE", 20, 25}))
		}), []string{"flaky:ci.yml:test"}},
		"a timeout is a failure": {times(2, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(tried{"test", "TIMED_OUT", 1, 5}), one(again))
		}), []string{"flaky:ci.yml:test"}},
		"replaced by a newer commit": {times(9, func(i, at int) *ciRun {
			r := ciTestRun("push", "main", sha(i), at, one(fail, tried{"lint", "CANCELLED", 1, 5}))
			r.Conclusion = "cancelled"
			return r
		}), nil},
		"a job that sums up cancelled ones": {times(9, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(tried{"test", "CANCELLED", 1, 5}, tried{"all green", "FAILURE", 6, 7}), one(again, tried{"all green", "SUCCESS", 26, 27}))
		}), nil},
		"a cancelled attempt is not": {times(9, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(tried{"test", "CANCELLED", 1, 5}), one(again))
		}), nil},
		"once is not enough": {times(2, func(i, at int) *ciRun {
			return ciTestRun("push", "main", "same", at, one(fail), one(again))
		}), nil},
		"fixed by a new commit": {times(8, func(i, at int) *ciRun {
			return ciTestRun("pull_request", pr(i/2), sha(i), at, one([]tried{fail, pass}[i%2]))
		}), nil},
		"another variant passed": {times(4, func(i, at int) *ciRun {
			return ciTestRun("pull_request", pr(i), sha(i), at, one(tried{"test (linux)", "SUCCESS", 1, 5}, tried{"test (windows)", "FAILURE", 1, 5}))
		}), nil},
		"two variants, each on one commit": {times(2, func(i, at int) *ciRun {
			leg := fmt.Sprintf("test (%d/2) / run", i+1)
			return ciTestRun("push", "main", sha(i), at, one(tried{leg, "FAILURE", 1, 5}), one(tried{leg, "SUCCESS", 20, 25}))
		}), []string{"flaky:ci.yml:test / run"}},
		"two runs of one push": {times(4, func(i, at int) *ciRun {
			return ciTestRun("push", fmt.Sprint("b", i), sha(i/2), at, one([]tried{fail, pass}[i%2]))
		}), []string{"flaky:ci.yml:test"}},
		"two runs of a pull request, whose base may have moved": {times(4, func(i, at int) *ciRun {
			return ciTestRun("pull_request", pr(i/2), sha(i/2), at, one([]tried{fail, pass}[i%2]))
		}), nil},
		"a push and its pull request, which merges the base": {times(4, func(i, at int) *ciRun {
			return ciTestRun([]string{"push", "pull_request"}[i%2], pr(i/2), sha(i/2), at, one([]tried{fail, pass}[i%2]))
		}), nil},
		"a job that sums up the others": {times(3, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(fail, tried{"all green", "FAILURE", 6, 7}), one(again, tried{"all green", "SUCCESS", 26, 27}))
		}), []string{"flaky:ci.yml:test"}},
		"both failed at the same time": {times(2, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(fail, tried{"lint", "FAILURE", 1, 4}), one(again, tried{"lint", "SUCCESS", 20, 21}))
		}), []string{"flaky:ci.yml:lint", "flaky:ci.yml:test"}},
		"it failed while the others ran again": {times(2, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(fail, tried{"lint", "SUCCESS", 1, 4}), one(again, tried{"lint", "FAILURE", 20, 21}))
		}), []string{"flaky:ci.yml:lint", "flaky:ci.yml:test"}},
		"three at once are three problems, four are one": {slices.Concat(together(3, "lint"), together(4, "build")), []string{
			"flaky:ci.yml", "flaky:ci.yml:lint0", "flaky:ci.yml:lint1", "flaky:ci.yml:lint2"}},
		"many that always fail": {times(5, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(tried{"a", "FAILURE", 1, 5}, tried{"b", "FAILURE", 1, 5}, tried{"c", "FAILURE", 1, 5}, tried{"d", "FAILURE", 1, 5}))
		}), []string{"broken:ci.yml"}},
		"two jobs with one name": {times(3, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(fail, tried{"test", "SUCCESS", 6, 9}))
		}), nil},
		"two jobs with one name, and a rerun of another": {times(3, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(fail, tried{"test", "SUCCESS", 6, 9}, tried{"lint", "CANCELLED", 1, 2}), one(tried{"lint", "SUCCESS", 20, 21}))
		}), nil},
		"always fails, in reruns too": {times(5, func(i, at int) *ciRun {
			return ciTestRun("pull_request", pr(i), sha(i), at, one(fail, tried{"all green", "FAILURE", 6, 7}), one(tried{"test", "FAILURE", 20, 25}))
		}), []string{"broken:ci.yml:test"}},
		"always fails on the default branch": {times(5, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(fail))
		}), []string{"broken:ci.yml:test"}},
		"only one variant always fails": {times(5, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one(tried{"test (linux)", "SUCCESS", 1, 5}, tried{"test (windows)", "FAILURE", 1, 5}))
		}), []string{"broken:ci.yml:test"}},
		"always fails in too few pull requests": {times(8, func(i, at int) *ciRun {
			return ciTestRun("pull_request", pr(i/2), sha(i), at, one(fail))
		}), nil},
		"passed once": {times(9, func(i, at int) *ciRun {
			return ciTestRun("push", "main", sha(i), at, one([]tried{fail, pass}[i/8]))
		}), nil},
	} {
		t.Run(name, func(t *testing.T) { wantCIFindings(t, ciTestRepo(tc.runs...).failing(), tc.want...) })
	}
}

func TestAFlakyCheckSaysHowOftenAndWhatItCost(t *testing.T) {
	runs := times(6, func(i, at int) *ciRun {
		return ciTestRun("pull_request", fmt.Sprint("pr", i/2), fmt.Sprint("sha", i), at, one(tried{"test (1)", "SUCCESS", 1, 9}, tried{"test (2)", "SUCCESS", 1, 9}))
	})
	for _, i := range []int{1, 4, 5} {
		runs[i] = ciTestRun("pull_request", fmt.Sprint("pr", i/2), fmt.Sprint("sha", i), 200*i,
			one(tried{"test (1)", "SUCCESS", 1, 9}, tried{"test (2)", "FAILURE", 1, 9}), one(tried{"test (2)", "SUCCESS", 20, 30}))
	}
	got := ciTestRepo(runs...).failing()
	wantCIFindings(t, got, "flaky:ci.yml:test")
	f := got[0]
	if f.Title != `acme/web ci.yml: "test (2)" is flaky` || f.pulls != 2 || f.minutes != 30*time.Minute ||
		f.Detail != "It failed and passed on the same commit for 3 of the 6 commits checked since 2026-03-01, last on 2026-03-02. Running those again held up 2 pull requests and took 30 run minutes." {
		t.Errorf("%+v", f)
	}
	if want := "https://github.com/acme/web/actions/runs/pull_request-1000-sha5/job/2"; f.URL != want {
		t.Errorf("links to %s, want the newest failure %s", f.URL, want)
	}
	if len(f.Facts) != 0 {
		t.Errorf("facts %q would bring a dismissed finding back", f.Facts)
	}
}

func TestWastedMinutes(t *testing.T) {
	long, short := one(tried{"build", "SUCCESS", 0, 30}), one(tried{"build", "SUCCESS", 0, 10})
	cancelled := func(r *ciRun) *ciRun { r.Conclusion = "cancelled"; return r }
	in := func(repo int64, r *ciRun) *ciRun { r.HeadRepository.ID = repo; return r }
	for name, tc := range map[string]struct {
		runs    []*ciRun
		kinds   string
		minutes int
		detail  string
	}{
		"push and pull request": {slices.Concat(
			times(4, func(i, at int) *ciRun { return ciTestRun("push", "fix", fmt.Sprint(i), at, long) }),
			times(4, func(i, at int) *ciRun { return ciTestRun("pull_request", "fix", fmt.Sprint(i), at, long) }),
		), "ci.double_runs", 120, "120 run minutes went to 4 push runs of commits whose pull request runs it too."},
		"a pull request from the default branch": {slices.Concat(
			times(4, func(i, at int) *ciRun { return ciTestRun("push", "main", fmt.Sprint(i), at, long) }),
			times(4, func(i, at int) *ciRun { return ciTestRun("pull_request", "main", fmt.Sprint(i), at, long) }),
		), "", 0, ""},
		"went on after a newer commit": {
			times(10, func(i, _ int) *ciRun { return ciTestRun("pull_request", "fix", fmt.Sprint(i), 10*i, long) }),
			"ci.outdated_runs", 180, "180 run minutes went to 9 runs that went on after a newer commit in the pull request."},
		"on the default branch every commit counts": {
			times(10, func(i, _ int) *ciRun { return ciTestRun("push", "main", fmt.Sprint(i), 10*i, long) }), "", 0, ""},
		"branches of one name in different forks": {
			times(10, func(i, _ int) *ciRun {
				return in(int64(i), ciTestRun("pull_request", "patch-1", fmt.Sprint(i), 10*i, long))
			}), "", 0, ""},
		"cancelled by a newer commit": {
			times(10, func(i, _ int) *ciRun {
				return cancelled(ciTestRun("pull_request", "fix", fmt.Sprint(i), 10*i, short))
			}), "ci.cancelled_runs", 100, "100 run minutes went to 10 cancelled runs. A newer commit on the same branch followed 9 of them."},
		"cancelled otherwise": {
			times(4, func(i, at int) *ciRun {
				return cancelled(ciTestRun("push", fmt.Sprint("fix", i), fmt.Sprint(i), at, long))
			}),
			"ci.cancelled_runs", 120, "120 run minutes went to 4 cancelled runs."},
		"under an hour": {
			times(5, func(i, at int) *ciRun { return cancelled(ciTestRun("push", "main", fmt.Sprint(i), at, short)) }), "", 0, ""},
		"under a tenth": {slices.Concat(
			times(2, func(i, at int) *ciRun { return cancelled(ciTestRun("push", "main", fmt.Sprint(i), at, long)) }),
			times(19, func(i, at int) *ciRun { return ciTestRun("push", "main", fmt.Sprint("x", i), at, long) }),
		), "", 0, ""},
	} {
		t.Run(name, func(t *testing.T) {
			got := ciTestRepo(tc.runs...).wasted()
			if tc.kinds == "" {
				wantCIFindings(t, got)
				return
			}
			wantCIFindings(t, got, "wasted:ci.yml")
			if f := got[0]; strings.Join(f.Kinds, " ") != tc.kinds || f.minutes != time.Duration(tc.minutes)*time.Minute || !strings.HasSuffix(f.Detail, ": "+tc.detail) {
				t.Errorf("%+v", f)
			}
		})
	}
}

func TestTheJobPullRequestsWaitFor(t *testing.T) {
	green := func(n int, jobs ...tried) []*ciRun {
		return times(n, func(i, at int) *ciRun {
			return ciTestRun("pull_request", fmt.Sprint("pr", i), fmt.Sprint(i), at, jobs)
		})
	}
	build, gate := tried{"build", "SUCCESS", 1, 6}, tried{"all green", "SUCCESS", 26, 27}
	e2e := tried{"e2e (1/2)", "SUCCESS", 6, 26}
	quick := tried{"lint", "SUCCESS", 1, 12}
	labelled := func(i, at int) *ciRun {
		return ciTestRun("pull_request", fmt.Sprint("pr", i), fmt.Sprint(i), at+30, one(tried{"label", "SUCCESS", 0, 50}))
	}
	for name, tc := range map[string]struct {
		runs []*ciRun
		job  string
		gain int
	}{
		"behind a build and before a summary": {green(10, build, e2e, gate, quick), "e2e", 15},
		"its other variant is as slow":        {green(10, build, e2e, tried{"e2e (2/2)", "SUCCESS", 6, 25}, gate, quick), "e2e", 15},
		"no more than the job itself takes":   {green(10, build, e2e, gate), "e2e", 20},
		"another job is almost as slow":       {green(10, build, e2e, gate, tried{"unit", "SUCCESS", 1, 25}), "", 0},
		"a short wait":                        {green(10, tried{"test", "SUCCESS", 0, 9}), "", 0},
		"too few commits":                     {green(9, build, e2e, gate), "", 0},
		"green only when run again": {times(10, func(i, at int) *ciRun {
			return ciTestRun("pull_request", fmt.Sprint("pr", i), fmt.Sprint(i), at, one(build, e2e, tried{"lint", "FAILURE", 1, 2}), one(tried{"lint", "SUCCESS", 40, 41}))
		}), "", 0},
		"red commits do not count": {slices.Concat(green(9, build, e2e, gate), times(9, func(i, at int) *ciRun {
			return ciTestRun("pull_request", "x", fmt.Sprint("x", i), at, one(build, e2e, tried{"all green", "FAILURE", 26, 27}))
		})), "", 0},
		"another workflow never passes": {slices.Concat(green(10, build, e2e, gate, quick), times(10, func(i, at int) *ciRun {
			r := ciTestRun("pull_request", fmt.Sprint("pr", i), fmt.Sprint(i), at, one(tried{"licences", "FAILURE", 0, 1}))
			r.Path = "licences.yml"
			return r
		})), "e2e", 15},
		"a later run for a label is no wait": {slices.Concat(green(10, build, e2e, gate, quick), times(10, labelled)), "e2e", 15},
		"different jobs decide different pulls": {slices.Concat(green(5, e2e), times(5, func(i, at int) *ciRun {
			return ciTestRun("pull_request", "x", fmt.Sprint("x", i), at, one(tried{"unit", "SUCCESS", 0, 26}))
		})), "", 0},
	} {
		t.Run(name, func(t *testing.T) {
			got := ciTestRepo(tc.runs...).slow()
			if tc.job == "" {
				wantCIFindings(t, got)
				return
			}
			wantCIFindings(t, got, "slow:ci.yml:"+tc.job)
			if want := fmt.Sprintf("The checks of a push take %d minutes", map[bool]int{true: 27, false: 26}[tc.job == "e2e"]); !strings.HasPrefix(got[0].Detail, want) || !strings.Contains(got[0].Detail, fmt.Sprintf("save up to %d minutes", tc.gain)) {
				t.Errorf("%s", got[0].Detail)
			}
		})
	}
}

func TestSlowestTenth(t *testing.T) {
	var values []time.Duration
	for i := range 20 {
		values = append(values, time.Duration(20-i))
	}
	if m, p := percentile(values, 50), percentile(values, 90); m != 10 || p != 18 {
		t.Errorf("median %d, slowest tenth from %d", m, p)
	}
	if got := percentile([]time.Duration{7}, 50); got != 7 {
		t.Errorf("of one value: %d", got)
	}
}

func TestJobGroups(t *testing.T) {
	for name, want := range map[string]string{
		"test": "test", "test (linux, 1/7)": "test", "test (linux) / run (a (b), c)": "test / run", "(all)": "(all)", "a (b": "a (b",
	} {
		if got := jobGroup(name); got != want {
			t.Errorf("%q: %q, want %q", name, got, want)
		}
	}
}

func TestFewFindingsPerRepository(t *testing.T) {
	s := ciTestRepo(times(2*(ciRepoFindings+2), func(i, at int) *ciRun {
		job := fmt.Sprint("job", i/2)
		return ciTestRun("push", "main", fmt.Sprint(i), at, one(tried{job, "FAILURE", 0, 1}), one(tried{job, "SUCCESS", 10, 11}))
	})...)
	if got := s.findings(); len(got) != ciRepoFindings {
		t.Fatalf("%d findings", len(got))
	}
	if g := s.result.Gaps; len(g) != 1 || g[0].KeyPrefix != "acme/web#" || !strings.Contains(g[0].Why, "2 more findings") {
		t.Fatalf("the ones left out must not count as gone: %+v", g)
	}
}

// endless is a GitHub with more runs, and more jobs in each, than anyone can read.
type endless struct{ asked int }

func (g *endless) Get(_ context.Context, path string, query url.Values, out any) (bool, error) {
	g.asked++
	if !strings.HasSuffix(path, "/actions/runs") {
		return false, json.Unmarshal([]byte(`{"full_name":"`+strings.TrimPrefix(path, "/repos/")+`","default_branch":"main"}`), out)
	}
	var runs []string
	for i := range 100 {
		id := fmt.Sprint(g.asked*1000 + i)
		runs = append(runs, `{"id":`+id+`,"event":"`+query.Get("event")+`","status":"completed","conclusion":"success","head_sha":"`+id+`","check_suite_node_id":"CS_`+id+`","created_at":"2026-03-02T08:00:00Z"}`)
	}
	return true, json.Unmarshal([]byte(`{"workflow_runs":[`+strings.Join(runs, ",")+`]}`), out)
}

func (g *endless) Query(_ context.Context, _, query string, _ map[string]any, out any) error {
	g.asked++
	var parts []string
	for _, alias := range regexp.MustCompile(`(?m)^r\d+`).FindAllString(query, -1) {
		parts = append(parts, `"`+alias+`":{"checkRuns":{"nodes":[],"pageInfo":{"hasNextPage":true,"endCursor":"next"}}}`)
	}
	return json.Unmarshal([]byte(`{`+strings.Join(parts, ",")+`}`), out)
}

func TestABusyRepositoryIsNotReadWhole(t *testing.T) {
	github := &endless{}
	env := Env{Now: ciNow, GitHub: github, Repos: []Repo{{GitHub: "acme/web"}}}
	report, err := RunScan(t.Context(), "ci", env)
	if err != nil {
		t.Fatal(err)
	}
	if github.asked != ciRepoRequests || len(report.Gaps) != 1 || report.Gaps[0].KeyPrefix != "acme/web#" {
		t.Fatalf("%d requests, gaps %+v", github.asked, report.Gaps)
	}
	github.asked = 0
	for i := range 9 {
		env.Repos = append(env.Repos, Repo{GitHub: fmt.Sprint("acme/repo", i)})
	}
	if report, err = RunScan(t.Context(), "ci", env); err != nil {
		t.Fatal(err)
	}
	if last := report.Gaps[len(report.Gaps)-1]; github.asked != ciScan.MaxRequests || last.KeyPrefix != "acme/repo8#" {
		t.Fatalf("%d requests, last gap %+v", github.asked, last)
	}
}

func TestADismissedCheckStaysDismissedWhenNumbersMove(t *testing.T) {
	inbox := &Inbox{}
	look := func(day, commits int, results ...string) []Finding {
		t.Helper()
		found := ciTestRepo(times(commits, func(i, at int) *ciRun {
			run := ciTestRun("pull_request", fmt.Sprint("pr", i), fmt.Sprint(i), at, one(tried{"test", "FAILURE", 0, 30}))
			if len(results) > i {
				run = ciTestRun("pull_request", fmt.Sprint("pr", i), fmt.Sprint(i), at, one(tried{"test", "FAILURE", 0, 30}), one(tried{"test", results[i], 40, 70}))
			}
			return run
		})...).failing()
		reports := make([]Report, len(found))
		for i, f := range found {
			reports[i] = f.Report
		}
		at := ciNow.AddDate(0, 0, day)
		return inbox.Record(at, Look{Source: "ci", At: at, Reports: reports}).Findings
	}
	first := look(0, 3, "SUCCESS", "SUCCESS")
	if len(first) != 1 || first[0].Status != Open {
		t.Fatalf("%+v", first)
	}
	if _, err := inbox.Dismiss(ciNow, first[0].ID, "ada", "We know"); err != nil {
		t.Fatal(err)
	}
	if worse := look(1, 9, "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS"); len(worse) != 1 || worse[0].ID != first[0].ID || worse[0].Status != Dismissed {
		t.Fatalf("%+v", worse)
	}
	if broken := look(2, 9); len(broken) != 1 || broken[0].ID == first[0].ID || broken[0].Status != Open {
		t.Fatalf("a check that broke for good is another problem: %+v", broken)
	}
}

func TestOnlyJobsAreReadFromTheChecksOfARun(t *testing.T) {
	run := &ciRun{URL: "https://github.com/acme/web/actions/runs/1", Attempts: 3}
	page := func(id int64, name, result, url string) ciCheckRun {
		return ciCheckRun{DatabaseID: id, Name: name, Conclusion: result, StartedAt: ciNow, CompletedAt: ciNow.Add(time.Minute), DetailsURL: url}
	}
	run.addJobs(&ciCheckRuns{Nodes: []ciCheckRun{
		page(9, "test", "FAILURE", run.URL+"/job/9"), page(7, "test", "FAILURE", run.URL+"/job/7"), page(11, "test", "FAILURE", run.URL+"/job/11"), page(8, "deploy", "SKIPPED", run.URL+"/job/8"),
		page(6, "test report", "FAILURE", "https://github.com/acme/web/runs/6"), page(5, "coverage", "FAILURE", "https://coverage.example/5"),
	}})
	if len(run.jobs) != 1 || run.jobs[0].url != run.URL+"/job/7" || run.shares("test") || run.listings["deploy"] != 1 {
		t.Fatalf("%d jobs, %+v, listed %v", len(run.jobs), run.jobs[0], run.listings)
	}
}
