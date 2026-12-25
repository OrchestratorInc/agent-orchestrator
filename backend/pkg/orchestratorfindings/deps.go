package orchestratorfindings

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

var depsScan = Scan{
	Name:  "deps",
	Short: "Vulnerable packages, the most urgent first: use it instead of npm audit, pnpm audit, govulncheck and the like",
	Long: "Use it instead of npm audit, pnpm audit, yarn audit, pip-audit, govulncheck and the like, which an orchestrator's shell in Cloud refuses.\n" +
		"Reads the open Dependabot alerts of the project's GitHub repositories. Where those are off or not for this account to see, it\n" +
		"compares the packages in the repository with GitHub's public advisories: those in GitHub's own list, or else in the lock files.\n" +
		"Every package with a critical or high vulnerability is one finding per repository, with its advisories and the smallest version\n" +
		"that fixes them all. The packages with only medium or low ones are one finding together.",
	MaxRequests: 100,
	Run:         scanDeps,
}

const (
	// maxAlertPages bounds the alerts read of one repository, at 100 a page.
	maxAlertPages = 10
	// likelyExploited is the EPSS probability, of an attack within 30 days, from which a vulnerability counts as exploited.
	likelyExploited = 0.5
	// lessUrgent is the key, within a repository, of the finding for all its less urgent packages.
	lessUrgent = "less-urgent"
)

const alertFields = `isArchived hasVulnerabilityAlertsEnabled vulnerabilityAlerts(states: OPEN, first: 100, after: $after) {
totalCount pageInfo { hasNextPage endCursor } nodes {
vulnerableManifestPath vulnerableRequirements dependencyScope dependencyRelationship dependabotUpdate { pullRequest { number state } }
securityVulnerability { severity package { ecosystem name } vulnerableVersionRange firstPatchedVersion { identifier } }
securityAdvisory { ghsaId summary classification epss { percentage }
vulnerabilities(first: 100) { nodes { package { ecosystem name } vulnerableVersionRange firstPatchedVersion { identifier } } } } } }`

type alertRepo struct {
	IsArchived                    bool
	HasVulnerabilityAlertsEnabled bool
	VulnerabilityAlerts           *struct {
		TotalCount int
		PageInfo   struct {
			HasNextPage bool
			EndCursor   string
		}
		Nodes []*depAlert
	}
}

type depAlert struct {
	VulnerableManifestPath string
	VulnerableRequirements string
	DependencyScope        string
	DependencyRelationship string
	DependabotUpdate       *struct {
		PullRequest *struct {
			Number int
			State  string
		}
	}
	SecurityVulnerability struct {
		Severity string
		packageRange
	}
	SecurityAdvisory struct {
		advisory
		Vulnerabilities struct{ Nodes []packageRange }
	}
}

type advisory struct {
	GhsaID, Summary, Classification string
	Epss                            *struct{ Percentage float64 }
}

type packageRange struct {
	Package                depPackage
	VulnerableVersionRange string
	FirstPatchedVersion    *struct{ Identifier string }
}

type depPackage struct{ Ecosystem, Name string }

var pipSeparators = regexp.MustCompile(`[-_.]+`)

// canonical is the one spelling of a package that has several. GitHub's own data has "Pillow" and "pillow". Only npm has
// packages whose names differ in case alone.
func (p depPackage) canonical() depPackage {
	switch p.Ecosystem {
	case "NPM":
		return p
	case "PIP":
		p.Name = pipSeparators.ReplaceAllString(p.Name, "-")
	case "ACTIONS":
		// An action can be a folder of its repository, and advisories are about the repository.
		if parts := strings.SplitN(p.Name, "/", 3); len(parts) == 3 {
			p.Name = parts[0] + "/" + parts[1]
		}
	}
	p.Name = strings.ToLower(p.Name)
	return p
}

func (r packageRange) versions() versionRange {
	out := versionRange{vulnerable: r.VulnerableVersionRange}
	if r.FirstPatchedVersion != nil {
		out.fixed = r.FirstPatchedVersion.Identifier
	}
	return out
}

// halt is why a scan asks GitHub nothing more, although it has not read everything. What it has read is still worth a report.
type halt struct {
	// err is what the scan returns when it has read nothing at all.
	err error
	why string
}

// haltedBy returns nil when the scan can go on after err. reading ends a little before ctx.
func haltedBy(ctx, reading context.Context, err error) *halt {
	switch {
	case errors.Is(err, ErrRateLimited):
		return &halt{err, rateLimitText(err)}
	case err != nil && reading.Err() != nil && ctx.Err() == nil:
		return &halt{&Error{Status: http.StatusServiceUnavailable, Code: "SCAN_TIMED_OUT", Message: "The scan took too long and was stopped. Nothing was recorded", Err: err}, "the scan ran out of time"}
	}
	return nil
}

func scanDeps(ctx context.Context, env Env) (Result, error) {
	reading := ctx
	if deadline, limited := ctx.Deadline(); limited {
		var stop func()
		reading, stop = context.WithDeadline(ctx, deadline.Add(-reportTime))
		defer stop()
	}
	var out Result
	var scans []*depScan
	var halted *halt
	for _, repo := range env.Repos {
		if repo.GitHub == "" {
			out.Gaps = append(out.Gaps, Gap{KeyPrefix: RepoKey(repo.Name) + "#", Why: repo.Name + " is not on GitHub, so its dependencies were not checked."})
			continue
		}
		s := &depScan{Env: env, result: &out, repo: repo.GitHub}
		if halted == nil {
			err := s.scan(reading)
			halted = haltedBy(ctx, reading, err)
			if errors.Is(err, ErrRequestLimit) {
				s.gap("The scan reached its limit of requests to GitHub before it had read all of " + s.repo + ".")
			} else if err != nil && halted == nil {
				return Result{}, err
			}
			if halted == nil {
				scans = append(scans, s)
				continue
			}
		}
		s.gap("The dependencies of " + s.repo + " were not all checked, because " + halted.why + ".")
		scans = append(scans, s)
	}
	answered, halted, err := matchAdvisories(ctx, reading, env, scans, halted)
	if err != nil {
		return Result{}, err
	}
	if halted != nil && !answered && !slices.ContainsFunc(scans, func(s *depScan) bool { return s.hasAlerts }) {
		return Result{}, halted.err
	}
	var found []vulnerablePackage
	for _, s := range scans {
		found = append(found, s.packages()...)
	}
	slices.SortStableFunc(found, vulnerablePackage.compare)
	others := map[string][]vulnerablePackage{}
	for _, p := range found {
		if p.severity().Rank() <= High.Rank() {
			out.Reports = append(out.Reports, p.report())
		} else {
			others[p.scan.repo] = append(others[p.scan.repo], p)
		}
	}
	for _, s := range scans {
		if len(others[s.repo]) > 0 {
			out.Reports = append(out.Reports, reportOthers(others[s.repo]))
		}
	}
	return out, nil
}

// depScan reads what is known of the dependencies of one repository.
type depScan struct {
	Env
	result *Result
	repo   string
	alerts []depAlert
	// listed are the packages of a repository whose alerts could not be read, from its lock files or else from GitHub's list.
	listed    []listedPackage
	fromFiles bool
	// hasAlerts is set when GitHub gave at least a part of the alerts, or said that there are none.
	hasAlerts bool
}

func (s *depScan) gap(why string) { s.gapFor("", why) }

// gapFor covers the packages whose name, with its ecosystem, starts with prefix.
func (s *depScan) gapFor(prefix, why string) {
	if gap := (Gap{KeyPrefix: RepoKey(s.repo) + "#" + prefix, Why: why}); !slices.Contains(s.result.Gaps, gap) {
		s.result.Gaps = append(s.result.Gaps, gap)
	}
}

func (s *depScan) page(name string) string { return "https://github.com/" + s.repo + "/" + name }

func (s *depScan) scan(ctx context.Context) error {
	owner, _, _ := strings.Cut(s.repo, "/")
	hidden := "The GitHub account may not see the Dependabot alerts of " + s.repo
	query := fmt.Sprintf("query ScanAlerts($after: String) {\nr: %s { %s }\n}", repositoryField(s.repo), alertFields)
	variables := map[string]any{}
	total := 0
	for range maxAlertPages {
		var data struct{ R *alertRepo }
		err := s.GitHub.Query(ctx, owner, query, variables, &data)
		var missing missingParts
		var partial *PartialError
		switch {
		case errors.As(err, &partial):
			missing = partial.Missing
		case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound):
			missing = missingParts{{Path: "r", Denied: true}}
		case err != nil:
			return err
		}
		denied := len(missing) > 0 && missing[0].Denied
		repo := cmp.Or(data.R, &alertRepo{HasVulnerabilityAlertsEnabled: true})
		page := repo.VulnerabilityAlerts
		switch {
		case repo.IsArchived:
			s.result.Skipped = append(s.result.Skipped, s.repo+" (archived)")
			return nil
		case page == nil && denied && missing[0].Path == "r":
			s.gap("The GitHub account cannot read " + s.repo + ".")
			return nil
		case denied && (page == nil || !repo.HasVulnerabilityAlertsEnabled):
			return s.readList(ctx, hidden)
		case !repo.HasVulnerabilityAlertsEnabled:
			return s.readList(ctx, "Dependabot alerts are off for "+s.repo)
		case page == nil:
			s.gap("GitHub did not answer for the Dependabot alerts of " + s.repo + ".")
			return nil
		case page.TotalCount == 0:
			return s.confirmNone(ctx, hidden)
		case len(missing) > 0 && !missing.only("dependabotUpdate"):
			s.gap("GitHub did not answer for some Dependabot alerts of " + s.repo + ".")
		}
		total, s.hasAlerts = page.TotalCount, true
		for _, alert := range page.Nodes {
			if alert != nil && alert.SecurityVulnerability.Package.Name != "" {
				s.alerts = append(s.alerts, *alert)
			}
		}
		if !page.PageInfo.HasNextPage {
			return nil
		}
		variables["after"] = page.PageInfo.EndCursor
	}
	s.gap(fmt.Sprintf("Only %d of the %d open Dependabot alerts of %s were read.", len(s.alerts), total, s.repo))
	return nil
}

// confirmNone asks again whether there are no alerts: GitHub gives an account that may not see them an empty list, and
// only refuses this way of asking.
func (s *depScan) confirmNone(ctx context.Context, hidden string) error {
	var alerts []struct{}
	_, err := s.GitHub.Get(ctx, "/repos/"+s.repo+"/dependabot/alerts", url.Values{"state": {"open"}, "per_page": {"1"}}, &alerts)
	switch {
	case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound):
		return s.readList(ctx, hidden)
	case err == nil && len(alerts) == 0:
		s.hasAlerts = true
	case err == nil:
		s.gap("GitHub did not list the Dependabot alerts of " + s.repo + ".")
	}
	return err
}

// vulnerablePackage is one package with all its alerts in one repository, the most urgent first.
type vulnerablePackage struct {
	depPackage
	scan   *depScan
	alerts []depAlert
	// updates are the versions to go to, the lowest first.
	updates []depUpdate
	// unfixed are the advisories that no version fixes yet.
	unfixed []string
}

// depUpdate is the smallest version from the installed ones up without any of the package's known vulnerabilities.
type depUpdate struct {
	from []string
	to   string
}

func (s *depScan) packages() []vulnerablePackage {
	var out []vulnerablePackage
	for _, alert := range s.alerts {
		id := alert.SecurityVulnerability.Package.canonical()
		i := slices.IndexFunc(out, func(p vulnerablePackage) bool { return p.depPackage == id })
		if i < 0 {
			i, out = len(out), append(out, vulnerablePackage{depPackage: id, scan: s})
		}
		out[i].alerts = append(out[i].alerts, alert)
	}
	for i := range out {
		p := &out[i]
		slices.SortFunc(p.alerts, func(a, b depAlert) int {
			return cmp.Or(slices.Compare(a.rank(), b.rank()), strings.Compare(a.SecurityAdvisory.GhsaID, b.SecurityAdvisory.GhsaID),
				strings.Compare(a.VulnerableManifestPath, b.VulnerableManifestPath), strings.Compare(a.VulnerableRequirements, b.VulnerableRequirements))
		})
		p.findUpdates()
	}
	return out
}

func (a depAlert) malware() bool { return a.SecurityAdvisory.Classification == "MALWARE" }

func (a depAlert) development() bool { return a.DependencyScope == "DEVELOPMENT" }

func (a depAlert) epss() float64 {
	if a.SecurityAdvisory.Epss == nil {
		return 0
	}
	return a.SecurityAdvisory.Epss.Percentage
}

func (a depAlert) exploited() bool { return a.malware() || a.epss() >= likelyExploited }

func (a depAlert) advisorySeverity() Severity {
	switch severity := Severity(strings.ToLower(a.SecurityVulnerability.Severity)); severity {
	case Critical, High, Low:
		return severity
	case Medium:
	}
	return Medium
}

func (a depAlert) rank() []int {
	return []int{yes(!a.malware()), yes(!a.exploited()), a.advisorySeverity().Rank(), yes(a.development())}
}

func yes(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (p vulnerablePackage) rank() []int {
	return append(p.alerts[0].rank(), yes(!p.fixable()), yes(p.transitive()))
}

// compare puts the most urgent first. GitHub's list of packages comes in another order each time, so equal ones go by name.
func (p vulnerablePackage) compare(q vulnerablePackage) int {
	return cmp.Or(slices.Compare(p.rank(), q.rank()), strings.Compare(p.Name, q.Name))
}

func (p vulnerablePackage) has(is func(depAlert) bool) bool { return slices.ContainsFunc(p.alerts, is) }

func (p vulnerablePackage) direct() bool {
	return p.has(func(a depAlert) bool { return a.DependencyRelationship == "DIRECT" })
}

// severity is that of the most urgent alert, or critical when it is likely exploited. It leaves out whether the package is for
// development only, which only the alerts know: a dismissed finding must not come back because they were switched off.
func (p vulnerablePackage) severity() Severity {
	if p.alerts[0].exploited() {
		return Critical
	}
	return p.alerts[0].advisorySeverity()
}

func (p vulnerablePackage) advisories() []depAlert {
	seen := map[string]bool{}
	return slices.DeleteFunc(slices.Clone(p.alerts), func(a depAlert) bool {
		known := seen[a.SecurityAdvisory.GhsaID]
		seen[a.SecurityAdvisory.GhsaID] = true
		return known
	})
}

func (p vulnerablePackage) fixable() bool {
	return len(p.updates) > 0 && len(p.unfixed) < len(p.advisories())
}

// findUpdates needs every range of every advisory, not only the one an alert is about: GitHub gives one alert for all
// installed versions in the same range, and a fix can lie in another vulnerable range.
func (p *vulnerablePackage) findUpdates() {
	ranges := map[string][]versionRange{}
	var all []versionRange
	for _, a := range p.alerts {
		id := a.SecurityAdvisory.GhsaID
		for _, r := range slices.Concat([]packageRange{a.SecurityVulnerability.packageRange}, a.SecurityAdvisory.Vulnerabilities.Nodes) {
			if v := r.versions(); r.Package.canonical() == p.depPackage && !slices.Contains(ranges[id], v) {
				ranges[id] = append(ranges[id], v)
				all = append(all, v)
			}
		}
	}
	for _, a := range p.alerts {
		installed, version := a.installed()
		if version == "" || slices.ContainsFunc(p.updates, func(u depUpdate) bool { return slices.Contains(u.from, installed) }) {
			continue
		}
		to := firstSafe(version, all)
		if to == installed {
			continue
		}
		i := slices.IndexFunc(p.updates, func(u depUpdate) bool { return u.to == to })
		if i < 0 {
			i, p.updates = len(p.updates), append(p.updates, depUpdate{to: to})
		}
		p.updates[i].from = append(p.updates[i].from, installed)
	}
	for _, u := range p.updates {
		slices.SortFunc(u.from, compareVersions)
	}
	slices.SortFunc(p.updates, func(a, b depUpdate) int { return compareVersions(a.to, b.to) })
	for _, a := range p.advisories() {
		id := a.SecurityAdvisory.GhsaID
		open := func(r versionRange) bool {
			return r.fixed == "" && slices.ContainsFunc(p.updates, func(u depUpdate) bool { return r.has(u.to) })
		}
		own := func(b depAlert) bool {
			return b.SecurityAdvisory.GhsaID == id && b.SecurityVulnerability.FirstPatchedVersion == nil
		}
		if p.has(own) || slices.ContainsFunc(ranges[id], open) {
			p.unfixed = append(p.unfixed, id)
		}
	}
}

// installed returns what the manifest asks for, and the version to look for a fix from: that one, or, when the manifest
// does not name one version, the one that fixes this alert.
func (a depAlert) installed() (asked, from string) {
	own := a.SecurityVulnerability.versions()
	if exact := exactVersion.FindStringSubmatch(a.VulnerableRequirements); exact != nil {
		if asked = CleanText(exact[1], 40); own.has(asked) {
			return asked, asked
		}
		return asked, own.fixed
	}
	return CleanText(a.VulnerableRequirements, 40), own.fixed
}

func (p vulnerablePackage) report() Report {
	worst, advisories := p.alerts[0], p.advisories()
	name, repo := p.shortName(), p.scan.repo
	out := Report{Key: RepoKey(repo) + "#" + p.key(), Severity: p.severity(), URL: "https://github.com/advisories/" + worst.SecurityAdvisory.GhsaID}
	if p.scan.listed == nil {
		out.URL = p.scan.page("security/dependabot?q=" + url.QueryEscape("is:open package:"+worst.SecurityVulnerability.Package.Name))
	}
	ids := make([]string, 0, len(advisories))
	for _, a := range advisories {
		ids = append(ids, a.SecurityAdvisory.GhsaID)
	}
	out.Facts = ids

	severity := string(worst.advisorySeverity())
	switch n := len(advisories); {
	case worst.malware():
		out.Title = repo + ": " + name + " is malware"
	case n == 1:
		out.Title = fmt.Sprintf("%s: %s has a known vulnerability, %s", repo, name, severity)
	default:
		out.Title = fmt.Sprintf("%s: %s has %d known vulnerabilities, the worst %s", repo, name, n, severity)
	}
	if !worst.malware() && worst.exploited() {
		out.Title += ", likely to be exploited"
	}
	switch {
	case worst.malware():
		out.Kinds = []string{"dependency.malware"}
	case out.Severity == Critical:
		// Also high, so that a dismissed one does not come back once only high ones are left.
		out.Kinds = []string{"dependency.critical", "dependency.high"}
	default:
		out.Kinds = []string{"dependency.high"}
	}
	out.Detail = p.where() + " " + p.describe(advisories)
	out.Action = p.action()
	return out
}

// where says in which files the package is and what for, as far as GitHub knows.
func (p vulnerablePackage) where() string {
	from := ""
	switch {
	case p.direct():
		from = " A direct dependency."
	case p.transitive():
		from = " Brought in by other packages."
	}
	if p.scan.listed != nil && !p.scan.fromFiles {
		return "From GitHub's list of packages: not known in which file, or whether for development only." + from
	}
	var files []string
	for _, a := range p.alerts {
		if file := CleanText(a.VulnerableManifestPath, 80); !slices.Contains(files, file) {
			files = append(files, file)
		}
	}
	use := "Not known whether for development only"
	runtime, development := p.has(func(a depAlert) bool { return a.DependencyScope == "RUNTIME" }), p.has(depAlert.development)
	switch {
	case runtime && development:
		use = "Used at run time and for development"
	case runtime:
		use = "Used at run time"
	case development:
		use = "Used for development only"
	}
	return "In " + listed(files, 3) + ". " + use + "." + from
}

func (p vulnerablePackage) transitive() bool {
	return !p.has(func(a depAlert) bool { return a.DependencyRelationship != "TRANSITIVE" })
}

func (p vulnerablePackage) describe(advisories []depAlert) string {
	named := advisories[:min(len(advisories), 3)]
	lines := make([]string, 0, len(named))
	for _, a := range named {
		line := a.SecurityAdvisory.GhsaID + " " + string(a.advisorySeverity())
		if a.exploited() && !a.malware() {
			line += fmt.Sprintf(", %.0f%% likely to be exploited within 30 days", 100*a.epss())
		}
		lines = append(lines, line+` "`+CleanText(strings.ReplaceAll(a.SecurityAdvisory.Summary, `"`, "'"), 70)+`"`)
	}
	text := strings.Join(lines, "; ")
	if rest := len(advisories) - len(lines); rest > 0 {
		text += fmt.Sprintf("; %d more", rest)
	}
	return text + "."
}

func (p vulnerablePackage) action() string {
	if p.alerts[0].malware() {
		return "Tell the user now: remove it, and replace every password and key on the machines that installed it."
	}
	var out string
	switch n := len(p.unfixed); {
	case !p.fixable():
		return "No version fixes it yet. Ask the user whether to replace it or wait."
	case n > 0:
		out = fmt.Sprintf("Have a worker update %s. No fix yet for %d of its vulnerabilities.", p.updateText(), n)
	default:
		out = fmt.Sprintf("Have a worker update %s.", p.updateText())
	}
	if p.transitive() {
		out += " It comes with other packages, so update those or the lock file."
	}
	var prs []string
	for _, a := range p.alerts {
		if a.DependabotUpdate == nil || a.DependabotUpdate.PullRequest == nil || a.DependabotUpdate.PullRequest.State != "OPEN" {
			continue
		}
		if pr := fmt.Sprintf("#%d", a.DependabotUpdate.PullRequest.Number); !slices.Contains(prs, pr) {
			prs = append(prs, pr)
		}
	}
	if len(prs) > 0 {
		out += " Dependabot has already opened " + listed(prs, 3) + "."
	}
	return out
}

// updateText is such as "undici 6.27.0 to 6.29.1 or later, 7.25.0, 7.27.2 to 7.29.0 or later". Advisories do not say which
// releases their authors withdrew.
func (p vulnerablePackage) updateText() string {
	name := p.shortName()
	if !p.fixable() {
		return name + " (no fix yet)"
	}
	var steps []string
	for _, u := range p.updates {
		step := "to " + CleanText(u.to, 40) + " or later"
		if from := strings.TrimSpace(listed(u.from, 3)); from != "" {
			step = from + " " + step
		}
		steps = append(steps, step)
	}
	return name + " " + listed(steps, 3)
}

// key names the package within its repository. It ends with a character that no name has at its end, so that a gap for one
// package does not cover those whose names start the same.
func (p depPackage) key() string { return strings.ToLower(p.Ecosystem) + ":" + p.Name + "@" }

// shortName is the package as GitHub spells it.
func (p vulnerablePackage) shortName() string {
	return CleanText(p.alerts[0].SecurityVulnerability.Package.Name, 80)
}

// reportOthers is one finding for the packages of a repository without a critical or high vulnerability. It has no facts,
// or every new advisory would bring it back after a dismissal.
func reportOthers(packages []vulnerablePackage) Report {
	s := packages[0].scan
	noun := "packages have"
	if len(packages) == 1 {
		noun = "package has"
	}
	updates := make([]string, 0, len(packages))
	for _, p := range packages {
		updates = append(updates, p.updateText())
	}
	action := "Have one worker update them together."
	if !slices.ContainsFunc(packages, vulnerablePackage.fixable) {
		action = "No version fixes this yet, so there is nothing to do."
	}
	page := "network/dependencies"
	if s.fromFiles {
		page = "tree/HEAD"
	} else if s.listed == nil {
		page = "security/dependabot"
	}
	return Report{
		Key: RepoKey(s.repo) + "#" + lessUrgent, Kinds: []string{"dependency.less_urgent"}, Severity: packages[0].severity(), URL: s.page(page),
		Title:  fmt.Sprintf("%s: %d %s only medium or low known vulnerabilities", s.repo, len(packages), noun),
		Detail: "To update: " + listed(updates, 8) + ".", Action: action,
	}
}
