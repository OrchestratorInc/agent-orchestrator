package oacfile

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/jsonschema-go/jsonschema"
	"gopkg.in/yaml.v3"
)

var update = flag.Bool("update", false, "rewrite the render golden files")

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func mustValidate(t *testing.T, name string, data []byte) *File {
	t.Helper()
	f, problems := Validate(name, data)
	if f == nil || len(problems) > 0 {
		t.Fatalf("%s: problems %+v", name, problems)
	}
	return f
}

func TestExampleParses(t *testing.T) {
	f := mustValidate(t, "orchestrator.yaml", readFixture(t, "example.yaml"))
	if f.Set() != "oac:platform" || f.Metadata.Org != "acme" || f.APIVersion != APIVersion || f.Kind != KindSetup {
		t.Fatalf("file = %+v", f)
	}
	var addresses []string
	for _, r := range f.Resources {
		addresses = append(addresses, r.Address.String())
	}
	want := []string{"project.api", "image.api-dev", "computer.pritom-box", "computer.mohak-box", "computer.qa-box", "orchestrator.triage", "automation.nightly-deps"}
	if !reflect.DeepEqual(addresses, want) {
		t.Fatalf("addresses = %v, want %v", addresses, want)
	}
	qa, _ := f.Resource(Address{Type: TypeComputer, Name: "qa-box"})
	if got := qa.Spec["shared"]; !reflect.DeepEqual(got, []any{"mohak@acme.dev", "pritom@acme.dev"}) {
		t.Fatalf("shared = %#v", got)
	}
	if qa.Spec["max_sessions"] != int64(3) || qa.Pos != (Pos{Line: 40, Column: 3}) || qa.Fields["sleep.deep_after"] != (Pos{Line: 48, Column: 38}) || qa.Spec["sleep"].(map[string]any)["deep_after"] != "3d" {
		t.Fatalf("qa-box = %+v", qa)
	}
	image, _ := f.Resource(Address{Type: TypeImage, Name: "api-dev"})
	steps := image.Spec["setup"].([]any)
	if step := steps[1].(map[string]any); step["timeout"] != "20m" || !strings.HasPrefix(step["run"].(string), "curl -fsSLo") {
		t.Fatalf("image step = %#v", steps[1])
	}
	nightly, _ := f.Resource(Address{Type: TypeAutomation, Name: "nightly-deps"})
	if nightly.Spec["schedule"] != "0 2 * * 1-5" {
		t.Fatalf("schedule = %#v", nightly.Spec["schedule"])
	}
	if _, ok := nightly.Spec["x-team-notes"]; ok {
		t.Fatal("x- keys must not reach a spec")
	}
	if f.PosOf("computers.qa-box.size") != (Pos{Line: 43, Column: 11}) {
		t.Fatalf("PosOf = %+v", f.PosOf("computers.qa-box.size"))
	}
}

func TestJSONFileParses(t *testing.T) {
	f := mustValidate(t, "orchestrator.json", readFixture(t, "example.json"))
	web, _ := f.Resource(Address{Type: TypeProject, Name: "web"})
	if !reflect.DeepEqual(web.Spec["setup"], []any{map[string]any{"command": "npm ci", "timeout": "20m"}}) {
		t.Fatalf("setup = %#v", web.Spec["setup"])
	}
	browser, _ := f.Resource(Address{Type: TypeImage, Name: "browser"})
	if !reflect.DeepEqual(browser.Spec["setup"], []any{"apt-get install -y chromium"}) {
		t.Fatalf("image setup = %#v", browser.Spec["setup"])
	}
	weekly, _ := f.Resource(Address{Type: TypeAutomation, Name: "weekly"})
	if !reflect.DeepEqual(weekly.Spec["schedule"], map[string]any{"rrule": "FREQ=MONTHLY;BYHOUR=9;BYMINUTE=0;BYMONTHDAY=1"}) {
		t.Fatalf("schedule = %#v", weekly.Spec["schedule"])
	}
	var spec ComputerSpec
	box, _ := f.Resource(Address{Type: TypeComputer, Name: "shared-box"})
	if err := DecodeSpec(box.Spec, &spec); err != nil || spec.Shared == nil || !spec.Shared.Org || *spec.MaxSessions != 2 || *spec.Sleep.DeepAfter != Never {
		t.Fatalf("decoded = %+v, %v", spec, err)
	}
}

type badCase struct {
	name, text, code, path string
	line, column           int
}

const head = "apiVersion: ao/v1\nkind: Setup\nmetadata:\n  name: p\n"

var badFiles = []badCase{
	{"unknown top key", head + "services: {}\n", CodeUnknownField, "services", 5, 1},
	{"unknown field", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    sise: large\n", CodeUnknownField, "computers.box.sise", 9, 5},
	{"missing apiVersion", "kind: Setup\nmetadata:\n  name: p\n", CodeRequiredField, "apiVersion", 1, 1},
	{"wrong apiVersion", "apiVersion: ao/v2\nkind: Setup\nmetadata:\n  name: p\n", CodeAPIVersion, "apiVersion", 1, 13},
	{"wrong kind", "apiVersion: ao/v1\nkind: Plan\nmetadata:\n  name: p\n", CodeKind, "kind", 2, 7},
	{"bad set name", "apiVersion: ao/v1\nkind: Setup\nmetadata:\n  name: Platform\n", CodeInvalidName, "metadata.name", 4, 9},
	{"bad resource name", head + "images:\n  Api_Dev: {}\n", CodeInvalidName, "images.Api_Dev", 6, 3},
	{"owner and shared", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    shared: org\n", CodeOwnerXorShared, "computers.box", 7, 5},
	{"neither owner nor shared", head + "computers:\n  box:\n    image: i\n", CodeOwnerXorShared, "computers.box", 7, 5},
	{"bad size", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    size: huge\n", CodeInvalidValue, "computers.box.size", 9, 11},
	{"max sessions", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    max_sessions: 17\n", CodeInvalidValue, "computers.box.max_sessions", 9, 19},
	{"max sessions string", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    max_sessions: \"3\"\n", CodeInvalidType, "computers.box.max_sessions", 9, 19},
	{"bad duration", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    sleep: {after: 1w}\n", CodeInvalidDuration, "computers.box.sleep.after", 9, 20},
	{"bad shared", head + "computers:\n  box:\n    image: i\n    shared: everyone\n", CodeInvalidValue, "computers.box.shared", 8, 13},
	{"bad email", head + "computers:\n  box:\n    image: i\n    owner: pritom\n", CodeInvalidValue, "computers.box.owner", 8, 12},
	{"bad compute", head + "computers:\n  box:\n    image: i\n    owner: a@b.co\n    compute: aws\n", CodeInvalidValue, "computers.box.compute", 9, 14},
	{"oci from", head + "images:\n  i:\n    from: ubuntu:24.04\n", CodeFromUnsupported, "images.i.from", 7, 11},
	{"image step user", head + "images:\n  i:\n    setup:\n      - run: x\n        user: nobody\n", CodeInvalidValue, "images.i.setup[0].user", 9, 15},
	{"image step unknown", head + "images:\n  i:\n    setup:\n      - command: x\n", CodeUnknownField, "images.i.setup[0].command", 8, 9},
	{"too many image steps", head + "images:\n  i:\n    setup: [" + strings.Repeat("a, ", 50) + "a]\n", CodeInvalidValue, "images.i.setup", 7, 12},
	{"missing repo", head + "projects:\n  api:\n    branch: main\n", CodeRequiredField, "projects.api.repo", 7, 5},
	{"gitlab repo", head + "projects:\n  api:\n    repo: gitlab.com/a/b\n", CodeInvalidValue, "projects.api.repo", 7, 11},
	{"env value", head + "projects:\n  api:\n    repo: github.com/a/b\n    env: [\"TOKEN=abc\"]\n", CodeInvalidValue, "projects.api.env[0]", 8, 11},
	{"env reserved", head + "projects:\n  api:\n    repo: github.com/a/b\n    env: [AO_TOKEN]\n", CodeReservedEnvName, "projects.api.env[0]", 8, 11},
	{"env twice", head + "projects:\n  api:\n    repo: github.com/a/b\n    env: [A, A]\n", CodeDuplicateItem, "projects.api.env[1]", 8, 14},
	{"step timeout", head + "projects:\n  api:\n    repo: github.com/a/b\n    setup:\n      - command: x\n        timeout: 3h\n", CodeInvalidDuration, "projects.api.setup[0].timeout", 10, 18},
	{"bad service name", head + "projects:\n  api:\n    repo: github.com/a/b\n    services:\n      Web: npm run dev\n", CodeInvalidValue, "projects.api.services.Web", 9, 7},
	{"empty command", head + "projects:\n  api:\n    repo: github.com/a/b\n    commands:\n      test: \"\"\n", CodeInvalidValue, "projects.api.commands.test", 9, 13},
	{"snapshot interval", head + "projects:\n  api:\n    repo: github.com/a/b\n    snapshot: {refresh_every: 5m}\n", CodeInvalidDuration, "projects.api.snapshot.refresh_every", 8, 31},
	{"snapshot size", head + "projects:\n  api:\n    repo: github.com/a/b\n    snapshot: {size: large}\n", CodeUnknownField, "projects.api.snapshot.size", 8, 16},
	{"number for string", head + "projects:\n  api:\n    repo: github.com/a/b\n    branch: 2024\n", CodeInvalidType, "projects.api.branch", 8, 13},
	{"owner and project", head + "orchestrators:\n  o:\n    owner: a@b.co\n    project: api\n", CodeOwnerXorProject, "orchestrators.o", 7, 5},
	{"shared repos", head + "orchestrators:\n  o:\n    project: api\n    repos: [web]\n", CodeReposPrivateOnly, "orchestrators.o.repos", 8, 12},
	{"bad color", head + "orchestrators:\n  o:\n    owner: a@b.co\n    color: Blue\n", CodeInvalidValue, "orchestrators.o.color", 8, 12},
	{"missing prompt", head + "automations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n", CodeRequiredField, "automations.a.prompt", 7, 5},
	{"rrule as string", head + "automations:\n  a:\n    project: api\n    schedule: FREQ=DAILY;BYHOUR=2\n    prompt: x\n", CodeInvalidSchedule, "automations.a.schedule", 8, 15},
	{"cron range", head + "automations:\n  a:\n    project: api\n    schedule: \"*/5 * * * *\"\n    prompt: x\n", CodeInvalidSchedule, "automations.a.schedule", 8, 15},
	{"rrule too often", head + "automations:\n  a:\n    project: api\n    schedule: {rrule: \"FREQ=MINUTELY\"}\n    prompt: x\n", CodeInvalidSchedule, "automations.a.schedule", 8, 23},
	{"bad timezone", head + "automations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n    timezone: Mars/Base\n    prompt: x\n", CodeInvalidTimezone, "automations.a.timezone", 9, 15},
	{"bad mode", head + "automations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n    prompt: x\n    mode: yolo\n", CodeInvalidValue, "automations.a.mode", 10, 11},
	{"max runtime", head + "automations:\n  a:\n    project: api\n    schedule: \"0 2 * * *\"\n    prompt: x\n    max_runtime: 9h\n", CodeInvalidDuration, "automations.a.max_runtime", 10, 18},
	{"duplicate key", head + "images:\n  i: {}\n  i: {}\n", CodeDuplicateKey, "images.i", 7, 3},
	{"resource not a mapping", head + "images:\n  i: base\n", CodeInvalidType, "images.i", 6, 6},
	{"not yaml", "apiVersion: [\n", CodeInvalidYAML, "", 1, 1},
	{"empty", "", CodeEmptyFile, "", 1, 1},
	{"two documents", head + "---\n" + head, CodeMultipleDocuments, "", 5, 1},
}

func TestBadFilesReportCodeAndPosition(t *testing.T) {
	for _, tc := range badFiles {
		t.Run(tc.name, func(t *testing.T) {
			_, problems := Parse("orchestrator.yaml", []byte(tc.text))
			for _, p := range problems {
				if p.Severity == SeverityError && p.Code == tc.code && p.Path == tc.path && p.Line == tc.line && p.Column == tc.column {
					return
				}
			}
			t.Fatalf("want %s at %s %d:%d, got %+v", tc.code, tc.path, tc.line, tc.column, problems)
		})
	}
}

func TestProjectSetupSnapshotFields(t *testing.T) {
	f := mustValidate(t, "orchestrator.yaml", []byte(head+`projects:
  api:
    repo: github.com/a/b
    setup: [npm ci]
    refresh:
      - npm install
      - {command: make, timeout: 60m}
    services:
      web: npm run dev
    commands:
      test: npm test
      lint: npm run lint
    snapshot:
      enabled: true
      refresh_every: 90m
`))
	api, _ := f.Resource(Address{Type: TypeProject, Name: "api"})
	if refresh := api.Spec["refresh"].([]any); len(refresh) != 2 || refresh[1].(map[string]any)["timeout"] != "1h" {
		t.Fatalf("refresh = %#v", api.Spec["refresh"])
	}
	if !reflect.DeepEqual(api.Spec["commands"], map[string]any{"test": "npm test", "lint": "npm run lint"}) ||
		!reflect.DeepEqual(api.Spec["services"], map[string]any{"web": "npm run dev"}) {
		t.Fatalf("services = %#v, commands = %#v", api.Spec["services"], api.Spec["commands"])
	}
	if api.Spec["snapshot"].(map[string]any)["refresh_every"] != "90m" {
		t.Fatalf("snapshot = %#v", api.Spec["snapshot"])
	}
	var spec ProjectSpec
	raw, _ := json.Marshal(api.Spec)
	if err := json.Unmarshal(raw, &spec); err != nil || spec.Snapshot == nil || *spec.Snapshot.Enabled != true ||
		len(*spec.Refresh) != 2 || (*spec.Services)["web"] != "npm run dev" {
		t.Fatalf("typed spec = %+v, %v", spec, err)
	}
}

func TestCheckSpansResources(t *testing.T) {
	text := head + `images:
  a: {from: "image:b"}
  b: {from: "image:a"}
  plain: {}
  layered: {from: "image:plain"}
computers:
  box: {image: plain, owner: a@b.co, desktop: true, project: web}
  other: {image: elsewhere, owner: a@b.co, desktop: true}
orchestrators:
  one: {project: api}
  two: {project: api}
automations:
  n: {project: api, schedule: "0 2 * * *", prompt: x}
`
	_, problems := Validate("f", []byte(text))
	codes := map[string]string{}
	for _, p := range problems {
		codes[p.Path] += p.Code + "/" + p.Severity + " "
	}
	want := map[string]string{
		"images.a.from":             "IMAGE_CYCLE/error ",
		"images.b.from":             "IMAGE_CYCLE/error ",
		"computers.box.desktop":     "IMAGE_HAS_NO_DESKTOP/error ",
		"computers.box.project":     "UNKNOWN_PROJECT/warning ",
		"computers.other.image":     "UNKNOWN_IMAGE/warning ",
		"orchestrators.one.project": "UNKNOWN_PROJECT/warning ",
		"orchestrators.two.project": "UNKNOWN_PROJECT/warning DUPLICATE_ORCHESTRATOR/error ",
		"automations.n.project":     "UNKNOWN_PROJECT/warning ",
	}
	if !reflect.DeepEqual(codes, want) {
		t.Fatalf("problems = %v\nwant %v", codes, want)
	}
	if _, problems := Validate("f", []byte(head+"images:\n  i: {from: \"image:gone\"}\n")); problems.Errors() != 1 || problems[0].Code != CodeUnknownImage {
		t.Fatalf("from must name an image in the file: %+v", problems)
	}
}

func TestExtensionKeysAllowedEverywhere(t *testing.T) {
	text := head + `x-top: 1
metadata-extra: no
`
	if _, problems := Parse("f", []byte(text)); problems.Errors() != 1 {
		t.Fatalf("only metadata-extra is unknown: %+v", problems)
	}
	text = `apiVersion: ao/v1
kind: Setup
metadata: {name: p, x-a: 1}
x-b: {anything: [1, 2]}
projects:
  x-c: not a project
  api:
    repo: github.com/a/b
    x-d: 1
    orchestrator: {harness: codex, x-e: 1}
    setup: [{command: x, x-f: 1}]
images:
  i: {x-g: 1, setup: [{run: x, x-h: 1}]}
computers:
  c: {image: i, owner: a@b.co, sleep: {after: 30m, x-i: 1}, x-j: 1}
orchestrators:
  o: {owner: a@b.co, x-k: 1}
automations:
  a: {project: api, schedule: {rrule: "FREQ=DAILY;BYHOUR=1;BYMINUTE=0", x-l: 1}, prompt: x, x-m: 1}
`
	f := mustValidate(t, "f", []byte(text))
	schemaValid(t, []byte(text))
	api, _ := f.Resource(Address{Type: TypeProject, Name: "api"})
	if !reflect.DeepEqual(api.Spec["setup"], []any{"x"}) {
		t.Fatalf("setup = %#v", api.Spec["setup"])
	}
	if _, ok := f.Resource(Address{Type: TypeProject, Name: "x-c"}); ok {
		t.Fatal("x- keys in a section are not resources")
	}
}

func loadSchema(t *testing.T) *jsonschema.Resolved {
	t.Helper()
	var s jsonschema.Schema
	if err := json.Unmarshal(Schema(), &s); err != nil {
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
		t.Fatalf("the JSON Schema refuses a file Parse accepts: %v\n%s", err, data)
	}
}

var goOnly = map[string]string{
	"bad duration":      "the schema checks the duration pattern only, not its unit",
	"step timeout":      "duration ranges",
	"max runtime":       "duration ranges",
	"snapshot interval": "duration ranges",
	"cron range":        "cron field values",
	"rrule too often":   "RRULE grammar and frequency",
	"bad timezone":      "IANA zone names",
	"env reserved":      "reserved names apply without case in Go",
	"duplicate key":     "a JSON value cannot hold a key twice",
	"not yaml":          "not a document",
	"empty":             "not a document",
	"two documents":     "one document is converted",
}

// Test 10.A: the JSON Schema and Parse agree. Every file Parse accepts, the
// schema accepts; every shape problem Parse reports, the schema reports too.
// goOnly lists the rules the schema cannot state.
func TestSchemaAgreesWithParse(t *testing.T) {
	schemaValid(t, readFixture(t, "example.yaml"))
	schemaValid(t, readFixture(t, "example.json"))
	schema := loadSchema(t)
	for _, tc := range badFiles {
		if _, skip := goOnly[tc.name]; skip {
			continue
		}
		t.Run(tc.name, func(t *testing.T) {
			if err := schema.Validate(asJSON(t, []byte(tc.text))); err == nil {
				t.Fatalf("the schema accepts a file Parse refuses (%s):\n%s", tc.code, tc.text)
			}
		})
	}
	if s := string(Schema()); !strings.Contains(s, `"$schema": "https://json-schema.org/draft/2020-12/schema"`) || !strings.Contains(s, `"$id": "`+SchemaURL+`"`) {
		t.Fatal("the schema must be draft 2020-12 with its served URL as $id")
	}
}

func TestDocsExamplesValidate(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "docs", "orchestrator-file.md"))
	if err != nil {
		t.Fatal(err)
	}
	blocks := 0
	for _, block := range strings.Split(string(data), "```yaml\n")[1:] {
		body, _, _ := strings.Cut(block, "```")
		if !strings.Contains(body, "apiVersion: ao/v1") {
			continue
		}
		blocks++
		mustValidate(t, "docs example", []byte(body))
		schemaValid(t, []byte(body))
	}
	if blocks == 0 {
		t.Fatal("docs/orchestrator-file.md has no complete example")
	}
}

func TestCanonicalHashIsStable(t *testing.T) {
	a := map[string]any{
		"image":        "api-dev",
		"shared":       []any{"Pritom@acme.dev", "mohak@acme.dev"},
		"max_sessions": float64(3),
		"sleep":        map[string]any{"after": "60m", "deep_after": "72h"},
		"adopt":        true,
		"x-note":       "ignored",
	}
	b := map[string]any{
		"sleep":        map[string]any{"deep_after": "3d", "after": "1h"},
		"max_sessions": json.Number("3"),
		"shared":       []string{"mohak@acme.dev", "pritom@acme.dev"},
		"image":        "api-dev",
	}
	ha, err := SpecHash(TypeComputer, a)
	if err != nil {
		t.Fatal(err)
	}
	hb, _ := SpecHash(TypeComputer, b)
	if ha != hb || len(ha) != 64 {
		t.Fatalf("hashes differ: %s %s", ha, hb)
	}
	if data, _ := CanonicalJSON(Canonical(TypeComputer, a)); string(data) != `{"image":"api-dev","max_sessions":3,"shared":["mohak@acme.dev","pritom@acme.dev"],"sleep":{"after":"1h","deep_after":"3d"}}` {
		t.Fatalf("canonical = %s", data)
	}
	if a["max_sessions"] != float64(3) || a["adopt"] != true {
		t.Fatal("Canonical must not change its input")
	}
	img1 := map[string]any{"setup": []any{"a", map[string]any{"run": "b", "timeout": "10m", "user": "root"}, map[string]any{"run": "c", "timeout": "60m"}}}
	img2 := map[string]any{"setup": []any{map[string]any{"run": "a"}, "b", map[string]any{"run": "c", "timeout": "1h"}}}
	h1, _ := SpecHash(TypeImage, img1)
	h2, _ := SpecHash(TypeImage, img2)
	if h1 != h2 {
		t.Fatal("equivalent image steps must hash the same")
	}
	h3, _ := SpecHash(TypeImage, map[string]any{"setup": []any{"a", "b", "c", "d"}})
	if h3 == h1 {
		t.Fatal("a new step must change the hash")
	}
	p1, _ := SpecHash(TypeProject, map[string]any{"repo": "https://github.com/Acme/API.git", "env": []any{"B", "A"}, "setup": []any{map[string]any{"command": "x"}}})
	p2, _ := SpecHash(TypeProject, map[string]any{"repo": "github.com/acme/api", "env": []any{"A", "B"}, "setup": []any{"x"}})
	if p1 != p2 {
		t.Fatal("equivalent projects must hash the same")
	}
	s1, _ := SpecHash(TypeAutomation, map[string]any{"schedule": map[string]any{"rrule": "DTSTART:20260101T000000Z\nRRULE:FREQ=WEEKLY;BYDAY=FR,MO,TU,WE,TH;BYHOUR=2;BYMINUTE=0"}})
	s2, _ := SpecHash(TypeAutomation, map[string]any{"schedule": "0 2 * * MON-FRI"})
	if s1 != s2 {
		t.Fatal("equivalent schedules must hash the same")
	}
}

func TestParsedSpecIsCanonical(t *testing.T) {
	for _, fixture := range []string{"example.yaml", "example.json"} {
		f := mustValidate(t, fixture, readFixture(t, fixture))
		for _, r := range f.Resources {
			if again := Canonical(r.Address.Type, r.Spec); !reflect.DeepEqual(again, r.Spec) {
				t.Fatalf("%s: Canonical changes a parsed spec:\n%#v\n%#v", r.Address, r.Spec, again)
			}
		}
	}
}

func TestTypedSpecsRoundTrip(t *testing.T) {
	f := mustValidate(t, "orchestrator.yaml", readFixture(t, "example.yaml"))
	targets := map[Type]func() any{
		TypeProject: func() any { return &ProjectSpec{} }, TypeImage: func() any { return &ImageSpec{} },
		TypeComputer: func() any { return &ComputerSpec{} }, TypeOrchestrator: func() any { return &OrchestratorSpec{} },
		TypeAutomation: func() any { return &AutomationSpec{} },
	}
	for _, r := range f.Resources {
		typed := targets[r.Address.Type]()
		if err := DecodeSpec(r.Spec, typed); err != nil {
			t.Fatalf("%s: %v", r.Address, err)
		}
		back, err := EncodeSpec(r.Address.Type, typed)
		if err != nil {
			t.Fatal(err)
		}
		hashA, _ := SpecHash(r.Address.Type, r.Spec)
		hashB, _ := SpecHash(r.Address.Type, back)
		if hashA != hashB {
			t.Fatalf("%s: typed round trip changes the spec:\n%#v\n%#v", r.Address, r.Spec, back)
		}
	}
	var auto AutomationSpec
	nightly, _ := f.Resource(Address{Type: TypeAutomation, Name: "nightly-deps"})
	_ = DecodeSpec(nightly.Spec, &auto)
	if rule, err := auto.Schedule.RRuleText(); err != nil || rule != "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0" {
		t.Fatalf("rrule = %q, %v", rule, err)
	}
}

func TestDurations(t *testing.T) {
	for in, want := range map[string]time.Duration{"15m": 15 * time.Minute, "8h": 8 * time.Hour, "7d": 7 * 24 * time.Hour} {
		if got, err := ParseDuration(in); err != nil || got != want {
			t.Errorf("ParseDuration(%q) = %v, %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "0m", "1h30m", "90s", "1w", " 5m", "-5m"} {
		if _, err := ParseDuration(bad); err == nil {
			t.Errorf("ParseDuration(%q) accepted", bad)
		}
	}
	for in, want := range map[time.Duration]string{90 * time.Minute: "90m", 120 * time.Minute: "2h", 72 * time.Hour: "3d", 25 * time.Hour: "25h"} {
		if got := FormatDuration(in); got != want {
			t.Errorf("FormatDuration(%v) = %q, want %q", in, got, want)
		}
	}
}

func TestSchedules(t *testing.T) {
	for in, want := range map[string]string{
		"0 2 * * 1-5":             "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0",
		"30 9 * * *":              "FREQ=DAILY;BYHOUR=9;BYMINUTE=30",
		"0 6 * * 0,6":             "FREQ=WEEKLY;BYDAY=SA,SU;BYHOUR=6;BYMINUTE=0",
		"0 6 * * sun":             "FREQ=WEEKLY;BYDAY=SU;BYHOUR=6;BYMINUTE=0",
		"FREQ=HOURLY;BYMINUTE=15": "FREQ=HOURLY;BYMINUTE=15",
	} {
		if got, err := ScheduleToRRule(in); err != nil || got != want {
			t.Errorf("ScheduleToRRule(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"0 2 1 * *", "*/5 * * * *", "FREQ=MINUTELY", "FREQ=DAILY;COUNT=3", "FREQ=DAILY", "nonsense"} {
		if _, err := ScheduleToRRule(bad); err == nil {
			t.Errorf("ScheduleToRRule(%q) accepted", bad)
		}
	}
	if got := ScheduleFromRRule("DTSTART;TZID=UTC:20260101T020000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0"); got != "0 2 * * 1-5" {
		t.Errorf("ScheduleFromRRule = %#v", got)
	}
	if got := ScheduleFromRRule("FREQ=HOURLY;BYMINUTE=15"); !reflect.DeepEqual(got, map[string]any{"rrule": "FREQ=HOURLY;BYMINUTE=15"}) {
		t.Errorf("ScheduleFromRRule = %#v", got)
	}
	if !SameSchedule("0 2 * * 1-5", "RRULE:FREQ=WEEKLY;BYDAY=FR,TH,WE,TU,MO;BYHOUR=2;BYMINUTE=0") || SameSchedule("0 2 * * *", "0 3 * * *") {
		t.Error("SameSchedule")
	}
}

func TestDiscoverStopsAtTheRepositoryRoot(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	deep := filepath.Join(repo, "a", "b")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "orchestrator.yaml"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := Discover(deep); got != "" {
		t.Fatalf("Discover crossed the repository root: %q", got)
	}
	want := filepath.Join(repo, "orchestrator.yml")
	if err := os.WriteFile(want, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := Discover(deep); got != want {
		t.Fatalf("Discover = %q, want %q", got, want)
	}
	if err := os.WriteFile(filepath.Join(repo, "orchestrator.yaml"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := Discover(deep); got != filepath.Join(repo, "orchestrator.yaml") {
		t.Fatalf("orchestrator.yaml comes first: %q", got)
	}
}

func TestAddressesAndIDs(t *testing.T) {
	a, err := ParseAddress("secret.api.STRIPE_TEST_KEY")
	if err != nil || a != SecretAddress("api", "STRIPE_TEST_KEY") {
		t.Fatalf("ParseAddress = %+v, %v", a, err)
	}
	if _, err := ParseAddress("vm.box"); err == nil {
		t.Fatal("unknown type accepted")
	}
	data, _ := json.Marshal(struct {
		A Address `json:"a"`
	}{Address{Type: TypeComputer, Name: "qa-box"}})
	if string(data) != `{"a":"computer.qa-box"}` {
		t.Fatalf("address JSON = %s", data)
	}
	after := map[string]any{"max_sessions": int64(3)}
	id := ChangeID(Address{Type: TypeComputer, Name: "qa-box"}, ActionUpdate, "v1", after)
	if !strings.HasPrefix(id, "chg_") || len(id) != 16 || id != ChangeID(Address{Type: TypeComputer, Name: "qa-box"}, ActionUpdate, "v1", map[string]any{"max_sessions": float64(3)}) {
		t.Fatalf("ChangeID = %q", id)
	}
	if id == ChangeID(Address{Type: TypeComputer, Name: "qa-box"}, ActionUpdate, "v2", after) {
		t.Fatal("ChangeID ignores the before version")
	}
	if FileHash([]byte("a\r\nb\n")) != FileHash([]byte("a\nb\n")) || !strings.HasPrefix(FileHash(nil), "sha256:") {
		t.Fatal("FileHash")
	}
}

func samplePlan() *Plan {
	changedAt := time.Date(2026, 12, 13, 10, 42, 0, 0, time.UTC)
	p := &Plan{
		APIVersion: APIVersion, Kind: KindPlan, ID: "pln_01JF3K8Q2Z6X0M4R7T9V1W3Y5A", OrgID: "6f0c", Set: "oac:platform",
		FileHash: "sha256:9b1e", BaseRevision: 118, StateDigest: "sha256:41ad", ETag: `"r118.41ad5c0e9f2b7d13"`, Status: PlanReady,
		CreatedAt: time.Date(2026, 12, 15, 10, 2, 11, 0, time.UTC), ExpiresAt: time.Date(2026, 12, 22, 10, 2, 11, 0, time.UTC),
		CreatedBy: Actor{Kind: "user", ID: "u_1", Name: "pritom@acme.dev", Via: "cli"},
		Drift: []Drift{{Address: Address{Type: TypeComputer, Name: "qa-box"}, Fields: []DriftField{
			{Path: "max_sessions", Applied: 3, Live: 2, ChangedBy: "sam@acme.dev", ChangedAt: &changedAt, Via: "cli"}}}},
		Unmanaged: []Unmanaged{{Address: Address{Type: TypeComputer, Name: "scratch"}, CreatedBy: "pritom@acme.dev", CreatedAt: changedAt, Hint: "ao adopt computer scratch"}},
		Changes: []Change{
			{ID: "chg_3f9a1c2b7e10", Address: Address{Type: TypeImage, Name: "api-dev"}, Type: TypeImage, Name: "api-dev", Action: ActionUpdate, Reason: "file_changed",
				Diff:     []FieldDiff{{Path: "setup[2]", Op: OpAdd, After: "docker compose pull postgres:17"}},
				Requires: []string{}, ForcesReplacement: []string{}, Note: "builds api-dev@4 for sizes large, default in a throwaway VM"},
			{ID: "chg_a71e09d4c3b2", Address: Address{Type: TypeComputer, Name: "qa-box"}, Type: TypeComputer, Name: "qa-box", Action: ActionUpdate, Reason: "file_changed,drift",
				Diff:      []FieldDiff{{Path: "image_version", Op: OpReplace, Before: 3, After: 4}, {Path: "max_sessions", Op: OpReplace, Before: 2, After: 3}},
				Protected: true, Requires: []string{"chg_3f9a1c2b7e10"}, ForcesReplacement: []string{}, Note: "image moves at next wake from deep sleep or ao hosts rebuild; /workspace kept"},
			{ID: "chg_1", Address: Address{Type: TypeComputer, Name: "lab"}, Type: TypeComputer, Name: "lab", Action: ActionCreate,
				After: map[string]any{"image": "api-dev", "size": "large", "desktop": true, "max_sessions": int64(3), "sleep": map[string]any{"after": "30m", "deep_after": "3d"}}},
			{ID: "chg_2", Address: Address{Type: TypeProject, Name: "docs"}, Type: TypeProject, Name: "docs", Action: ActionReplace,
				Diff: []FieldDiff{{Path: "repo", Op: OpReplace, Before: "github.com/acme/docs", After: "github.com/acme/handbook"}}, ForcesReplacement: []string{"repo"}, Protected: true},
			{ID: "chg_3", Address: Address{Type: TypeAutomation, Name: "nightly"}, Type: TypeAutomation, Name: "nightly", Action: ActionUpdate,
				Diff: []FieldDiff{{Path: "prompt", Op: OpReplace, Before: map[string]any{"sha256": "aa"}, After: map[string]any{"sha256": "bb"}}}},
			{ID: "chg_4", Address: Address{Type: TypeComputer, Name: "scratch"}, Type: TypeComputer, Name: "scratch", Action: ActionAdopt},
			{ID: "chg_5", Address: Address{Type: TypeComputer, Name: "old-box"}, Type: TypeComputer, Name: "old-box", Action: ActionRelease},
			{ID: "chg_6", Address: Address{Type: TypeImage, Name: "legacy"}, Type: TypeImage, Name: "legacy", Action: ActionDelete},
			{ID: "chg_7", Address: Address{Type: TypeProject, Name: "api"}, Type: TypeProject, Name: "api", Action: ActionNoop},
		},
		Secrets:  []SecretState{{Address: SecretAddress("api", "STRIPE_TEST_KEY"), State: SecretMissing, Hint: "set its value in AO: project api > Environment"}},
		Warnings: Problems{{Severity: SeverityWarning, Code: CodeUnknownProject, Path: "computers.lab.project", Message: "names project.web, which this file does not declare", Pos: Pos{Line: 40, Column: 14}}},
	}
	p.Count()
	return p
}

func golden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	if *update {
		if err := os.WriteFile(path, []byte(got), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Fatalf("%s differs (run go test -update):\n--- got\n%s\n--- want\n%s", name, got, want)
	}
}

func TestRenderGolden(t *testing.T) {
	p := samplePlan()
	golden(t, "plan.txt", RenderText(p))
	golden(t, "plan.md", RenderMarkdown(p))
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	var back Plan
	if err := json.Unmarshal(data, &back); err != nil || back.Changes[1].Address.String() != "computer.qa-box" || back.Summary.Update != 3 {
		t.Fatalf("plan JSON round trip: %v %+v", err, back.Summary)
	}
}

func TestSummaryLines(t *testing.T) {
	adoptOnly := &Plan{Set: "oac:platform", Status: PlanReady, Changes: []Change{
		{Action: ActionAdopt}, {Action: ActionAdopt}, {Action: ActionAdopt}, {Action: ActionNoop}}}
	if adoptOnly.HasChanges() || SummaryLine(adoptOnly) != "No changes. 3 resources will be marked as managed by oac:platform on the next apply." {
		t.Fatalf("adopt only: %v %q", adoptOnly.HasChanges(), SummaryLine(adoptOnly))
	}
	if none := (&Plan{Status: PlanReady}); none.HasChanges() || SummaryLine(none) != "No changes." {
		t.Fatalf("empty: %q", SummaryLine(none))
	}
	adoptEdited := &Plan{Status: PlanReady, Changes: []Change{{Action: ActionAdopt, Diff: []FieldDiff{{Path: "size", Op: OpReplace}}}}}
	if !adoptEdited.HasChanges() {
		t.Fatal("an adopt that changes fields is a change")
	}
	create := &Plan{Status: PlanReady, Changes: []Change{{Action: ActionCreate}, {Action: ActionCreate}}}
	if got := SummaryLine(create); got != "Plan: 2 to add, 0 to change, 0 to replace, 0 to destroy." {
		t.Fatalf("create: %q", got)
	}
	blocked := &Plan{Status: PlanBlocked, Errors: Problems{{Severity: SeverityError, Code: CodeExistsUnmanaged}}}
	if got := SummaryLine(blocked); got != "Plan blocked: 1 error. Fix it and run ao plan again." || blocked.Applicable() {
		t.Fatalf("blocked: %q", got)
	}
}

func contractSchema(t *testing.T, name string) *jsonschema.Resolved {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "contracts", "cloud", "openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]any `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{"$ref": "#/$defs/" + name, "$defs": doc.Components.Schemas})
	if err != nil {
		t.Fatal(err)
	}
	raw = []byte(strings.ReplaceAll(string(raw), `"#/components/schemas/`, `"#/$defs/`))
	var s jsonschema.Schema
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	resolved, err := s.Resolve(nil)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func validateAgainstContract(t *testing.T, schema string, v any) {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var instance any
	if err := json.Unmarshal(data, &instance); err != nil {
		t.Fatal(err)
	}
	if err := contractSchema(t, schema).Validate(instance); err != nil {
		t.Fatalf("%s does not match contracts/cloud/openapi.yaml: %v\n%s", schema, err, data)
	}
}

// The plan and apply types are the wire shape of the AO Cloud contract.
func TestPlanAndApplyMatchTheContract(t *testing.T) {
	validateAgainstContract(t, "OacPlan", samplePlan())
	validateAgainstContract(t, "OacPlan", &Plan{APIVersion: APIVersion, Kind: KindPlan, Status: PlanInvalid, CreatedBy: Actor{Kind: "user", ID: "u", Name: "a@b.co", Via: "worker"},
		Errors: Problems{{Severity: SeverityError, Code: CodeUnknownField, Path: "x", Message: "m", Pos: Pos{Line: 1, Column: 2}}}})
	started := time.Date(2026, 12, 15, 11, 0, 0, 0, time.UTC)
	validateAgainstContract(t, "OacApply", &Apply{ID: "apl_1", PlanID: "pln_1", Set: "oac:platform", Status: ApplyRunning, Revision: 119, StartedAt: started,
		CreatedBy: &Actor{Kind: "service_key", ID: "k", Name: "ci", Via: "ci"},
		Steps:     []ApplyStep{{ChangeID: "chg_1", Address: Address{Type: TypeImage, Name: "api-dev"}, Action: ActionUpdate, Status: StepRunning, Progress: "building (large)", StartedAt: &started}}})
	validateAgainstContract(t, "OacApply", &Apply{ID: "apl_2", PlanID: "pln_2", Set: "oac:platform", Status: ApplySucceeded, StartedAt: started, FinishedAt: &started})
	validateAgainstContract(t, "OacProblemList", map[string]any{"problems": Problems{{Severity: SeverityWarning, Code: CodeUnknownImage, Path: "computers.c.image", Message: "m", Hint: "h"}}})
}

func TestCheckFollowsALongImageChainOnce(t *testing.T) {
	var b strings.Builder
	b.WriteString(head + "images:\n  i0: {desktop: true}\n")
	const n = 2000
	for i := 1; i < n; i++ {
		fmt.Fprintf(&b, "  i%d: {from: \"image:i%d\"}\n", i, i-1)
	}
	fmt.Fprintf(&b, "  c1: {from: \"image:c2\"}\n  c2: {from: \"image:c3\"}\n  c3: {from: \"image:c1\"}\n  lead: {from: \"image:c1\"}\n")
	fmt.Fprintf(&b, "computers:\n  box: {image: i%d, owner: a@b.co, desktop: true}\n  loop: {image: lead, owner: a@b.co, desktop: true}\n", n-1)
	start := time.Now()
	_, problems := Validate("f", []byte(b.String()))
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("validating a %d-image chain took %s", n, took)
	}
	messages := map[string]string{}
	for _, p := range problems {
		if p.Severity == SeverityError {
			messages[p.Path] = p.Message
		}
	}
	want := map[string]string{
		"images.c1.from": "images layer in a circle: c1 -> c2 -> c3 -> c1",
		"images.c2.from": "images layer in a circle: c2 -> c3 -> c1 -> c2",
		"images.c3.from": "images layer in a circle: c3 -> c1 -> c2 -> c3",
	}
	if !reflect.DeepEqual(messages, want) {
		t.Fatalf("errors = %v\nwant %v", messages, want)
	}
}

func TestSchedulesKeepAWeekStartThatChangesTheWeeks(t *testing.T) {
	sunday := "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;BYHOUR=2;BYMINUTE=0;WKST=SU"
	if got, err := ScheduleToRRule(sunday); err != nil || got != "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;BYHOUR=2;BYMINUTE=0;WKST=SU" {
		t.Fatalf("ScheduleToRRule(%q) = %q, %v", sunday, got, err)
	}
	if SameSchedule(sunday, "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;BYHOUR=2;BYMINUTE=0") {
		t.Fatal("a Sunday week start is not the same schedule as the Monday default")
	}
	if !SameSchedule("FREQ=WEEKLY;BYDAY=SU;BYHOUR=2;BYMINUTE=0;WKST=SU", "0 2 * * 0") {
		t.Fatal("a weekly rule without an interval does not depend on the week start")
	}
	if !SameSchedule(sunday[:len(sunday)-len("SU")]+"MO", "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;BYHOUR=2;BYMINUTE=0") {
		t.Fatal("WKST=MO is the default")
	}
}

func TestParseRejectsWhatItCannotReadExactly(t *testing.T) {
	for name, schedule := range map[string]string{
		"two minutes of an hour":  "FREQ=DAILY;BYHOUR=2;BYMINUTE=0,30",
		"two seconds of a minute": "FREQ=HOURLY;BYMINUTE=0;BYSECOND=0,30",
		"hour 24":                 "FREQ=DAILY;BYHOUR=24;BYMINUTE=0",
		"minute 60":               "FREQ=DAILY;BYHOUR=2;BYMINUTE=60",
		"a sixth cron field":      "0 2 * * MON\u00a0TUE",
	} {
		if _, err := ScheduleToRRule(schedule); err == nil {
			t.Errorf("%s: %q accepted", name, schedule)
		}
	}
	if got, err := ScheduleToRRule("FREQ=DAILY;BYHOUR=23;BYMINUTE=59"); err != nil || got != "FREQ=DAILY;BYHOUR=23;BYMINUTE=59" {
		t.Errorf("hour 23 = %q, %v", got, err)
	}
	if !SameSchedule("0 2 * * *", "0 2 * * 0-6") {
		t.Error("every day of the week is every day")
	}
	if _, err := ParseDuration("213504d"); err == nil {
		t.Error("a duration that overflows was accepted")
	}
	if _, problems := Parse("f", []byte(head+"---\nprojects: [\n")); problems.Errors() == 0 {
		t.Error("a broken second document was accepted")
	}
	a := Canonical(TypeProject, map[string]any{"repo": "github.com/acme/api", "snapshot": map[string]any{"enabled": false, "x-team": "web"}})
	b := Canonical(TypeProject, map[string]any{"repo": "github.com/acme/api", "snapshot": map[string]any{"enabled": false}})
	if !reflect.DeepEqual(a, b) {
		t.Errorf("an x- key changed the canonical spec: %v vs %v", a, b)
	}
	if _, problems := Validate("f", []byte(head+"projects:\n  api:\n    repo: github.com/acme/api\n    snapshot: {enabled: false, x-note: draft}\n")); problems.Errors() != 0 {
		t.Errorf("an x- key in snapshot: %+v", problems)
	}
}

func TestDiscoverSkipsWhatIsNotAFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "orchestrator.yaml"), 0o700); err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(dir, "orchestrator.yml")
	if err := os.WriteFile(want, []byte(head), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := Discover(dir); got != want {
		t.Fatalf("Discover = %q, want %q", got, want)
	}
}
