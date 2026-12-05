package session

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// FuzzListPRSummariesListsEachPROnce checks that ListPRSummaries lists a PR stored
// under several URLs (owner or repository case, trailing slash, transferred
// repository) once, and never folds two PRs together.
// Regression for #3250: a transferred PR was listed twice.
func FuzzListPRSummariesListsEachPROnce(f *testing.F) {
	f.Add([]byte{})
	f.Add([]byte{1, 0, 0, 0, 0})
	f.Add([]byte{2, 1, 1, 2, 1, 0, 0, 1, 2})
	f.Fuzz(func(t *testing.T, spec []byte) {
		prs, prOf, count := pullRequestAliasesFromSpec(spec)
		st := newFakeStore()
		st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker}
		st.prs["mer-1"] = prs
		got, err := (&Service{store: st}).ListPRSummaries(context.Background(), "mer-1")
		if err != nil {
			t.Fatal(err)
		}
		listed := map[int]string{}
		for _, summary := range got {
			pr, ok := prOf[summary.URL]
			if !ok {
				t.Fatalf("summary URL %q is none of the stored rows", summary.URL)
			}
			if earlier, twice := listed[pr]; twice {
				t.Fatalf("PR %d listed twice, as %q and %q\nrows: %+v", pr, earlier, summary.URL, prs)
			}
			listed[pr] = summary.URL
		}
		if len(listed) != count {
			t.Fatalf("listed %d of %d PRs: %v\nrows: %+v", len(listed), count, listed, prs)
		}
	})
}

var (
	fuzzPROwners = []string{"acme", "AgentWrapper", "Untrivial-ai", "other"}
	fuzzPRRepos  = []string{"repo", "agent-orchestrator", "api"}
)

// pullRequestAliasesFromSpec decodes fuzz bytes into stored rows, the PR each row
// URL belongs to, and how many PRs there are. Missing bytes read as zero.
func pullRequestAliasesFromSpec(spec []byte) ([]domain.PullRequest, map[string]int, int) {
	next := func() int {
		if len(spec) == 0 {
			return 0
		}
		b := spec[0]
		spec = spec[1:]
		return int(b)
	}
	base := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	var rows []domain.PullRequest
	prOf := map[string]int{}
	identities := map[string]bool{}
	count := 0
	wanted := 1 + next()%3
	for i := 0; i < wanted; i++ {
		owner, repo, number := fuzzPROwners[next()%len(fuzzPROwners)], fuzzPRRepos[next()%len(fuzzPRRepos)], 1+next()%3
		identity := fmt.Sprintf("%s/%s#%d", strings.ToLower(owner), strings.ToLower(repo), number)
		if identities[identity] {
			continue // the same PR, not another one
		}
		identities[identity] = true
		pr := count
		count++
		branch, head := fmt.Sprintf("feat/%d", pr), fmt.Sprintf("%040d", pr+1)
		// A PR's rows are enriched together: pullRequestAliasKey keys an un-enriched row
		// by owner, so it never groups with an enriched or moved alias.
		enriched := next()%4 != 0
		add := func(url string) {
			if _, taken := prOf[url]; taken {
				return // one row per URL
			}
			row := domain.PullRequest{
				URL: url, Number: number, Repo: owner + "/" + repo, Title: fmt.Sprintf("PR %d", pr),
				TargetBranch: "main", UpdatedAt: base.Add(time.Duration(len(rows)) * time.Minute),
			}
			if enriched {
				row.SourceBranch, row.HeadSHA = branch, head
			}
			prOf[url] = pr
			rows = append(rows, row)
		}
		url := fmt.Sprintf("https://github.com/%s/%s/pull/%d", owner, repo, number)
		add(url)
		for aliases := next() % 3; aliases > 0; aliases-- {
			switch next() % 3 {
			case 0:
				add(fmt.Sprintf("https://github.com/%s/%s/pull/%d", strings.ToUpper(owner), strings.ToUpper(repo[:1])+repo[1:], number))
			case 1:
				add(url + "/")
			case 2:
				previous := fuzzPROwners[next()%len(fuzzPROwners)]
				moved := fmt.Sprintf("%s/%s#%d", strings.ToLower(previous), strings.ToLower(repo), number)
				if enriched && !identities[moved] {
					// That URL is this PR's now, not another PR's.
					identities[moved] = true
					add(fmt.Sprintf("https://github.com/%s/%s/pull/%d", previous, repo, number))
				}
			}
		}
	}
	return rows, prOf, count
}
