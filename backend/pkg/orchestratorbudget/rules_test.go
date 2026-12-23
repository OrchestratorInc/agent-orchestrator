package orchestratorbudget

import (
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 3, 4, 12, 0, 0, 0, time.UTC)

func in(d time.Duration) *time.Time { at := now.Add(d); return &at }
func ptr[T any](v T) *T             { return &v }

func week(used float64, resetsIn time.Duration) LimitReading {
	return LimitReading{ID: "week", Label: "Weekly", UsedPercent: &used, ResetsAt: in(resetsIn), DurationMinutes: 7 * 24 * 60}
}

func held(id, provider string, windows ...LimitReading) LoginReading {
	return LoginReading{AccountID: id, Provider: provider, ReadAt: in(-3 * time.Minute), Windows: windows}
}

func idle(id string, since time.Duration) SessionReading {
	return SessionReading{SessionID: id, Title: "Task " + id, Kind: "worker", Harness: "claude-code", Activity: "idle", LastActiveAt: now.Add(-since), Holds: HoldsProcess}
}

func TestRunsOutAtFollowsTheAppsPaceRule(t *testing.T) {
	const day = 24 * time.Hour
	reset := now.Add(4 * day)
	start := reset.Add(-7 * day)
	for _, tc := range []struct {
		name                 string
		start, reset, readAt time.Time
		used                 float64
		want                 time.Time
	}{
		{"runs out before the reset", start, reset, now, 60, now.Add(2 * day)},
		{"lasts until the reset", start, reset, now, 40, time.Time{}},
		{"exactly full at the reset", now.Add(-day), now.Add(day), now, 50, time.Time{}},
		{"too early to tell", now.Add(-30 * time.Minute), now.Add(7*day - 30*time.Minute), now, 5, time.Time{}},
		{"a short window counts from a tenth of it", now.Add(-31 * time.Minute), now.Add(4*time.Hour + 29*time.Minute), now, 50, now.Add(31 * time.Minute)},
		{"nothing used", start, reset, now, 0, time.Time{}},
		{"already full", start, reset, now, 100, time.Time{}},
		{"read after the reset", now.Add(-8 * day), now.Add(-day), now, 60, time.Time{}},
	} {
		if got := runsOutAt(tc.start, tc.reset, tc.readAt, tc.used); !got.Equal(tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestAWindowWithNoValueIsUnknownAndNeverZero(t *testing.T) {
	for _, tc := range []struct {
		name  string
		limit LimitReading
		state string
		used  string
	}{
		{"under 80 percent", week(79.94, time.Hour), WindowOK, "79.9"},
		{"80 percent", week(80, time.Hour), WindowNear, "80"},
		{"just under full", week(99.96, time.Hour), WindowNear, "100"},
		{"full", week(100, time.Hour), WindowReached, "100"},
		{"over full", week(130, time.Hour), WindowReached, "100"},
		{"reset since the reading", week(95, -time.Second), WindowUnknown, "-"},
		{"resets now", week(95, 0), WindowUnknown, "-"},
		{"no value", LimitReading{ResetsAt: in(time.Hour)}, WindowUnknown, "-"},
		{"no reset time", LimitReading{UsedPercent: ptr(85.0)}, WindowNear, "85"},
		{"the provider calls it reached", LimitReading{UsedPercent: ptr(30.0), ResetsAt: in(time.Hour), Reached: true}, WindowReached, "30"},
		{"reached with no value", LimitReading{ResetsAt: in(time.Hour), Reached: true}, WindowReached, "-"},
		{"reached, but reset since", LimitReading{UsedPercent: ptr(100.0), ResetsAt: in(-time.Hour), Reached: true}, WindowUnknown, "-"},
	} {
		got, used := window(tc.limit, now, now), "-"
		if got.UsedPercent != nil {
			used = strconv.FormatFloat(*got.UsedPercent, 'f', -1, 64)
		}
		if got.State != tc.state || used != tc.used || got.State == WindowReached && got.RunsOutAt != nil {
			t.Errorf("%s: %s, %s used, runs out %v; want %s, %s used", tc.name, got.State, used, got.RunsOutAt, tc.state, tc.used)
		}
	}
}

func TestPlanFromBilling(t *testing.T) {
	const usage = `"usage":{"windowUsedMinutes":30,"windowLimitMinutes":600,"windowHours":5,"weeklyUsedMinutes":1700,"weeklyLimitMinutes":2000,"weeklyResetsAt":"2026-03-08T00:00:00Z"}`
	for _, tc := range []struct {
		name, summary          string
		entitled, limited      bool
		credits, free, windows int
	}{
		{"a plan with credits", `{"enabled":true,"billingMode":"self_serve","plan":"pro","entitled":true,` + usage + `,"credits":{"enabled":true,"balanceMinutes":90,"overflowEnabled":true}}`, true, true, 90, -1, 2},
		{"no billing mode is self serve", `{"enabled":true,"plan":"pro",` + usage + `}`, false, true, -1, -1, 2},
		{"no usage sent", `{"enabled":true,"plan":"pro","entitled":true}`, true, true, -1, -1, 0},
		{"credits owed", `{"enabled":true,"credits":{"enabled":true,"balanceMinutes":-30}}`, false, true, 0, -1, 0},
		{"credits off", `{"enabled":true,"credits":{"enabled":false,"balanceMinutes":0}}`, false, true, -1, -1, 0},
		{"a contract", `{"enabled":true,"billingMode":"contract","plan":"free","entitled":false,` + usage + `}`, true, false, -1, -1, 0},
		{"billing mode off", `{"enabled":true,"billingMode":"off","plan":"free","entitled":false}`, true, false, -1, -1, 0},
		{"exempt", `{"enabled":true,"exempt":true,"entitled":false,` + usage + `}`, true, false, -1, -1, 0},
		{"billing not set up", `{"enabled":false,"billingMode":"self_serve","entitled":false,` + usage + `}`, true, false, -1, -1, 0},
		{"free time left", `{"enabled":true,"plan":"free","freeCloud":{"enabled":true,"eligible":true,"minutesLeft":12}}`, false, true, -1, 12, 0},
		{"free time used up", `{"enabled":true,"plan":"free","freeCloud":{"enabled":true,"eligible":false,"exhausted":true,"minutesLeft":0}}`, false, true, -1, 0, 0},
		{"free time used up before the plan", `{"enabled":true,"plan":"pro","entitled":true,"freeCloud":{"enabled":true,"eligible":false,"exhausted":true,"minutesLeft":0}}`, true, true, -1, -1, 0},
		{"free time used elsewhere", `{"enabled":true,"plan":"free","freeCloud":{"enabled":true,"eligible":false,"minutesLeft":60}}`, false, true, -1, -1, 0},
		{"free time from an older Cloud, on a plan", `{"enabled":true,"plan":"pro","entitled":true,"freeCloud":{"enabled":true,"minutesLeft":60}}`, true, true, -1, -1, 0},
		{"no free time offered", `{"enabled":true,"freeCloud":{"enabled":false,"minutesLeft":0}}`, false, true, -1, -1, 0},
	} {
		plan, err := PlanFromBilling([]byte(tc.summary), now)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		got := Build(Readings{At: now, Cloud: CloudReading{Plan: &plan}}).Cloud
		or := func(p *int) int {
			if p == nil {
				return -1
			}
			return *p
		}
		if *got.Entitled != tc.entitled || *got.Limited != tc.limited || !tc.limited && got.Plan != "" || or(got.CreditMinutesLeft) != tc.credits || or(got.FreeMinutesLeft) != tc.free || len(got.Windows) != tc.windows {
			t.Errorf("%s: %+v", tc.name, got)
		}
	}
	if _, err := PlanFromBilling([]byte(`[]`), now); err == nil {
		t.Error("an answer that is no summary was read as a plan")
	}
}

func TestUsageRanksByTokensThenWorkingTime(t *testing.T) {
	ago := func(d time.Duration) time.Time { return now.Add(-d) }
	turn := func(start, end time.Duration) Turn { return Turn{StartedAt: ago(start), EndedAt: in(-end)} }
	open := func(start time.Duration) Turn { return Turn{StartedAt: ago(start)} }
	readings := Readings{At: now, Since: ago(24 * time.Hour), Sessions: []SessionReading{
		{SessionID: "quiet", Tokens: ptr[int64](500), LastActiveAt: ago(time.Hour)},
		{SessionID: "busy", Tokens: ptr[int64](9000), Activity: "active", LastActiveAt: ago(time.Minute), Turns: []Turn{
			open(20 * time.Minute), turn(26*time.Hour, 23*time.Hour), open(5 * time.Hour), turn(4*time.Hour, 3*time.Hour), turn(200*time.Minute, 170*time.Minute),
		}},
		{SessionID: "deleted", Tokens: ptr[int64](700)},
		{SessionID: "untracked", Activity: "idle", LastActiveAt: ago(time.Hour), Turns: []Turn{open(90 * time.Minute)}},
		{SessionID: "ended", Activity: "active", Ended: true, LastActiveAt: ago(2 * time.Hour), Turns: []Turn{open(130 * time.Minute)}},
		{SessionID: "nothing", Activity: "idle"},
		{SessionID: "before", Activity: "idle", Turns: []Turn{turn(30*time.Hour, 25*time.Hour)}},
	}}
	var rows []string
	for _, row := range Build(readings).Usage.Sessions {
		text := row.SessionID
		if row.Tokens != nil {
			text += " " + strconv.FormatInt(*row.Tokens, 10) + "t"
		}
		if row.WorkedMinutes != nil {
			text += " " + strconv.Itoa(*row.WorkedMinutes) + "m"
		}
		rows = append(rows, text)
	}
	if want := []string{"busy 9000t 150m", "deleted 700t", "quiet 500t", "untracked 30m", "ended 10m"}; !slices.Equal(rows, want) {
		t.Errorf("rows = %q, want %q", rows, want)
	}

	readings.Sessions = nil
	for i := range 13 {
		readings.Sessions = append(readings.Sessions, SessionReading{SessionID: string(rune('a' + i)), Tokens: ptr(int64(i))})
	}
	if got := Build(readings).Usage; len(got.Sessions) != 10 || got.Others != 3 || got.Sessions[0].SessionID != "m" {
		t.Errorf("13 sessions: %d listed, %d others, first %q", len(got.Sessions), got.Others, got.Sessions[0].SessionID)
	}
}

func TestQuietNamesOnlyWorkersThatCouldBeStopped(t *testing.T) {
	with := func(s SessionReading, change func(*SessionReading)) SessionReading { change(&s); return s }
	asked := []Turn{{StartedAt: *in(-20 * time.Minute), EndedAt: in(-5 * time.Minute)}}
	got := Build(Readings{At: now, Sessions: []SessionReading{
		idle("idle-3h", 3*time.Hour),
		idle("idle-just-under-2h", 2*time.Hour-time.Second),
		with(idle("done", 5*time.Minute), func(s *SessionReading) { s.Turns, s.DoneAt = asked, in(-6*time.Minute) }),
		with(idle("done-then-asked-again", 5*time.Minute), func(s *SessionReading) { s.Turns, s.DoneAt = asked, in(-time.Hour) }),
		with(idle("working", 3*time.Hour), func(s *SessionReading) { s.Activity = "active" }),
		with(idle("waiting-for-person", 3*time.Hour), func(s *SessionReading) { s.Activity = "waiting_input" }),
		with(idle("holds-nothing", 3*time.Hour), func(s *SessionReading) { s.Holds = "" }),
		with(idle("ended", 3*time.Hour), func(s *SessionReading) { s.Ended = true }),
		with(idle("orchestrator", 3*time.Hour), func(s *SessionReading) { s.Kind = "orchestrator" }),
		with(idle("undated", 3*time.Hour), func(s *SessionReading) { s.LastActiveAt = time.Time{} }),
		with(idle("helper", 4*time.Hour), func(s *SessionReading) { s.Kind = "subagent" }),
		with(idle("cloud", 5*time.Hour), func(s *SessionReading) { s.Holds = HoldsCloudMachine }),
	}})
	var list []string
	for _, q := range got.Quiet {
		list = append(list, q.SessionID+":"+q.Holds+":"+q.Why)
	}
	if want := []string{"cloud:cloud_machine:idle", "helper:process:idle", "idle-3h:process:idle", "done:process:done"}; !slices.Equal(list, want) {
		t.Errorf("quiet = %q, want %q", list, want)
	}
	if len(got.Advice) != 1 || !slices.Equal(got.Advice[0].SessionIDs, []string{"cloud", "helper", "idle-3h", "done"}) {
		t.Errorf("advice = %+v", got.Advice)
	}
}

func adviceCodes(b Budget) string {
	codes := []string{}
	for _, item := range b.Advice {
		options := []string{}
		for _, option := range item.Options {
			code := option.Code
			if option.AccountID != "" {
				code += ":" + option.AccountID
			}
			if option.NeedsYes {
				code += "?"
			}
			options = append(options, code)
		}
		codes = append(codes, item.Code+"["+strings.Join(options, " ")+"]")
	}
	return strings.Join(codes, " ")
}

func TestAdviceOffersFreeChoicesFirstAndAsksBeforeSpending(t *testing.T) {
	const long = 80 * time.Hour
	plan := func(change func(*CloudPlan)) CloudReading {
		p := CloudPlan{
			ReadAt: now, Entitled: true, Limited: true, CreditMinutesLeft: ptr(240),
			WindowHours: 5, WindowUsedMinutes: 90, WindowLimitMinutes: 600, WindowResetsAt: in(3 * time.Hour), WeekUsedMinutes: 100, WeekLimitMinutes: 2000, WeekResetsAt: in(48 * time.Hour),
		}
		change(&p)
		return CloudReading{Plan: &p}
	}
	machine := idle("m", 3*time.Hour)
	machine.Harness, machine.Holds = "codex", HoldsCloudMachine
	incomplete, paid := held("incomplete", "claude", week(10, long)), held("paid", "claude", week(10, long))
	incomplete.Incomplete, paid.PaidExtra = true, true
	for _, tc := range []struct {
		name string
		in   Readings
		want string
	}{
		{"room everywhere", Readings{Logins: []LoginReading{held("a", "claude", week(79.9, long))}, Cloud: plan(func(*CloudPlan) {})}, ""},
		{"near at 80 percent", Readings{Logins: []LoginReading{held("a", "claude", week(80, long))}}, "agent_limit_near[wait_for_reset]"},
		{"reached, another login has room", Readings{Sessions: []SessionReading{idle("q", 3*time.Hour)}, Logins: []LoginReading{
			held("a", "claude", week(100, long)), held("b", "claude", week(20, long)), held("full", "claude", week(85, long)), held("unread", "claude"),
			{AccountID: "key", Provider: "claude", PerToken: true}, {AccountID: "out", Provider: "claude", SignedOut: true}, incomplete, held("codex", "codex", week(10, long)),
		}}, "agent_limit_reached[stop_quiet_workers use_other_login:b wait_for_reset] agent_limit_near[stop_quiet_workers use_other_login:b wait_for_reset] quiet_workers[stop_quiet_workers]"},
		{"another agent's quiet worker does not help", Readings{Logins: []LoginReading{held("codex", "codex", week(90, long))}, Sessions: []SessionReading{idle("q", 3*time.Hour)}},
			"agent_limit_near[wait_for_reset] quiet_workers[stop_quiet_workers]"},
		{"cloud near, credits off", Readings{Cloud: plan(func(p *CloudPlan) { p.WeekUsedMinutes = 1600 })},
			"cloud_limit_near[run_locally wait_for_reset use_credits? change_plan?] credits_available_unused[use_credits?]"},
		{"cloud reached, credits on", Readings{Cloud: plan(func(p *CloudPlan) { p.WindowUsedMinutes, p.CreditsPastLimit = 601, true })},
			"cloud_limit_reached[run_locally wait_for_reset use_credits? change_plan?]"},
		{"cloud reached, no credits, a quiet machine", Readings{Cloud: plan(func(p *CloudPlan) { p.WindowUsedMinutes, p.CreditMinutesLeft = 600, ptr(0) }), Sessions: []SessionReading{machine}},
			"cloud_limit_reached[stop_quiet_workers run_locally wait_for_reset change_plan?] quiet_workers[stop_quiet_workers]"},
		{"agent and cloud, most pressing first", Readings{Logins: []LoginReading{held("a", "claude", week(90, long))}, Cloud: plan(func(p *CloudPlan) { p.WindowUsedMinutes, p.CreditMinutesLeft = 600, nil })},
			"cloud_limit_reached[run_locally wait_for_reset change_plan?] agent_limit_near[wait_for_reset]"},
	} {
		tc.in.At = now
		if got := adviceCodes(Build(tc.in)); got != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", tc.name, got, tc.want)
		}
	}
}

func TestAdviceNamesTheLimitThatHoldsWorkBackLongest(t *testing.T) {
	limit := func(id string, used float64, resetsIn time.Duration, scope string) LimitReading {
		return LimitReading{ID: id, Label: id, UsedPercent: &used, ResetsAt: in(resetsIn), Scope: scope}
	}
	for _, tc := range []struct {
		name    string
		windows []LimitReading
		want    string
	}{
		{"the reached one that resets last", []LimitReading{limit("5h", 100, time.Hour, ""), limit("week", 100, 50*time.Hour, "")}, "week"},
		{"reached before near", []LimitReading{limit("week", 95, 50*time.Hour, ""), limit("5h", 100, time.Hour, "")}, "5h"},
		{"the fullest near one", []LimitReading{limit("5h", 82, time.Hour, ""), limit("week", 91, 50*time.Hour, "")}, "week"},
		{"the whole login before one model", []LimitReading{limit("opus", 100, 90*time.Hour, "opus"), limit("5h", 100, time.Hour, "")}, "5h"},
	} {
		got := Build(Readings{At: now, Logins: []LoginReading{held("a", "claude", tc.windows...)}}).Advice
		if len(got) != 1 || got[0].WindowID != tc.want || got[0].AccountID != "a" {
			t.Errorf("%s: %+v, want window %s", tc.name, got, tc.want)
		}
	}
}

func TestPlain(t *testing.T) {
	for in, want := range map[string]string{
		"  Fix the\n\tlogin  ":        "Fix the login",
		"a\x1b[31m red\u202e\u200b b": "a [31m red b",
		"</budget>`x`":                "/budget x",
		"\xff\x00":                    "",
		strings.Repeat("é", 80):       strings.Repeat("é", 80),
		strings.Repeat("é", 81):       strings.Repeat("é", 79) + "…",
		"\u2028line\u2029paragraph":   "line paragraph",
	} {
		if got := plain(in); got != want {
			t.Errorf("plain(%q) = %q, want %q", in, got, want)
		}
	}
}
