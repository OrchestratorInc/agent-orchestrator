package github

// This file contains the GitHub implementation of the provider-neutral SCM observer contract.
// It handles repository parsing, REST ETag guards, branch PR discovery, GraphQL
// batch PR reads, failed-check log tails, and review-thread pagination.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const scmBatchCheckContextLimit = 100

const (
	// githubReviewThreadPageSize fetches the latest review window cheaply for
	// the common case while still covering active review feedback.
	githubReviewThreadPageSize = 50
	// githubReviewCommentLimitPerThread stores only the leading comments needed
	// to understand a thread without making one pathological thread dominate
	// GraphQL cost.
	githubReviewCommentLimitPerThread = 5
	// githubReviewThreadMaxPages bounds the explicit older-thread fallback.
	githubReviewThreadMaxPages = 2
	// githubReviewSummaryLimit bounds submitted decisive reviews used for summary links.
	githubReviewSummaryLimit = 20
	// githubCheckRunsMaxPages bounds the pagination when fetching all check runs
	// for a commit. This prevents unbounded pagination on malformed responses.
	githubCheckRunsMaxPages = 10
)

// ParseRepository normalizes a GitHub remote/origin URL into a provider-neutral
// repository key. It accepts https://github.com/owner/repo(.git),
// git@github.com:owner/repo(.git), and path-only owner/repo inputs used by tests.
func (p *Provider) ParseRepository(remote string) (ports.SCMRepo, bool) {
	repo, ok := parseGitHubRepo(remote)
	return repo, ok
}

// RepoPRListGuard is an ETag guard over the last updated PR of any state, so a merge or close moves it.
func (p *Provider) RepoPRListGuard(ctx context.Context, repo ports.SCMRepo, etag string) (ports.SCMGuardResult, error) {
	q := url.Values{}
	q.Set("state", "all")
	q.Set("sort", "updated")
	q.Set("direction", "desc")
	q.Set("per_page", "1")
	resp, err := p.client.doRESTWithETag(ctx, http.MethodHead, repoPath(repo.Owner, repo.Name, "pulls"), q, etag)
	if err != nil {
		return ports.SCMGuardResult{}, err
	}
	return ports.SCMGuardResult{ETag: firstNonEmptyHeader(resp.ETag, etag), NotModified: resp.NotModified}, nil
}

const (
	prListPageSize = 100
	// prListIncrementalPageSize is an incremental listing's first page; few PRs are past the cursor.
	prListIncrementalPageSize = 20
)

const prListQuery = `query($owner:String!,$name:String!,$states:[PullRequestState!],$first:Int!,$after:String){
repository(owner:$owner,name:$name){ nameWithOwner
  pullRequests(states:$states,first:$first,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
    nodes{
      id number url state isDraft title headRefName headRefOid baseRefName baseRefOid createdAt updatedAt
      author{ login avatarUrl }
      headRepository{ nameWithOwner }
    }
    pageInfo{ hasNextPage endCursor }
  }
} }`

// ListPRsByRepo lists every open PR, or with updatedAfter set, PRs of any state updated since.
// It uses GraphQL because each PR in the REST listing is about 25 KB.
func (p *Provider) ListPRsByRepo(ctx context.Context, repo ports.SCMRepo, updatedAfter time.Time) ([]ports.SCMPRObservation, error) {
	vars := map[string]any{"owner": repo.Owner, "name": repo.Name}
	if updatedAfter.IsZero() {
		vars["states"], vars["first"] = []string{"OPEN"}, prListPageSize
	} else {
		vars["first"] = prListIncrementalPageSize
	}
	out := []ports.SCMPRObservation{}
	for {
		data, err := p.client.doGraphQL(ctx, prListQuery, vars)
		if err != nil {
			return nil, err
		}
		repository, _ := data["repository"].(map[string]any)
		pulls, _ := repository["pullRequests"].(map[string]any)
		if pulls == nil {
			return nil, errors.Errorf("%w: repository %s not in PR list response", ErrNotFound, repoFullName(repo))
		}
		for _, node := range nodes(pulls["nodes"]) {
			pr := listPullToSCM(node, str(repository["nameWithOwner"]))
			if !pr.UpdatedAtProvider.IsZero() && pr.UpdatedAtProvider.Before(updatedAfter) {
				return out, nil
			}
			out = append(out, pr)
		}
		if !pageInfoHasMore(pulls) {
			return out, nil
		}
		cursor := pageInfoEndCursor(pulls)
		if cursor == "" {
			return nil, errors.Errorf("github scm: PR list page for %s missing end cursor", repoFullName(repo))
		}
		vars["after"], vars["first"] = cursor, prListPageSize
	}
}

func listPullToSCM(pr map[string]any, baseRepo string) ports.SCMPRObservation {
	state := str(pr["state"])
	draft, merged, closed := boolv(pr["isDraft"]), state == "MERGED", state == "CLOSED"
	headRepo, _ := pr["headRepository"].(map[string]any)
	return ports.SCMPRObservation{
		ProviderID:        str(pr["id"]),
		URL:               str(pr["url"]),
		Number:            int(num(pr["number"])),
		State:             normalizePRState(draft, merged, closed),
		Draft:             draft,
		Merged:            merged,
		Closed:            closed,
		SourceBranch:      str(pr["headRefName"]),
		HeadRepo:          str(headRepo["nameWithOwner"]),
		BaseRepo:          baseRepo,
		TargetBranch:      str(pr["baseRefName"]),
		HeadSHA:           str(pr["headRefOid"]),
		Title:             str(pr["title"]),
		Author:            authorLogin(pr["author"]),
		AuthorAvatarURL:   authorAvatarURL(pr["author"]),
		BaseSHA:           str(pr["baseRefOid"]),
		ProviderState:     state,
		HTMLURL:           str(pr["url"]),
		CreatedAtProvider: parseGitHubTime(str(pr["createdAt"])),
		UpdatedAtProvider: parseGitHubTime(str(pr["updatedAt"])),
	}
}

// ListOpenPRsByBranch lists the open pull requests whose head is branch in
// repo itself (head=<owner>:<branch>), so PRs from forks are not returned. One
// request: GitHub filters on the server, so a repository's other open PRs
// are never paged through. Reading only the first page of 100 is deliberate:
// GitHub allows one open PR per head and base, so a branch with more than 100
// open PRs would need more than 100 base branches. The GitLab provider pages
// because its client already has a pagination helper; this one has none.
func (p *Provider) ListOpenPRsByBranch(ctx context.Context, repo ports.SCMRepo, branch string) ([]ports.SCMPRObservation, error) {
	pulls, err := p.openPullsByHead(ctx, repo, branch, 100)
	if err != nil {
		return nil, err
	}
	out := make([]ports.SCMPRObservation, 0, len(pulls))
	for _, pull := range pulls {
		out = append(out, restListPullToSCM(pull))
	}
	return out, nil
}

// openPullsByHead lists repo's open pull requests whose head is branch in repo
// itself. GitHub's head filter matches the head repository's current owner. A
// transferred repository still answers under its old name through a redirect,
// but a filter built from the old owner then matches nothing, so an empty
// answer is asked again once under the owner GitHub reports for repo now.
func (p *Provider) openPullsByHead(ctx context.Context, repo ports.SCMRepo, branch string, perPage int) ([]restListPull, error) {
	list := func(owner string) ([]restListPull, error) {
		q := url.Values{}
		q.Set("state", "open")
		q.Set("head", owner+":"+branch)
		q.Set("per_page", strconv.Itoa(perPage))
		resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, "pulls"), q, nil)
		if err != nil {
			return nil, err
		}
		var pulls []restListPull
		if err := json.Unmarshal(resp.Body, &pulls); err != nil {
			return nil, errors.Errorf("github scm: decode branch PR list: %w", err)
		}
		return pulls, nil
	}
	pulls, err := list(repo.Owner)
	if err != nil || len(pulls) > 0 {
		return pulls, err
	}
	owner, ok := p.currentOwner(ctx, repo)
	if !ok || strings.EqualFold(owner, repo.Owner) {
		return pulls, nil
	}
	return list(owner)
}

// currentOwnerTTL bounds how long a repository's owner is remembered. Branch
// lookups that find nothing, the common case for a stack parent lookup, would
// otherwise read the repository on every call.
const currentOwnerTTL = 10 * time.Minute

// currentOwner reads the login GitHub reports as repo's owner today, following
// the redirect a renamed or transferred repository answers with. A failed read
// leaves the caller's first answer standing and is not remembered.
func (p *Provider) currentOwner(ctx context.Context, repo ports.SCMRepo) (string, bool) {
	key := strings.ToLower(repo.Owner + "/" + repo.Name)
	now := time.Now()
	if p.now != nil {
		now = p.now()
	}
	p.ownersMu.Lock()
	cached, ok := p.owners[key]
	p.ownersMu.Unlock()
	if ok && now.Before(cached.expires) {
		return cached.login, true
	}
	resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name), nil, nil)
	if err != nil {
		return "", false
	}
	var meta struct {
		Owner struct {
			Login string `json:"login"`
		} `json:"owner"`
	}
	if json.Unmarshal(resp.Body, &meta) != nil {
		return "", false
	}
	login := strings.TrimSpace(meta.Owner.Login)
	if login == "" {
		return "", false
	}
	p.ownersMu.Lock()
	if p.owners == nil {
		p.owners = map[string]cachedOwner{}
	}
	p.owners[key] = cachedOwner{login: login, expires: now.Add(currentOwnerTTL)}
	p.ownersMu.Unlock()
	return login, true
}

// githubCheckRunsPageSize fetches the complete check-run set for a commit in a
// single REST page when the commit has no more than this many runs. A commit
// virtually never exceeds GitHub's 100-result cap, so one request carries the
// whole representation and GitHub's ETag reflects every contributing run.
const githubCheckRunsPageSize = 100

// restCheckRunsPage is the GitHub list-check-runs response envelope.
type restCheckRunsPage struct {
	TotalCount int                  `json:"total_count"`
	CheckRuns  []restCommitCheckRun `json:"check_runs"`
}

// restCommitCheckRun is the subset of a GitHub check-run we condition the
// aggregate CI-state guard on.
type restCommitCheckRun struct {
	ID         int64  `json:"id"`
	HeadSHA    string `json:"head_sha"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	HTMLURL    string `json:"html_url"`
}

// FetchBranchHistory lists branch's head and its first parents, newest first,
// at most depth commits. A merge's second parent (the merged branch's own
// commits) is left out: its checks ran on that branch, not on this one.
func (p *Provider) FetchBranchHistory(ctx context.Context, repo ports.SCMRepo, branch string, depth int) ([]string, error) {
	if strings.TrimSpace(branch) == "" || depth <= 0 {
		return nil, errors.Errorf("%w: empty branch", ErrNotFound)
	}
	q := url.Values{}
	q.Set("sha", branch)
	q.Set("per_page", strconv.Itoa(min(100, depth*5)))
	resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, "commits"), q, nil)
	if err != nil {
		return nil, err
	}
	var commits []restHistoryCommit
	if err := json.Unmarshal(resp.Body, &commits); err != nil {
		return nil, errors.Errorf("github scm: decode branch history: %w", err)
	}
	return firstParentChain(commits, depth), nil
}

// restHistoryCommit is a listed commit and its parents.
type restHistoryCommit struct {
	SHA     string `json:"sha"`
	Parents []struct {
		SHA string `json:"sha"`
	} `json:"parents"`
}

// firstParentChain follows first parents from the newest listed commit, as
// far as the listing reaches or depth allows.
func firstParentChain(commits []restHistoryCommit, depth int) []string {
	if len(commits) == 0 {
		return nil
	}
	byID := make(map[string]restHistoryCommit, len(commits))
	for _, c := range commits {
		byID[c.SHA] = c
	}
	chain := []string{commits[0].SHA}
	for cur := commits[0]; len(chain) < depth && len(cur.Parents) > 0; {
		next, ok := byID[cur.Parents[0].SHA]
		if !ok {
			break
		}
		chain = append(chain, next.SHA)
		cur = next
	}
	return chain
}

// FetchCommitChecks reads the latest run of each check on one commit.
func (p *Provider) FetchCommitChecks(ctx context.Context, repo ports.SCMRepo, head string) (ports.SCMBranchCheckSet, error) {
	if strings.TrimSpace(head) == "" {
		return ports.SCMBranchCheckSet{}, errors.Errorf("%w: empty commit", ErrNotFound)
	}
	runs, err := p.fetchCommitCheckRuns(ctx, repo, head)
	if err != nil {
		return ports.SCMBranchCheckSet{}, err
	}
	set := branchCheckSet(runs)
	set.HeadSHA = head
	return set, nil
}

// branchCheckSet keeps each check's latest run: a rerun replaces the run it
// repeats.
func branchCheckSet(runs []restCommitCheckRun) ports.SCMBranchCheckSet {
	latest := map[string]restCommitCheckRun{}
	var set ports.SCMBranchCheckSet
	for _, run := range runs {
		if set.HeadSHA == "" {
			set.HeadSHA = run.HeadSHA
		}
		if cur, ok := latest[run.Name]; !ok || run.ID > cur.ID {
			latest[run.Name] = run
		}
	}
	for _, run := range latest {
		completed := run.Status == "completed"
		set.Checks = append(set.Checks, ports.SCMBranchCheck{
			Name:   run.Name,
			RunID:  strconv.FormatInt(run.ID, 10),
			URL:    run.HTMLURL,
			Failed: completed && (run.Conclusion == "failure" || run.Conclusion == "timed_out"),
			Passed: completed && run.Conclusion == "success",
		})
	}
	sort.Slice(set.Checks, func(i, j int) bool { return set.Checks[i].Name < set.Checks[j].Name })
	return set
}

// githubAnnotationsPageSize is one page of a check run's annotations, and
// githubAnnotationsMaxPages how many pages are read: a test reporter names
// each failing test in one, and a failure on a later page must not be missed.
const (
	githubAnnotationsPageSize = 100
	githubAnnotationsMaxPages = 10
)

// FetchCheckRunFailures reads the failing tests a check run names in its
// failure annotations, every page of them; a test reporter titles each with
// the test's name. A run with more annotations than it reads is an error, not
// a partial list.
func (p *Provider) FetchCheckRunFailures(ctx context.Context, repo ports.SCMRepo, runID string) ([]string, error) {
	if strings.TrimSpace(runID) == "" {
		return nil, nil
	}
	var titles []string
	for page := 1; page <= githubAnnotationsMaxPages; page++ {
		q := url.Values{}
		q.Set("per_page", strconv.Itoa(githubAnnotationsPageSize))
		q.Set("page", strconv.Itoa(page))
		resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, "check-runs", runID, "annotations"), q, nil)
		if err != nil {
			return nil, err
		}
		pageTitles, annotations, err := failingTestTitles(resp.Body)
		if err != nil {
			return nil, err
		}
		titles = append(titles, pageTitles...)
		if annotations < githubAnnotationsPageSize {
			return titles, nil
		}
	}
	return nil, errors.Errorf("github scm: check run %s has more than %d annotations", runID, githubAnnotationsPageSize*githubAnnotationsMaxPages)
}

// failingTestTitles lists the titles of a page of check run annotations that
// are failures, and how many annotations the page held.
func failingTestTitles(body []byte) ([]string, int, error) {
	var annotations []struct {
		Level string `json:"annotation_level"`
		Title string `json:"title"`
	}
	if err := json.Unmarshal(body, &annotations); err != nil {
		return nil, 0, errors.Errorf("github scm: decode check run annotations: %w", err)
	}
	var titles []string
	for _, a := range annotations {
		if a.Level == "failure" && strings.TrimSpace(a.Title) != "" {
			titles = append(titles, strings.TrimSpace(a.Title))
		}
	}
	return titles, len(annotations), nil
}

// CommitChecksGuard checks GitHub's per-commit check-runs guard. It conditions
// the fast CI-state guard on the complete check-run set rather than a single
// item: GitHub's ETag for a per_page=1 response only reflects that one run, so
// a different workflow finishing (or failing, or going pending) can leave the
// returned item unchanged and GitHub answers 304 even though the aggregate CI
// state AO displays has changed. Requesting the full page makes the guard
// represent all runs that contribute to the state, and paginating plus
// fingerprinting stays correct when a commit carries more than one page of
// runs. DefaultPRMaxAge remains the safety backstop for PR metadata changes not
// represented by check-state guards. HEAD skips a body of about 80 KB.
func (p *Provider) CommitChecksGuard(ctx context.Context, repo ports.SCMRepo, headSHA, etag string) (ports.SCMGuardResult, error) {
	if strings.TrimSpace(headSHA) == "" {
		return ports.SCMGuardResult{}, errors.Errorf("%w: empty head sha", ErrNotFound)
	}
	q := url.Values{}
	q.Set("per_page", strconv.Itoa(githubCheckRunsPageSize))
	resp, err := p.client.doRESTWithETag(ctx, http.MethodHead, repoPath(repo.Owner, repo.Name, "commits", headSHA, "check-runs"), q, etag)
	if err != nil {
		return ports.SCMGuardResult{}, err
	}
	if resp.NotModified {
		// GitHub confirmed the whole first page is unchanged, which covers every
		// run for the overwhelmingly common single-page case.
		return ports.SCMGuardResult{ETag: firstNonEmptyHeader(resp.ETag, etag), NotModified: true}, nil
	}
	if resp.HasNextPage {
		// The commit has more runs than one page fits; rely on a stable
		// fingerprint over the complete set instead of a single page's ETag so a
		// transition on a later page still invalidates the guard.
		runs, err := p.fetchCommitCheckRuns(ctx, repo, headSHA)
		if err != nil {
			return ports.SCMGuardResult{}, err
		}
		fp := commitCheckRunsFingerprint(runs)
		if etag == fp {
			return ports.SCMGuardResult{ETag: fp, NotModified: true}, nil
		}
		return ports.SCMGuardResult{ETag: fp}, nil
	}
	// A single page carried the whole representation: GitHub's ETag is the
	// correct validator, so any run transition yields a fresh ETag.
	return ports.SCMGuardResult{ETag: firstNonEmptyHeader(resp.ETag, etag)}, nil
}

// decodeRestCheckRunsPage unmarshals a GitHub list-check-runs body.
func decodeRestCheckRunsPage(body []byte) (restCheckRunsPage, error) {
	var page restCheckRunsPage
	if err := json.Unmarshal(body, &page); err != nil {
		return restCheckRunsPage{}, errors.Errorf("github scm: decode check runs: %w", err)
	}
	return page, nil
}

// fetchCommitCheckRuns returns every check run of a commit across all pages.
func (p *Provider) fetchCommitCheckRuns(ctx context.Context, repo ports.SCMRepo, headSHA string) ([]restCommitCheckRun, error) {
	var runs []restCommitCheckRun
	for pageNum := 1; pageNum <= githubCheckRunsMaxPages; pageNum++ {
		q := url.Values{}
		q.Set("per_page", strconv.Itoa(githubCheckRunsPageSize))
		q.Set("page", strconv.Itoa(pageNum))
		resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, "commits", headSHA, "check-runs"), q, nil)
		if err != nil {
			return nil, err
		}
		page, err := decodeRestCheckRunsPage(resp.Body)
		if err != nil {
			return nil, err
		}
		runs = append(runs, page.CheckRuns...)
		if len(page.CheckRuns) == 0 || len(runs) >= page.TotalCount {
			break
		}
	}
	return runs, nil
}

// commitCheckRunsFingerprint is a stable hash of a commit's complete check-run
// set, sorted so the order GitHub returns runs in cannot matter. It only hashes
// the fields that determine the aggregate CI state (name, status, conclusion).
func commitCheckRunsFingerprint(runs []restCommitCheckRun) string {
	parts := make([]string, len(runs))
	for i, r := range runs {
		parts[i] = strings.Join([]string{r.Name, r.Status, r.Conclusion}, "\x00")
	}
	return stableCheckFingerprint(parts)
}

// stableCheckFingerprint computes a stable SHA256 hash of a sorted string slice.
// The slice is sorted, joined with "\x1e", then hashed. This shared logic is
// used by both commitCheckRunsFingerprint and githubFailedFingerprint.
func stableCheckFingerprint(parts []string) string {
	sort.Strings(parts)
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x1e")))
	return hex.EncodeToString(sum[:])
}

// FetchPullRequests fetches normalized PR/check metadata for up to 25 PR refs
// in one GraphQL request, positionally aligned with refs: out[i] answers
// refs[i]. A PR the batch query could not resolve (deleted repo, permissions,
// an old name recreated so the redirect no longer lands) leaves a
// Fetched=false placeholder carrying ErrNotFound at its index, so the
// observer marks that ref refresh-incomplete and can log the permanent miss
// distinctly from a transient provider failure. The observer owns chunking;
// this method rejects larger batches so tests catch accidental over-batching.
//
// PR details cost far more than the rest of the query, so they are read only
// when they can have changed. A ref with no DetailsUpdatedAt gets them in the
// batch query itself. A ref with one gets the light fields; if the PR's
// updatedAt has moved from it, one follow-up query reads the details of every
// such PR in the batch, and otherwise the observation's Details stay nil.
func (p *Provider) FetchPullRequests(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	if len(refs) > 25 {
		return nil, errors.Errorf("github scm: batch size %d exceeds 25", len(refs))
	}
	query, aliases := buildSCMBatchQuery(refs)
	data, err := p.client.doGraphQL(ctx, query, nil)
	if err != nil && !onlyPRsNotFound(err, data, aliases) {
		return nil, err
	}
	out := make([]ports.SCMObservation, len(refs))
	details := make([]*domain.PullRequestDetails, len(refs))
	var stale []int
	for i, ref := range refs {
		repoData, _ := data[aliases[i]].(map[string]any)
		pr, _ := repoData["pullRequest"].(map[string]any)
		if pr == nil {
			out[i] = ports.SCMObservation{
				Fetched:  false,
				Provider: ref.Repo.Provider,
				Host:     ref.Repo.Host,
				Repo:     repoFullName(ref.Repo),
				PR:       ports.SCMPRObservation{Number: ref.Number, URL: ref.URL},
				Error:    errors.Errorf("%w: pull request %s#%d not in batch response", ErrNotFound, repoFullName(ref.Repo), ref.Number),
			}
			continue
		}
		if scmContextsPaginated(pr) {
			if err := p.fetchRemainingCheckContexts(ctx, ref, pr); err != nil {
				return nil, err
			}
		}
		p.markCancelledGateFailures(ctx, ref.Repo.Owner, ref.Repo.Name, pr)
		out[i] = scmObservationFromGraphQL(ref, pr)
		switch {
		case ref.DetailsUpdatedAt.IsZero():
			details[i] = pullRequestDetailsFromGraphQL(pr)
		case !out[i].PR.UpdatedAtProvider.Equal(ref.DetailsUpdatedAt):
			stale = append(stale, i)
		}
	}
	p.fetchPullRequestDetails(ctx, refs, stale, details)
	for i := range out {
		out[i].PR.Details = details[i]
	}
	// Details that were needed but not read stay owed until a poll stores them.
	for _, i := range stale {
		out[i].PR.DetailsPending = details[i] == nil
	}
	return out, nil
}

// onlyPRsNotFound reports whether err only says that some of the batch's
// repositories or pull requests were not found, so data still holds the
// others. A NOT_FOUND on a field inside a PR still fails the batch, since
// that PR's data is incomplete.
func onlyPRsNotFound(err error, data map[string]any, aliases []string) bool {
	var miss *notFoundError
	if data == nil || !errors.As(err, &miss) {
		return false
	}
	for _, path := range miss.paths {
		alias, _ := path[0].(string)
		if !slices.Contains(aliases, alias) || len(path) > 2 || (len(path) == 2 && path[1] != "pullRequest") {
			return false
		}
	}
	return true
}

// fetchPullRequestDetails reads, in one query, the details of the PRs at the
// stale indexes of refs into details. Details are view-only, so a failed read
// is logged and leaves them nil: the observation still carries the PR's state
// and CI, the stored details are kept, and the observation is marked
// DetailsPending so the next poll reads them again.
func (p *Provider) fetchPullRequestDetails(ctx context.Context, refs []ports.SCMPRRef, stale []int, details []*domain.PullRequestDetails) {
	if len(stale) == 0 {
		return
	}
	staleRefs := make([]ports.SCMPRRef, len(stale))
	for j, i := range stale {
		staleRefs[j] = refs[i]
	}
	query, aliases := buildSCMDetailsQuery(staleRefs)
	data, err := p.client.doGraphQL(ctx, query, nil)
	if err != nil {
		p.logger.Warn("github scm: PR details read failed; keeping the stored details", "prs", len(staleRefs), "err", err)
		return
	}
	for j, i := range stale {
		repoData, _ := data[aliases[j]].(map[string]any)
		if pr, _ := repoData["pullRequest"].(map[string]any); pr != nil {
			details[i] = pullRequestDetailsFromGraphQL(pr)
		}
	}
}

// FetchFailedCheckLogTail fetches and tails a failed GitHub Actions job log.
func (p *Provider) FetchFailedCheckLogTail(ctx context.Context, repo ports.SCMRepo, check ports.SCMCheckObservation) (string, error) {
	if check.ProviderID == "" {
		return "", nil
	}
	jobID, err := strconv.ParseInt(check.ProviderID, 10, 64)
	if err != nil {
		return "", errors.Errorf("github scm: parse check provider id %q: %w", check.ProviderID, err)
	}
	if jobID <= 0 {
		return "", nil
	}
	log, err := p.fetchJobLogTail(ctx, repo.Owner, repo.Name, jobID)
	if err != nil {
		return "", err
	}
	return tailLines(log, ciFailureLogTailLines), nil
}

// FetchReviewThreads fetches review threads separately from the fast PR/CI path.
func (p *Provider) FetchReviewThreads(ctx context.Context, ref ports.SCMPRRef) (ports.SCMReviewObservation, error) {
	latest, reviews, decision, pi, err := p.fetchReviewThreadPage(ctx, ref, "", true)
	if err != nil {
		return ports.SCMReviewObservation{}, err
	}
	if !boolv(pi["hasPreviousPage"]) {
		return ports.SCMReviewObservation{Decision: decision, Reviews: reviews, Threads: latest}, nil
	}
	out := latest
	startCursor := str(pi["startCursor"])
	// GitHub returns nodes in connection order even when selecting last:N, so
	// latest[0] is the oldest thread in the latest window. If that boundary
	// thread is still unresolved, fetch one older window to avoid hiding older
	// active review feedback behind the normal 50-thread cost cap.
	oldestLatestUnresolved := len(latest) == 0 || !latest[0].Resolved
	if oldestLatestUnresolved {
		if startCursor == "" {
			p.logger.Warn("github scm: review thread page is partial but missing start cursor",
				"repo", repoFullName(ref.Repo), "pr", ref.Number)
		} else {
			older, _, _, olderPI, err := p.fetchReviewThreadPage(ctx, ref, startCursor, false)
			if err != nil {
				return ports.SCMReviewObservation{}, err
			}
			combined := make([]ports.SCMReviewThreadObservation, 0, len(older)+len(latest))
			combined = append(combined, older...)
			combined = append(combined, latest...)
			out = combined
			if boolv(olderPI["hasPreviousPage"]) {
				p.logger.Warn("github scm: review thread page limit reached",
					"repo", repoFullName(ref.Repo), "pr", ref.Number,
					"max_pages", githubReviewThreadMaxPages)
			}
		}
	}
	return ports.SCMReviewObservation{Decision: decision, Reviews: reviews, Threads: out, Partial: true}, nil
}

type restListPull struct {
	URL     string `json:"url"`
	HTMLURL string `json:"html_url"`
	NodeID  string `json:"node_id"`
	Number  int    `json:"number"`
	State   string `json:"state"`
	Draft   bool   `json:"draft"`
	Title   string `json:"title"`
	Head    struct {
		Ref  string `json:"ref"`
		SHA  string `json:"sha"`
		Repo struct {
			FullName string `json:"full_name"`
		} `json:"repo"`
	} `json:"head"`
	Base struct {
		Ref  string `json:"ref"`
		SHA  string `json:"sha"`
		Repo struct {
			FullName string `json:"full_name"`
		} `json:"repo"`
	} `json:"base"`
	User struct {
		Login     string `json:"login"`
		AvatarURL string `json:"avatar_url"`
	} `json:"user"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

func restListPullToSCM(pull restListPull) ports.SCMPRObservation {
	closed := strings.EqualFold(pull.State, "closed")
	return ports.SCMPRObservation{
		ProviderID:        pull.NodeID,
		URL:               firstNonEmpty(pull.HTMLURL, pull.URL),
		Number:            pull.Number,
		State:             normalizePRState(pull.Draft, false, closed),
		Draft:             pull.Draft,
		Closed:            closed,
		SourceBranch:      pull.Head.Ref,
		HeadRepo:          pull.Head.Repo.FullName,
		BaseRepo:          pull.Base.Repo.FullName,
		TargetBranch:      pull.Base.Ref,
		HeadSHA:           pull.Head.SHA,
		Title:             pull.Title,
		Author:            pull.User.Login,
		AuthorAvatarURL:   pull.User.AvatarURL,
		BaseSHA:           pull.Base.SHA,
		ProviderState:     pull.State,
		HTMLURL:           pull.HTMLURL,
		CreatedAtProvider: parseGitHubTime(pull.CreatedAt),
		UpdatedAtProvider: parseGitHubTime(pull.UpdatedAt),
	}
}

// buildSCMBatchQuery selects the light PR fields for every ref, plus the
// details fields for a ref with no DetailsUpdatedAt.
func buildSCMBatchQuery(refs []ports.SCMPRRef) (string, []string) {
	return buildPRQuery(refs, func(ref ports.SCMPRRef) string {
		if ref.DetailsUpdatedAt.IsZero() {
			return scmPRFields() + scmPRDetailsFields()
		}
		return scmPRFields()
	})
}

// buildSCMDetailsQuery selects only the details fields of each ref's PR.
func buildSCMDetailsQuery(refs []ports.SCMPRRef) (string, []string) {
	return buildPRQuery(refs, func(ports.SCMPRRef) string { return scmPRDetailsFields() })
}

func buildPRQuery(refs []ports.SCMPRRef, fields func(ports.SCMPRRef) string) (string, []string) {
	aliases := make([]string, len(refs))
	var b strings.Builder
	b.WriteString("query{\n")
	for i, ref := range refs {
		alias := fmt.Sprintf("pr%d", i)
		aliases[i] = alias
		_, _ = fmt.Fprintf(&b, "%s: repository(owner:%s,name:%s){ pullRequest(number:%d){ %s } }\n",
			alias, graphQLString(ref.Repo.Owner), graphQLString(ref.Repo.Name), ref.Number, fields(ref))
	}
	b.WriteString("}")
	return b.String(), aliases
}

// scmPRFields are the state, CI and merge fields every poll reads.
func scmPRFields() string {
	return strings.ReplaceAll(`
number id url state isDraft merged closed title additions deletions changedFiles
mergeable mergeStateStatus reviewDecision headRefName headRefOid baseRefName baseRefOid
isCrossRepository headRepository{ defaultBranchRef{ name } } isMergeQueueEnabled mergeQueueEntry{ state position estimatedTimeToMerge enqueuedAt }
createdAt updatedAt mergedAt closedAt
author{ login avatarUrl }
mergeCommit{ oid }
commits(last:1){ nodes{ commit{ oid statusCheckRollup{ state contexts(first:CONTEXT_LIMIT){ nodes{
  __typename
  ... on CheckRun { `+checkRunFields+` }
  ... on StatusContext { context state targetUrl createdAt }
} pageInfo{ hasNextPage endCursor } } } } } }
`, "CONTEXT_LIMIT", strconv.Itoa(scmBatchCheckContextLimit))
}

// scmPRDetailsFields are the view-only details: description, labels,
// requested reviewers, commits and conversation comments. Editing the
// description, labels or reviewers, pushing commits and commenting all move
// the PR's updatedAt, which is what lets a poll skip them.
func scmPRDetailsFields() string {
	return strings.NewReplacer(
		"LABEL_LIMIT", strconv.Itoa(scmDetailsLabelLimit),
		"REVIEWER_LIMIT", strconv.Itoa(scmDetailsReviewerLimit),
		"COMMIT_LIMIT", strconv.Itoa(scmDetailsCommitLimit),
		"CONVERSATION_LIMIT", strconv.Itoa(domain.MaxPullRequestConversationComments),
	).Replace(`body
labels(first:LABEL_LIMIT){ nodes{ name color } }
reviewRequests(first:REVIEWER_LIMIT){ nodes{ requestedReviewer{
  __typename
  ... on User { login avatarUrl }
  ... on Bot { login avatarUrl }
  ... on Mannequin { login avatarUrl }
  ... on Team { name }
} } }
commitList: commits(last:COMMIT_LIMIT){ totalCount nodes{ commit{ oid messageHeadline committedDate author{ name user{ login } } } } }
conversation: comments(last:CONVERSATION_LIMIT){ nodes{ id body url createdAt author{ login __typename } } }
`)
}

func (p *Provider) fetchRemainingCheckContexts(ctx context.Context, ref ports.SCMPRRef, pr map[string]any) error {
	contexts := statusContexts(pr)
	if contexts == nil {
		return nil
	}
	cursor := pageInfoEndCursor(contexts)
	if cursor == "" {
		return errors.Errorf("github scm: paginated check contexts for %s#%d missing end cursor", repoFullName(ref.Repo), ref.Number)
	}
	for {
		query := buildCheckContextsQuery(ref, cursor)
		data, err := p.client.doGraphQL(ctx, query, nil)
		if err != nil {
			return errors.Errorf("github scm: fetch remaining check contexts for %s#%d: %w", repoFullName(ref.Repo), ref.Number, err)
		}
		repoData, _ := data["repo"].(map[string]any)
		pagePR, _ := repoData["pullRequest"].(map[string]any)
		if pagePR == nil {
			return errors.Errorf("%w: pull request not found in check context response", ErrNotFound)
		}
		pageContexts := statusContexts(pagePR)
		if pageContexts == nil {
			return errors.Errorf("github scm: check context fallback for %s#%d returned no contexts", repoFullName(ref.Repo), ref.Number)
		}
		appendStatusContextNodes(contexts, pageContexts)
		if !pageInfoHasMore(pageContexts) {
			break
		}
		cursor = pageInfoEndCursor(pageContexts)
		if cursor == "" {
			return errors.Errorf("github scm: paginated check context page for %s#%d missing end cursor", repoFullName(ref.Repo), ref.Number)
		}
	}
	return nil
}

func buildCheckContextsQuery(ref ports.SCMPRRef, cursor string) string {
	return fmt.Sprintf(`query{
repo: repository(owner:%s,name:%s){ pullRequest(number:%d){
  commits(last:1){ nodes{ commit{ statusCheckRollup{ contexts(first:%d, after:%s){ nodes{
    __typename
    ... on CheckRun { `+checkRunFields+` }
    ... on StatusContext { context state targetUrl createdAt }
  } pageInfo{ hasNextPage endCursor } } } } } }
} }
}`, graphQLString(ref.Repo.Owner), graphQLString(ref.Repo.Name), ref.Number, scmBatchCheckContextLimit, graphQLString(cursor))
}

// headIsDefaultBranch reports whether a PR's head branch is its head
// repository's default branch, as in a main -> release sync PR.
func headIsDefaultBranch(pr map[string]any) bool {
	repo, _ := pr["headRepository"].(map[string]any)
	ref, _ := repo["defaultBranchRef"].(map[string]any)
	name := str(ref["name"])
	return name != "" && name == str(pr["headRefName"])
}

func statusContexts(pr map[string]any) map[string]any {
	roll := statusRollup(pr)
	if roll == nil {
		return nil
	}
	contexts, _ := roll["contexts"].(map[string]any)
	return contexts
}

func appendStatusContextNodes(dst, src map[string]any) {
	if dst == nil || src == nil {
		return
	}
	merged, _ := dst["nodes"].([]any)
	for _, n := range nodes(src["nodes"]) {
		merged = append(merged, n)
	}
	dst["nodes"] = merged
	dst["pageInfo"] = src["pageInfo"]
}

func pageInfoEndCursor(connection map[string]any) string {
	pi, _ := connection["pageInfo"].(map[string]any)
	return str(pi["endCursor"])
}

func emptyCommitChecks(pr map[string]any) bool {
	commits, _ := pr["commits"].(map[string]any)
	for _, node := range nodes(commits["nodes"]) {
		commit, _ := node["commit"].(map[string]any)
		if head := str(pr["headRefOid"]); head != "" && str(commit["oid"]) != head {
			continue
		}
		roll, present := commit["statusCheckRollup"]
		return present && roll == nil
	}
	return false
}

func scmObservationFromGraphQL(ref ports.SCMPRRef, pr map[string]any) ports.SCMObservation {
	checks := scmChecksFromGraphQL(pr)
	ci := string(scmCISummary(pr))
	failed := failedSCMChecks(checks, ci == string(domain.CIFailing))
	prURL := firstNonEmpty(str(pr["url"]), ref.URL)
	review := string(reviewDecisionFromGraphQL(pr))
	providerMergeable := str(pr["mergeable"])
	providerMergeState := str(pr["mergeStateStatus"])
	merged := boolv(pr["merged"])
	closed := boolv(pr["closed"]) && !merged
	draft := boolv(pr["isDraft"])
	fromFork := boolv(pr["isCrossRepository"])
	canonicalRepo := repoFullName(ref.Repo)
	if owner, repoName, _, err := parsePRURL(prURL); err == nil {
		canonicalRepo = owner + "/" + repoName
	}
	urlAlias := strings.TrimSpace(ref.URL)
	if urlAlias == strings.TrimSpace(prURL) {
		urlAlias = ""
	}
	obs := ports.SCMObservation{
		Fetched:  true,
		Provider: ref.Repo.Provider,
		Host:     ref.Repo.Host,
		Repo:     canonicalRepo,
		PR: ports.SCMPRObservation{
			ProviderID:               str(pr["id"]),
			URL:                      prURL,
			URLAlias:                 urlAlias,
			Number:                   int(num(pr["number"])),
			State:                    normalizePRState(draft, merged, closed),
			Draft:                    draft,
			Merged:                   merged,
			Closed:                   closed,
			SourceBranch:             str(pr["headRefName"]),
			TargetBranch:             str(pr["baseRefName"]),
			HeadFromFork:             fromFork,
			HeadIsDefaultBranch:      !fromFork && headIsDefaultBranch(pr),
			HeadSHA:                  firstNonEmpty(str(pr["headRefOid"]), latestCommitOID(pr)),
			Title:                    str(pr["title"]),
			Additions:                int(num(pr["additions"])),
			Deletions:                int(num(pr["deletions"])),
			ChangedFiles:             int(num(pr["changedFiles"])),
			Author:                   authorLogin(pr["author"]),
			AuthorAvatarURL:          authorAvatarURL(pr["author"]),
			BaseSHA:                  str(pr["baseRefOid"]),
			MergeCommitSHA:           mergeCommitOID(pr),
			ProviderState:            str(pr["state"]),
			ProviderMergeable:        providerMergeable,
			ProviderMergeStateStatus: providerMergeState,
			HTMLURL:                  str(pr["url"]),
			MergeQueueRequired:       boolv(pr["isMergeQueueEnabled"]),
			MergeQueue:               mergeQueueEntryFromGraphQL(pr["mergeQueueEntry"]),
			CreatedAtProvider:        parseGitHubTime(str(pr["createdAt"])),
			UpdatedAtProvider:        parseGitHubTime(str(pr["updatedAt"])),
			MergedAtProvider:         parseGitHubTime(str(pr["mergedAt"])),
			ClosedAtProvider:         parseGitHubTime(str(pr["closedAt"])),
		},
		CI: ports.SCMCIObservation{
			Summary:           ci,
			Finished:          string(ciSummaryFromRollup(statusRollup(pr), true)),
			NoChecks:          emptyCommitChecks(pr),
			HeadSHA:           firstNonEmpty(str(pr["headRefOid"]), latestCommitOID(pr)),
			Checks:            checks,
			FailedChecks:      failed,
			FailedFingerprint: githubFailedFingerprint(firstNonEmpty(str(pr["headRefOid"]), latestCommitOID(pr)), failed),
		},
		Review: ports.SCMReviewObservation{Decision: review},
	}
	obs.Mergeability = mergeabilityObservation(providerMergeable, providerMergeState, ci, review, draft)
	return obs
}

func ciSummaryFromRollupState(pr map[string]any) domain.CIState {
	roll := statusRollup(pr)
	if roll == nil {
		return domain.CIUnknown
	}
	return mapRollupState(str(roll["state"]))
}

// scmCISummary uses the same filtered checks as the detail projection when the
// context list is complete. A paginated list uses GitHub's aggregate rollup
// because unseen checks may change the verdict.
func scmCISummary(pr map[string]any) domain.CIState {
	if scmContextsPaginated(pr) {
		return ciSummaryFromRollupState(pr)
	}
	return ciSummaryFromGraphQL(pr)
}

func scmContextsPaginated(pr map[string]any) bool {
	return pageInfoHasMore(statusContexts(pr))
}

func scmChecksFromGraphQL(pr map[string]any) []ports.SCMCheckObservation {
	roll := statusRollup(pr)
	contexts, _ := roll["contexts"].(map[string]any)
	rawNodes := latestCheckRuns(nodes(contexts["nodes"]))
	out := make([]ports.SCMCheckObservation, 0, len(rawNodes))
	for _, n := range rawNodes {
		typ := str(n["__typename"])
		var ch ports.SCMCheckObservation
		switch typ {
		case "CheckRun":
			ch.Name = str(n["name"])
			ch.Status = string(checkStatusFromGraphQL(n))
			ch.Conclusion = strings.ToLower(str(n["conclusion"]))
			ch.URL = firstNonEmpty(str(n["detailsUrl"]), str(n["url"]))
			ch.CompletedAt = parseGitHubTime(str(n["completedAt"]))
			if id := int64(num(n["databaseId"])); id > 0 {
				ch.ProviderID = strconv.FormatInt(id, 10)
			}
		case "StatusContext":
			ch.Name = str(n["context"])
			ch.Status = string(checkStatusFromGraphQL(n))
			ch.Conclusion = strings.ToLower(str(n["state"]))
			ch.URL = str(n["targetUrl"])
			ch.CompletedAt = parseGitHubTime(str(n["createdAt"]))
		default:
			continue
		}
		if ch.Name == "" {
			continue
		}
		out = append(out, ch)
	}
	return out
}

func failedSCMChecks(checks []ports.SCMCheckObservation, ciFailing bool) []ports.SCMCheckObservation {
	out := make([]ports.SCMCheckObservation, 0, len(checks))
	for _, ch := range checks {
		if isFailingCheckStatus(domain.PRCheckStatus(ch.Status)) || (ciFailing && ch.Status == string(domain.PRCheckCancelled)) {
			out = append(out, ch)
		}
	}
	return out
}

func githubFailedFingerprint(head string, checks []ports.SCMCheckObservation) string {
	if len(checks) == 0 {
		return ""
	}
	parts := make([]string, len(checks))
	for i, ch := range checks {
		parts[i] = strings.Join([]string{head, ch.Name, ch.Status, ch.Conclusion, ch.URL, ch.ProviderID}, "\x00")
	}
	return stableCheckFingerprint(parts)
}

func mergeabilityObservation(providerMergeable, providerMergeState, ci, review string, draft bool) ports.SCMMergeabilityObservation {
	state := strings.ToUpper(strings.TrimSpace(providerMergeState))
	mergeable := strings.ToUpper(strings.TrimSpace(providerMergeable))
	out := ports.SCMMergeabilityObservation{State: string(domain.MergeUnknown)}
	addBlocker := func(b string) { out.Blockers = append(out.Blockers, b) }
	if state == "DIRTY" || mergeable == "CONFLICTING" {
		out.State = string(domain.MergeConflicting)
		out.Conflict = true
		addBlocker("conflicts")
		return out
	}
	if state == "BEHIND" || state == "BEHIND_BASE" {
		out.BehindBase = true
		addBlocker("behind_base")
	}
	if state == "BLOCKED" {
		out.State = string(domain.MergeBlocked)
		addBlocker("blocked_by_provider")
	}
	// UNSTABLE outranks draft / CI / review (doc.go rule 3, and the
	// mergeabilityFromGraphQL sibling): GitHub reports UNSTABLE when the PR
	// *is* mergeable but a non-required check failed or is pending. Such a PR
	// also has a FAILURE rollup (-> ci == failing), so leaving this below the
	// blockers downgraded every genuinely-mergeable UNSTABLE PR to blocked.
	if state == "UNSTABLE" {
		out.State = string(domain.MergeUnstable)
		return out
	}
	if draft {
		out.State = string(domain.MergeBlocked)
		addBlocker("draft")
	}
	if ci == string(domain.CIFailing) {
		out.State = string(domain.MergeBlocked)
		addBlocker("ci_failing")
	}
	switch review {
	case string(domain.ReviewChangesRequest):
		out.State = string(domain.MergeBlocked)
		addBlocker("changes_requested")
	case string(domain.ReviewRequired):
		out.State = string(domain.MergeBlocked)
		addBlocker("review_required")
	}
	if out.State == string(domain.MergeBlocked) {
		return out
	}
	if mergeable == "MERGEABLE" && (state == "CLEAN" || state == "HAS_HOOKS" || state == "") &&
		(review == "" || review == string(domain.ReviewApproved) || review == string(domain.ReviewNone)) && !draft {
		out.State = string(domain.MergeMergeable)
		out.Mergeable = true
		return out
	}
	return out
}

const (
	reviewCacheEntries  = 64
	reviewCacheMinBytes = 4 << 10
	reviewCacheMaxBytes = 256 << 10
	reviewCacheTTL      = 15 * time.Minute
)

type cachedReviewBodies struct {
	key, fingerprint [sha256.Size]byte
	expires          time.Time
	bodies           []string
}

type reviewBodyCache struct {
	mu      sync.Mutex
	entries []cachedReviewBodies
}

func (c *reviewBodyCache) take(key [sha256.Size]byte, now time.Time) cachedReviewBodies {
	c.mu.Lock()
	defer c.mu.Unlock()
	var hit cachedReviewBodies
	c.entries = slices.DeleteFunc(c.entries, func(entry cachedReviewBodies) bool {
		if !now.Before(entry.expires) {
			return true
		}
		if entry.key == key {
			hit = entry
			return true
		}
		return false
	})
	return hit
}

func (c *reviewBodyCache) put(entry cachedReviewBodies) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.entries {
		if c.entries[i].key == entry.key {
			return
		}
	}
	if len(c.entries) == reviewCacheEntries {
		c.entries = slices.Delete(c.entries, 0, 1)
	}
	c.entries = append(c.entries, entry)
}

func reviewConnectionNodes(connection any, limit int) ([]map[string]any, bool) {
	conn, _ := connection.(map[string]any)
	raw, ok := conn["nodes"].([]any)
	if !ok || len(raw) > limit {
		return nil, false
	}
	items := nodes(raw)
	return items, len(items) == len(raw)
}

func reviewBodyNodes(data map[string]any, now time.Time) []map[string]any {
	viewer, _ := data["viewer"].(map[string]any)
	repo, _ := data["repo"].(map[string]any)
	pr, _ := repo["pullRequest"].(map[string]any)
	threads, _ := pr["reviewThreads"].(map[string]any)
	page, _ := threads["pageInfo"].(map[string]any)
	if str(viewer["id"]) == "" || str(repo["viewerPermission"]) == "" || str(pr["id"]) == "" || page["hasPreviousPage"] != false {
		return nil
	}
	items, reviewsOK := reviewConnectionNodes(pr["reviewSummaries"], githubReviewSummaryLimit)
	threadNodes, threadsOK := reviewConnectionNodes(threads, githubReviewThreadPageSize)
	if _, present := pr["reviewDecision"]; !present || !reviewsOK || !threadsOK {
		return nil
	}
	for _, thread := range threadNodes {
		comments, ok := reviewConnectionNodes(thread["comments"], githubReviewCommentLimitPerThread)
		latest, latestOK := reviewConnectionNodes(thread["latestComment"], 1)
		if !ok || !latestOK || str(thread["id"]) == "" {
			return nil
		}
		items = append(items, comments...)
		items = append(items, latest...)
	}
	// GitHub timestamps have second precision. An edit can share the previous version's timestamp.
	cutoff := now.Add(-time.Minute)
	for _, item := range items {
		updated := parseGitHubTime(str(item["updatedAt"]))
		edited, present := item["lastEditedAt"]
		if str(item["id"]) == "" || item["isMinimized"] != false || updated.IsZero() || !updated.Before(cutoff) || !present {
			return nil
		}
		if edited != nil {
			when := parseGitHubTime(str(edited))
			if when.IsZero() || !when.Before(cutoff) {
				return nil
			}
		}
	}
	return items
}

func reviewFingerprint(data map[string]any) [sha256.Size]byte {
	b, _ := json.Marshal(data)
	return sha256.Sum256(b)
}

func (p *Provider) readReviewPage(ctx context.Context, ref ports.SCMPRRef, before string, includeReviews bool) (map[string]any, error) {
	query := buildReviewThreadsQuery(ref, before, includeReviews)
	if !includeReviews || p.client.tokens == nil {
		return p.client.doGraphQL(ctx, query, nil)
	}
	token, err := p.client.tokens.Token(ctx)
	if err != nil {
		return nil, errors.Errorf("%w: %w", ErrAuthFailed, err)
	}
	client := &Client{http: p.client.http, graphqlURL: p.client.graphqlURL, userAgent: p.client.userAgent, tokens: StaticTokenSource(token)}
	read := func(q string) (map[string]any, error) {
		data, err := client.doGraphQL(ctx, q, nil)
		if errors.Is(err, ErrAuthFailed) {
			p.client.invalidateToken()
		}
		return data, err
	}
	now := time.Now()
	if p.now != nil {
		now = p.now()
	}
	key := sha256.Sum256([]byte(token + "\x00" + ref.Repo.Host + "\x00" + query))
	cached := p.reviewBodies.take(key, now)
	if cached.bodies != nil {
		data, err := read(reviewThreadsQuery(ref, before, includeReviews, false))
		if err != nil {
			return nil, err
		}
		items := reviewBodyNodes(data, now)
		if len(items) == len(cached.bodies) && reviewFingerprint(data) == cached.fingerprint {
			for i, item := range items {
				item["body"] = cached.bodies[i]
			}
			p.reviewBodies.put(cached)
			return data, nil
		}
	}
	data, err := read(query)
	if err != nil {
		return nil, err
	}
	items := reviewBodyNodes(data, now)
	bodies := make([]string, len(items))
	size := 0
	for i, item := range items {
		body, ok := item["body"].(string)
		if !ok {
			return data, nil
		}
		bodies[i] = body
		size += len(body)
	}
	if size < reviewCacheMinBytes || size > reviewCacheMaxBytes {
		return data, nil
	}
	for _, item := range items {
		delete(item, "body")
	}
	fingerprint := reviewFingerprint(data)
	for i, item := range items {
		item["body"] = bodies[i]
	}
	p.reviewBodies.put(cachedReviewBodies{key: key, fingerprint: fingerprint, bodies: bodies, expires: now.Add(reviewCacheTTL)})
	return data, nil
}

func (p *Provider) fetchReviewThreadPage(ctx context.Context, ref ports.SCMPRRef, beforeCursor string, includeReviews bool) ([]ports.SCMReviewThreadObservation, []ports.SCMReviewSummaryObservation, string, map[string]any, error) {
	data, err := p.readReviewPage(ctx, ref, beforeCursor, includeReviews)
	if err != nil {
		return nil, nil, "", nil, err
	}
	repoData, _ := data["repo"].(map[string]any)
	pr, _ := repoData["pullRequest"].(map[string]any)
	if pr == nil {
		return nil, nil, "", nil, errors.Errorf("%w: pull request not found in review response", ErrNotFound)
	}
	decision := string(reviewDecisionFromGraphQL(pr))
	reviewSummaries, _ := pr["reviewSummaries"].(map[string]any)
	reviews := make([]ports.SCMReviewSummaryObservation, 0, len(nodes(reviewSummaries["nodes"])))
	for _, review := range nodes(reviewSummaries["nodes"]) {
		summary := scmReviewSummaryFromGraphQL(review)
		if summary.ID == "" && summary.URL == "" {
			continue
		}
		reviews = append(reviews, summary)
	}
	threads, _ := pr["reviewThreads"].(map[string]any)
	out := make([]ports.SCMReviewThreadObservation, 0, len(nodes(threads["nodes"])))
	for _, th := range nodes(threads["nodes"]) {
		out = append(out, scmThreadFromGraphQL(th))
	}
	pi, _ := threads["pageInfo"].(map[string]any)
	return out, reviews, decision, pi, nil
}

func buildReviewThreadsQuery(ref ports.SCMPRRef, beforeCursor string, includeReviews bool) string {
	return reviewThreadsQuery(ref, beforeCursor, includeReviews, true)
}

func reviewThreadsQuery(ref ports.SCMPRRef, beforeCursor string, includeReviews, includeBodies bool) string {
	before := "null"
	if beforeCursor != "" {
		before = graphQLString(beforeCursor)
	}
	body := ""
	if includeBodies {
		body = " body"
	}
	reviewSelection := ""
	if includeReviews {
		reviewSelection = fmt.Sprintf(" reviewSummaries: reviews(last:%d, states:[APPROVED,CHANGES_REQUESTED,COMMENTED]){ nodes{ id state url submittedAt%s commit{ oid } author{ login __typename } updatedAt lastEditedAt isMinimized } }", githubReviewSummaryLimit, body)
	}
	return fmt.Sprintf(`query{
viewer{ id }
repo: repository(owner:%s,name:%s){ viewerPermission pullRequest(number:%d){ id reviewDecision%s reviewThreads(last:%d, before:%s){ nodes{
  %s
} pageInfo{ hasPreviousPage startCursor } } } }
}`, graphQLString(ref.Repo.Owner), graphQLString(ref.Repo.Name), ref.Number, reviewSelection, githubReviewThreadPageSize, before, reviewThreadFields(includeBodies))
}

// reviewThreadFields selects what scmThreadFromGraphQL reads from a thread: its
// first comments, which say what was asked, and its latest one, which says
// whose turn it is (a reply from the PR author answers the thread) even past
// the first githubReviewCommentLimitPerThread. Without bodies it reads only
// what readReviewPage checks a cached body against.
func reviewThreadFields(includeBodies bool) string {
	body := ""
	if includeBodies {
		body = " body"
	}
	comment := "id" + body + " url createdAt pullRequestReview{ databaseId } author{ login __typename } updatedAt lastEditedAt isMinimized"
	return fmt.Sprintf(`id isResolved path line diffSide
  comments(first:%d){ nodes{ %s } }
  latestComment: comments(last:1){ nodes{ %s } }`, githubReviewCommentLimitPerThread, comment, comment)
}

// githubNodesBatch is how many ids one nodes() lookup takes.
const githubNodesBatch = 100

// FetchReviewThreadsByID re-reads review threads by their node ids, in batches
// of githubNodesBatch. A deleted thread comes back null and is left out.
func (p *Provider) FetchReviewThreadsByID(ctx context.Context, _ ports.SCMPRRef, ids []string) ([]ports.SCMReviewThreadObservation, error) {
	var out []ports.SCMReviewThreadObservation
	for start := 0; start < len(ids); start += githubNodesBatch {
		data, err := p.client.doGraphQL(ctx, buildReviewThreadsByIDQuery(ids[start:min(start+githubNodesBatch, len(ids))]), nil)
		if err != nil {
			return nil, err
		}
		for _, th := range nodes(data["nodes"]) {
			if str(th["id"]) != "" {
				out = append(out, scmThreadFromGraphQL(th))
			}
		}
	}
	return out, nil
}

func buildReviewThreadsByIDQuery(ids []string) string {
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = graphQLString(id)
	}
	return fmt.Sprintf("query{ nodes(ids:[%s]){ ... on PullRequestReviewThread { %s } } }", strings.Join(quoted, ","), reviewThreadFields(true))
}

func scmReviewSummaryFromGraphQL(review map[string]any) ports.SCMReviewSummaryObservation {
	author, _ := review["author"].(map[string]any)
	commit, _ := review["commit"].(map[string]any)
	return ports.SCMReviewSummaryObservation{
		ID:          str(review["id"]),
		Author:      str(author["login"]),
		State:       string(reviewStateFromGraphQL(review["state"])),
		URL:         str(review["url"]),
		Body:        str(review["body"]),
		TargetSHA:   str(commit["oid"]),
		IsBot:       isBotAuthor(author),
		SubmittedAt: parseGitHubTime(str(review["submittedAt"])),
	}
}

func reviewStateFromGraphQL(state any) domain.ReviewDecision {
	switch strings.ToUpper(strings.TrimSpace(str(state))) {
	case "APPROVED":
		return domain.ReviewApproved
	case "CHANGES_REQUESTED":
		return domain.ReviewChangesRequest
	case "REVIEW_REQUIRED":
		return domain.ReviewRequired
	default:
		return domain.ReviewNone
	}
}

func scmThreadFromGraphQL(th map[string]any) ports.SCMReviewThreadObservation {
	out := ports.SCMReviewThreadObservation{
		ID:       str(th["id"]),
		Path:     str(th["path"]),
		Line:     int(num(th["line"])),
		Resolved: boolv(th["isResolved"]),
	}
	if str(th["diffSide"]) == "LEFT" {
		out.Side = "LEFT"
	}
	comments, _ := th["comments"].(map[string]any)
	commentNodes := nodes(comments["nodes"])
	// The latest comment follows the first ones when they do not already hold it.
	latest, _ := th["latestComment"].(map[string]any)
	for _, cn := range nodes(latest["nodes"]) {
		id := str(cn["id"])
		seen := id == ""
		for _, first := range commentNodes {
			seen = seen || str(first["id"]) == id
		}
		if !seen {
			commentNodes = append(commentNodes, cn)
		}
	}
	allCommentsBot := len(commentNodes) > 0
	for _, cn := range commentNodes {
		author, _ := cn["author"].(map[string]any)
		parentReview, _ := cn["pullRequestReview"].(map[string]any)
		isBot := isBotAuthor(author)
		if !isBot {
			allCommentsBot = false
		}
		out.Comments = append(out.Comments, ports.SCMReviewCommentObservation{
			ID:        str(cn["id"]),
			ReviewID:  decimalID(parentReview["databaseId"]),
			Author:    str(author["login"]),
			Body:      str(cn["body"]),
			URL:       str(cn["url"]),
			IsBot:     isBot,
			CreatedAt: parseGitHubTime(str(cn["createdAt"])),
		})
	}
	out.IsBot = allCommentsBot
	return out
}

func parseGitHubRepo(remote string) (ports.SCMRepo, bool) {
	raw := strings.TrimSpace(remote)
	if raw == "" {
		return ports.SCMRepo{}, false
	}
	if strings.HasPrefix(raw, "git@") {
		raw = strings.TrimPrefix(raw, "git@")
		parts := strings.SplitN(raw, ":", 2)
		if len(parts) != 2 {
			return ports.SCMRepo{}, false
		}
		host := strings.ToLower(parts[0])
		owner, name, ok := splitOwnerRepo(parts[1])
		return makeGitHubRepo(host, owner, name), ok && isGitHubHost(host)
	}
	if !strings.Contains(raw, "://") && strings.Count(strings.Trim(raw, "/"), "/") == 1 {
		owner, name, ok := splitOwnerRepo(raw)
		return makeGitHubRepo("github.com", owner, name), ok
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ports.SCMRepo{}, false
	}
	host := strings.ToLower(u.Host)
	owner, name, ok := splitOwnerRepo(u.Path)
	return makeGitHubRepo(host, owner, name), ok && isGitHubHost(host)
}

func splitOwnerRepo(p string) (string, string, bool) {
	parts := strings.Split(strings.Trim(p, "/"), "/")
	if len(parts) < 2 {
		return "", "", false
	}
	owner := parts[0]
	name := strings.TrimSuffix(parts[1], ".git")
	return owner, name, owner != "" && name != ""
}

func makeGitHubRepo(host, owner, name string) ports.SCMRepo {
	return ports.SCMRepo{Provider: "github", Host: host, Owner: owner, Name: name, Repo: owner + "/" + name}
}

func isGitHubHost(host string) bool {
	return host == "github.com" || host == "www.github.com" || host == "api.github.com" || strings.HasSuffix(host, ".github.com") || strings.HasSuffix(host, ".ghe.io")
}

func graphQLString(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		return `""`
	}
	return string(b)
}

func repoFullName(repo ports.SCMRepo) string {
	if repo.Repo != "" {
		return repo.Repo
	}
	return repo.Owner + "/" + repo.Name
}

func normalizePRState(draft, merged, closed bool) string {
	switch {
	case merged:
		return string(domain.PRStateMerged)
	case closed:
		return string(domain.PRStateClosed)
	case draft:
		return string(domain.PRStateDraft)
	default:
		return string(domain.PRStateOpen)
	}
}

func parseGitHubTime(s string) time.Time {
	if strings.TrimSpace(s) == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t
	}
	return time.Time{}
}

func authorLogin(v any) string {
	author, _ := v.(map[string]any)
	return str(author["login"])
}

func authorAvatarURL(v any) string {
	author, _ := v.(map[string]any)
	return str(author["avatarUrl"])
}

func mergeCommitOID(pr map[string]any) string {
	mc, _ := pr["mergeCommit"].(map[string]any)
	return str(mc["oid"])
}

func latestCommitOID(pr map[string]any) string {
	commits, _ := pr["commits"].(map[string]any)
	for _, n := range nodes(commits["nodes"]) {
		commit, _ := n["commit"].(map[string]any)
		if oid := str(commit["oid"]); oid != "" {
			return oid
		}
	}
	return ""
}
