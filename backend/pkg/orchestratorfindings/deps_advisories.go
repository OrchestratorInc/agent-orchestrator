package orchestratorfindings

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The second source: GitHub's list of the packages in a repository, matched here with GitHub's public advisories. Any
// account that can read the repository's code can read both.

const (
	// advisoryBatch is how many packages one query asks about, and retryBatch how many when GitHub did not manage.
	advisoryBatch = 100
	retryBatch    = 20
	// maxTogether is how many queries run at once. One by one is too slow for a large repository, and GitHub limits the time
	// it spends on all queries of an account in a minute.
	maxTogether = 4
	// lastAsk is what must be left of the time for reading to start another query, and reportTime what reading leaves of the
	// scan's time for its report.
	lastAsk    = 7 * time.Second
	reportTime = 3 * time.Second
	// maxNamed is how many packages of one ecosystem get a gap of their own.
	maxNamed = 5
)

// ecosystems are GitHub's names of the package types in its list.
var ecosystems = map[string]string{
	"cargo": "RUST", "composer": "COMPOSER", "gem": "RUBYGEMS", "githubactions": "ACTIONS", "golang": "GO", "hex": "ERLANG",
	"maven": "MAVEN", "npm": "NPM", "nuget": "NUGET", "pub": "PUB", "pypi": "PIP", "swift": "SWIFT",
}

type listedPackage struct {
	depPackage
	id string
	// version can also be a range, a commit or empty.
	version string
	// file is empty in GitHub's list, and scope, forRuntime or forDevelopment, where the source does not say.
	file, scope string
	// indirect is set for what only other packages ask for.
	indirect bool
}

// UnmarshalJSON keeps no more of a package in GitHub's list than the scan needs: a list can have thousands.
func (p *listedPackage) UnmarshalJSON(b []byte) error {
	var in struct {
		SPDXID, Name, VersionInfo string
		ExternalRefs              []struct{ ReferenceLocator string }
	}
	if err := json.Unmarshal(b, &in); err != nil {
		return err
	}
	*p = listedPackage{id: in.SPDXID, version: in.VersionInfo, depPackage: depPackage{Name: in.Name}}
	for _, ref := range in.ExternalRefs {
		kind, _, _ := strings.Cut(strings.TrimPrefix(ref.ReferenceLocator, "pkg:"), "/")
		p.Ecosystem = cmp.Or(p.Ecosystem, ecosystems[kind])
	}
	return nil
}

// readList reads which packages the repository uses, since why says that its alerts cannot be read.
func (s *depScan) readList(ctx context.Context, why string) error {
	var answer struct {
		SBOM struct {
			Packages      []listedPackage
			Relationships []struct{ SpdxElementID, RelatedSpdxElement, RelationshipType string }
		}
	}
	_, err := s.GitHub.Get(ctx, "/repos/"+s.repo+"/dependency-graph/sbom", nil, &answer)
	if errors.Is(err, ErrRequestLimit) || endsScan(ctx, err) {
		return err
	}
	if errors.Is(err, ErrTooLarge) {
		s.gap("The dependency list of " + s.repo + " is too large to check here.")
		return nil
	}
	if err != nil {
		return s.readFiles(ctx, why)
	}
	itself, direct := map[string]bool{}, map[string]bool{}
	for _, r := range answer.SBOM.Relationships {
		if r.RelationshipType == "DESCRIBES" {
			itself[r.RelatedSpdxElement] = true
		}
	}
	for _, r := range answer.SBOM.Relationships {
		if itself[r.SpdxElementID] {
			direct[r.RelatedSpdxElement] = true
		}
	}
	s.listed = slices.DeleteFunc(answer.SBOM.Packages, func(p listedPackage) bool { return itself[p.id] })
	for i := range s.listed {
		s.listed[i].indirect = len(direct) > 0 && !direct[s.listed[i].id]
	}
	if len(s.listed) == 0 {
		return s.readFiles(ctx, why)
	}
	return nil
}

// endsScan reports an error after which the scan can say nothing.
func endsScan(ctx context.Context, err error) bool {
	return errors.Is(err, ErrSignedOut) || errors.Is(err, ErrRateLimited) || (err != nil && ctx.Err() != nil)
}

// packageAdvisory is one vulnerable range of a package, and what makes it vulnerable.
type packageAdvisory struct {
	packageRange
	Severity string
	Advisory struct {
		advisory
		WithdrawnAt string
	}
}

// matchAdvisories turns what is known of the listed packages into alerts. It reports whether GitHub answered at all, and why
// it asked nothing more.
func matchAdvisories(ctx, reading context.Context, env Env, scans []*depScan, halted *halt) (bool, *halt, error) {
	// What other packages ask for comes last: it matters least when not all can be asked about.
	var direct, indirect []depPackage
	owner := ""
	for _, s := range scans {
		for _, p := range s.listed {
			owner, _, _ = strings.Cut(s.repo, "/")
			switch id := p.canonical(); {
			case p.Ecosystem == "":
			case p.indirect:
				indirect = append(indirect, id)
			default:
				direct = append(direct, id)
			}
		}
	}
	reader := &advisoryReader{Env: env, owner: owner, halted: halted, known: map[depPackage][]packageAdvisory{}, unread: map[depPackage]bool{}, leftOver: map[depPackage]bool{}}
	if err := reader.read(ctx, reading, unique(append(direct, indirect...))); err != nil {
		return false, nil, err
	}
	for _, s := range scans {
		s.match(reader)
	}
	return reader.answered, reader.halted, nil
}

func unique[T comparable](all []T) []T {
	seen := map[T]bool{}
	return slices.DeleteFunc(all, func(one T) bool {
		known := seen[one]
		seen[one] = true
		return known
	})
}

// advisoryReader asks GitHub for the advisories about packages.
type advisoryReader struct {
	Env
	owner string
	known map[depPackage][]packageAdvisory
	// unread are the packages GitHub gave no full answer for, and leftOver those the scan had no time or requests for.
	unread, leftOver map[depPackage]bool
	answered         bool
	halted           *halt
}

// advisoryQuestion asks for one page of what is known under one spelling of a package.
type advisoryQuestion struct {
	about       depPackage
	name, after string
}

type advisoryAnswer struct {
	// asked is false when the scan ended before the question or its answer.
	asked bool
	// found has what GitHub answered to each question.
	found [][]packageAdvisory
	// next are the questions for the next pages.
	next, unanswered []advisoryQuestion
	err              error
}

func (r *advisoryReader) read(ctx, reading context.Context, packages []depPackage) error {
	var questions []advisoryQuestion
	for _, p := range packages {
		questions = append(questions, advisoryQuestion{about: p, name: p.Name})
		if p.Ecosystem == "PIP" && strings.Contains(p.Name, "-") {
			// GitHub finds a name in any case, but not with another separator.
			for _, separator := range []string{"_", "."} {
				questions = append(questions, advisoryQuestion{about: p, name: strings.ReplaceAll(p.Name, "-", separator)})
			}
		}
	}
	for _, size := range []int{advisoryBatch, retryBatch} {
		var failed []advisoryQuestion
		for len(questions) > 0 {
			batches := slices.Collect(slices.Chunk(questions, size))
			answers, err := r.askAll(ctx, reading, batches[:min(len(batches), r.requestsLeft())])
			if err != nil {
				return err
			}
			questions = nil
			for i, batch := range batches {
				if i >= len(answers) || !answers[i].asked {
					for _, q := range batch {
						r.leftOver[q.about] = true
					}
					continue
				}
				r.answered = r.answered || answers[i].err == nil
				for j, found := range answers[i].found {
					r.known[batch[j].about] = append(r.known[batch[j].about], found...)
				}
				questions = append(questions, answers[i].next...)
				failed = append(failed, answers[i].unanswered...)
			}
		}
		questions = failed
	}
	for _, q := range questions {
		r.unread[q.about] = true
	}
	return nil
}

// askAll asks about the batches, the first ones first, and returns the answers in the order of the batches. After a refusal
// it only waits for the queries that already run.
func (r *advisoryReader) askAll(ctx, reading context.Context, batches [][]advisoryQuestion) ([]advisoryAnswer, error) {
	answers := make([]advisoryAnswer, len(batches))
	if r.halted != nil {
		return answers, nil
	}
	var taken atomic.Int64
	var refused atomic.Bool
	var workers sync.WaitGroup
	for range min(maxTogether, len(batches)) {
		workers.Go(func() {
			for !refused.Load() {
				if deadline, limited := reading.Deadline(); limited && time.Until(deadline) < lastAsk {
					return
				}
				i := int(taken.Add(1)) - 1
				if i >= len(batches) {
					return
				}
				answers[i] = r.ask(reading, batches[i])
				if endsScan(reading, answers[i].err) {
					refused.Store(true)
				}
			}
		})
	}
	workers.Wait()
	for i, answer := range answers {
		if !endsScan(reading, answer.err) {
			continue
		}
		halted := haltedBy(ctx, reading, answer.err)
		if halted == nil {
			return nil, answer.err
		}
		if r.halted == nil {
			r.halted = halted
		}
		answers[i] = advisoryAnswer{}
	}
	return answers, nil
}

const advisoryFields = `fragment found on SecurityVulnerabilityConnection { pageInfo { hasNextPage endCursor } nodes {
package { ecosystem name } vulnerableVersionRange firstPatchedVersion { identifier } severity
advisory { ghsaId summary classification withdrawnAt epss { percentage } } } }`

func (r *advisoryReader) ask(ctx context.Context, batch []advisoryQuestion) advisoryAnswer {
	var query strings.Builder
	query.WriteString("query ScanAdvisories {")
	for i, q := range batch {
		fmt.Fprintf(&query, "\na%d: securityVulnerabilities(ecosystem: %s, package: %s, first: 100", i, q.about.Ecosystem, quoted(q.name))
		if q.after != "" {
			query.WriteString(", after: " + quoted(q.after))
		}
		query.WriteString(") { ...found }")
	}
	query.WriteString("\n}\n" + advisoryFields)
	data := map[string]*struct {
		PageInfo struct {
			HasNextPage bool
			EndCursor   string
		}
		Nodes []*packageAdvisory
	}{}
	err := r.GitHub.Query(ctx, r.owner, query.String(), nil, &data)
	var partial *PartialError
	if err != nil && !errors.As(err, &partial) {
		return advisoryAnswer{asked: true, unanswered: batch, err: err}
	}
	var missing missingParts
	if partial != nil {
		missing = partial.Missing
	}
	out := advisoryAnswer{asked: true, found: make([][]packageAdvisory, len(batch))}
	for i, q := range batch {
		alias := "a" + strconv.Itoa(i)
		page := data[alias]
		if page == nil || len(missing.of(alias)) > 0 {
			out.unanswered = append(out.unanswered, q)
			continue
		}
		for _, node := range page.Nodes {
			if node != nil {
				out.found[i] = append(out.found[i], *node)
			}
		}
		if page.PageInfo.HasNextPage {
			out.next = append(out.next, advisoryQuestion{about: q.about, name: q.name, after: page.PageInfo.EndCursor})
		}
	}
	return out
}

// match compares the listed packages with the advisories about them.
func (s *depScan) match(reader *advisoryReader) {
	names, unread, leftOver, foreign := map[depPackage]bool{}, map[depPackage]bool{}, map[depPackage]bool{}, map[depPackage]bool{}
	unclear := map[string][]string{}
	for _, p := range s.listed {
		id := p.canonical()
		names[id] = true
		if p.Ecosystem == "" {
			foreign[id] = true
			continue
		}
		if reader.leftOver[id] {
			leftOver[id] = true
		} else if reader.unread[id] {
			unread[id] = true
		}
		alerts, sure := p.alerts(reader.known[id])
		s.alerts = append(s.alerts, alerts...)
		if !sure && !slices.Contains(unclear[p.Ecosystem], id.Name) {
			unclear[p.Ecosystem] = append(unclear[p.Ecosystem], id.Name)
		}
	}
	if len(unread) > 0 {
		s.gap(fmt.Sprintf("GitHub did not answer for %d of the %d packages of %s.", len(unread), len(names), s.repo))
	}
	switch checked := fmt.Sprintf("only %d of the %d packages of %s", len(names)-len(leftOver), len(names), s.repo); {
	case len(leftOver) == 0:
	case reader.halted != nil:
		s.gap("This scan checked " + checked + ", because " + reader.halted.why + ".")
	case s.fromFiles:
		s.gap("One scan can check " + checked + ": first those the project asks for itself, then as many others as fit. Another scan leaves out the same ones.")
	default:
		s.gap("One scan can check " + checked + ": first those the project asks for itself, then as many others as fit. " +
			"Another scan reaches others of them, because GitHub lists them in a different order each time.")
	}
	if len(foreign) > 0 {
		s.gapFor("other:", fmt.Sprintf("GitHub keeps no advisories for the kind of %d of the %d packages of %s.", len(foreign), len(names), s.repo))
	}
	for _, ecosystem := range slices.Sorted(maps.Keys(unclear)) {
		packages := unclear[ecosystem]
		slices.Sort(packages)
		why := fmt.Sprintf("Not clear whether %s uses a vulnerable version of these %s packages: %s.",
			s.repo, strings.ToLower(ecosystem), CleanText(listed(packages, maxNamed), 300))
		s.gapFor(lessUrgent, why)
		if len(packages) > maxNamed {
			s.gapFor(strings.ToLower(ecosystem)+":", why)
			continue
		}
		for _, name := range packages {
			s.gapFor(depPackage{ecosystem, name}.key(), why)
		}
	}
}

// alerts are the known vulnerabilities of the package in its version. sure is false when there may be more.
func (p listedPackage) alerts(known []packageAdvisory) (alerts []depAlert, sure bool) {
	version, lowest := "", ""
	if !commitHash.MatchString(p.version) {
		if exact := exactVersion.FindStringSubmatch(p.version); exact != nil {
			version = exact[1]
		} else if from := lowestVersion.FindStringSubmatch(p.version); from != nil {
			lowest = from[1]
		}
	}
	sure = true
	all := map[string][]packageRange{}
	for _, k := range known {
		all[k.Advisory.GhsaID] = append(all[k.Advisory.GhsaID], k.packageRange)
	}
	for _, k := range known {
		r := k.versions()
		if k.Advisory.WithdrawnAt != "" || k.Package.canonical() != p.canonical() {
			continue
		}
		switch {
		case !r.readable(), version == "" && (lowest == "" || !r.endsBefore(lowest)):
			sure = false
		case version != "" && r.has(version):
			var a depAlert
			a.VulnerableManifestPath, a.VulnerableRequirements, a.DependencyScope = p.file, version, p.scope
			if p.indirect {
				a.DependencyRelationship = "TRANSITIVE"
			}
			a.SecurityVulnerability.Severity, a.SecurityVulnerability.packageRange = k.Severity, k.packageRange
			a.SecurityAdvisory.advisory, a.SecurityAdvisory.Vulnerabilities.Nodes = k.Advisory.advisory, all[k.Advisory.GhsaID]
			alerts = append(alerts, a)
		}
	}
	return alerts, sure
}
