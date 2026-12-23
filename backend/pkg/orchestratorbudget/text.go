package orchestratorbudget

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

var providerNames = map[string]string{"claude": "Claude Code", "codex": "Codex", "agy": "Antigravity", "cursor": "Cursor", "opencode": "OpenCode"}

var quotaNames = map[string]string{"claude": "Claude"}

var loginProblems = map[string]string{
	"slow":         "the last check took too long",
	"rate_limited": "the provider refused the last check for now",
	"unavailable":  "the last check failed",
	"cli_missing":  "its command line tool is not installed",
	"other_login":  "its folder is signed in to another login",
	"other_org":    "its folder is signed in to another organization",
}

var unknownNames = map[string]string{
	UnknownLogins:        "agent logins",
	UnknownProcesses:     "which workers hold a process on this computer",
	UnknownCloudMachines: "which Cloud machines run",
}

// Text is the budget as `ao budget` prints it on host, with times in loc. The
// host decides only which commands the advice names.
func (b Budget) Text(host orchestratorv2.Host, loc *time.Location) string {
	p := printer{at: b.At.In(loc), host: host}
	p.line("Budget at %s", p.at.Format("Mon Jan 2 15:04 MST"))

	p.line("\nAgent logins")
	switch {
	case slices.Contains(b.Unknown, UnknownLoginsPrivate):
		p.line("  Not shown: other people can use this orchestrator, so a person's agent logins stay private.")
	case slices.Contains(b.Unknown, UnknownLogins):
		p.line("  Unknown: they could not be read.")
	case len(b.Logins) == 0:
		p.line("  None signed in.")
	}
	for _, held := range b.Logins {
		p.login(held)
	}
	p.line("\nOrchestrator Cloud")
	p.cloud(b.Cloud)

	p.line("\nWhat used it since %s", p.clock(b.Usage.Since))
	p.usage(b.Usage)

	if len(b.Quiet) > 0 {
		p.line("\nQuiet workers")
		p.quiet(b.Quiet)
	}
	unchecked := []string{}
	for _, code := range b.Unknown {
		if code != UnknownLoginsPrivate {
			unchecked = append(unchecked, cmp.Or(unknownNames[code], code))
		}
	}
	if len(unchecked) > 0 {
		p.line("\nCould not be checked: %s.", strings.Join(unchecked, "; "))
	}
	p.line("\nAdvice")
	if len(b.Advice) == 0 {
		p.line("  No known limit is near.")
	}
	for _, item := range b.Advice {
		p.advice(b, item)
	}
	return p.out.String()
}

type printer struct {
	out  strings.Builder
	at   time.Time
	host orchestratorv2.Host
}

func (p *printer) line(format string, args ...any) { fmt.Fprintf(&p.out, format+"\n", args...) }

func (p *printer) table(rows [][]string) {
	tw := tabwriter.NewWriter(&p.out, 0, 0, 2, ' ', 0)
	for _, row := range rows {
		for len(row) > 1 && row[len(row)-1] == "" {
			row = row[:len(row)-1]
		}
		_, _ = fmt.Fprintln(tw, strings.Join(row, "\t"))
	}
	_ = tw.Flush()
}

func (p *printer) login(held Login) {
	about := []string{}
	if held.Default {
		about = append(about, "default")
	}
	if held.Plan != "" {
		about = append(about, held.Plan)
	}
	name := cmp.Or(providerNames[held.Provider], held.Provider) + ": " + cmp.Or(held.Label, held.AccountID)
	if len(about) > 0 {
		name += " (" + strings.Join(about, ", ") + ")"
	}
	p.line("  %s", name)
	problem := loginProblems[held.Problem]
	switch held.Status {
	case LoginPerToken:
		p.line("    billed for each token, so it has no limits")
		return
	case LoginSignedOut:
		p.line("    signed out")
		return
	case LoginNoReading:
		if problem != "" {
			problem = ": " + problem
		}
		p.line("    unknown, no reading%s", problem)
		return
	}
	p.windows(held.Windows)
	p.read(held.ReadAt, held.Stale, problem)
	if held.Incomplete {
		p.line("    the provider also reported a limit without a value")
	}
	if held.PaidExtra {
		p.line("    paid use past the plan is on, so work past a limit costs money")
	}
}

func (p *printer) read(at *time.Time, stale bool, problem string) {
	if at == nil {
		return
	}
	text := "read " + ago(p.at.Sub(*at))
	if stale {
		text += ", so it may be out of date"
	}
	if problem != "" {
		text += "; " + problem
	}
	p.line("    %s", text)
}

func (p *printer) windows(windows []Window) {
	rows := make([][]string, 0, len(windows))
	for _, w := range windows {
		row := []string{"    " + w.Label, "unknown", "", ""}
		switch {
		case w.UsedMinutes != nil:
			row[1] = fmt.Sprintf("%s of %s used, %s left", span(*w.UsedMinutes), span(w.LimitMinutes), span(max(w.LimitMinutes-*w.UsedMinutes, 0)))
		case w.UsedPercent != nil:
			row[1] = percent(*w.UsedPercent) + " used"
		case w.State == WindowReached:
			row[1] = "limit reached"
		case w.ResetsAt == nil && w.LimitMinutes > 0:
			row[1] = "unknown, it reset since then (limit " + span(w.LimitMinutes) + ")"
		case w.ResetsAt == nil:
			row[1] = "unknown, it reset since then"
		}
		if w.ResetsAt != nil {
			row[2] = "resets " + p.until(*w.ResetsAt)
		}
		switch {
		case w.State == WindowReached && w.UsedPercent != nil:
			row[3] = "used up"
		case w.RunsOutAt != nil:
			row[3] = "at this pace it runs out about " + p.clock(*w.RunsOutAt)
		}
		rows = append(rows, row)
	}
	p.table(rows)
}

func (p *printer) cloud(c Cloud) {
	switch c.Problem {
	case ProblemSignInExpired:
		p.line("  The ao login sign-in expired: run ao login again.")
	case ProblemUnreachable:
		p.line("  The plan could not be read with the ao login sign-in.")
	}
	switch c.Status {
	case CloudKnown:
		plan := cmp.Or(c.Plan, "unnamed")
		switch {
		case c.Limited != nil && !*c.Limited:
			p.line("  No hour limits: this organization is not billed by plan.")
		case c.Entitled != nil && !*c.Entitled:
			p.line("  Plan: %s, which has no Cloud hours", plan)
		case len(c.Windows) == 0:
			p.line("  Plan: %s, hours unknown", plan)
		default:
			p.line("  Plan: %s", plan)
		}
		p.windows(c.Windows)
	case CloudNotSignedIn:
		p.line("  Not signed in.")
	case CloudOpenApp:
		p.line("  Unknown: open the desktop app, or sign in with ao login.")
	case CloudNotReported:
		p.line("  Unknown: the desktop app is signed in but has not sent the plan yet.")
	default:
		p.line("  Unknown: the plan could not be read now.")
	}
	if c.CreditMinutesLeft != nil {
		past := "off"
		if c.CreditsPastLimit != nil && *c.CreditsPastLimit {
			past = "on"
		}
		p.line("    credits: %s left, running past the plan's limits on them is %s", span(*c.CreditMinutesLeft), past)
	}
	if c.FreeMinutesLeft != nil {
		p.line("    free time: %s left", span(*c.FreeMinutesLeft))
	}
	p.read(c.ReadAt, c.Stale, "")
}

func (p *printer) usage(u Usage) {
	if len(u.Sessions) == 0 {
		p.line("  No session worked.")
		return
	}
	rows := [][]string{{"  SESSION", "TITLE", "AGENT", "TOKENS", "WORKED"}}
	for _, s := range u.Sessions {
		tokens, worked := "unknown", "unknown"
		if s.Tokens != nil {
			tokens = count(*s.Tokens)
		}
		if s.WorkedMinutes != nil {
			worked = span(*s.WorkedMinutes)
		}
		agent := s.Harness
		if s.Kind == "orchestrator" {
			agent += " (orchestrator)"
		}
		rows = append(rows, []string{"  " + s.SessionID, s.Title, agent, tokens, worked})
	}
	p.table(rows)
	if u.Others > 0 {
		p.line("  and %d more", u.Others)
	}
}

func (p *printer) quiet(quiet []Quiet) {
	rows := make([][]string, 0, len(quiet))
	for _, q := range quiet {
		why, holds := "idle", "holds an agent process"
		if q.Why == QuietDone {
			why = "done, idle"
		}
		if q.Holds == HoldsCloudMachine {
			holds = "holds a Cloud machine"
		}
		rows = append(rows, []string{"  " + q.SessionID, q.Title, why + " " + strings.TrimSuffix(ago(p.at.Sub(q.IdleSince)), " ago"), holds})
	}
	p.table(rows)
}

func (p *printer) advice(b Budget, item Advice) {
	what := item.Code
	switch item.Code {
	case AgentLimitReached, AgentLimitNear:
		held := find(b.Logins, func(l Login) bool { return l.AccountID == item.AccountID })
		what = "Your " + cmp.Or(quotaNames[held.Provider], providerNames[held.Provider], held.Provider) + " quota " + limitLine(cmp.Or(held.Label, held.AccountID)+", ", held.Windows, item, "is")
	case CloudLimitReached, CloudLimitNear:
		what = "Your plan hours " + limitLine("", b.Cloud.Windows, item, "are")
	case CreditsUnused:
		what = fmt.Sprintf("You have %s of credits, and running past the plan's limits on them is off.", span(value(b.Cloud.CreditMinutesLeft)))
	case QuietWorkersAdvice:
		what = fmt.Sprintf("%d quiet workers can be stopped.", len(item.SessionIDs))
		if len(item.SessionIDs) == 1 {
			what = "1 quiet worker can be stopped."
		}
	}
	p.line("  - %s", what)
	var free, paid []string
	for _, option := range item.Options {
		if option.NeedsYes {
			paid = append(paid, p.option(b, option))
		} else {
			free = append(free, p.option(b, option))
		}
	}
	if len(free) > 0 {
		p.line("    free: %s", strings.Join(free, "; "))
	}
	if len(paid) > 0 {
		p.line("    costs money, ask first: %s", strings.Join(paid, "; "))
	}
}

func (p *printer) option(b Budget, option Option) string {
	switch option.Code {
	case StopQuietWorkers:
		return "finish or stop quiet workers (" + strings.Join(p.stop(b.Quiet), ", ") + ")"
	case UseOtherLogin:
		other := find(b.Logins, func(l Login) bool { return l.AccountID == option.AccountID })
		return fmt.Sprintf("use %s, which has room (ao spawn --account %s)", cmp.Or(other.Label, option.AccountID), option.AccountID)
	case RunLocally:
		if p.host == orchestratorv2.Cloud {
			return "run work on the user's own computer"
		}
		return "run work on this computer instead of in Cloud"
	case WaitForReset:
		if option.At == nil {
			return "wait for the reset"
		}
		return "wait for the reset, " + p.until(*option.At)
	case UseCredits:
		if b.Cloud.CreditsPastLimit != nil && *b.Cloud.CreditsPastLimit {
			return "keep working in Cloud past the limit, which runs on credits"
		}
		return "run on credits"
	case ChangePlan:
		return "change the plan"
	}
	return option.Code
}

// stop is how the quiet workers are stopped from here, keeping their work.
func (p *printer) stop(quiet []Quiet) []string {
	if p.host == orchestratorv2.Cloud {
		return []string{"ao worker pause <id>"}
	}
	var how []string
	if slices.ContainsFunc(quiet, func(q Quiet) bool { return q.Holds == HoldsProcess }) {
		how = append(how, "ao session exit-agent <id>")
	}
	if slices.ContainsFunc(quiet, func(q Quiet) bool { return q.Holds == HoldsCloudMachine }) {
		how = append(how, "in the app for one in Cloud")
	}
	return how
}

// find is the first item that fits, or a zero one.
func find[T any](items []T, fits func(T) bool) T {
	var found T
	if i := slices.IndexFunc(items, fits); i >= 0 {
		found = items[i]
	}
	return found
}

// limitLine says how full the window is that an advice is about.
func limitLine(who string, windows []Window, item Advice, verb string) string {
	w := find(windows, func(w Window) bool { return w.ID == item.WindowID })
	how := "used up"
	if w.State == WindowNear {
		how = percent(value(w.UsedPercent)) + " used"
	}
	return fmt.Sprintf("(%s%s) %s %s.", who, w.Label, verb, how)
}

func (p *printer) clock(t time.Time) string {
	t = t.In(p.at.Location())
	midnight := time.Date(p.at.Year(), p.at.Month(), p.at.Day(), 0, 0, 0, 0, p.at.Location())
	switch {
	case !t.Before(midnight) && t.Before(midnight.AddDate(0, 0, 1)):
		return "today " + t.Format("15:04")
	case !t.Before(midnight.AddDate(0, 0, -6)) && t.Before(midnight.AddDate(0, 0, 7)):
		return t.Format("Mon 15:04")
	}
	return t.Format("Mon Jan 2 15:04")
}

func (p *printer) until(t time.Time) string {
	return p.clock(t) + " (in " + span(int((t.Sub(p.at)+time.Minute-1)/time.Minute)) + ")"
}

func ago(d time.Duration) string {
	if d < time.Minute {
		return "under a minute ago"
	}
	return span(int(d/time.Minute)) + " ago"
}

func span(minutes int) string {
	hours, minutes := minutes/60, minutes%60
	switch {
	case hours == 0:
		return fmt.Sprintf("%dm", minutes)
	case minutes == 0:
		return fmt.Sprintf("%dh", hours)
	}
	return fmt.Sprintf("%dh %dm", hours, minutes)
}

// percent is rounded as the app rounds it.
func percent(used float64) string { return fmt.Sprintf("%.0f%%", math.Round(used)) }

func count(n int64) string {
	switch {
	case n >= 1_000_000:
		return strings.Replace(fmt.Sprintf("%.1fM", float64(n)/1e6), ".0M", "M", 1)
	case n >= 1_000:
		return fmt.Sprintf("%dk", n/1_000)
	}
	return fmt.Sprint(n)
}
