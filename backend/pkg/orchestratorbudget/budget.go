package orchestratorbudget

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"
	"unicode"
)

const (
	nearPercent   = 80.0
	staleAfter    = 15 * time.Minute
	quietAfter    = 2 * time.Hour
	maxListed     = 10
	maxTitleRunes = 80
)

// Budget is what is left of each limit, what uses it, and what could be done about it.
type Budget struct {
	At        time.Time `json:"at"`
	ProjectID string    `json:"projectId,omitempty"`
	Logins    []Login   `json:"logins"`
	Cloud     Cloud     `json:"cloud"`
	Usage     Usage     `json:"usage"`
	Quiet     []Quiet   `json:"quiet" description:"Workers idle for over two hours, or done, that still hold an agent process or a Cloud machine."`
	Advice    []Advice  `json:"advice" description:"Most pressing first. Advice that only spends money comes last."`
	Unknown   []string  `json:"unknown" description:"What is not shown, so its absence above means nothing: logins, logins_private (other people can use this orchestrator), processes, cloud_machines."`
}

// What can be unknown as a whole.
const (
	UnknownLogins = "logins"
	// UnknownLoginsPrivate is an orchestrator other people can use, which does not show a person's logins.
	UnknownLoginsPrivate = "logins_private"
	UnknownProcesses     = "processes"
	UnknownCloudMachines = "cloud_machines"
)

// Login is one agent login and its limits.
type Login struct {
	AccountID  string     `json:"accountId"`
	Provider   string     `json:"provider" description:"claude, codex, agy, or another agent's name."`
	Label      string     `json:"label,omitempty"`
	Plan       string     `json:"plan,omitempty"`
	Default    bool       `json:"default" description:"New sessions of this agent start on it."`
	Status     string     `json:"status" enum:"known,no_reading,signed_out,per_token" description:"per_token: billed for each token, so it has no limits."`
	Problem    string     `json:"problem,omitempty" enum:"slow,rate_limited,unavailable,cli_missing,other_login,other_org" description:"Why the last check failed."`
	ReadAt     *time.Time `json:"readAt,omitempty"`
	Stale      bool       `json:"stale,omitempty" description:"The reading is over 15 minutes old."`
	PaidExtra  bool       `json:"paidExtra,omitempty" description:"Paid use past the plan is on, so work past a limit costs the person money."`
	Incomplete bool       `json:"incomplete,omitempty" description:"The provider reported a limit it gave no value for."`
	Windows    []Window   `json:"windows"`
}

// Login states.
const (
	LoginKnown     = "known"
	LoginNoReading = "no_reading"
	LoginSignedOut = "signed_out"
	LoginPerToken  = "per_token"
)

// Window is one limit window. A value that is not known is absent, never 0.
type Window struct {
	ID              string     `json:"id"`
	Label           string     `json:"label"`
	Scope           string     `json:"scope,omitempty" description:"The model this limit is for. Absent counts every model."`
	DurationMinutes int        `json:"durationMinutes,omitempty" minimum:"0"`
	State           string     `json:"state" enum:"ok,near,reached,unknown" description:"near: 80 percent or more. unknown: no value, or it reset after the last reading."`
	UsedPercent     *float64   `json:"usedPercent,omitempty" minimum:"0" maximum:"100"`
	UsedMinutes     *int       `json:"usedMinutes,omitempty" minimum:"0"`
	LimitMinutes    int        `json:"limitMinutes,omitempty" minimum:"0"`
	ResetsAt        *time.Time `json:"resetsAt,omitempty"`
	RunsOutAt       *time.Time `json:"runsOutAt,omitempty" description:"When it runs out at the pace so far. Absent when it lasts until the reset, or when there is too little to tell."`
}

// Window states.
const (
	WindowOK      = "ok"
	WindowNear    = "near"
	WindowReached = "reached"
	WindowUnknown = "unknown"
)

// Cloud is the Orchestrator Cloud side.
type Cloud struct {
	Status            string     `json:"status" enum:"known,not_signed_in,open_app,not_reported,unread" description:"open_app: the desktop app has not reported since the daemon started. not_reported: the app is signed in but has sent no plan. unread: the plan could not be read now."`
	Source            string     `json:"source,omitempty" enum:"app,login,cloud"`
	Problem           string     `json:"problem,omitempty" enum:"sign_in_expired,unreachable" description:"Why the CLI's own sign-in could not read the plan."`
	ReadAt            *time.Time `json:"readAt,omitempty"`
	Stale             bool       `json:"stale,omitempty" description:"The reading is over 15 minutes old."`
	Plan              string     `json:"plan,omitempty"`
	Entitled          *bool      `json:"entitled,omitempty" description:"The plan runs Cloud sessions now."`
	Limited           *bool      `json:"limited,omitempty" description:"The plan has hour limits."`
	Windows           []Window   `json:"windows"`
	CreditMinutesLeft *int       `json:"creditMinutesLeft,omitempty" minimum:"0"`
	CreditsPastLimit  *bool      `json:"creditsPastLimit,omitempty" description:"Work past the plan's limits runs on credits."`
	FreeMinutesLeft   *int       `json:"freeMinutesLeft,omitempty" minimum:"0"`
}

// Cloud states, where the plan was read, and why the CLI's own sign-in could not read it.
const (
	CloudKnown       = "known"
	CloudNotSignedIn = "not_signed_in"
	CloudOpenApp     = "open_app"
	CloudNotReported = "not_reported"
	CloudUnread      = "unread"

	SourceApp   = "app"
	SourceLogin = "login"
	SourceCloud = "cloud"

	ProblemSignInExpired = "sign_in_expired"
	ProblemUnreachable   = "unreachable"
)

// Usage ranks the sessions that worked in the last 24 hours.
type Usage struct {
	Since    time.Time `json:"since"`
	Sessions []Session `json:"sessions" description:"The heaviest ten, by tokens and then by working time."`
	Others   int       `json:"others" description:"Sessions that also worked but are not listed."`
}

// Session is what one session used.
type Session struct {
	SessionID     string `json:"sessionId"`
	ProjectID     string `json:"projectId,omitempty"`
	Title         string `json:"title"`
	Kind          string `json:"kind,omitempty" enum:"worker,orchestrator,subagent"`
	Harness       string `json:"harness,omitempty"`
	Tokens        *int64 `json:"tokens,omitempty" minimum:"0" description:"Absent when none were measured, which is not the same as none used."`
	WorkedMinutes *int   `json:"workedMinutes,omitempty" minimum:"0" description:"Minutes a turn was running. Absent when no turn was recorded."`
}

// Quiet is a worker that could be stopped.
type Quiet struct {
	SessionID string    `json:"sessionId"`
	Title     string    `json:"title"`
	Harness   string    `json:"harness,omitempty"`
	Holds     string    `json:"holds" enum:"process,cloud_machine"`
	Why       string    `json:"why" enum:"idle,done" description:"done: its last report says it finished."`
	IdleSince time.Time `json:"idleSince"`
}

// What a session holds, and why it counts as quiet.
const (
	HoldsProcess      = "process"
	HoldsCloudMachine = "cloud_machine"
	QuietIdle         = "idle"
	QuietDone         = "done"
)

// Advice is one thing worth knowing, with what could be done about it.
type Advice struct {
	Code       string   `json:"code" enum:"agent_limit_reached,cloud_limit_reached,agent_limit_near,cloud_limit_near,credits_available_unused,quiet_workers"`
	AccountID  string   `json:"accountId,omitempty"`
	WindowID   string   `json:"windowId,omitempty"`
	SessionIDs []string `json:"sessionIds,omitempty"`
	Options    []Option `json:"options" description:"Free choices first; one that spends money comes last."`
}

// Advice codes.
const (
	AgentLimitReached  = "agent_limit_reached"
	CloudLimitReached  = "cloud_limit_reached"
	AgentLimitNear     = "agent_limit_near"
	CloudLimitNear     = "cloud_limit_near"
	CreditsUnused      = "credits_available_unused"
	QuietWorkersAdvice = "quiet_workers"
)

// Option is one choice.
type Option struct {
	Code      string     `json:"code" enum:"stop_quiet_workers,use_other_login,run_locally,wait_for_reset,use_credits,change_plan"`
	AccountID string     `json:"accountId,omitempty"`
	At        *time.Time `json:"at,omitempty"`
	NeedsYes  bool       `json:"needsYes,omitempty" description:"It spends money: ask the person first, every time."`
}

// Option codes.
const (
	StopQuietWorkers = "stop_quiet_workers"
	UseOtherLogin    = "use_other_login"
	RunLocally       = "run_locally"
	WaitForReset     = "wait_for_reset"
	UseCredits       = "use_credits"
	ChangePlan       = "change_plan"
)

// Build applies the rules to what one place read.
func Build(in Readings) Budget {
	now := in.At.UTC()
	out := Budget{At: now, ProjectID: in.ProjectID, Logins: []Login{}, Quiet: []Quiet{}, Unknown: append([]string{}, in.Unknown...)}
	for _, reading := range in.Logins {
		out.Logins = append(out.Logins, login(reading, now))
	}
	out.Cloud = cloud(in.Cloud, now)
	out.Usage = usage(in, now)
	for _, session := range in.Sessions {
		if why := quiet(session, now); why != "" {
			id := plain(session.SessionID)
			out.Quiet = append(out.Quiet, Quiet{
				SessionID: id, Title: cmp.Or(plain(session.Title), id), Harness: plain(session.Harness), Holds: session.Holds, Why: why, IdleSince: session.LastActiveAt.UTC(),
			})
		}
	}
	slices.SortStableFunc(out.Quiet, func(a, b Quiet) int { return a.IdleSince.Compare(b.IdleSince) })
	out.Advice = advise(out)
	return out
}

// JSON is the budget as `ao budget --json` prints it.
func (b Budget) JSON() []byte {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetIndent("", "  ")
	if err := enc.Encode(b); err != nil {
		panic(err)
	}
	return out.Bytes()
}

// plain is text from outside as one short line of data: no control or
// invisible characters, and nothing that could close a tag or a code fence.
func plain(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) || strings.ContainsRune("<>`", r) {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(s, " "))
	s = strings.Join(strings.Fields(s), " ")
	if runes := []rune(s); len(runes) > maxTitleRunes {
		return strings.TrimSpace(string(runes[:maxTitleRunes-1])) + "…"
	}
	return s
}

func login(in LoginReading, now time.Time) Login {
	out := Login{
		AccountID: in.AccountID, Provider: plain(in.Provider), Label: plain(in.Label), Plan: plain(in.Plan), Default: in.Default, Problem: in.Problem, Windows: []Window{},
	}
	switch {
	case in.PerToken:
		out.Status = LoginPerToken
	case in.SignedOut:
		out.Status = LoginSignedOut
	case in.ReadAt == nil || len(in.Windows) == 0:
		out.Status = LoginNoReading
	default:
		out.Status, out.PaidExtra, out.Incomplete = LoginKnown, in.PaidExtra, in.Incomplete
		out.ReadAt, out.Stale = readAt(*in.ReadAt, now)
		for _, limit := range in.Windows {
			out.Windows = append(out.Windows, window(limit, *out.ReadAt, now))
		}
	}
	return out
}

func readAt(at, now time.Time) (*time.Time, bool) {
	at = at.UTC()
	if at.After(now) {
		at = now
	}
	return &at, now.Sub(at) > staleAfter
}

func window(in LimitReading, readAt, now time.Time) Window {
	out := Window{ID: in.ID, Label: plain(in.Label), Scope: plain(in.Scope), DurationMinutes: in.DurationMinutes, State: WindowUnknown}
	if in.ResetsAt != nil {
		reset := in.ResetsAt.UTC()
		if !reset.After(now) {
			return out
		}
		out.ResetsAt = &reset
	}
	if in.UsedPercent != nil && !math.IsNaN(*in.UsedPercent) {
		used := math.Round(min(max(*in.UsedPercent, 0), 100)*10) / 10
		out.UsedPercent = &used
		switch {
		case *in.UsedPercent >= 100:
			out.State = WindowReached
		case *in.UsedPercent >= nearPercent:
			out.State = WindowNear
		default:
			out.State = WindowOK
		}
	}
	if in.Reached {
		out.State = WindowReached
	}
	if (out.State == WindowOK || out.State == WindowNear) && out.ResetsAt != nil && in.DurationMinutes > 0 {
		start := out.ResetsAt.Add(-time.Duration(in.DurationMinutes) * time.Minute)
		if at := runsOutAt(start, *out.ResetsAt, readAt, *in.UsedPercent); at.After(now) {
			out.RunsOutAt = &at
		}
	}
	return out
}

// runsOutAt is when a window reaches 100 percent at its average pace so far,
// or zero when it lasts until the reset or has run too briefly to tell. The
// app's limit views use the same rule (paceToReset in usage-limits.ts).
func runsOutAt(start, reset, readAt time.Time, used float64) time.Time {
	elapsed := readAt.Sub(start)
	if elapsed < min(time.Hour, reset.Sub(start)/10) || !reset.After(readAt) || used <= 0 || used >= 100 {
		return time.Time{}
	}
	at := readAt.Add(time.Duration(float64(elapsed) * (100 - used) / used))
	if !at.Before(reset) {
		return time.Time{}
	}
	return at.Truncate(time.Minute)
}

func cloud(in CloudReading, now time.Time) Cloud {
	out := Cloud{Status: cmp.Or(in.Status, CloudUnread), Source: in.Source, Problem: in.Problem, Windows: []Window{}}
	if in.Plan == nil {
		out.FreeMinutesLeft = in.FreeMinutesLeft
		if in.ReadAt != nil {
			out.ReadAt, out.Stale = readAt(*in.ReadAt, now)
		}
		return out
	}
	plan := *in.Plan
	out.Status, out.Plan = CloudKnown, plain(plan.Plan)
	out.ReadAt, out.Stale = readAt(plan.ReadAt, now)
	out.Entitled, out.Limited, out.FreeMinutesLeft = &plan.Entitled, &plan.Limited, plan.FreeMinutesLeft
	if plan.CreditMinutesLeft != nil {
		left := max(*plan.CreditMinutesLeft, 0)
		out.CreditMinutesLeft, out.CreditsPastLimit = &left, &plan.CreditsPastLimit
	}
	if !plan.Limited {
		return out
	}
	label := "Usage window"
	if plan.WindowHours > 0 {
		label = fmt.Sprintf("%d-hour", plan.WindowHours)
	}
	for _, w := range []struct {
		id, label         string
		hours, used, most int
		resetsAt          *time.Time
	}{
		{"window", label, plan.WindowHours, plan.WindowUsedMinutes, plan.WindowLimitMinutes, plan.WindowResetsAt},
		{"week", "Weekly", 7 * 24, plan.WeekUsedMinutes, plan.WeekLimitMinutes, plan.WeekResetsAt},
	} {
		if w.most <= 0 {
			continue
		}
		percent := 100 * float64(w.used) / float64(w.most)
		window := window(LimitReading{ID: w.id, Label: w.label, DurationMinutes: w.hours * 60, UsedPercent: &percent, ResetsAt: w.resetsAt}, *out.ReadAt, now)
		window.LimitMinutes = w.most
		if window.State != WindowUnknown {
			// The app rounds plan hours down.
			whole, minutes := math.Floor(*window.UsedPercent), max(w.used, 0)
			window.UsedPercent, window.UsedMinutes = &whole, &minutes
		}
		out.Windows = append(out.Windows, window)
	}
	return out
}

func usage(in Readings, now time.Time) Usage {
	out := Usage{Since: in.Since.UTC(), Sessions: []Session{}}
	for _, session := range in.Sessions {
		worked := workedMinutes(session, in.Since, now)
		if session.Tokens == nil && (worked == nil || *worked == 0) {
			continue
		}
		id := plain(session.SessionID)
		out.Sessions = append(out.Sessions, Session{
			SessionID: id, ProjectID: plain(session.ProjectID), Title: cmp.Or(plain(session.Title), id), Kind: session.Kind, Harness: plain(session.Harness),
			Tokens: session.Tokens, WorkedMinutes: worked,
		})
	}
	slices.SortFunc(out.Sessions, func(a, b Session) int {
		return cmp.Or(cmp.Compare(value(b.Tokens), value(a.Tokens)), cmp.Compare(value(b.WorkedMinutes), value(a.WorkedMinutes)), cmp.Compare(a.SessionID, b.SessionID))
	})
	out.Others = max(len(out.Sessions)-maxListed, 0)
	out.Sessions = out.Sessions[:len(out.Sessions)-out.Others]
	return out
}

func value[T int | int64 | float64](p *T) T {
	if p == nil {
		return 0
	}
	return *p
}

func lastStart(turns []Turn) time.Time {
	var last time.Time
	for _, turn := range turns {
		if turn.StartedAt.After(last) {
			last = turn.StartedAt
		}
	}
	return last
}

// workedMinutes adds up the time the session's turns ran since since. A turn
// with no recorded end counts only when it is the newest one, up to now while
// the agent works and up to its last activity once it stopped.
func workedMinutes(session SessionReading, since, now time.Time) *int {
	if len(session.Turns) == 0 {
		return nil
	}
	newest := lastStart(session.Turns)
	turns := slices.SortedFunc(slices.Values(session.Turns), func(a, b Turn) int { return a.StartedAt.Compare(b.StartedAt) })
	var total time.Duration
	counted := since
	for _, turn := range turns {
		end := now
		switch {
		case turn.EndedAt != nil:
			end = *turn.EndedAt
		case turn.StartedAt.Before(newest):
			continue
		case session.Activity != "active" || session.Ended:
			end = session.LastActiveAt
		}
		if end.After(now) {
			end = now
		}
		start := turn.StartedAt
		if start.Before(counted) {
			start = counted
		}
		if end.After(start) {
			total += end.Sub(start)
			counted = end
		}
	}
	minutes := int(total.Round(time.Minute) / time.Minute)
	return &minutes
}

// quiet says why a session could be stopped, or nothing when it could not: it
// works, waits for the person, has ended, holds nothing, or coordinates others.
func quiet(session SessionReading, now time.Time) string {
	if session.Holds == "" || session.Ended || session.Kind == "orchestrator" || session.Activity != "idle" || session.LastActiveAt.IsZero() {
		return ""
	}
	switch {
	case session.DoneAt != nil && !session.DoneAt.Before(lastStart(session.Turns)):
		return QuietDone
	case now.Sub(session.LastActiveAt) >= quietAfter:
		return QuietIdle
	}
	return ""
}
