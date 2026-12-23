package orchestratorfindings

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
	"time"
	"unicode/utf8"
)

var prsScan = Scan{
	Name:  "prs",
	Short: "The user's open pull requests that wait for something, and merged branches left on GitHub",
	Long: "Looks at the user's own open pull requests in the project's GitHub repositories for: a merge conflict, failing checks,\n" +
		"review comments without an answer, approved and green but not merged, and no activity for 14 days.\n" +
		"Also lists branches still on GitHub whose pull request was merged, among the user's 300 most recently updated merged ones.\n" +
		"Each pull request is one finding with all its reasons.",
	MaxRequests: 100,
	Run:         scanPRs,
}

const (
	prInactiveAfter = 14 * 24 * time.Hour
	// maxOpenPRPages and maxMergedPRPages bound the lists, at 100 pull requests a page.
	maxOpenPRPages   = 5
	maxMergedPRPages = 3
	prBatch          = 20
	repoBatch        = 50
	// maxMergeabilityRereads is how often a pull request whose mergeability GitHub is still working out is read again.
	maxMergeabilityRereads = 2
	mergeabilityWait       = 3 * time.Second
)

// prScan reads the pull requests of one person in the repositories of one owner.
type prScan struct {
	Env
	result        *Result
	owner, person string
	// repos are the owner's readable repositories by RepoKey.
	repos map[string]prRepo
	// unchecked are the pull requests that were read without their checks.
	unchecked []openPR
}

type prRepo struct {
	NameWithOwner    string
	URL              string
	IsArchived       bool
	DefaultBranchRef *struct{ Name string }
}

func scanPRs(ctx context.Context, env Env) (Result, error) {
	var out Result
	var owners []string
	repos := map[string][]string{}
	for _, repo := range env.Repos {
		if repo.GitHub == "" {
			out.Skipped = append(out.Skipped, repo.Name+" (not on GitHub)")
			continue
		}
		owner, _, _ := strings.Cut(repo.GitHub, "/")
		if repos[RepoKey(owner)] == nil {
			owners = append(owners, owner)
		}
		repos[RepoKey(owner)] = append(repos[RepoKey(owner)], repo.GitHub)
	}
	if len(owners) == 0 {
		return Result{}, &Error{Status: http.StatusBadRequest, Code: "SCAN_NO_REPOSITORIES", Message: "No repository of this project is on GitHub, so there are no pull requests to look at"}
	}
	person, err := env.Person(ctx)
	if err != nil {
		return Result{}, err
	}
	for _, owner := range owners {
		s := &prScan{Env: env, result: &out, owner: owner, person: person, repos: map[string]prRepo{}}
		names := repos[RepoKey(owner)]
		err := s.scan(ctx, names)
		switch {
		case errors.Is(err, ErrRequestLimit):
			s.gap("", "The scan reached its limit of requests to GitHub, so some pull requests or branches were not read.")
			return out, nil
		case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound):
			for _, name := range names {
				s.unreadable(name)
			}
		case err != nil:
			return Result{}, err
		}
	}
	return out, nil
}

func (s *prScan) scan(ctx context.Context, names []string) error {
	if err := s.readRepos(ctx, names); err != nil || len(s.repos) == 0 {
		return err
	}
	if err := s.scanOpen(ctx); err != nil {
		return err
	}
	return s.scanMergedBranches(ctx)
}

func (s *prScan) gap(keyPrefix, why string) {
	s.result.Gaps = append(s.result.Gaps, Gap{KeyPrefix: keyPrefix, Why: why})
}

func (s *prScan) unreadable(repo string) {
	s.gap(RepoKey(repo)+"#", "The GitHub account cannot read "+repo+".")
}

func (s *prScan) readRepos(ctx context.Context, names []string) error {
	for chunk := range slices.Chunk(names, repoBatch) {
		var query strings.Builder
		query.WriteString("query ScanRepos {")
		for i, name := range chunk {
			fmt.Fprintf(&query, "\nr%d: %s { nameWithOwner url isArchived defaultBranchRef { name } }", i, repositoryField(name))
		}
		data := map[string]*prRepo{}
		missing, err := s.query(ctx, query.String()+"\n}", nil, &data)
		if err != nil {
			return err
		}
		for i, name := range chunk {
			repo, parts := data["r"+strconv.Itoa(i)], missing.of("r"+strconv.Itoa(i))
			switch {
			case len(parts) > 0 && parts[0].Denied:
				s.unreadable(name)
			case len(parts) > 0 || repo == nil:
				s.gap("", "GitHub did not answer for "+name+".")
			case repo.IsArchived:
				s.result.Skipped = append(s.result.Skipped, repo.NameWithOwner+" (archived)")
			default:
				s.repos[RepoKey(repo.NameWithOwner)] = *repo
			}
		}
	}
	return nil
}

type missingParts []MissingPart

// of returns the missing parts of the answer called alias.
func (m missingParts) of(alias string) missingParts {
	return slices.DeleteFunc(slices.Clone(m), func(part MissingPart) bool { return !strings.HasPrefix(part.Path+".", alias+".") })
}

// only reports whether something is missing, and nothing outside the field.
func (m missingParts) only(field string) bool {
	return len(m) > 0 && !slices.ContainsFunc(m, func(part MissingPart) bool { return !strings.Contains(part.Path+".", "."+field+".") })
}

func (s *prScan) query(ctx context.Context, query string, variables map[string]any, out any) (missingParts, error) {
	err := s.GitHub.Query(ctx, s.owner, query, variables, out)
	var partial *PartialError
	if !errors.As(err, &partial) {
		return nil, err
	}
	// An account without access to Actions gets an error for every workflow run, and one for every fork it cannot read.
	// The scan does without both.
	return slices.DeleteFunc(slices.Clone(partial.Missing), func(part MissingPart) bool {
		return part.Denied && (strings.Contains(part.Path, ".workflowRun") || strings.HasSuffix(part.Path, ".headRepository"))
	}), nil
}

func repositoryField(fullName string) string {
	owner, name, _ := strings.Cut(fullName, "/")
	return fmt.Sprintf("repository(owner: %s, name: %s)", quoted(owner), quoted(name))
}

// quoted is s as a GraphQL string.
func quoted(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

type repoName struct{ NameWithOwner string }

type prPage[Node any] struct {
	Person *struct {
		PullRequests *struct {
			Nodes    []*Node
			PageInfo struct {
				HasNextPage bool
				EndCursor   string
			}
		}
	}
}

// listPRs reads the person's pull requests in a state, wherever they are, the latest updated first, and reports whether
// there are more.
func listPRs[Node any](ctx context.Context, s *prScan, name, state, fields string, maxPages int, each func(Node)) (more bool, err error) {
	query := fmt.Sprintf(`query %s($after: String) {
person: user(login: %s) { pullRequests(states: %s, first: 100, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
nodes { %s } pageInfo { hasNextPage endCursor } } }
}`, name, quoted(s.person), state, fields)
	variables := map[string]any{}
	for range maxPages {
		var page prPage[Node]
		missing, err := s.query(ctx, query, variables, &page)
		if err != nil {
			return false, err
		}
		if page.Person == nil || page.Person.PullRequests == nil {
			return false, errors.New("GitHub did not list the user's pull requests")
		}
		// Pull requests in organizations the account cannot read are never the project's: its repositories were read.
		if slices.ContainsFunc(missing, func(part MissingPart) bool { return !part.Denied }) {
			s.gap("", "GitHub did not answer for some of the user's pull requests.")
		}
		for _, node := range page.Person.PullRequests.Nodes {
			if node != nil {
				each(*node)
			}
		}
		if info := page.Person.PullRequests.PageInfo; info.HasNextPage {
			variables["after"] = info.EndCursor
			continue
		}
		return false, nil
	}
	return true, nil
}

type openPR struct {
	Number         int
	Repository     repoName
	HeadRepository *repoName
}

func (pr openPR) key() string {
	return RepoKey(pr.Repository.NameWithOwner) + "#" + strconv.Itoa(pr.Number)
}

func (pr openPR) name() string {
	return pr.Repository.NameWithOwner + "#" + strconv.Itoa(pr.Number)
}

func (s *prScan) scanOpen(ctx context.Context) error {
	var open []openPR
	more, err := listPRs(ctx, s, "ScanOpenPRs", "OPEN", "number repository { nameWithOwner } headRepository { nameWithOwner }", maxOpenPRPages, func(pr openPR) {
		_, ours := s.repos[RepoKey(pr.Repository.NameWithOwner)]
		if !ours && pr.HeadRepository != nil {
			// A pull request from the project's fork to the original repository.
			_, ours = s.repos[RepoKey(pr.HeadRepository.NameWithOwner)]
		}
		if ours {
			open = append(open, pr)
		}
	})
	if err != nil {
		return err
	}
	if more {
		s.gap("", fmt.Sprintf("Only the %d most recently updated open pull requests of the user were read.", 100*maxOpenPRPages))
	}
	for reads := 0; len(open) > 0; reads++ {
		if reads > 0 {
			if err := s.Wait(ctx, mergeabilityWait); err != nil {
				return err
			}
		}
		var undecided []openPR
		for chunk := range slices.Chunk(open, prBatch) {
			again, err := s.readPRs(ctx, chunk, reads == maxMergeabilityRereads)
			if err != nil {
				return err
			}
			undecided = append(undecided, again...)
		}
		open = undecided
	}
	s.reportUnchecked()
	return nil
}

// reportUnchecked adds a gap for each pull request without its checks, with one sentence for a whole repository.
func (s *prScan) reportUnchecked() {
	in := map[string]int{}
	for _, pr := range s.unchecked {
		in[RepoKey(pr.Repository.NameWithOwner)]++
	}
	for _, pr := range s.unchecked {
		which := pr.name()
		if n := in[RepoKey(pr.Repository.NameWithOwner)]; n > 1 {
			which = count(n, "pull request") + " in " + pr.Repository.NameWithOwner
		}
		s.gap(pr.key(), "The checks of "+which+" could not be read.")
	}
}

const prCheckFields = `contexts(first: 100, after: %s) { nodes { __typename
... on CheckRun { name status conclusion checkSuite { workflowRun { event runNumber runAttempt workflow { databaseId } } } }
... on StatusContext { context state } } pageInfo { hasNextPage endCursor } }`

var prFields = `state title url isDraft updatedAt mergeable mergeStateStatus isInMergeQueue reviewDecision
latestOpinionatedReviews(first: 20) { nodes { state } }
reviewThreads(last: 100) { totalCount nodes { isResolved isOutdated comments(last: 1) { nodes { author { __typename login } } } } }
commits(last: 1) { nodes { commit { statusCheckRollup { state ` + fmt.Sprintf(prCheckFields, "null") + ` } } } }`

type prDetails struct {
	State, Title, URL string
	IsDraft           bool
	UpdatedAt         time.Time
	Mergeable         string
	MergeStateStatus  string
	IsInMergeQueue    bool
	ReviewDecision    string

	LatestOpinionatedReviews struct{ Nodes []struct{ State string } }
	ReviewThreads            struct {
		TotalCount int
		Nodes      []prThread
	}
	Commits prCommits
}

type prThread struct {
	IsResolved, IsOutdated bool
	Comments               struct {
		Nodes []struct {
			Author *struct {
				Typename string `json:"__typename"`
				Login    string
			}
		}
	}
}

type prCommits struct {
	Nodes []struct {
		Commit struct{ StatusCheckRollup *prRollup }
	}
}

type prRollup struct {
	State    string
	Contexts struct {
		Nodes    []prCheck
		PageInfo struct {
			HasNextPage bool
			EndCursor   string
		}
	}
}

func (c prCommits) rollup() *prRollup {
	if len(c.Nodes) == 0 {
		return nil
	}
	return c.Nodes[0].Commit.StatusCheckRollup
}

type prCheck struct {
	Typename           string `json:"__typename"`
	Name, Context      string
	Status, Conclusion string
	State              string
	CheckSuite         struct {
		WorkflowRun *struct {
			Event                 string
			RunNumber, RunAttempt int
			Workflow              struct{ DatabaseID int64 }
		}
	}
}

// readPRs reports the pull requests that wait for something. It returns those to read again because GitHub is still
// working out whether they can be merged, unless last is set.
func (s *prScan) readPRs(ctx context.Context, prs []openPR, last bool) ([]openPR, error) {
	var query strings.Builder
	query.WriteString("query ScanPRs {")
	for i, pr := range prs {
		fmt.Fprintf(&query, "\np%d: %s { pullRequest(number: %d) { ...pr } }", i, repositoryField(pr.Repository.NameWithOwner), pr.Number)
	}
	query.WriteString("\n}\nfragment pr on PullRequest { " + prFields + " }")
	data := map[string]*struct{ PullRequest *prDetails }{}
	missing, err := s.query(ctx, query.String(), nil, &data)
	if err != nil {
		return nil, err
	}
	var again []openPR
	for i, pr := range prs {
		alias := "p" + strconv.Itoa(i)
		// Some GitHub App installations may read a pull request but not its checks.
		parts := missing.of(alias)
		unchecked := parts.only("statusCheckRollup")
		if (len(parts) > 0 && !unchecked) || data[alias] == nil || data[alias].PullRequest == nil {
			s.gap(pr.key(), pr.name()+" could not be read.")
			continue
		}
		details := *data[alias].PullRequest
		if details.State != "OPEN" || details.IsInMergeQueue {
			continue
		}
		if details.Mergeable == "UNKNOWN" {
			if !last {
				again = append(again, pr)
				continue
			}
			s.gap(pr.key(), "GitHub has not worked out yet whether "+pr.name()+" can be merged.")
		}
		var checks prChecks
		if unchecked {
			s.unchecked = append(s.unchecked, pr)
		} else if checks, err = s.checks(ctx, pr, details.Commits.rollup()); err != nil {
			return nil, err
		}
		if n := details.ReviewThreads.TotalCount; n > len(details.ReviewThreads.Nodes) {
			s.gap(pr.key(), fmt.Sprintf("Only the newest %d of %d review threads of %s were read.", len(details.ReviewThreads.Nodes), n, pr.name()))
		}
		if report, ok := s.report(pr, details, checks); ok {
			s.result.Reports = append(s.result.Reports, report)
		}
	}
	return again, nil
}

// prChecks is what the checks say. The zero value is for checks that were not read.
type prChecks struct {
	failing []string
	// green is false while a check runs, failed or never finished.
	green bool
	// none is set when the commit has no checks at all, which counts as green.
	none bool
}

// checks sorts out the checks of a pull request's latest commit.
func (s *prScan) checks(ctx context.Context, pr openPR, rollup *prRollup) (prChecks, error) {
	if rollup == nil || rollup.State == "SUCCESS" {
		return prChecks{green: true, none: rollup == nil}, nil
	}
	nodes := rollup.Contexts.Nodes
	for info := rollup.Contexts.PageInfo; info.HasNextPage; {
		query := fmt.Sprintf("query ScanChecks {\nc: %s { pullRequest(number: %d) { commits(last: 1) { nodes { commit { statusCheckRollup { %s } } } } } }\n}",
			repositoryField(pr.Repository.NameWithOwner), pr.Number, fmt.Sprintf(prCheckFields, quoted(info.EndCursor)))
		var data struct {
			C *struct{ PullRequest *struct{ Commits prCommits } }
		}
		missing, err := s.query(ctx, query, nil, &data)
		if err != nil {
			return prChecks{}, err
		}
		if len(missing) > 0 || data.C == nil || data.C.PullRequest == nil || data.C.PullRequest.Commits.rollup() == nil {
			s.gap(pr.key(), "The checks of "+pr.name()+" were not all read.")
			return prChecks{}, nil
		}
		page := data.C.PullRequest.Commits.rollup().Contexts
		nodes, info = append(nodes, page.Nodes...), page.PageInfo
	}
	out := prChecks{green: true}
	for _, check := range latestRuns(nodes) {
		result, name := check.State, check.Context
		if check.Typename == "CheckRun" {
			result, name = check.Conclusion, check.Name
		}
		switch result {
		case "SUCCESS", "NEUTRAL", "SKIPPED":
		case "FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED":
			out.green = false
			if name = CleanText(name, 60); !slices.Contains(out.failing, name) {
				out.failing = append(out.failing, name)
			}
		default:
			out.green = false
		}
	}
	slices.Sort(out.failing)
	return out, nil
}

// latestRuns drops the check runs that a later run or attempt of the same workflow replaced. GitHub's own summary of
// the checks still counts them.
func latestRuns(checks []prCheck) []prCheck {
	key := func(c prCheck) (string, [2]int) {
		run := c.CheckSuite.WorkflowRun
		if run == nil || run.Workflow.DatabaseID == 0 {
			return "", [2]int{}
		}
		return fmt.Sprint(run.Workflow.DatabaseID, " ", run.Event, " ", c.Name), [2]int{run.RunNumber, run.RunAttempt}
	}
	newest := map[string][2]int{}
	for _, c := range checks {
		if k, version := key(c); k != "" && slices.Compare(version[:], newestOf(newest, k)) > 0 {
			newest[k] = version
		}
	}
	return slices.DeleteFunc(slices.Clone(checks), func(c prCheck) bool {
		k, version := key(c)
		return k != "" && version != newest[k]
	})
}

func newestOf(newest map[string][2]int, key string) []int {
	version := newest[key]
	return version[:]
}

// report turns the state of a pull request into a finding, if it waits for something.
func (s *prScan) report(pr openPR, d prDetails, checks prChecks) (Report, bool) {
	out := Report{Key: pr.key(), Severity: Low, URL: d.URL}
	var reasons, details []string
	because := func(kind string, severity Severity, reason, action string) {
		out.Kinds = append(out.Kinds, kind)
		reasons = append(reasons, reason)
		if out.Action == "" {
			out.Action = action
		}
		// A draft waits for its author, whatever its state.
		if !d.IsDraft && severity.Rank() < out.Severity.Rank() {
			out.Severity = severity
		}
	}
	conflict := d.Mergeable == "CONFLICTING" || d.MergeStateStatus == "DIRTY"
	mergeable := slices.Contains([]string{"CLEAN", "HAS_HOOKS", "BEHIND"}, d.MergeStateStatus)
	if d.approved() && checks.green && mergeable && !conflict && !d.IsDraft {
		reason := "approved and green, not merged"
		if checks.none {
			reason = "approved, has no checks, not merged"
		}
		because("pr.ready_to_merge", High, reason, "Ask the user whether to merge it.")
	}
	if waiting, from, people := d.unanswered(s.person); waiting > 0 {
		severity := Medium
		if people {
			severity = High
		}
		because("pr.comments_unanswered", severity, count(waiting, "review comment")+" unanswered", "Have the worker on this pull request answer the comments, or start one on it.")
		details = append(details, "Comments from "+listed(from, 5)+".")
	}
	if n := len(checks.failing); n > 0 {
		because("pr.checks_failing", Medium, count(n, "failing check"), "Have the worker on this pull request fix the checks, or start one on it.")
		details = append(details, "Failing: "+listed(checks.failing, 5)+".")
	}
	if conflict {
		because("pr.conflict", Medium, "merge conflict", "Have the worker on this pull request resolve the conflict, or start one on it.")
	}
	if idle := s.Now.Sub(d.UpdatedAt); idle >= prInactiveAfter {
		because("pr.inactive", Low, fmt.Sprintf("no activity for %d days", int(idle.Hours()/24)), "Ask the user whether to finish or close it.")
	}
	draft := ""
	if d.IsDraft {
		draft = "draft, "
	}
	why := draft + strings.Join(reasons, ", ")
	// The reasons matter more than the end of a long title.
	room := min(60, max(10, MaxTitle-utf8.RuneCountInString(pr.name()+` "": `+why)))
	out.Title = pr.name() + ` "` + CleanText(strings.ReplaceAll(d.Title, `"`, "'"), room) + `": ` + why
	out.Detail = strings.Join(details, " ")
	return out, len(reasons) > 0
}

// approved also holds in a repository that does not require reviews, where GitHub gives no decision.
func (d prDetails) approved() bool {
	if d.ReviewDecision != "" {
		return d.ReviewDecision == "APPROVED"
	}
	approved := false
	for _, review := range d.LatestOpinionatedReviews.Nodes {
		if review.State == "CHANGES_REQUESTED" {
			return false
		}
		approved = approved || review.State == "APPROVED"
	}
	return approved
}

// unanswered counts the open review threads on current code whose last word is not the person's, names who has it, and
// says whether one of them is not a bot.
func (d prDetails) unanswered(person string) (n int, from []string, people bool) {
	authors := map[string]bool{}
	for _, thread := range d.ReviewThreads.Nodes {
		if thread.IsResolved || thread.IsOutdated || len(thread.Comments.Nodes) == 0 {
			continue
		}
		name, bot := "a deleted account", false
		if author := thread.Comments.Nodes[0].Author; author != nil {
			name, bot = CleanText(author.Login, 60), author.Typename == "Bot"
		}
		if !strings.EqualFold(name, person) {
			n++
			authors[name] = true
			people = people || !bot
		}
	}
	return n, slices.Sorted(maps.Keys(authors)), people
}

type mergedPR struct {
	HeadRefName, HeadRefOid string
	HeadRepository          *repoName
	HeadRef                 *struct {
		Target                 *struct{ Oid string }
		RefUpdateRule          *struct{ AllowsDeletions bool }
		AssociatedPullRequests struct{ TotalCount int }
	}
}

const mergedPRFields = `headRefName headRefOid headRepository { nameWithOwner }
headRef { target { oid } refUpdateRule { allowsDeletions } associatedPullRequests(states: OPEN, first: 1) { totalCount } }`

type repoBranch struct{ repo, branch string }

// scanMergedBranches reports, per repository, branches with nothing on them that was not merged.
func (s *prScan) scanMergedBranches(ctx context.Context) error {
	var left []repoBranch
	if _, err := listPRs(ctx, s, "ScanMergedPRs", "MERGED", mergedPRFields, maxMergedPRPages, func(pr mergedPR) {
		if pr.HeadRef == nil || pr.HeadRef.Target == nil || pr.HeadRepository == nil {
			return
		}
		repo, ours := s.repos[RepoKey(pr.HeadRepository.NameWithOwner)]
		protected := pr.HeadRef.RefUpdateRule != nil && !pr.HeadRef.RefUpdateRule.AllowsDeletions
		isDefault := repo.DefaultBranchRef != nil && repo.DefaultBranchRef.Name == pr.HeadRefName
		found := repoBranch{RepoKey(repo.NameWithOwner), pr.HeadRefName}
		if ours && !protected && !isDefault && pr.HeadRef.Target.Oid == pr.HeadRefOid && pr.HeadRef.AssociatedPullRequests.TotalCount == 0 && !slices.Contains(left, found) {
			left = append(left, found)
		}
	}); err != nil {
		return err
	}
	branches := map[string][]string{}
	for chunk := range slices.Chunk(left, repoBatch) {
		var query strings.Builder
		query.WriteString("query ScanBases {")
		for i, b := range chunk {
			fmt.Fprintf(&query, "\nb%d: %s { pullRequests(states: OPEN, baseRefName: %s, first: 1) { totalCount } }", i, repositoryField(s.repos[b.repo].NameWithOwner), quoted(b.branch))
		}
		data := map[string]*struct{ PullRequests struct{ TotalCount int } }{}
		missing, err := s.query(ctx, query.String()+"\n}", nil, &data)
		if err != nil {
			return err
		}
		for i, b := range chunk {
			// A branch that other pull requests go into is still needed, and one not known to be free may be.
			alias := "b" + strconv.Itoa(i)
			if base := data[alias]; base != nil && len(missing.of(alias)) == 0 && base.PullRequests.TotalCount == 0 {
				branches[b.repo] = append(branches[b.repo], b.branch)
			}
		}
	}
	for _, key := range slices.Sorted(maps.Keys(branches)) {
		repo, names := s.repos[key], branches[key]
		slices.Sort(names)
		s.result.Reports = append(s.result.Reports, Report{
			Key: key + "#merged-branches", Kinds: []string{"branch.merged"}, Severity: Low, URL: repo.URL + "/branches/yours",
			Title: fmt.Sprintf("%s: %s still on GitHub", repo.NameWithOwner, count(len(names), "merged branch")), Detail: listed(names, 10) + ".",
			Action: "Ask the user whether to delete them.",
		})
	}
	return nil
}

func listed(names []string, limit int) string {
	if rest := len(names) - limit; rest > 0 {
		return fmt.Sprintf("%s and %d more", strings.Join(names[:limit], ", "), rest)
	}
	return strings.Join(names, ", ")
}
