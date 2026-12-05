package oac

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/google/jsonschema-go/jsonschema"
	"gopkg.in/yaml.v3"
)

// specExample is the file OAC-SPEC.md shows, with the recipe's for_each as a
// list so it needs no checkout.
const specExample = `version: 1
projects:
  api:
    repo: github.com/acme/api
    branch: main
    harness: claude-code
    model: sonnet
    effort: medium
    setup: ["npm ci"]
    cleanup: []
    env: [NPM_TOKEN, DATABASE_URL]
automations:
  nightly-deps:
    project: api
    schedule: "0 2 * * 1-5"
    timezone: Europe/Stockholm
    kind: worker
    prompt: "Update dependencies and open one PR"
recipes:
  upgrade-lib:
    project: api
    task: "Upgrade lib in {{item}}, run the checks, open a PR"
    for_each: ["services/a", "services/b"]
    on: cloud
    max_parallel: 6
    budget: 8h
    kind: worker
    harness: claude-code
    model: sonnet
    checks: ["npm test"]
    open_pr: true
`

func mustValidate(t *testing.T, text string) *File {
	t.Helper()
	f, problems := Validate("orchestrator.yaml", []byte(text), CheckOptions{})
	if problems.Errors() > 0 {
		t.Fatalf("problems: %+v", problems)
	}
	return f
}

func TestParseSpecExample(t *testing.T) {
	f := mustValidate(t, specExample)
	if f.Version != 1 || len(f.Projects) != 1 || len(f.Automations) != 1 || len(f.Recipes) != 1 {
		t.Fatalf("file = %+v", f)
	}
	p := f.Projects[0]
	if p.Key != "api" || p.Repo != "github.com/acme/api" || p.Branch != "main" || p.Harness != "claude-code" || p.Model != "sonnet" || p.Effort != "medium" {
		t.Fatalf("project = %+v", p)
	}
	if !reflect.DeepEqual(p.Setup, []string{"npm ci"}) || p.Cleanup == nil || len(p.Cleanup) != 0 || !reflect.DeepEqual(p.Env, []string{"NPM_TOKEN", "DATABASE_URL"}) {
		t.Fatalf("project lists = %+v", p)
	}
	r := f.Recipes[0]
	if r.MaxParallel != 6 || r.BudgetMinutes != 480 || r.On != "cloud" || !r.OpenPR || !reflect.DeepEqual(r.ItemsList, []string{"services/a", "services/b"}) {
		t.Fatalf("recipe = %+v", r)
	}
	if r.Pos.Line != 20 || r.Fields.At("budget").Line != 26 {
		t.Fatalf("positions: recipe %+v budget %+v", r.Pos, r.Fields.At("budget"))
	}
}

func TestRecipeDefaults(t *testing.T) {
	f := mustValidate(t, "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nrecipes:\n  r:\n    project: p\n    task: do {{item}}\n    for_each: [a]\n")
	r := f.Recipes[0]
	if r.On != "cloud" || r.Kind != "worker" || r.MaxParallel != DefaultMaxParallel || !r.OpenPR || r.BudgetMinutes != 0 {
		t.Fatalf("defaults = %+v", r)
	}
}

func TestJSONFileParses(t *testing.T) {
	f := mustValidate(t, `{"$schema": "`+SchemaURL+`", "version": 1, "projects": {"web": {"repo": "https://github.com/acme/web.git"}}}`)
	if f.Projects[0].Repo != "github.com/acme/web" {
		t.Fatalf("repo = %q", f.Projects[0].Repo)
	}
}

// Each bad file reports the problem at its line and column.
func TestProblemsCarryLineAndColumn(t *testing.T) {
	cases := []struct {
		name, text, want string
	}{
		{"not yaml", "version: 1\nprojects: [\n", "orchestrator.yaml:2:1: error: not valid YAML"},
		{"empty", "", "the file is empty"},
		{"no version", "projects: {}\n", "version: is required"},
		{"wrong version", "version: 2\n", "orchestrator.yaml:1:10: error: version: must be from 1 to 1"},
		{"unknown top key", "version: 1\nservices: {}\n", "orchestrator.yaml:2:1: error: services: is not a known key"},
		{"unknown project key", "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    image: x\n", "orchestrator.yaml:5:5: error: projects.api.image: is not a known key"},
		{"bad harness", "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    harness: gpt\n", "orchestrator.yaml:5:14: error: projects.api.harness: must be one of claude-code, codex, cursor, opencode"},
		{"number for string", "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    branch: 2024\n", "5:13: error: projects.api.branch: must be a string (put it in quotes)"},
		{"no repo", "version: 1\nprojects:\n  api:\n    branch: main\n", "orchestrator.yaml:4:5: error: projects.api: needs repo"},
		{"repo and standalone", "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    standalone: true\n", "set repo or standalone: true, not both"},
		{"bad repo", "version: 1\nprojects:\n  api:\n    repo: gitlab.com/a/b\n", "4:11: error: projects.api.repo: must be a GitHub repository"},
		{"bad name", "version: 1\nprojects:\n  Api:\n    standalone: true\n", "3:3: error: projects.Api: names use lowercase"},
		{"duplicate key", "version: 1\nprojects:\n  api:\n    standalone: true\n    standalone: true\n", "5:5: error: projects.api.standalone: is set twice"},
		{"env value", "version: 1\nprojects:\n  api:\n    standalone: true\n    env: [\"TOKEN=abc\"]\n", "5:11: error: projects.api.env[0]: \"TOKEN=abc\" is not a variable name"},
		{"bad budget", "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: [a]\n    budget: 2 days\n", "10:13: error: recipes.r.budget: \"2 days\" is not a duration"},
		{"overflow on cloud", "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: [a]\n    overflow: cloud\n", "10:15: error: recipes.r.overflow: applies only with on: local"},
		{"max parallel", "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: [a]\n    max_parallel: 500\n", "10:19: error: recipes.r.max_parallel: must be from 1 to 100"},
		{"for_each shape", "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: services/*\n", "9:15: error: recipes.r.for_each: must be a list of items or { glob"},
		{"missing task", "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    for_each: [a]\n", "recipes.r.task: is required"},
		{"automation missing schedule", "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nautomations:\n  a:\n    project: p\n    prompt: x\n", "automations.a.schedule: is required"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, problems := Validate("orchestrator.yaml", []byte(tc.text), CheckOptions{})
			if problems.Errors() == 0 {
				t.Fatalf("no errors for %q", tc.text)
			}
			var all []string
			for _, p := range problems {
				all = append(all, p.Format("orchestrator.yaml"))
			}
			joined := strings.Join(all, "\n")
			if !strings.Contains(joined, tc.want) {
				t.Fatalf("problems:\n%s\nwant %q", joined, tc.want)
			}
		})
	}
}

func TestSemanticChecks(t *testing.T) {
	cases := []struct {
		name, text, want string
		opts             CheckOptions
		warning          bool
	}{
		{name: "unknown project", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: codex\nrecipes:\n  r:\n    project: web\n    task: t {{item}}\n    for_each: [a]\n", want: "8:14: error: recipes.r.project: no project \"web\" in this file (projects in this file: api)"},
		{name: "orchestrator automation", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: codex\nautomations:\n  a:\n    project: api\n    kind: orchestrator\n    schedule: \"0 2 * * *\"\n    prompt: x\n", want: "9:11: error: automations.a.kind: AO Cloud automations run workers only"},
		{name: "opencode automation", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: opencode\nautomations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n    prompt: x\n", want: "automations.a.harness: AO Cloud automations run claude-code, codex, cursor, not opencode"},
		{name: "no harness", text: "version: 1\nprojects:\n  api:\n    standalone: true\nautomations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n    prompt: x\n", want: "automations.a.harness: needs a harness"},
		{name: "bad cron", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: codex\nautomations:\n  a:\n    project: api\n    schedule: \"*/5 * * * *\"\n    prompt: x\n", want: "9:15: error: automations.a.schedule: cron minute must be a number"},
		{name: "too often", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: codex\nautomations:\n  a:\n    project: api\n    schedule: FREQ=MINUTELY\n    prompt: x\n", want: "FREQ=MINUTELY runs too often"},
		{name: "count", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: codex\nautomations:\n  a:\n    project: api\n    schedule: FREQ=DAILY;BYHOUR=2;COUNT=3\n    prompt: x\n", want: "COUNT is not allowed"},
		{name: "timezone", text: "version: 1\nprojects:\n  api:\n    standalone: true\n    harness: codex\nautomations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n    timezone: Mars/Olympus\n    prompt: x\n", want: "10:15: error: automations.a.timezone: \"Mars/Olympus\" is not an IANA timezone"},
		{name: "unknown placeholder", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nrecipes:\n  r:\n    project: p\n    task: \"fix {{item.path}} with ${{ secrets.X }}\"\n    for_each: [a]\n", want: "9:11: error: recipes.r.task: unknown placeholder {{item.path}}, {{secrets.X}}"},
		{name: "reserved recipe", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nrecipes:\n  status:\n    project: p\n    task: t {{item}}\n    for_each: [a]\n", want: "7:3: error: recipes.status: \"status\" is an `ao run` subcommand"},
		{name: "cloud recipe without harness", text: "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: [a]\n", want: "recipes.r.harness: a cloud run needs a harness"},
		{name: "glob on standalone", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: { glob: \"*\" }\n", want: "project p is standalone, so there is no repository to glob"},
		{name: "glob escapes", text: "version: 1\nprojects:\n  p:\n    repo: github.com/a/b\n    harness: codex\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: { glob: \"../*\" }\n", want: "is not a glob relative to the repository"},
		{name: "reserved env", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    env: [AO_TOKEN]\n", want: "AO_TOKEN is reserved by AO Cloud"},
		{name: "unknown model", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\n    model: gpt-9\n", want: "6:12: error: projects.p.model: codex does not offer model \"gpt-9\" (it offers gpt-5.6-terra)", opts: CheckOptions{Models: map[string][]Model{"codex": {{ID: "gpt-5.6-terra", Efforts: []string{"low", "medium"}}}}}},
		{name: "effort for model", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\n    model: gpt-5.6-terra\n    effort: max\n", want: "7:13: error: projects.p.effort: model gpt-5.6-terra takes effort low, medium, not max", opts: CheckOptions{Models: map[string][]Model{"codex": {{ID: "gpt-5.6-terra", Efforts: []string{"low", "medium"}}}}}},
		{name: "same task for every item", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nrecipes:\n  r:\n    project: p\n    task: do it\n    for_each: [a]\n", want: "warning: recipes.r.task: has no {{item}}", warning: true},
		{name: "over the org limit", text: "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: [a]\n    max_parallel: 8\n", want: "11:19: warning: recipes.r.max_parallel: is 8 but the organization allows 3", opts: CheckOptions{MaxActiveSessions: 3}, warning: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, problems := Validate("orchestrator.yaml", []byte(tc.text), tc.opts)
			if tc.warning && problems.Errors() != 0 {
				t.Fatalf("errors %+v", problems)
			}
			var all []string
			for _, p := range problems {
				all = append(all, p.Format("orchestrator.yaml"))
			}
			if joined := strings.Join(all, "\n"); !strings.Contains(joined, tc.want) {
				t.Fatalf("problems:\n%s\nwant %q", joined, tc.want)
			}
		})
	}
}

func TestExpandOnlyReplacesItemPlaceholders(t *testing.T) {
	task := "Upgrade lib in {{item}} ({{ item.name }}); keep $HOME and $(whoami) and {{other}}"
	got := Expand(task, "services/api/")
	want := "Upgrade lib in services/api/ (api); keep $HOME and $(whoami) and {{other}}"
	if got != want {
		t.Fatalf("Expand = %q", got)
	}
	if ItemName("README.md") != "README.md" || ItemName("a/b/c.go") != "c.go" {
		t.Fatal("ItemName")
	}
}

func TestItemsFromGlobAndList(t *testing.T) {
	root := t.TempDir()
	for _, dir := range []string{"services/b", "services/a", ".git/services", "other"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "services", "README.md"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	r := &Recipe{ItemsGlob: "services/*", Task: "do {{item}} as {{item.name}}"}
	items, err := Items(r, root)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(items, []string{"services/README.md", "services/a", "services/b"}) {
		t.Fatalf("items = %v", items)
	}
	if _, err := Items(r, ""); !errors.Is(err, ErrNeedItems) {
		t.Fatalf("no checkout: %v", err)
	}
	if _, err := Items(&Recipe{ItemsGlob: "nothing/*"}, root); err == nil || !strings.Contains(err.Error(), "matches nothing") {
		t.Fatalf("no match: %v", err)
	}
	listed, _ := Items(&Recipe{ItemsList: []string{"x", "y"}}, "")
	if !reflect.DeepEqual(listed, []string{"x", "y"}) {
		t.Fatalf("list = %v", listed)
	}
	built, err := BuildItems(r, items[1:])
	if err != nil || len(built) != 2 || built[0].Prompt != "do services/a as a" {
		t.Fatalf("built = %+v %v", built, err)
	}
	if _, err := BuildItems(r, []string{"a", "a"}); err == nil {
		t.Fatal("duplicate items accepted")
	}
}

func TestNormalizeRepoAndManagedBy(t *testing.T) {
	for in, want := range map[string]string{
		"git@github.com:Acme/api.git":         "github.com/Acme/api",
		"https://github.com/acme/api.git":     "github.com/acme/api",
		"https://user@github.com/acme/api":    "github.com/acme/api",
		"ssh://git@github.com/acme/api.git":   "github.com/acme/api",
		"github.com/acme/api":                 "github.com/acme/api",
		"https://github.com/acme/api/":        "github.com/acme/api",
		"https://gitlab.com/acme/api":         "",
		"https://github.com/acme":             "",
		"https://github.com/acme/api/tree/xx": "",
	} {
		got, ok := NormalizeRepo(in)
		if got != want || ok != (want != "") {
			t.Errorf("NormalizeRepo(%q) = %q, %v", in, got, ok)
		}
	}
	if got := ManagedByID("github.com/acme/api", "ops/orchestrator.yaml", "/x/ops/orchestrator.yaml"); got != "github.com/acme/api/ops/orchestrator.yaml" {
		t.Fatalf("ManagedByID = %q", got)
	}
	local := ManagedByID("", "", "/home/me/orchestrator.yaml")
	if !strings.HasPrefix(local, "local/") || !strings.HasSuffix(local, "/orchestrator.yaml") || strings.Contains(local, "home") {
		t.Fatalf("local ManagedByID = %q", local)
	}
}

func TestDiscoverStopsAtRepositoryRoot(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	deep := filepath.Join(repo, "a", "b")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	// A file above the repository is not this repository's.
	if err := os.WriteFile(filepath.Join(root, "orchestrator.yaml"), []byte("version: 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Discover(deep); got != "" {
		t.Fatalf("Discover found %q above the repository root", got)
	}
	if err := os.WriteFile(filepath.Join(repo, "orchestrator.yml"), []byte("version: 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Discover(deep); got != filepath.Join(repo, "orchestrator.yml") {
		t.Fatalf("Discover = %q", got)
	}
}

func TestSchedules(t *testing.T) {
	r, err := ParseSchedule("0 2 * * 1-5")
	if err != nil || r.String() != "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0" {
		t.Fatalf("cron = %v %v", r, err)
	}
	// AO Cloud stores the cron as a rule with its DTSTART anchor.
	stored := "DTSTART;TZID=Europe/Stockholm:20261205T020000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0;BYSECOND=0"
	if !SameSchedule("0 2 * * 1-5", stored) || SameSchedule("0 3 * * 1-5", stored) {
		t.Fatal("SameSchedule")
	}
	if got := ScheduleForFile(stored); got != "0 2 * * 1-5" {
		t.Fatalf("ScheduleForFile = %q", got)
	}
	if got := ScheduleForFile("RRULE:FREQ=HOURLY;INTERVAL=4;BYMINUTE=15"); got != "FREQ=HOURLY;INTERVAL=4;BYMINUTE=15" {
		t.Fatalf("hourly = %q", got)
	}
	if got := ScheduleForFile("FREQ=WEEKLY;BYDAY=SU,SA;BYHOUR=9;BYMINUTE=30"); got != "30 9 * * 6,0" {
		t.Fatalf("weekend = %q", got)
	}
	if field, value := ScheduleBody("0  2 * * *"); field != "cron" || value != "0 2 * * *" {
		t.Fatalf("ScheduleBody cron = %s %s", field, value)
	}
	if field, value := ScheduleBody("RRULE:FREQ=DAILY;BYHOUR=2;BYMINUTE=0"); field != "rrule" || value != "FREQ=DAILY;BYHOUR=2;BYMINUTE=0" {
		t.Fatalf("ScheduleBody rrule = %s %s", field, value)
	}
	for _, d := range []struct {
		in   string
		want int
	}{{"90m", 90}, {"8h", 480}, {"1h30m", 90}} {
		if got, err := ParseDuration(d.in); err != nil || got != d.want {
			t.Errorf("ParseDuration(%q) = %d, %v", d.in, got, err)
		}
	}
	for _, bad := range []string{"", "0m", "1d", "h", "1.5h"} {
		if _, err := ParseDuration(bad); err == nil {
			t.Errorf("ParseDuration(%q) accepted", bad)
		}
	}
	if FormatDuration(90) != "1h30m" || FormatDuration(480) != "8h" || FormatDuration(45) != "45m" {
		t.Fatal("FormatDuration")
	}
}

func cloudState() State {
	return State{
		Projects: []CloudProject{
			{ID: "p-api", Name: "api", Repo: "github.com/acme/api", Branch: "main", Harness: "claude-code", Model: "sonnet", Effort: "medium", Setup: []string{"npm ci"}, EnvNames: []string{"NPM_TOKEN"}, EnvKnown: true},
			{ID: "p-hand", Name: "Hand made", Repo: "github.com/acme/hand", Branch: "main"},
		},
		Automations: []CloudAutomation{
			{ID: "a-1", ProjectID: "p-api", Name: "nightly-deps", Prompt: "Update dependencies and open one PR", RRule: "DTSTART:20261205T020000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0;BYSECOND=0", Timezone: "Europe/Stockholm", Harness: "claude-code", Model: "sonnet", Effort: "medium", Enabled: true, MaxRuntimeMinutes: 60},
		},
	}
}

func byKey(plan *Plan, typ, key string) Change {
	for _, c := range plan.Changes {
		if c.Type == typ && (c.Key == key || (c.Key == "" && c.Name == key)) {
			return c
		}
	}
	return Change{}
}

const managed = "github.com/acme/api/orchestrator.yaml"

func TestPlanAdoptsUpdatesAndCreates(t *testing.T) {
	f := mustValidate(t, strings.Replace(specExample, "automations:", "  web:\n    repo: github.com/acme/web\n    harness: codex\nautomations:", 1))
	plan, err := BuildPlan(f, managed, cloudState(), false)
	if err != nil {
		t.Fatal(err)
	}
	// Made by hand and matching the file (cleanup: [] is the cloud's none):
	// adopted, no field changes.
	if api := byKey(plan, "project", "api"); api.Action != ActionAdopt || api.ID != "p-api" || len(api.Diffs) != 0 {
		t.Fatalf("api = %+v", api)
	}
	if web := byKey(plan, "project", "web"); web.Action != ActionCreate || web.ID != "" {
		t.Fatalf("web = %+v", web)
	}
	auto := byKey(plan, "automation", "nightly-deps")
	if auto.Action != ActionAdopt || auto.ID != "a-1" || len(auto.Diffs) != 0 {
		t.Fatalf("automation = %+v", auto)
	}
	if len(plan.MissingEnv) != 1 || !reflect.DeepEqual(plan.MissingEnv[0].Missing, []string{"DATABASE_URL"}) {
		t.Fatalf("missing env = %+v", plan.MissingEnv)
	}
	for _, c := range plan.Changes {
		if c.ID == "p-hand" {
			t.Fatalf("a hand-made project the file does not name was planned: %+v", c)
		}
	}
}

func TestPlanUpdatesOnlyWhatTheFileSets(t *testing.T) {
	st := cloudState()
	st.Projects[0].ManagedBy = managed
	st.Automations[0].ManagedBy = managed
	f := mustValidate(t, `version: 1
projects:
  api:
    repo: github.com/acme/api
    branch: develop
automations:
  nightly-deps:
    project: api
    schedule: "0 3 * * 1-5"
    timezone: Europe/Stockholm
    harness: claude-code
    prompt: "Update dependencies and open one PR"
`)
	plan, err := BuildPlan(f, managed, st, false)
	if err != nil {
		t.Fatal(err)
	}
	api := byKey(plan, "project", "api")
	if api.Action != ActionUpdate || !reflect.DeepEqual(api.Diffs, []Diff{{Field: "branch", From: "main", To: "develop"}}) {
		t.Fatalf("api = %+v", api)
	}
	auto := byKey(plan, "automation", "nightly-deps")
	if auto.Action != ActionUpdate || len(auto.Diffs) != 1 || auto.Diffs[0].Field != "schedule" || auto.Diffs[0].From != "0 2 * * 1-5" {
		t.Fatalf("automation = %+v", auto)
	}
}

func TestPrunePlansDeletesOnlyForThisFilesMarker(t *testing.T) {
	st := cloudState()
	st.Projects = append(st.Projects,
		CloudProject{ID: "p-old", Name: "old", Repo: "github.com/acme/old", ManagedBy: managed},
		CloudProject{ID: "p-other", Name: "other", Repo: "github.com/acme/other", ManagedBy: "github.com/acme/other/orchestrator.yaml"},
	)
	st.Automations = append(st.Automations, CloudAutomation{ID: "a-old", ProjectID: "p-old", Name: "gone", ManagedBy: managed})
	f := mustValidate(t, specExample)
	kept, err := BuildPlan(f, managed, st, false)
	if err != nil {
		t.Fatal(err)
	}
	if c := byKey(kept, "project", "old"); c.Action != ActionOrphan {
		t.Fatalf("without --prune: %+v", c)
	}
	if kept.HasChanges() && kept.Counts()[ActionDelete] > 0 {
		t.Fatal("deletes planned without --prune")
	}
	pruned, err := BuildPlan(f, managed, st, true)
	if err != nil {
		t.Fatal(err)
	}
	deleted := map[string]bool{}
	for _, c := range pruned.Changes {
		if c.Action == ActionDelete {
			deleted[c.ID] = true
		}
	}
	if !reflect.DeepEqual(deleted, map[string]bool{"p-old": true, "a-old": true}) {
		t.Fatalf("deleted = %v", deleted)
	}
	// Automations are deleted before their projects.
	if pruned.Changes[len(pruned.Changes)-1].ID != "p-old" {
		t.Fatalf("order = %+v", pruned.Changes)
	}
}

func TestPlanRefusesAnotherFilesResource(t *testing.T) {
	st := cloudState()
	st.Projects[0].ManagedBy = "github.com/acme/infra/orchestrator.yaml"
	_, err := BuildPlan(mustValidate(t, specExample), managed, st, false)
	var ce *ConflictError
	if !errors.As(err, &ce) || !strings.Contains(err.Error(), "managed by another file") {
		t.Fatalf("err = %v", err)
	}
	st = cloudState()
	st.Projects[0].Name = "API"
	st.Projects = append(st.Projects, CloudProject{ID: "p-api2", Name: "api copy", Repo: "github.com/acme/api"})
	if _, err := BuildPlan(mustValidate(t, specExample), managed, st, false); err == nil || !strings.Contains(err.Error(), "2 cloud projects use github.com/acme/api") {
		t.Fatalf("ambiguous: %v", err)
	}
}

// export, then validate, then plan shows no changes: every resource is
// adopted and nothing is created, updated or deleted.
func TestExportRoundTrip(t *testing.T) {
	st := cloudState()
	st.Projects = append(st.Projects, CloudProject{ID: "p-solo", Name: "Research notes", Standalone: true, Harness: "codex", EnvKnown: true})
	st.Automations = append(st.Automations,
		CloudAutomation{ID: "a-2", ProjectID: "p-solo", Name: "Weekly digest", Prompt: "Summarize the week.\nKeep it short.", RRule: "FREQ=HOURLY;INTERVAL=6;BYMINUTE=0", Timezone: "UTC", Harness: "codex", Enabled: false, MaxRuntimeMinutes: 30},
		CloudAutomation{ID: "a-gone", ProjectID: "p-deleted", Name: "orphan", RRule: "FREQ=DAILY;BYHOUR=1;BYMINUTE=0", Timezone: "UTC"},
	)
	data, err := Export(ExportInput{Projects: st.Projects, Automations: st.Automations})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if !strings.HasPrefix(text, "# yaml-language-server: $schema="+SchemaURL) || strings.Contains(text, "recipes") || strings.Contains(text, "orphan") {
		t.Fatalf("export:\n%s", text)
	}
	f := mustValidate(t, text)
	schemaValid(t, data)
	plan, err := BuildPlan(f, managed, st, false)
	if err != nil {
		t.Fatal(err)
	}
	if plan.HasChanges() {
		t.Fatalf("plan after export has changes: %+v\n%s", plan.Changes, text)
	}
	if got := plan.Counts()[ActionAdopt]; got != 5 {
		t.Fatalf("adopted %d, want 5: %+v", got, plan.Changes)
	}
}

func TestBasicTemplateValidates(t *testing.T) {
	for _, in := range []TemplateInput{{Repo: "github.com/acme/agent-orchestrator", Branch: "main"}, {}} {
		data := BasicTemplate(in)
		f := mustValidate(t, string(data))
		schemaValid(t, data)
		if len(f.Projects) != 1 || len(f.Recipes) != 1 {
			t.Fatalf("template = %+v", f)
		}
		if in.Repo != "" && f.Projects[0].Repo != in.Repo {
			t.Fatalf("repo = %q", f.Projects[0].Repo)
		}
	}
}

func loadSchema(t *testing.T) *jsonschema.Resolved {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "schemas", "orchestrator.v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var s jsonschema.Schema
	if err := json.Unmarshal(data, &s); err != nil {
		t.Fatal(err)
	}
	resolved, err := s.Resolve(nil)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func asJSON(t *testing.T, data []byte) any {
	t.Helper()
	var v any
	if err := yaml.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func schemaValid(t *testing.T, data []byte) {
	t.Helper()
	if err := loadSchema(t).Validate(asJSON(t, data)); err != nil {
		t.Fatalf("JSON Schema refuses a file the checker accepts: %v\n%s", err, data)
	}
}

// The published JSON Schema and the checker agree: what the checker accepts
// the schema accepts, and every shape problem the checker reports, the schema
// reports too.
func TestSchemaAgreesWithChecker(t *testing.T) {
	schemaValid(t, []byte(specExample))
	schemaValid(t, []byte(`{"$schema": "x", "version": 1, "projects": {"web": {"repo": "https://github.com/acme/web.git"}}}`))
	schema := loadSchema(t)
	bad := map[string]string{
		"no version":          "projects: {}\n",
		"wrong version":       "version: 2\n",
		"unknown key":         "version: 1\nservices: {}\n",
		"bad harness":         "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    harness: gpt\n",
		"number for string":   "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    branch: 2024\n",
		"no repo":             "version: 1\nprojects:\n  api:\n    branch: main\n",
		"repo and standalone": "version: 1\nprojects:\n  api:\n    repo: github.com/a/b\n    standalone: true\n",
		"bad repo":            "version: 1\nprojects:\n  api:\n    repo: gitlab.com/a/b\n",
		"bad name":            "version: 1\nprojects:\n  Api:\n    standalone: true\n",
		"env value":           "version: 1\nprojects:\n  api:\n    standalone: true\n    env: [\"TOKEN=abc\"]\n",
		"bad budget":          "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: [a]\n    budget: 2 days\n",
		"overflow on cloud":   "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: [a]\n    on: cloud\n    overflow: cloud\n",
		"max parallel":        "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: [a]\n    max_parallel: 500\n",
		"for_each shape":      "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: services/*\n",
		"missing task":        "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    for_each: [a]\n",
		"duplicate items":     "version: 1\nprojects:\n  p:\n    standalone: true\nrecipes:\n  r:\n    project: p\n    task: t\n    for_each: [a, a]\n",
		"bad effort":          "version: 1\nprojects:\n  p:\n    standalone: true\n    effort: extreme\n",
	}
	for name, text := range bad {
		t.Run(name, func(t *testing.T) {
			if _, problems := Parse("f", []byte(text)); problems.Errors() == 0 {
				t.Fatalf("checker accepts %q", text)
			}
			if err := schema.Validate(asJSON(t, []byte(text))); err == nil {
				t.Fatalf("schema accepts %q", text)
			}
		})
	}
}

func TestCloudRunsNeedAChatHarness(t *testing.T) {
	text := "version: 1\nprojects:\n  p:\n    standalone: true\n    harness: opencode\nrecipes:\n  r:\n    project: p\n    task: t {{item}}\n    for_each: [a]\n"
	_, problems := Validate("orchestrator.yaml", []byte(text), CheckOptions{})
	if problems.Errors() != 1 || !strings.Contains(problems[0].Message, "a cloud run needs a harness with Chat (claude-code, codex, cursor), not opencode") {
		t.Fatalf("problems = %+v", problems)
	}
	// On this machine any harness runs.
	local := strings.Replace(text, "    for_each: [a]\n", "    for_each: [a]\n    on: local\n", 1)
	if _, problems := Validate("orchestrator.yaml", []byte(local), CheckOptions{}); problems.Errors() != 0 {
		t.Fatalf("local problems = %+v", problems)
	}
}

func TestManagedByIDEscapesWhitespace(t *testing.T) {
	if got := ManagedByID("github.com/acme/api", "ops team/orchestrator.yaml", "/x"); got != "github.com/acme/api/ops%20team/orchestrator.yaml" {
		t.Fatalf("ManagedByID = %q", got)
	}
}

// Q4: a project's model and effort belong to its harness, so an automation
// or recipe on another harness does not take them, and a model error the
// resource inherits still has a line and column.
func TestModelAndEffortInheritOnlyWithTheProjectsHarness(t *testing.T) {
	f := mustValidate(t, `version: 1
projects:
  api:
    standalone: true
    harness: claude-code
    model: sonnet
    effort: high
automations:
  nightly:
    project: api
    harness: codex
    schedule: "0 2 * * *"
    prompt: x
  same:
    project: api
    schedule: "0 3 * * *"
    prompt: y
recipes:
  r:
    project: api
    harness: codex
    task: t {{item}}
    for_each: [a]
`)
	api := f.Projects[0]
	if got := f.Automations[0].Effective(api); got.Harness != "codex" || got.Model != "" || got.Effort != "" {
		t.Fatalf("codex automation took the project's Claude settings: %+v", got)
	}
	if got := f.Automations[1].Effective(api); got.Harness != "claude-code" || got.Model != "sonnet" || got.Effort != "high" {
		t.Fatalf("same-harness automation = %+v", got)
	}
	if got := f.Recipes[0].Effective(api); got.Harness != "codex" || got.Model != "" {
		t.Fatalf("codex recipe = %+v", got)
	}
	plan, err := BuildPlan(f, managed, State{}, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range byKey(plan, "automation", "nightly").Diffs {
		if d.Field == "model" || d.Field == "effort" {
			t.Fatalf("codex automation plans %s %q", d.Field, d.To)
		}
	}
	// With the catalogs known, the file is valid: nothing checks sonnet against codex.
	opts := CheckOptions{Models: map[string][]Model{"codex": {{ID: "gpt-5.6-terra"}}, "claude-code": {{ID: "sonnet", Efforts: []string{"low", "high"}}}}}
	if problems := Check(f, opts); problems.Errors() != 0 {
		t.Fatalf("problems = %+v", problems)
	}
	// An inherited model the harness does not offer is reported at the resource.
	bad := strings.Replace(specExample, "    model: sonnet\n    effort: medium\n", "    model: opus-99\n", 1)
	_, problems := Validate("orchestrator.yaml", []byte(bad), CheckOptions{Models: map[string][]Model{"claude-code": {{ID: "sonnet"}}}})
	if problems.Errors() == 0 {
		t.Fatal("no error for an unknown inherited model")
	}
	for _, p := range problems {
		if p.Line == 0 || p.Column == 0 {
			t.Fatalf("problem without a position: %+v", p)
		}
	}
}

// Every problem the checker reports carries a line and column.
func TestEveryProblemHasAPosition(t *testing.T) {
	texts := []string{
		"", "version: 1\nprojects: [\n", "[1, 2]\n", "projects: {}\n", specExample + "  extra: 1\n",
		"version: 1\nprojects:\n  p:\n    standalone: true\n    harness: codex\n    model: nope\nautomations:\n  a:\n    project: q\n    schedule: bad\n    prompt: x {{item}}\n",
	}
	opts := CheckOptions{Models: map[string][]Model{"codex": {{ID: "gpt-5.6-terra"}}}}
	for _, text := range texts {
		_, problems := Validate("orchestrator.yaml", []byte(text), opts)
		if len(problems) == 0 {
			t.Fatalf("no problems for %q", text)
		}
		for _, p := range problems {
			if p.Line == 0 || p.Column == 0 {
				t.Fatalf("%q: problem without a position: %+v", text, p)
			}
		}
	}
}

// Q4 and Q10: export leaves out a model its harness does not offer (and an
// effort the model does not take), with a comment, and puts the env comment
// on the env line.
func TestExportWritesOnlyValidModelsAndCommentsEnv(t *testing.T) {
	st := State{
		Projects: []CloudProject{{ID: "p1", Name: "api", Repo: "github.com/acme/api", Harness: "claude-code", Model: "sonnet", Effort: "ultra", EnvNames: []string{"NPM_TOKEN"}}},
		Automations: []CloudAutomation{
			{ID: "a1", ProjectID: "p1", Name: "nightly", Prompt: "x", RRule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0", Timezone: "UTC", Harness: "codex", Model: "sonnet", Effort: "low", Enabled: true, MaxRuntimeMinutes: 60},
		},
	}
	models := map[string][]Model{"codex": {{ID: "gpt-5.6-terra", Efforts: []string{"low"}}}, "claude-code": {{ID: "sonnet", Efforts: []string{"low", "high"}}}}
	data, err := Export(ExportInput{Projects: st.Projects, Automations: st.Automations, Models: models})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, line := range strings.Split(text, "\n") {
		if strings.Contains(line, "env:") && !strings.Contains(line, "names only") {
			t.Fatalf("env line has no comment: %q\n%s", line, text)
		}
		if strings.HasPrefix(strings.TrimSpace(line), "automations:") && strings.Contains(line, "#") {
			t.Fatalf("a comment landed on automations: %q", line)
		}
	}
	if !strings.Contains(text, "# model sonnet left out: codex does not offer it") || !strings.Contains(text, "# effort ultra left out: sonnet does not take it") {
		t.Fatalf("export:\n%s", text)
	}
	f, problems := Validate("orchestrator.yaml", data, CheckOptions{Models: models})
	if problems.Errors() != 0 {
		t.Fatalf("export does not validate: %+v\n%s", problems, text)
	}
	if plan, err := BuildPlan(f, managed, st, false); err != nil || plan.HasChanges() {
		t.Fatalf("plan after export: %v %+v", err, plan)
	}
}

// Q11: the JSON form of an export is a valid orchestrator.json with the same
// content.
func TestExportJSONIsTheSameFile(t *testing.T) {
	st := cloudState()
	data, err := Export(ExportInput{Projects: st.Projects, Automations: st.Automations})
	if err != nil {
		t.Fatal(err)
	}
	asJSON, err := ExportJSON(data)
	if err != nil {
		t.Fatal(err)
	}
	var probe map[string]any
	if err := json.Unmarshal(asJSON, &probe); err != nil || probe["$schema"] != SchemaURL || probe["version"] != float64(1) {
		t.Fatalf("json = %v %v\n%s", err, probe, asJSON)
	}
	f := mustValidate(t, string(asJSON))
	schemaValid(t, asJSON)
	if plan, err := BuildPlan(f, managed, st, false); err != nil || plan.HasChanges() {
		t.Fatalf("plan after JSON export: %v %+v", err, plan)
	}
}

func TestExportLeavesOutEffortsTheFileDoesNotTake(t *testing.T) {
	data, err := Export(ExportInput{Projects: []CloudProject{{ID: "p1", Name: "api", Repo: "github.com/acme/api", Harness: "codex", Model: "gpt-5.6-terra", Effort: "minimal"}}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "# effort minimal left out: the file takes low, medium, high, xhigh, max") {
		t.Fatalf("export:\n%s", data)
	}
	mustValidate(t, string(data))
}

// Projects the file cannot tell apart (same repository and name, or two
// standalone projects with one name, as on a shared staging org) are pinned by
// id, so the export plans to no change; what another file manages is left out.
func TestExportPinsLookalikeProjectsByID(t *testing.T) {
	const (
		s1 = "aaaaaaaa-0000-4000-8000-000000000001"
		s2 = "aaaaaaaa-0000-4000-8000-000000000002"
		r1 = "bbbbbbbb-0000-4000-8000-000000000001"
		r2 = "bbbbbbbb-0000-4000-8000-000000000002"
	)
	st := State{
		Projects: []CloudProject{
			{ID: s1, Name: "scratch (delete me)", Standalone: true},
			{ID: s2, Name: "scratch (delete me)", Standalone: true},
			{ID: r1, Name: "api", Repo: "github.com/acme/api"},
			{ID: r2, Name: "api", Repo: "github.com/acme/api"},
			{ID: "cccccccc-0000-4000-8000-000000000001", Name: "web", Repo: "github.com/acme/web"},
			{ID: "dddddddd-0000-4000-8000-000000000001", Name: "infra", Repo: "github.com/acme/infra", ManagedBy: "github.com/acme/infra/orchestrator.yaml"},
		},
		Automations: []CloudAutomation{
			{ID: "a1", ProjectID: r2, Name: "nightly", Prompt: "x", RRule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0", Timezone: "UTC", Harness: "codex", Enabled: true, MaxRuntimeMinutes: 60},
			{ID: "a2", ProjectID: "dddddddd-0000-4000-8000-000000000001", Name: "theirs", Prompt: "y", RRule: "FREQ=DAILY;BYHOUR=3;BYMINUTE=0", Timezone: "UTC", Harness: "codex", Enabled: true, ManagedBy: "github.com/acme/infra/orchestrator.yaml"},
		},
	}
	data, err := Export(ExportInput{Projects: st.Projects, Automations: st.Automations})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, id := range []string{s1, s2, r1, r2} {
		if !strings.Contains(text, "id: "+id) {
			t.Fatalf("export does not pin %s:\n%s", id, text)
		}
	}
	if strings.Contains(text, "id: cccccccc") || strings.Contains(text, "infra") || strings.Contains(text, "theirs") {
		t.Fatalf("export pins a unique project or names another file's:\n%s", text)
	}
	if !strings.Contains(text, "Left out: 1 project(s) and 1 automation(s) another orchestrator file manages") {
		t.Fatalf("no note on what was left out:\n%s", text)
	}
	f := mustValidate(t, text)
	schemaValid(t, data)
	plan, err := BuildPlan(f, managed, st, false)
	if err != nil {
		t.Fatalf("plan: %v\n%s", err, text)
	}
	if plan.HasChanges() || plan.Counts()[ActionAdopt] != 6 {
		t.Fatalf("plan after export = %+v", plan.Counts())
	}
	// Each pinned entry got its own project, and the automation its project.
	if byKey(plan, "automation", "nightly").ID != "a1" {
		t.Fatalf("automation = %+v", byKey(plan, "automation", "nightly"))
	}
}

func TestPinnedProjectIDErrors(t *testing.T) {
	st := State{Projects: []CloudProject{
		{ID: "bbbbbbbb-0000-4000-8000-000000000001", Name: "api", Repo: "github.com/acme/api"},
		{ID: "bbbbbbbb-0000-4000-8000-000000000003", Name: "theirs", Repo: "github.com/acme/api", ManagedBy: "github.com/acme/other/orchestrator.yaml"},
	}}
	for _, tc := range []struct{ file, want string }{
		{"version: 1\nprojects:\n  api:\n    id: bbbbbbbb-0000-4000-8000-000000000009\n    repo: github.com/acme/api\n", "no cloud project has id"},
		{"version: 1\nprojects:\n  api:\n    id: bbbbbbbb-0000-4000-8000-000000000001\n    repo: github.com/acme/web\n", "is not this entry's (it is github.com/acme/api)"},
		{"version: 1\nprojects:\n  api:\n    id: bbbbbbbb-0000-4000-8000-000000000003\n    repo: github.com/acme/api\n", "managed by another file"},
	} {
		if _, err := BuildPlan(mustValidate(t, tc.file), managed, st, false); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%q: err = %v", tc.file, err)
		}
	}
	if _, problems := Validate("orchestrator.yaml", []byte("version: 1\nprojects:\n  api:\n    id: 42\n    standalone: true\n"), CheckOptions{}); problems.Errors() == 0 {
		t.Fatal("a non-UUID id was accepted")
	}
	// Two lookalikes and no id: the plan says to pin one.
	st.Projects = append(st.Projects, CloudProject{ID: "bbbbbbbb-0000-4000-8000-000000000002", Name: "api", Repo: "github.com/acme/api"})
	if _, err := BuildPlan(mustValidate(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n"), managed, st, false); err == nil || !strings.Contains(err.Error(), "set id: to the one this file manages") {
		t.Fatalf("err = %v", err)
	}
}
