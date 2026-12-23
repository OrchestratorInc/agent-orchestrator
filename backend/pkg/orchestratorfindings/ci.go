package orchestratorfindings

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var ciScan = Scan{
	Name:  "ci",
	Short: "Flaky and broken checks, slow checks and wasted run minutes in GitHub Actions",
	Long: "Looks at the newest GitHub Actions runs of the project's repositories for: a job that failed and passed on the same commit,\n" +
		"a job that always fails, the job that pull requests wait for, and run minutes that went to cancelled, outdated or double runs.\n" +
		"It reads at most 200 runs of pull requests, 100 of pushes and 100 of merge queues per repository, from the last 30 days,\n" +
		"and says which ones it read. A few runs are too few for a finding.",
	MaxRequests: 3 * ciRepoRequests,
	Run:         scanCI,
}

const (
	ciDays = 30
	// ciRepoRequests is the most requests for one repository. A busy one needs about 20.
	ciRepoRequests = 25
	ciBatch        = 20
	// ciRepoFindings is the most findings about one repository.
	ciRepoFindings = 5
	// ciFlakyDays is how far back the scan must see before a flaky check that is not there counts as gone.
	ciFlakyDays = 7
)

// ciEvents are the runs the scan reads, with the most pages of 100.
var ciEvents = []struct {
	event, name string
	pages       int
}{{"pull_request", "pull request", 2}, {"push", "push", 1}, {"merge_group", "merge queue", 1}}

// ciRepo reads the Actions runs of one repository.
type ciRepo struct {
	Env
	result *Result
	// name, page and defaultBranch are as GitHub has them, and key is the RepoKey.
	name, key, page, defaultBranch string
	// listed are the runs GitHub listed and runs those with all their jobs, the newest first.
	listed, runs []*ciRun
	// seenFrom is since when it lists every run, or zero when that is as far back as the scan looks.
	seenFrom time.Time
}

type ciRun struct {
	ID             int64
	Path           string
	Event          string
	Status         string
	Conclusion     string
	HeadSHA        string             `json:"head_sha"`
	HeadBranch     string             `json:"head_branch"`
	HeadRepository struct{ ID int64 } `json:"head_repository"`
	Attempts       int                `json:"run_attempt"`
	CheckSuite     string             `json:"check_suite_node_id"`
	URL            string             `json:"html_url"`
	CreatedAt      time.Time          `json:"created_at"`

	jobs []*ciJob
	// listings counts by job name how often the attempts list it.
	listings map[string]int
	// read is set once all its jobs are.
	read bool
}

// ran reports whether the run is over and had jobs. A skipped one, or one that waits for an approval, had none.
func (r *ciRun) ran() bool {
	return r.Status == "completed" && slices.Contains([]string{"success", "failure", "cancelled", "timed_out"}, r.Conclusion)
}

// workflow is the name of the run's workflow file.
func (r *ciRun) workflow() string {
	file, _, _ := strings.Cut(r.Path, "@")
	return path.Base(file)
}

// shares reports whether several jobs of the run have this name, since an attempt lists every job once. Nothing says
// which of them ran again.
func (r *ciRun) shares(name string) bool {
	return r.listings[name] > r.Attempts
}

// branch tells branches of the same name in two forks apart.
func (r *ciRun) branch() string {
	return fmt.Sprint(r.HeadRepository.ID, ":", r.HeadBranch)
}

// ciJob is one time a job ran.
type ciJob struct {
	name       string
	result     string
	url        string
	id         int64
	start, end time.Time
}

func (j *ciJob) took() time.Duration {
	return max(0, j.end.Sub(j.start))
}

func (j *ciJob) failed() bool {
	return j.result == "FAILURE" || j.result == "TIMED_OUT"
}

func (j *ciJob) passed() bool {
	return j.result == "SUCCESS"
}

var jobVariant = regexp.MustCompile(`\s*\([^()]*\)`)

// jobGroup is the name of a job without the values of its matrix: "test (linux, 1/7) / run" is "test / run".
func jobGroup(name string) string {
	group := name
	for {
		plain := jobVariant.ReplaceAllString(group, "")
		if plain == group {
			break
		}
		group = plain
	}
	return cmp.Or(strings.TrimSpace(group), name)
}

// ciFinding is a report with what ranks it among those of the same severity.
type ciFinding struct {
	Report
	// pulls is how many pull requests it held up, and minutes the time it cost.
	pulls   int
	minutes time.Duration
}

func compareCIFindings(a, b ciFinding) int {
	return cmp.Or(a.Severity.Rank()-b.Severity.Rank(), b.pulls-a.pulls, cmp.Compare(b.minutes, a.minutes), strings.Compare(a.Key, b.Key))
}

func scanCI(ctx context.Context, env Env) (Result, error) {
	var out Result
	var found []ciFinding
	onGitHub := false
	for _, repo := range env.Repos {
		if repo.GitHub == "" {
			out.Skipped = append(out.Skipped, repo.Name+" (not on GitHub)")
			continue
		}
		onGitHub = true
		s := &ciRepo{Env: env, result: &out, name: repo.GitHub, key: RepoKey(repo.GitHub)}
		s.GitHub = &limitedGitHub{next: env.GitHub, left: ciRepoRequests}
		err := s.read(ctx)
		switch {
		case errors.Is(err, ErrRequestLimit):
			s.gap("#", "The scan reached its limit of requests to GitHub before it could read all of "+s.name+".")
		case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound):
			s.gap("#", "The Actions runs of "+s.name+" could not be read. The GitHub account has no access to them, or Actions are turned off there.")
		case err != nil:
			return Result{}, err
		}
		found = append(found, s.findings()...)
	}
	if !onGitHub {
		return Result{}, &Error{Status: http.StatusBadRequest, Code: "SCAN_NO_REPOSITORIES", Message: "No repository of this project is on GitHub, so there are no GitHub Actions runs to look at"}
	}
	slices.SortFunc(found, compareCIFindings)
	for _, f := range found {
		out.Reports = append(out.Reports, f.Report)
	}
	return out, nil
}

// gap says that findings whose key starts with the repository's and suffix may still be there.
func (s *ciRepo) gap(suffix, why string) {
	s.result.Gaps = append(s.result.Gaps, Gap{KeyPrefix: s.key + suffix, Why: why})
}

// findings are the ones that cost the most.
func (s *ciRepo) findings() []ciFinding {
	found := slices.Concat(s.failing(), s.wasted(), s.slow())
	slices.SortFunc(found, compareCIFindings)
	if rest := len(found) - ciRepoFindings; rest > 0 {
		s.gap("#", fmt.Sprintf("%s has %s. These are the %d that cost the most.", s.name, count(rest, "more finding"), ciRepoFindings))
		found = found[:ciRepoFindings]
	}
	return found
}

func (s *ciRepo) read(ctx context.Context) error {
	var repo struct {
		FullName      string `json:"full_name"`
		URL           string `json:"html_url"`
		DefaultBranch string `json:"default_branch"`
		Archived      bool
	}
	if _, err := s.GitHub.Get(ctx, "/repos/"+s.name, nil, &repo); err != nil {
		return err
	}
	s.name, s.key, s.page, s.defaultBranch = repo.FullName, RepoKey(repo.FullName), repo.URL, repo.DefaultBranch
	if repo.Archived {
		s.result.Skipped = append(s.result.Skipped, s.name+" (archived)")
		return nil
	}
	since := s.Now.UTC().AddDate(0, 0, -ciDays)
	if err := s.listRuns(ctx, since); err != nil {
		return err
	}
	if !slices.ContainsFunc(s.listed, (*ciRun).ran) {
		return s.explainNoRuns(ctx, since)
	}
	err := s.readJobs(ctx)
	s.describeRead()
	if err != nil {
		return err
	}
	if s.Now.Sub(s.seenFrom) < ciFlakyDays*24*time.Hour {
		s.gap("#flaky:", s.name+" has more runs than the scan reads. A check that was flaky before "+day(s.seenFrom)+" may be missing.")
	}
	return nil
}

func (s *ciRepo) listRuns(ctx context.Context, since time.Time) error {
	known := map[int64]bool{}
	for _, list := range ciEvents {
		for page := 1; page <= list.pages; page++ {
			var answer struct {
				Runs []*ciRun `json:"workflow_runs"`
			}
			more, err := s.GitHub.Get(ctx, "/repos/"+s.name+"/actions/runs", url.Values{
				"event": {list.event}, "created": {">=" + since.Format(time.DateOnly)}, "exclude_pull_requests": {"true"},
				"per_page": {"100"}, "page": {strconv.Itoa(page)},
			}, &answer)
			if err != nil {
				return err
			}
			for _, run := range answer.Runs {
				// A run that starts between two pages moves the last one of a page to the next.
				if run != nil && !known[run.ID] {
					known[run.ID] = true
					s.listed = append(s.listed, run)
				}
			}
			if !more {
				break
			}
			if n := len(answer.Runs); page == list.pages && n > 0 && answer.Runs[n-1] != nil {
				s.seenFrom = maxTime(s.seenFrom, answer.Runs[n-1].CreatedAt)
			}
		}
	}
	slices.SortStableFunc(s.listed, func(a, b *ciRun) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return nil
}

// explainNoRuns leaves the repository out, and says which other system checks its commits.
func (s *ciRepo) explainNoRuns(ctx context.Context, since time.Time) error {
	type commit struct {
		CheckSuites struct {
			Nodes []struct {
				App       *struct{ Name string }
				CheckRuns struct{ TotalCount int }
			}
		}
		Status *struct{ Contexts []struct{ Context string } }
	}
	var data struct {
		Repo *struct {
			DefaultBranchRef *struct{ Target *commit }
			PullRequests     struct {
				Nodes []struct {
					Commits struct{ Nodes []struct{ Commit commit } }
				}
			}
		}
	}
	err := s.query(ctx, "query ScanOtherCI {\nrepo: "+repositoryField(s.name)+` { defaultBranchRef { target { ...checks } }
pullRequests(last: 10, states: [OPEN, MERGED]) { nodes { commits(last: 1) { nodes { commit { ...checks } } } } } }
}
fragment checks on Commit { checkSuites(first: 20) { nodes { app { name } checkRuns(first: 1) { totalCount } } } status { contexts { context } } }`, &data)
	var partial *PartialError
	if err != nil && !errors.As(err, &partial) {
		return err
	}
	var commits []commit
	if repo := data.Repo; repo != nil {
		if repo.DefaultBranchRef != nil && repo.DefaultBranchRef.Target != nil {
			commits = append(commits, *repo.DefaultBranchRef.Target)
		}
		for _, pr := range repo.PullRequests.Nodes {
			for _, node := range pr.Commits.Nodes {
				commits = append(commits, node.Commit)
			}
		}
	}
	var others []string
	for _, c := range commits {
		for _, suite := range c.CheckSuites.Nodes {
			if suite.App != nil && suite.App.Name != "GitHub Actions" && suite.CheckRuns.TotalCount > 0 {
				others = append(others, CleanText(suite.App.Name, 60))
			}
		}
		if c.Status != nil {
			for _, status := range c.Status.Contexts {
				others = append(others, CleanText(status.Context, 60))
			}
		}
	}
	why := "no finished GitHub Actions runs since " + day(since)
	slices.Sort(others)
	if len(others) > 0 {
		why += ", checked by " + listed(slices.Compact(others), 3)
	}
	s.result.Skipped = append(s.result.Skipped, s.name+" ("+why+")")
	return nil
}

func (s *ciRepo) query(ctx context.Context, query string, out any) error {
	owner, _, _ := strings.Cut(s.name, "/")
	return s.GitHub.Query(ctx, owner, query, nil, out)
}

type ciCheckRun struct {
	DatabaseID             int64
	Name, Conclusion       string
	StartedAt, CompletedAt time.Time
	DetailsURL             string
}

type ciCheckRuns struct {
	Nodes    []ciCheckRun
	PageInfo struct {
		HasNextPage bool
		EndCursor   string
	}
}

type ciPage struct {
	run *ciRun
	// after is the cursor of the page before, as GraphQL text.
	after string
}

// readJobs reads the jobs of all attempts of the listed runs, the newest run first, as far as the requests last.
func (s *ciRepo) readJobs(ctx context.Context) error {
	var pages []ciPage
	for _, run := range s.listed {
		if run.ran() {
			pages = append(pages, ciPage{run, "null"})
		}
	}
	unread := 0
	for len(pages) > 0 {
		chunk := pages[:min(len(pages), ciBatch)]
		pages = pages[len(chunk):]
		var query strings.Builder
		query.WriteString("query ScanJobs {")
		for i, page := range chunk {
			fmt.Fprintf(&query, "\nr%d: node(id: %s) { ... on CheckSuite { checkRuns(first: 100, after: %s, filterBy: {checkType: ALL}) { ...jobs } } }", i, quoted(page.run.CheckSuite), page.after)
		}
		query.WriteString("\n}\nfragment jobs on CheckRunConnection { nodes { databaseId name conclusion startedAt completedAt detailsUrl } pageInfo { hasNextPage endCursor } }")
		data := map[string]*struct{ CheckRuns *ciCheckRuns }{}
		err := s.query(ctx, query.String(), &data)
		var partial *PartialError
		var missing missingParts
		switch {
		case errors.Is(err, ErrRequestLimit):
			s.keepRead()
			return err
		case errors.As(err, &partial):
			missing = partial.Missing
		case err != nil:
			return err
		}
		var next []ciPage
		for i, page := range chunk {
			alias := "r" + strconv.Itoa(i)
			if len(missing.of(alias)) > 0 || data[alias] == nil || data[alias].CheckRuns == nil {
				unread++
				continue
			}
			checks := data[alias].CheckRuns
			page.run.addJobs(checks)
			if checks.PageInfo.HasNextPage {
				next = append(next, ciPage{page.run, quoted(checks.PageInfo.EndCursor)})
			} else {
				page.run.read = true
			}
		}
		pages = append(next, pages...)
	}
	s.keepRead()
	if unread > 0 {
		s.gap("#", "The jobs of "+count(unread, "run")+" of "+s.name+" could not be read.")
	}
	return nil
}

func (s *ciRepo) keepRead() {
	for _, run := range s.listed {
		if run.read {
			s.runs = append(s.runs, run)
		}
	}
}

func (r *ciRun) addJobs(checks *ciCheckRuns) {
	for _, c := range checks.Nodes {
		// An action can add checks of its own to the run. They are not jobs.
		if !strings.HasPrefix(c.DetailsURL, r.URL+"/job/") {
			continue
		}
		if r.listings == nil {
			r.listings = map[string]int{}
		}
		r.listings[c.Name]++
		if !slices.Contains([]string{"SUCCESS", "FAILURE", "TIMED_OUT", "CANCELLED"}, c.Conclusion) {
			continue
		}
		job := &ciJob{name: c.Name, result: c.Conclusion, url: c.DetailsURL, id: c.DatabaseID, start: c.StartedAt, end: c.CompletedAt}
		// An attempt lists the jobs it did not run again as copies with a new id.
		i := slices.IndexFunc(r.jobs, func(j *ciJob) bool {
			return j.name == job.name && j.start.Equal(job.start) && j.end.Equal(job.end)
		})
		switch {
		case i < 0:
			r.jobs = append(r.jobs, job)
		case job.id < r.jobs[i].id:
			r.jobs[i] = job
		}
	}
}

// describeRead says how much of the repository's history the findings are about.
func (s *ciRepo) describeRead() {
	var parts []string
	for _, list := range ciEvents {
		all, read, since := 0, 0, time.Time{}
		for _, run := range s.listed {
			if run.Event != list.event || !run.ran() {
				continue
			}
			all++
			if run.read {
				read++
				since = run.CreatedAt
			}
		}
		if all == 0 {
			continue
		}
		part := count(read, list.name+" run")
		if read < all {
			part = fmt.Sprintf("%d of %s", read, count(all, list.name+" run"))
		}
		if read > 0 {
			part += " since " + day(since)
		}
		parts = append(parts, part)
	}
	s.result.Notes = append(s.result.Notes, "Read "+s.name+": "+strings.Join(parts, ", ")+".")
}

func day(t time.Time) string {
	return t.UTC().Format(time.DateOnly)
}
