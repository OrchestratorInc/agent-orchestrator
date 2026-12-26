package domain

import (
	"strings"
	"testing"
	"time"
)

func TestCronNextFollowsLocalWallClock(t *testing.T) {
	kolkata := time.FixedZone("IST", 5*3600+30*60)
	cases := []struct {
		expr  string
		after time.Time
		want  time.Time
	}{
		{"0 9 * * *", time.Date(2026, 12, 14, 8, 59, 0, 0, kolkata), time.Date(2026, 12, 14, 9, 0, 0, 0, kolkata)},
		{"0 9 * * *", time.Date(2026, 12, 14, 9, 0, 0, 0, kolkata), time.Date(2026, 12, 15, 9, 0, 0, 0, kolkata)},
		{"*/15 * * * *", time.Date(2026, 12, 14, 10, 7, 30, 0, kolkata), time.Date(2026, 12, 14, 10, 15, 0, 0, kolkata)},
		{"30 18 * * mon-fri", time.Date(2026, 12, 18, 19, 0, 0, 0, kolkata), time.Date(2026, 12, 21, 18, 30, 0, 0, kolkata)},
		{"0 0 1 jan *", time.Date(2026, 12, 14, 0, 0, 0, 0, kolkata), time.Date(2027, 1, 1, 0, 0, 0, 0, kolkata)},
		{"0 12 13 * 5", time.Date(2026, 12, 14, 0, 0, 0, 0, kolkata), time.Date(2026, 12, 18, 12, 0, 0, 0, kolkata)},
		{"0 8 * * 7", time.Date(2026, 12, 14, 0, 0, 0, 0, kolkata), time.Date(2026, 12, 20, 8, 0, 0, 0, kolkata)},
	}
	for _, c := range cases {
		schedule, err := ParseCron(c.expr)
		if err != nil {
			t.Fatalf("%q: %v", c.expr, err)
		}
		if got := schedule.Next(c.after); !got.Equal(c.want) {
			t.Fatalf("%q after %v = %v, want %v", c.expr, c.after, got, c.want)
		}
	}
}

func TestCronLatestReturnsOnlyTheNewestMissedRun(t *testing.T) {
	schedule, err := ParseCron("0 * * * *")
	if err != nil {
		t.Fatal(err)
	}
	got, ok := schedule.Latest(time.Date(2026, 12, 14, 7, 0, 0, 0, time.UTC), time.Date(2026, 12, 14, 11, 0, 30, 0, time.UTC))
	if !ok || !got.Equal(time.Date(2026, 12, 14, 11, 0, 0, 0, time.UTC)) {
		t.Fatalf("latest = %v %v, want 11:00", got, ok)
	}
	if _, ok := schedule.Latest(time.Date(2026, 12, 14, 11, 0, 0, 0, time.UTC), time.Date(2026, 12, 14, 11, 59, 0, 0, time.UTC)); ok {
		t.Fatal("a run already taken came due again")
	}
}

func TestRoutineScheduleMustBeValidAndAtMostEvery15Minutes(t *testing.T) {
	for _, ok := range []string{"0 9 * * *", "*/15 * * * *", "0,30 * * * 1-5", "45 23 * * *"} {
		if err := ValidateRoutineSchedule(ok); err != nil {
			t.Fatalf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{"* * * * *", "*/5 * * * *", "0,10 9 * * *", "5,55 0,23 * * *", "0 9 * *", "61 * * * *", "0 9 30 2 *", "0 9 * * funday"} {
		if err := ValidateRoutineSchedule(bad); err == nil {
			t.Fatalf("%q was accepted", bad)
		}
	}
}

func TestValidateRoutines(t *testing.T) {
	good := OrchestratorRoutine{ID: "rt_abc123", Name: "Morning brief", Schedule: "0 9 * * *", Instruction: "Summarize"}
	zoned := OrchestratorRoutine{ID: "rt_abc124", Name: "London brief", Schedule: "0 9 * * *", Instruction: "Summarize", Timezone: "Europe/London"}
	if err := ValidateRoutines([]OrchestratorRoutine{good, zoned}); err != nil {
		t.Fatal(err)
	}
	for name, routines := range map[string][]OrchestratorRoutine{
		"bad id":          {{ID: "brief", Name: "x", Schedule: "0 9 * * *", Instruction: "x"}},
		"duplicate id":    {good, good},
		"no name":         {{ID: "rt_a", Schedule: "0 9 * * *", Instruction: "x"}},
		"no instruction":  {{ID: "rt_a", Name: "x", Schedule: "0 9 * * *"}},
		"too often":       {{ID: "rt_a", Name: "x", Schedule: "*/10 * * * *", Instruction: "x"}},
		"multi-line name": {{ID: "rt_a", Name: "a\nb", Schedule: "0 9 * * *", Instruction: "x"}},
		"bad runAs":       {{ID: "rt_a", Name: "x", Schedule: "0 9 * * *", Instruction: "x", RunAs: "bot"}},
		"bad timezone":    {{ID: "rt_a", Name: "x", Schedule: "0 9 * * *", Instruction: "x", Timezone: "Mars/Base"}},
		"Local timezone":  {{ID: "rt_a", Name: "x", Schedule: "0 9 * * *", Instruction: "x", Timezone: "Local"}},
	} {
		if err := (ProjectConfig{Routines: routines}).Validate(); err == nil {
			t.Fatalf("%s: accepted", name)
		}
	}
}

func TestOrchestratorYAMLAlwaysShowsPausedAndRoutineDefaults(t *testing.T) {
	project := ProjectRecord{ID: "proj", Config: ProjectConfig{Routines: []OrchestratorRoutine{
		{ID: "rt_a", Name: "Morning brief", Schedule: "0 9 * * *", Instruction: "Summarize"},
	}}}
	out, err := OrchestratorIdentityYAML(project, nil)
	if err != nil {
		t.Fatal(err)
	}
	text := string(out)
	for _, want := range []string{"\npaused: false\n", "onlyIfChanged: false", "schedule: 0 9 * * *"} {
		if !strings.Contains(text, want) {
			t.Fatalf("orchestrator.yaml lacks %q:\n%s", want, text)
		}
	}
	project.Config.Paused = true
	out, err = OrchestratorIdentityYAML(project, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(out), "paused:") != 1 || !strings.Contains(string(out), "paused: true") {
		t.Fatalf("paused project yaml:\n%s", out)
	}
}

func TestRoutineCatchUpIsAcceptedAndIgnored(t *testing.T) {
	// catchUp is deprecated: any value older configs hold, even one an older version rejected, still loads.
	for _, value := range []string{"", "next", "2h", "168h", "soon", "10s"} {
		r := OrchestratorRoutine{ID: "rt_a", Name: "Dance", Schedule: "30 18 * * *", Instruction: "x", CatchUp: value}
		if err := ValidateRoutines([]OrchestratorRoutine{r}); err != nil {
			t.Fatalf("catchUp %q: %v", value, err)
		}
	}
	project := ProjectRecord{ID: "proj", Config: ProjectConfig{Routines: []OrchestratorRoutine{
		{ID: "rt_a", Name: "Dance", Schedule: "30 18 * * *", Instruction: "x", CatchUp: "2h"},
	}}}
	out, err := OrchestratorIdentityYAML(project, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), "catchUp") {
		t.Fatalf("orchestrator.yaml shows the ignored catchUp:\n%s", out)
	}
}

func TestDescribeCron(t *testing.T) {
	cases := map[string]string{
		"30 18 * * *":   "Every day at 6:30 pm",
		"0 9 * * 1-5":   "Weekdays at 9:00 am",
		"0 9,17 * * *":  "Every day at 9:00 am and 5:00 pm",
		"15 10 * * mon": "Every Monday at 10:15 am",
		"0 8 1 * *":     "Monthly on day 1 at 8:00 am",
		"*/30 * * * *":  "Every 30 minutes",
		"0 */2 * * *":   "Every 2 hours at :00",
		"0 9 1-7 * 1":   "0 9 1-7 * 1",
		"0 9 * 1,6 *":   "0 9 * 1,6 *",
	}
	for expr, want := range cases {
		if got := DescribeCron(expr); got != want {
			t.Fatalf("DescribeCron(%q) = %q, want %q", expr, got, want)
		}
	}
}
