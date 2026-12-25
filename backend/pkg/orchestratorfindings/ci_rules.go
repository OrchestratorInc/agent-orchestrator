package orchestratorfindings

import (
	"cmp"
	"fmt"
	"maps"
	"math"
	"net/url"
	"slices"
	"strings"
	"time"
)

// What it takes to be a finding. The severities are fixed: a dismissed finding comes back when its severity rises, and
// none of these gets worse because a number moved.
const (
	// ciFlakyCommits is on how many commits a job must have failed and passed.
	ciFlakyCommits = 2
	// ciBrokenPlaces is in how many pull requests or commits of the default branch a job must have failed.
	ciBrokenPlaces = 5
	// ciTogether is how many jobs of a workflow may have the same problem at once. More have one cause and are one finding.
	ciTogether = 3
	// ciWaste and ciWastePercent are how much of a workflow's time a reason must waste.
	ciWaste        = time.Hour
	ciWastePercent = 10
	// ciSlowCommits is how many commits the wait of pull requests is worked out from.
	ciSlowCommits    = 10
	ciSlowWait       = 10 * time.Minute
	ciSlowGain       = 5 * time.Minute
	ciSlowGainOfWait = 5
)

// jobName names a job, a matrix variant or a whole matrix in a workflow file, or with an empty job all of them.
type jobName struct{ workflow, job string }

func (n jobName) group() jobName {
	return jobName{n.workflow, jobGroup(n.job)}
}

// keyOf names a problem of n. Names that look the same once cleaned share it.
func (s *ciRepo) keyOf(problem string, n jobName) string {
	key := s.key + "#" + problem + ":" + CleanText(n.workflow, 100)
	if n.job != "" {
		key += ":" + CleanText(n.job, 100)
	}
	return key
}

func (s *ciRepo) title(workflow, what string) string {
	return s.name + " " + CleanText(workflow, 40) + ": " + what
}

func jobQuoted(name string) string {
	return `"` + cmp.Or(CleanText(strings.ReplaceAll(name, `"`, "'"), 60), "unnamed") + `"`
}

// follows reports whether the job began after another one of its run had failed or was cancelled, and was not running
// again. Its failure may only repeat that, as in a job that sums up the others.
func (r *ciRun) follows(job *ciJob) bool {
	return slices.ContainsFunc(r.jobs, func(other *ciJob) bool {
		return other.name != job.name && !other.passed() && !other.end.After(job.start) &&
			!slices.ContainsFunc(r.jobs, func(again *ciJob) bool {
				return again.name == other.name && !again.start.Before(other.end) && again.start.Before(job.end)
			})
	})
}

// repeated is how long the run's jobs took after the first time each ran.
func (r *ciRun) repeated() time.Duration {
	first := map[string]time.Time{}
	for _, job := range r.jobs {
		if start, ok := first[job.name]; !ok || job.start.Before(start) {
			first[job.name] = job.start
		}
	}
	var total time.Duration
	for _, job := range r.jobs {
		if job.start.After(first[job.name]) && !r.shares(job.name) {
			total += job.took()
		}
	}
	return total
}

func (r *ciRun) minutesAfter(t time.Time) time.Duration {
	var total time.Duration
	for _, job := range r.jobs {
		if start := maxTime(job.start, t); job.end.After(start) {
			total += job.end.Sub(start)
		}
	}
	return total
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// ciTry is what a job did on one piece of code.
type ciTry struct {
	run    *ciRun
	passed bool
	// failure is the job's latest failure of its own.
	failure *ciJob
	took    time.Duration
}

func (t *ciTry) flaky() bool {
	return t.passed && t.failure != nil
}

// ciProblem collects what the variants of one job have in common.
type ciProblem struct {
	jobs, commits, pulls map[string]bool
	runs                 map[*ciRun]bool
	took                 time.Duration
	example              *ciTry
}

func (p *ciProblem) add(job string, try *ciTry) {
	if p.jobs == nil {
		p.jobs, p.commits, p.pulls, p.runs = map[string]bool{}, map[string]bool{}, map[string]bool{}, map[*ciRun]bool{}
	}
	p.jobs[job], p.commits[try.run.HeadSHA], p.runs[try.run] = true, true, true
	if try.run.Event != "push" {
		p.pulls[try.run.branch()] = true
	}
	p.took += try.took
	if try.failure != nil && (p.example == nil || try.run.CreatedAt.After(p.example.run.CreatedAt)) {
		p.example = try
	}
}

// title names the job, or its only variant with the problem.
func (p *ciProblem) title(name jobName, one, together string) string {
	switch {
	case name.job == "":
		return count(len(p.jobs), "job") + " " + together
	case len(p.jobs) == 1:
		name.job = slices.Collect(maps.Keys(p.jobs))[0]
	}
	return jobQuoted(name.job) + " " + one
}

// list names the jobs or variants when the title does not.
func (p *ciProblem) list() string {
	if len(p.jobs) == 1 {
		return ""
	}
	var names []string
	for _, job := range slices.Sorted(maps.Keys(p.jobs)) {
		names = append(names, jobQuoted(job))
	}
	return " Jobs: " + listed(names, 3) + "."
}

// ciCheck is what the scan saw of a job with all its variants, or of a workflow.
type ciCheck struct {
	since         time.Time
	commits       map[string]bool
	flaky, broken ciProblem
}

// failing finds the jobs that fail at random and those that always fail.
func (s *ciRepo) failing() []ciFinding {
	checks := map[jobName]*ciCheck{}
	tries := s.tries()
	flakyIn, brokenIn := map[*ciRun]map[string]bool{}, map[string]map[string]bool{}
	for job, all := range tries {
		for _, name := range []jobName{job.group(), {workflow: job.workflow}} {
			if checks[name] == nil {
				checks[name] = &ciCheck{since: s.Now, commits: map[string]bool{}}
			}
			c := checks[name]
			for _, try := range all {
				c.commits[try.run.HeadSHA] = true
				if try.run.CreatedAt.Before(c.since) {
					c.since = try.run.CreatedAt
				}
			}
		}
		for _, try := range all {
			if try.flaky() {
				addTo(flakyIn, try.run, job.group().job)
			}
		}
		if s.isBroken(all) {
			addTo(brokenIn, job.workflow, job.group().job)
		}
	}
	for job, all := range tries {
		for _, try := range all {
			if try.flaky() {
				checks[job.sharedBy(flakyIn[try.run])].flaky.add(job.job, try)
			}
		}
		if s.isBroken(all) {
			for _, try := range all {
				checks[job.sharedBy(brokenIn[job.workflow])].broken.add(job.job, try)
			}
		}
	}
	var found []ciFinding
	for name, c := range checks {
		if len(c.flaky.commits) >= ciFlakyCommits {
			found = append(found, s.flaky(name, c))
		}
		if len(c.broken.commits) > 0 {
			found = append(found, s.broken(name, c))
		}
	}
	return found
}

func addTo[K comparable](sets map[K]map[string]bool, key K, value string) {
	if sets[key] == nil {
		sets[key] = map[string]bool{}
	}
	sets[key][value] = true
}

// sharedBy is what a finding about the job is about, when these jobs have the same problem.
func (n jobName) sharedBy(jobs map[string]bool) jobName {
	if len(jobs) > ciTogether {
		return jobName{workflow: n.workflow}
	}
	return n.group()
}

// isBroken reports whether a job with these tries never passes, wherever it runs.
func (s *ciRepo) isBroken(tries []*ciTry) bool {
	places := map[string]bool{}
	for _, try := range tries {
		switch {
		case try.passed:
			return false
		case try.failure == nil:
		case try.run.Event == "push" && try.run.HeadBranch == s.defaultBranch:
			places[try.run.HeadSHA] = true
		default:
			places[try.run.branch()] = true
		}
	}
	return len(places) >= ciBrokenPlaces
}

func (s *ciRepo) flaky(name jobName, c *ciCheck) ciFinding {
	p := &c.flaky
	var reruns time.Duration
	for run := range p.runs {
		reruns += run.repeated()
	}
	what, action := "It", "Offer a worker that finds the cause, starting from the failure behind the link."
	if name.job == "" {
		what, action = "They", "Offer a worker that finds what they have in common, starting from the failure behind the link."
	}
	detail := fmt.Sprintf("%s failed and passed on the same commit for %d of the %d commits checked since %s, last on %s.%s",
		what, len(p.commits), len(c.commits), day(c.since), day(p.example.failure.start), p.list())
	var cost []string
	if n := len(p.pulls); n > 0 {
		cost = append(cost, "held up "+count(n, "pull request"))
	}
	if reruns >= time.Minute {
		cost = append(cost, "took "+runMinutes(reruns))
	}
	if len(cost) > 0 {
		detail += " Running those again " + strings.Join(cost, " and ") + "."
	}
	return ciFinding{pulls: len(p.pulls), minutes: reruns, Report: Report{
		Key: s.keyOf("flaky", name), Kinds: []string{"ci.flaky"}, Severity: Medium, URL: p.example.failure.url,
		Title: s.title(name.workflow, p.title(name, "is flaky", "fail together, then pass")), Detail: detail, Action: action,
	}}
}

func (s *ciRepo) broken(name jobName, c *ciCheck) ciFinding {
	p, what := &c.broken, "It"
	if name.job == "" {
		what = "They"
	}
	return ciFinding{pulls: len(p.pulls), minutes: p.took, Report: Report{
		Key: s.keyOf("broken", name), Kinds: []string{"ci.broken"}, Severity: Medium, URL: p.example.failure.url,
		Title:  s.title(name.workflow, p.title(name, "always fails", "always fail")),
		Detail: fmt.Sprintf("%s failed on all %d commits checked since %s.%s", what, len(p.commits), day(c.since), p.list()),
		Action: "Ask the user whether to fix it or to remove it.",
	}}
}

// tries sorts out by job how it did on each piece of code, the newest first.
func (s *ciRepo) tries() map[jobName][]*ciTry {
	out := map[jobName][]*ciTry{}
	known := map[string]*ciTry{}
	for _, run := range s.runs {
		// Cancelling a run can make its jobs fail.
		if run.Conclusion == "cancelled" {
			continue
		}
		// A run and its reruns test the same code, and so do two runs for the same push. Two runs of a pull request may
		// not: each merges its commit into the base branch as that was then.
		code := run.Event + " " + run.HeadSHA
		if run.Event == "pull_request" {
			code = run.URL
		}
		for _, job := range run.jobs {
			if run.shares(job.name) || !job.passed() && !job.failed() {
				continue
			}
			name := jobName{run.workflow(), job.name}
			id := fmt.Sprintf("%q %q %q", code, name.workflow, name.job)
			try := known[id]
			if try == nil {
				try = &ciTry{run: run}
				known[id] = try
				out[name] = append(out[name], try)
			}
			try.took += job.took()
			try.passed = try.passed || job.passed()
			if job.failed() && !run.follows(job) && (try.failure == nil || job.start.After(try.failure.start)) {
				try.failure = job
			}
		}
	}
	return out
}

type ciReason struct {
	kind, detail, action string
	minutes              time.Duration
	runs                 int
}

// wasted finds the workflows that spend much of their time on runs nobody needs.
func (s *ciRepo) wasted() []ciFinding {
	workflows := map[string][]*ciRun{}
	for _, run := range s.runs {
		workflows[run.workflow()] = append(workflows[run.workflow()], run)
	}
	var found []ciFinding
	for workflow, runs := range workflows {
		var total time.Duration
		var double, outdated, cancelled ciReason
		replaced := 0
		for _, run := range runs {
			took := run.minutesAfter(time.Time{})
			total += took
			newer := nextCommit(run, runs)
			switch {
			case s.isDouble(run, runs):
				double.minutes += took
				double.runs++
			case run.Conclusion == "cancelled":
				cancelled.minutes += took
				cancelled.runs++
				if !newer.IsZero() {
					replaced++
				}
			case run.Event == "pull_request" && !newer.IsZero() && run.minutesAfter(newer) > 0:
				outdated.minutes += run.minutesAfter(newer)
				outdated.runs++
			}
		}
		double.kind, double.action = "ci.double_runs", "Offer to run it on pushes to "+CleanText(s.defaultBranch, 60)+" only: pull requests run it already."
		double.detail = fmt.Sprintf("%s went to %s of commits whose pull request runs it too.", runMinutes(double.minutes), count(double.runs, "push run"))
		outdated.kind, outdated.action = "ci.outdated_runs", "Offer to cancel the runs of a pull request's older commits, with a concurrency group."
		outdated.detail = fmt.Sprintf("%s went to %s that went on after a newer commit in the pull request.", runMinutes(outdated.minutes), count(outdated.runs, "run"))
		cancelled.kind, cancelled.action = "ci.cancelled_runs", "Offer to find out what cancels these runs."
		cancelled.detail = fmt.Sprintf("%s went to %s.", runMinutes(cancelled.minutes), count(cancelled.runs, "cancelled run"))
		if 2*replaced > cancelled.runs {
			cancelled.action = "Nothing is broken: newer commits replaced most of these runs. Ask the user whether to push less often, or to run the long jobs later."
			cancelled.detail += fmt.Sprintf(" A newer commit on the same branch followed %d of them.", replaced)
		}
		reasons := slices.DeleteFunc([]ciReason{double, outdated, cancelled}, func(r ciReason) bool {
			return r.minutes < ciWaste || r.minutes*100 < total*ciWastePercent
		})
		if len(reasons) == 0 {
			continue
		}
		slices.SortStableFunc(reasons, func(a, b ciReason) int { return cmp.Compare(b.minutes, a.minutes) })
		f := ciFinding{Report: Report{
			Key: s.keyOf("wasted", jobName{workflow: workflow}), Severity: Low, Action: reasons[0].action,
			URL: s.page + "/actions/workflows/" + url.PathEscape(workflow),
		}}
		details := make([]string, 0, len(reasons))
		for _, r := range reasons {
			f.minutes += r.minutes
			f.Kinds = append(f.Kinds, r.kind)
			details = append(details, r.detail)
		}
		f.Title = s.title(workflow, fmt.Sprintf("%d of %s wasted", minutes(f.minutes), runMinutes(total)))
		f.Detail = "Since " + day(runs[len(runs)-1].CreatedAt) + ": " + strings.Join(details, " ")
		found = append(found, f)
	}
	return found
}

// nextCommit is when the first run for a newer commit of the run's branch was created, or zero.
func nextCommit(run *ciRun, runs []*ciRun) time.Time {
	var first time.Time
	for _, other := range runs {
		if other.Event == run.Event && other.branch() == run.branch() && other.HeadSHA != run.HeadSHA && other.CreatedAt.After(run.CreatedAt) &&
			(first.IsZero() || other.CreatedAt.Before(first)) {
			first = other.CreatedAt
		}
	}
	return first
}

// isDouble reports whether the run is for a push to a pull request's branch whose own run did the same work.
func (s *ciRepo) isDouble(run *ciRun, runs []*ciRun) bool {
	return run.Event == "push" && run.HeadBranch != s.defaultBranch && slices.ContainsFunc(runs, func(other *ciRun) bool {
		return other.Event == "pull_request" && other.HeadSHA == run.HeadSHA && other.Conclusion != "cancelled"
	})
}

// slow finds the job that pull requests usually wait for, when a faster one would shorten the wait.
func (s *ciRepo) slow() []ciFinding {
	type commit struct {
		runs []*ciRun
		// done is set while every run of the commit was as good as its workflow gets, at the first try.
		done bool
	}
	passes := map[string]bool{}
	for _, run := range s.runs {
		passes[run.workflow()] = passes[run.workflow()] || run.Event == "pull_request" && run.Conclusion == "success"
	}
	commits := map[string]*commit{}
	for _, run := range slices.Backward(s.listed) {
		if run.Event != "pull_request" || run.Conclusion == "skipped" {
			continue
		}
		c := commits[run.HeadSHA]
		if c == nil {
			c = &commit{done: true}
			commits[run.HeadSHA] = c
		}
		// GitHub starts the runs for a push together. A later one is for something else, such as a label.
		if len(c.runs) > 0 && run.CreatedAt.Sub(c.runs[0].CreatedAt) > time.Minute {
			continue
		}
		c.runs = append(c.runs, run)
		asGood := run.Conclusion == "success" || run.Conclusion == "failure" && !passes[run.workflow()]
		c.done = c.done && run.read && asGood && run.repeated() == 0
	}
	type slowJob struct {
		gains []time.Duration
		pulls map[string]bool
	}
	jobs := map[jobName]*slowJob{}
	var waits []time.Duration
	since := s.Now
	for _, c := range commits {
		if !c.done {
			continue
		}
		job, wait, gain := longestWait(c.runs)
		if wait == 0 {
			continue
		}
		waits = append(waits, wait)
		if c.runs[0].CreatedAt.Before(since) {
			since = c.runs[0].CreatedAt
		}
		if jobs[job] == nil {
			jobs[job] = &slowJob{pulls: map[string]bool{}}
		}
		jobs[job].gains = append(jobs[job].gains, gain)
		jobs[job].pulls[c.runs[0].branch()] = true
	}
	if len(waits) < ciSlowCommits {
		return nil
	}
	typical, tenth := percentile(waits, 50), percentile(waits, 90)
	for name, job := range jobs {
		gain := percentile(job.gains, 50)
		if 2*len(job.gains) <= len(waits) || typical < ciSlowWait || gain < ciSlowGain || gain*ciSlowGainOfWait < typical {
			continue
		}
		var total time.Duration
		for _, g := range job.gains {
			total += g
		}
		return []ciFinding{{pulls: len(job.pulls), minutes: total, Report: Report{
			Key: s.keyOf("slow", name), Kinds: []string{"ci.slow"}, Severity: Low, URL: s.page + "/actions/workflows/" + url.PathEscape(name.workflow),
			Title: s.title(name.workflow, "pull requests wait for "+jobQuoted(name.job)),
			Detail: fmt.Sprintf("The checks of a push take %d minutes, and %d or more in the slowest tenth, over %d commits since %s. This job decided that for %d of them. A faster one would save up to %d minutes; then other jobs decide.",
				minutes(typical), minutes(tenth), len(waits), day(since), len(job.gains), minutes(gain)),
			Action: "Ask the user whether to split this job or make it faster.",
		}}}
	}
	return nil
}

// longestWait returns how long the runs of a commit took, the longest job of the chain that ended last, and how much
// sooner they would have ended without it.
func longestWait(runs []*ciRun) (jobName, time.Duration, time.Duration) {
	began := runs[0].CreatedAt
	var run *ciRun
	var last *ciJob
	for _, r := range runs {
		for _, job := range r.jobs {
			if last == nil || job.end.After(last.end) {
				run, last = r, job
			}
		}
	}
	if last == nil || !last.end.After(began) {
		return jobName{}, 0, 0
	}
	// The job that ended last before another one began is what that one waited for.
	chain := []*ciJob{last}
	for job := last; job != nil; {
		var before *ciJob
		for _, other := range run.jobs {
			if other != job && !other.end.After(job.start) && other.start.Before(job.start) && (before == nil || other.end.After(before.end)) {
				before = other
			}
		}
		if job = before; job != nil {
			chain = append(chain, job)
		}
	}
	longest := slices.MaxFunc(chain, func(a, b *ciJob) int { return cmp.Compare(a.took(), b.took()) })
	name := jobName{run.workflow(), longest.name}.group()
	others := began
	for _, r := range runs {
		for _, job := range r.jobs {
			same := jobName{r.workflow(), job.name}.group() == name
			after := r == run && !job.start.Before(longest.end)
			if !same && !after && !slices.Contains(chain, job) {
				others = maxTime(others, job.end)
			}
		}
	}
	return name, last.end.Sub(began), max(0, min(longest.took(), last.end.Sub(others)))
}

// percentile is the smallest of the values that p percent of them do not exceed.
func percentile(values []time.Duration, p int) time.Duration {
	sorted := slices.Sorted(slices.Values(values))
	return sorted[(len(sorted)*p+99)/100-1]
}

func minutes(d time.Duration) int {
	return int(math.Round(d.Minutes()))
}

func runMinutes(d time.Duration) string {
	return count(minutes(d), "run minute")
}
