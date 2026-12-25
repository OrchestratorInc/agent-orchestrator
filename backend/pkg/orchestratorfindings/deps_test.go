package orchestratorfindings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func depsAlert(pkg, severity, advisory string) depAlert {
	var a depAlert
	a.VulnerableManifestPath, a.VulnerableRequirements = "package-lock.json", "1.0.0"
	a.DependencyScope, a.DependencyRelationship = "RUNTIME", "DIRECT"
	a.SecurityAdvisory.GhsaID = advisory
	a.SecurityVulnerability.Severity = severity
	a.SecurityVulnerability.packageRange = packageRange{Package: depPackage{"NPM", pkg}, VulnerableVersionRange: "< 1.0.1",
		FirstPatchedVersion: &struct{ Identifier string }{"1.0.1"}}
	return a
}

func TestDepsRank(t *testing.T) {
	alert := func(pkg, severity string, change func(*depAlert)) depAlert {
		a := depsAlert(pkg, severity, "GHSA-"+pkg)
		change(&a)
		return a
	}
	development := func(a *depAlert) { a.DependencyScope = "DEVELOPMENT" }
	likely := func(a *depAlert) { a.SecurityAdvisory.Epss = &struct{ Percentage float64 }{likelyExploited} }
	noFix := func(a *depAlert) { a.SecurityVulnerability.FirstPatchedVersion = nil }
	transitive := func(a *depAlert) { a.DependencyRelationship = "TRANSITIVE" }
	as := func(*depAlert) {}
	// Names run against the order, so that none is there by its name.
	want := []struct {
		alert    depAlert
		severity Severity
	}{
		{alert("z-malware", "LOW", func(a *depAlert) { a.SecurityAdvisory.Classification = "MALWARE"; development(a); noFix(a) }), Critical},
		{alert("y-likely-critical", "CRITICAL", likely), Critical},
		{alert("x-likely-low", "LOW", func(a *depAlert) { likely(a); development(a) }), Critical},
		{alert("w-critical", "CRITICAL", as), Critical},
		{alert("v-critical-dev", "CRITICAL", development), Critical},
		{alert("u-high", "HIGH", as), High},
		{alert("t-high-transitive", "HIGH", transitive), High},
		{alert("s-high-no-fix", "HIGH", noFix), High},
		{alert("r-high-no-fix-transitive", "HIGH", func(a *depAlert) { noFix(a); transitive(a) }), High},
		{alert("q-high-dev", "HIGH", development), High},
		{alert("p-medium", "MODERATE", as), Medium},
		{alert("o-new-severity", "SEVERE", transitive), Medium},
		{alert("n-low", "LOW", as), Low},
		{alert("m-low-dev", "LOW", development), Low},
	}
	s := depScan{repo: "acme/web"}
	for i := range want {
		s.alerts = append(s.alerts, want[len(want)-1-i].alert)
	}
	got := s.packages()
	slices.SortStableFunc(got, vulnerablePackage.compare)
	last := 0
	for i, p := range got {
		w := want[i]
		if name := w.alert.SecurityVulnerability.Package.Name; p.Name != name {
			t.Errorf("%d is %s, want %s", i, p.Name, name)
		}
		if p.severity() != w.severity {
			t.Errorf("%s is %s, want %s", p.Name, p.severity(), w.severity)
		}
		if p.severity().Rank() < last {
			t.Errorf("%s would move up in the inbox, which ranks by severity", p.Name)
		}
		last = p.severity().Rank()
	}
}

// depsGitHub answers with the same alerts for every repository, or, with listed, with alerts that are off, a list of packages
// and the same advisories for every package.
type depsGitHub struct {
	alerts     []depAlert
	listed     []string
	advisories []packageAdvisory
	more       bool
	// answer is called with the number of each query about advisories, and returns its error.
	answer func(ctx context.Context, n int) error

	mu             sync.Mutex
	asked, queries int
}

func (g *depsGitHub) count(n *int) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	*n++
	return *n
}

func reencode(out any, in map[string]any) error {
	b, err := json.Marshal(in)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

func (g *depsGitHub) Get(_ context.Context, _ string, _ url.Values, out any) (bool, error) {
	g.count(&g.asked)
	packages := []any{map[string]any{"SPDXID": "root", "name": "web"}}
	for _, name := range g.listed {
		version := "1.0.0"
		if unpinned, ok := strings.CutSuffix(name, "@latest"); ok {
			name, version = unpinned, ""
		}
		packages = append(packages, map[string]any{"SPDXID": name, "name": name, "versionInfo": version,
			"externalRefs": []any{map[string]any{"referenceType": "purl", "referenceLocator": "pkg:npm/" + name + "@1.0.0"}}})
	}
	return false, reencode(out, map[string]any{"sbom": map[string]any{"packages": packages,
		"relationships": []any{map[string]any{"spdxElementId": "document", "relatedSpdxElement": "root", "relationshipType": "DESCRIBES"}}}})
}

func (g *depsGitHub) Query(ctx context.Context, _, query string, _ map[string]any, out any) error {
	g.count(&g.asked)
	page := map[string]any{"hasNextPage": g.more, "endCursor": "next"}
	if strings.HasPrefix(query, "query ScanAlerts") {
		return reencode(out, map[string]any{"r": map[string]any{"hasVulnerabilityAlertsEnabled": g.listed == nil,
			"vulnerabilityAlerts": map[string]any{"totalCount": 5000, "pageInfo": page, "nodes": g.alerts}}})
	}
	if g.answer != nil {
		if err := g.answer(ctx, g.count(&g.queries)); err != nil {
			return err
		}
	}
	data := map[string]any{}
	for i := range strings.Count(query, "securityVulnerabilities(") {
		data[fmt.Sprintf("a%d", i)] = map[string]any{"pageInfo": page, "nodes": g.advisories}
	}
	return reencode(out, data)
}

func TestDismissedDependencyComesBackOnlyForSomethingNew(t *testing.T) {
	now := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	inbox := &Inbox{}
	record := func(alerts ...depAlert) map[string]Finding {
		now = now.Add(time.Hour)
		report, err := depsScan.run(t.Context(), Env{Now: now, Repos: []Repo{{GitHub: "Acme/Web"}}, GitHub: &depsGitHub{alerts: alerts}})
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]Finding{}
		for _, f := range inbox.Record(now, report.Look()).Findings {
			out[f.Key] = f
		}
		return out
	}
	const parser, others = "acme/web#npm:parser@", "acme/web#less-urgent"
	high, medium := depsAlert("parser", "HIGH", "GHSA-1"), depsAlert("logger", "MODERATE", "GHSA-2")
	first := record(high, medium)
	for _, key := range []string{parser, others} {
		if _, err := inbox.Dismiss(now, first[key].ID, "user", "Not now"); err != nil {
			t.Fatalf("%s: %v", key, err)
		}
	}
	elsewhere := high
	elsewhere.VulnerableManifestPath = "docs/package-lock.json"
	again := record(high, elsewhere, medium, depsAlert("router", "MODERATE", "GHSA-3"))
	if again[parser].Status != Dismissed || again[others].Status != Dismissed {
		t.Errorf("the same vulnerabilities came back: %s is %s, %s is %s", parser, again[parser].Status, others, again[others].Status)
	}
	again = record(high, depsAlert("parser", "LOW", "GHSA-4"), medium)
	if again[parser].Status != Open || again[others].Status != Dismissed {
		t.Errorf("after a new advisory %s is %s and %s is %s", parser, again[parser].Status, others, again[others].Status)
	}
}

func depsAdvisory(name, severity, id string) packageAdvisory {
	a := depsAlert(name, severity, id)
	out := packageAdvisory{packageRange: a.SecurityVulnerability.packageRange, Severity: severity}
	out.Advisory.advisory = a.SecurityAdvisory.advisory
	return out
}

func TestDependencyWithAnUnknownVersionStaysOpen(t *testing.T) {
	now := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	inbox := &Inbox{}
	for i, github := range []*depsGitHub{
		{alerts: []depAlert{depsAlert("parser", "HIGH", "GHSA-1"), depsAlert("parser-extra", "HIGH", "GHSA-2"), depsAlert("logger", "MODERATE", "GHSA-3")}},
		{listed: []string{"parser@latest", "logger@latest"}, advisories: []packageAdvisory{depsAdvisory("parser", "HIGH", "GHSA-1"), depsAdvisory("logger", "MODERATE", "GHSA-3")}},
	} {
		at := now.Add(time.Duration(i) * time.Hour)
		report, err := depsScan.run(t.Context(), Env{Now: at, Repos: []Repo{{GitHub: "acme/web"}}, GitHub: github})
		if err != nil {
			t.Fatal(err)
		}
		inbox.Record(at, report.Look())
	}
	status := map[string]Status{}
	for _, f := range inbox.Findings {
		status[f.Key] = f.Status
	}
	want := map[string]Status{"acme/web#npm:parser@": Open, "acme/web#npm:parser-extra@": Done, "acme/web#less-urgent": Open}
	if !maps.Equal(status, want) {
		t.Errorf("%v, want %v", status, want)
	}
}

func TestDismissedDependencyStaysDismissedWhenTheSourceChanges(t *testing.T) {
	now := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	development := func(name, severity, id string) depAlert {
		a := depsAlert(name, severity, id)
		a.DependencyScope = "DEVELOPMENT"
		return a
	}
	alerts := &depsGitHub{alerts: []depAlert{development("parser", "CRITICAL", "GHSA-1"), development("linter", "HIGH", "GHSA-2"), development("logger", "MODERATE", "GHSA-3")}}
	list := &depsGitHub{listed: []string{"parser", "linter", "logger"},
		advisories: []packageAdvisory{depsAdvisory("parser", "CRITICAL", "GHSA-1"), depsAdvisory("linter", "HIGH", "GHSA-2"), depsAdvisory("logger", "MODERATE", "GHSA-3")}}
	for name, sources := range map[string][]*depsGitHub{"alerts, then the list": {alerts, list}, "the list, then alerts": {list, alerts}} {
		inbox := &Inbox{}
		for i, github := range sources {
			at := now.Add(time.Duration(i) * time.Hour)
			report, err := depsScan.run(t.Context(), Env{Now: at, Repos: []Repo{{GitHub: "acme/web"}}, GitHub: github})
			if err != nil || !report.Complete || len(report.Findings) != 3 {
				t.Fatalf("%s: %+v, %v", name, report, err)
			}
			recorded := inbox.Record(at, report.Look())
			if i > 0 && (recorded.New > 0 || recorded.Returned > 0) {
				t.Errorf("%s: %d new and %d back again", name, recorded.New, recorded.Returned)
			}
			for _, f := range recorded.Findings {
				if i == 0 {
					if _, err := inbox.Dismiss(at, f.ID, "user", "Not now"); err != nil {
						t.Fatal(err)
					}
				}
			}
		}
	}
}

func TestCanonicalPackage(t *testing.T) {
	for _, tc := range []struct{ ecosystem, name, want string }{
		{"NPM", "JSONStream", "JSONStream"}, {"PIP", "Flask_Admin..x", "flask-admin-x"}, {"NUGET", "Newtonsoft.Json", "newtonsoft.json"},
		{"ACTIONS", "github/codeql-action/init", "github/codeql-action"}, {"ACTIONS", "Actions/Checkout", "actions/checkout"},
		{"GO", "github.com/Acme/web/v2", "github.com/acme/web/v2"},
	} {
		if got := (depPackage{tc.ecosystem, tc.name}).canonical().Name; got != tc.want {
			t.Errorf("%s is %s, want %s", tc.name, got, tc.want)
		}
	}
}

func TestDepsStopsAtItsLimits(t *testing.T) {
	var repos []Repo
	for i := range 40 {
		repos = append(repos, Repo{GitHub: fmt.Sprintf("acme/web%d", i)})
	}
	var many []string
	for i := range 2500 {
		many = append(many, fmt.Sprintf("package-%d", i))
	}
	soon, cancel := context.WithTimeout(t.Context(), reportTime+lastAsk/2)
	defer cancel()
	alerts := []depAlert{depsAlert("package-1", "HIGH", "GHSA-1")}
	for name, tc := range map[string]struct {
		ctx             context.Context
		github          *depsGitHub
		asked, findings int
	}{
		"alerts without end":         {t.Context(), &depsGitHub{alerts: alerts, more: true}, depsScan.MaxRequests, depsScan.MaxRequests / maxAlertPages},
		"advisories without end":     {t.Context(), &depsGitHub{listed: many[:1], more: true}, depsScan.MaxRequests, 0},
		"more packages than fit":     {t.Context(), &depsGitHub{listed: many}, depsScan.MaxRequests, 0},
		"GitHub fails for each":      {t.Context(), &depsGitHub{listed: many[:150], answer: func(context.Context, int) error { return errors.New("bad gateway") }}, 40*2 + 2 + 8, 0},
		"no time left for a request": {soon, &depsGitHub{listed: many[:10]}, 40 * 2, 0},
	} {
		t.Run(name, func(t *testing.T) {
			report, err := depsScan.run(tc.ctx, Env{Repos: repos, GitHub: tc.github})
			if err != nil {
				t.Fatal(err)
			}
			if tc.github.asked != tc.asked || len(report.Findings) != tc.findings {
				t.Errorf("%d requests and %d findings, want %d and %d", tc.github.asked, len(report.Findings), tc.asked, tc.findings)
			}
			for _, repo := range repos {
				if !slices.ContainsFunc(report.Gaps, func(g Gap) bool { return strings.HasPrefix(RepoKey(repo.GitHub)+"#npm:package-1@", g.KeyPrefix) }) {
					t.Errorf("no gap for %s, which was not read to the end", repo.GitHub)
				}
			}
		})
	}
}

// filesGitHub has 20 lock files in each repository, each with a package of its own, and no list of packages.
type filesGitHub struct {
	*depsGitHub
	takes time.Duration
}

func (g filesGitHub) Get(_ context.Context, path string, _ url.Values, out any) (bool, error) {
	g.count(&g.asked)
	time.Sleep(g.takes)
	_, sha, isBlob := strings.Cut(path, "/git/blobs/")
	switch {
	case isBlob:
		return false, reencode(out, map[string]any{"content": []byte(sha + "==1.0.0")})
	case strings.Contains(path, "/git/trees/"):
		var files []any
		for i := range maxLockFiles {
			files = append(files, map[string]any{"path": fmt.Sprintf("requirements-%02d.txt", i), "type": "blob", "sha": fmt.Sprintf("package-%d", i)})
		}
		return false, reencode(out, map[string]any{"tree": files})
	}
	return false, ErrNotFound
}

func TestLockFilesLeaveRoomForQuestions(t *testing.T) {
	var repos []Repo
	for i := range 6 {
		repos = append(repos, Repo{GitHub: fmt.Sprintf("acme/web%d", i)})
	}
	known := depsAdvisory("package-3", "HIGH", "GHSA-1")
	known.Package.Ecosystem = "PIP"
	for name, takes := range map[string]time.Duration{"requests": 0, "time": time.Second} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
				defer cancel()
				github := &depsGitHub{listed: []string{}, advisories: []packageAdvisory{known}}
				report, err := depsScan.run(ctx, Env{Repos: repos, GitHub: filesGitHub{github, takes}})
				if err != nil {
					t.Fatal(err)
				}
				if len(report.Findings) == 0 || !slices.ContainsFunc(report.Gaps, func(g Gap) bool { return strings.Contains(g.Why, "no time or requests left") }) {
					t.Errorf("%d findings, gaps %+v", len(report.Findings), report.Gaps)
				}
			})
		})
	}
}

func TestDepsAsksTogether(t *testing.T) {
	var listed []string
	var advisories []packageAdvisory
	for i := range 1500 {
		listed = append(listed, fmt.Sprintf("package-%d", i))
		if i%70 == 0 {
			advisories = append(advisories, depsAdvisory(listed[i], []string{"CRITICAL", "HIGH", "LOW"}[i%3], fmt.Sprintf("GHSA-%d", i)))
		}
	}
	var first string
	var running, most atomic.Int64
	for range 10 {
		// GitHub gives its list in another order each time, and the answers come in any order.
		rand.Shuffle(len(listed), func(i, j int) { listed[i], listed[j] = listed[j], listed[i] })
		github := &depsGitHub{listed: listed, advisories: advisories, answer: func(context.Context, int) error {
			now := running.Add(1)
			defer running.Add(-1)
			for seen := most.Load(); now > seen; seen = most.Load() {
				if most.CompareAndSwap(seen, now) {
					break
				}
			}
			time.Sleep(rand.N(3 * time.Millisecond))
			return nil
		}}
		report, err := depsScan.run(t.Context(), Env{Repos: []Repo{{GitHub: "acme/web"}}, GitHub: github})
		if err != nil {
			t.Fatal(err)
		}
		got, err := json.Marshal(report)
		if err != nil {
			t.Fatal(err)
		}
		if first == "" {
			first = string(got)
		}
		if string(got) != first || !report.Complete || len(report.Findings) < 10 {
			t.Fatalf("not the same each time:\n%s\n%s", first, got)
		}
	}
	if n := most.Load(); n != maxTogether {
		t.Errorf("%d queries at once, want %d", n, maxTogether)
	}
}

func TestDepsKeepsWhatItReadBeforeALimit(t *testing.T) {
	now := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	var listed []string
	for i := range 3000 {
		listed = append(listed, fmt.Sprintf("package-%d", i))
	}
	advisories := []packageAdvisory{depsAdvisory("package-5", "HIGH", "GHSA-1"), depsAdvisory("package-2995", "HIGH", "GHSA-2")}
	limited := func(context.Context) error { return &RateLimitedError{ResetAt: now.Add(5 * time.Minute)} }
	hangs := func(ctx context.Context) error {
		<-ctx.Done()
		return ctx.Err()
	}
	for name, tc := range map[string]struct {
		// after is how many queries GitHub answers before it stops.
		after     int
		stops     func(ctx context.Context) error
		why, code string
	}{
		"a rate limit":              {after: 9, stops: limited, why: "because GitHub allows no more reads until 09:05 UTC."},
		"time":                      {after: 9, stops: hangs, why: "because the scan ran out of time."},
		"a rate limit at the start": {stops: limited, code: "GITHUB_RATE_LIMITED"},
		"time at the start":         {stops: hangs, code: "SCAN_TIMED_OUT"},
		"a sign-out":                {after: 9, stops: func(context.Context) error { return ErrSignedOut }, code: "GITHUB_SIGNED_OUT"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				inbox := &Inbox{}
				env := Env{Now: now, Repos: []Repo{{GitHub: "acme/web"}}}
				env.GitHub = &depsGitHub{listed: listed, advisories: advisories}
				all, err := depsScan.run(t.Context(), env)
				if err != nil || len(all.Findings) != 2 {
					t.Fatalf("%+v, %v", all, err)
				}
				inbox.Record(now, all.Look())

				ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
				defer cancel()
				github := &depsGitHub{listed: listed, advisories: advisories, answer: func(ctx context.Context, n int) error {
					if n > tc.after {
						return tc.stops(ctx)
					}
					time.Sleep(time.Second)
					return nil
				}}
				env.Now, env.GitHub = now.Add(time.Hour), github
				report, err := depsScan.run(ctx, env)
				if ctx.Err() != nil {
					t.Error("no time is left for the report")
				}
				if most := tc.after + maxTogether; github.queries > most {
					t.Errorf("%d queries, want at most %d: none after a refusal", github.queries, most)
				}
				if tc.code != "" {
					var refused *Error
					if !errors.As(err, &refused) || refused.Code != tc.code {
						t.Fatalf("%v, want %s", err, tc.code)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				if len(report.Findings) != 1 || report.Complete || !strings.HasSuffix(report.Gaps[0].Why, tc.why) || !strings.Contains(report.Gaps[0].Why, "only 900 of the 3000") {
					t.Errorf("%+v", report)
				}
				if got := inbox.Record(env.Now, report.Look()); got.Closed != 0 {
					t.Errorf("%d findings closed that were not checked", got.Closed)
				}
			})
		})
	}
}

func TestCompareVersions(t *testing.T) {
	// Each is lower than the next.
	for _, ascending := range [][]string{
		{"0.0.1", "0.9", "0.10.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10", "2"},
		{"1.0.0-canary.3", "1.0.0", "1.0.0.1", "1.0.0.2"},
		{"2.0.dev3", "2.0a1", "2.0b2", "2.0rc1", "2.0", "2.0.post1", "2.0.1"},
		{"5.2.4.rc1", "5.2.4", "5.2.4.3", "5.2.5"},
		{"9.4.50.v20221201", "9.4.51.v20230217"},
		{"v0.0.0-20230101000000-abcdef123456", "v0.0.0-20240101000000-012345abcdef", "v0.0.1", "v1.2.3-0.20230101000000-abcdef123456", "v1.2.3"},
		{"31.1-jre", "32.0.0-android", "32.0.1-jre"},
		{"99999999999999999999", "100000000000000000000"},
	} {
		for i := range ascending[1:] {
			if low, high := ascending[i], ascending[i+1]; compareVersions(low, high) >= 0 || compareVersions(high, low) <= 0 {
				t.Errorf("%s must come before %s", low, high)
			}
		}
	}
	for _, same := range [][2]string{{"1.0", "1.0.0"}, {"v1.2.3", "1.2.3"}, {"4.1.0.Final", "4.1.0"}, {"1.2.3+build.5", "1.2.3"}, {"", "0"}} {
		if compareVersions(same[0], same[1]) != 0 {
			t.Errorf("%q and %q are the same", same[0], same[1])
		}
	}
}

func TestVersionRange(t *testing.T) {
	for _, tc := range []struct {
		version, vulnerable string
		want                bool
	}{
		{"7.0.9", ">= 7.0.0, < 7.1.0", true}, {"7.0.0", ">= 7.0.0, < 7.1.0", true}, {"7.1.0", ">= 7.0.0, < 7.1.0", false}, {"6.9.9", ">= 7.0.0, < 7.1.0", false},
		{"2.0.1", "<= 2.0.1", true}, {"2.0.2", "<= 2.0.1", false}, {"6.0.6", "= 6.0.6", true}, {"6.0.7", "= 6.0.6", false}, {"1.0.0", "> 1.0", false},
		{"1.0.1", "> 1.0", true}, {"1.0.0", ">= 0", true}, {"1.0.0", "", false}, {"1.0.0", "about 1.0", false},
	} {
		if got := (versionRange{vulnerable: tc.vulnerable}).has(tc.version); got != tc.want {
			t.Errorf("%s in %q: %v", tc.version, tc.vulnerable, got)
		}
	}
	for vulnerable, readable := range map[string]bool{
		"< 2.0": true, ">= 1.0.0-alpha.1, < 2.0.0+build": true, "= v1.0": true, ">=1,<2": false, "": false, "all": false, "< 2.0 || > 3": false, "< x": false, "!= 1.0": false,
	} {
		if got := (versionRange{vulnerable: vulnerable}).readable(); got != readable {
			t.Errorf("%q readable: %v", vulnerable, got)
		}
	}
	for _, tc := range []struct {
		vulnerable, from string
		ended            bool
	}{{"< 2.0", "2.0", true}, {"< 2.0", "1.9", false}, {"<= 2.0", "2.0", false}, {"<= 2.0", "2.1", true}, {">= 1.0", "3.0", false}, {">= 1.0, < 2.0", "2.5", true}, {"= 1.0", "1.0", false}, {"= 1.0", "1.1", true}} {
		if got := (versionRange{vulnerable: tc.vulnerable}).endsBefore(tc.from); got != tc.ended {
			t.Errorf("%q ends before %s: %v", tc.vulnerable, tc.from, got)
		}
	}
}

func TestFirstSafe(t *testing.T) {
	ranges := []versionRange{{"< 6.3.0", "6.3.0"}, {">= 8.0.0, < 8.0.2", "8.0.2"}, {"< 8.0.0", "8.0.0"}, {"<= 3.0.0", ""}, {">= 9.0.0", "9.0.0"}}
	for installed, want := range map[string]string{"1.0.0": "8.0.2", "6.3.0": "8.0.2", "8.0.1": "8.0.2", "8.0.2": "8.0.2", "9.0.0": "9.0.0"} {
		if got := firstSafe(installed, ranges); got != want {
			t.Errorf("from %s: %s, want %s", installed, got, want)
		}
	}
}
