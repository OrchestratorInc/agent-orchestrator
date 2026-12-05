package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/oac"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

const (
	oacProjectAPI = "77777777-7777-4777-8777-777777777771"
	oacProjectWeb = "77777777-7777-4777-8777-777777777772"
	oacRunID      = "88888888-8888-4888-8888-888888888881"
)

// oacCloud is a stateful fake of the AO Cloud routes the orchestrator file
// commands use, on top of fakeCloud's sign-in.
type oacCloud struct {
	*fakeCloud
	cfg         testConfig
	mu          sync.Mutex
	projects    []map[string]any
	automations []map[string]any
	envNames    map[string][]string
	nextID      int
	run         map[string]any
	runGets     int
	runStates   []string
	runsOff     bool
}

func newOACCloud(t *testing.T) *oacCloud {
	t.Helper()
	f, cfg := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	o := &oacCloud{fakeCloud: f, cfg: cfg, envNames: map[string][]string{}}
	o.setRunsFeature(true)
	prefix := "/api/cloud/v1/orgs/" + fakeOrgID
	o.route("GET "+prefix+"/projects", func(w http.ResponseWriter, _ *http.Request) {
		o.mu.Lock()
		defer o.mu.Unlock()
		writeFakeJSON(w, http.StatusOK, map[string]any{"items": o.projects, "page": map[string]any{"hasMore": false}})
	})
	o.route("GET "+prefix+"/automations", func(w http.ResponseWriter, _ *http.Request) {
		o.mu.Lock()
		defer o.mu.Unlock()
		writeFakeJSON(w, http.StatusOK, map[string]any{"items": o.automations, "page": map[string]any{"hasMore": false}})
	})
	o.json("GET "+prefix+"/github/repositories", http.StatusOK, map[string]any{"items": []map[string]any{
		{"githubRepositoryId": "1001", "fullName": "acme/api", "defaultBranch": "main"},
		{"githubRepositoryId": "1002", "fullName": "acme/web", "defaultBranch": "main"},
	}, "page": map[string]any{"hasMore": false}})
	o.route("POST "+prefix+"/github/projects", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		o.mu.Lock()
		defer o.mu.Unlock()
		repo := map[string]string{"1001": "acme/api", "1002": "acme/web"}[fmt.Sprint(body["githubRepositoryId"])]
		p := map[string]any{"id": oacProjectWeb, "displayName": body["displayName"], "repositoryUrl": "https://github.com/" + repo, "defaultBranch": "main", "config": orMap(body["config"]), "managedBy": body["managedBy"]}
		o.projects = append(o.projects, p)
		writeFakeJSON(w, http.StatusCreated, map[string]any{"project": p})
	})
	o.route("POST "+prefix+"/projects/standalone", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		o.mu.Lock()
		defer o.mu.Unlock()
		o.nextID++
		p := map[string]any{"id": fmt.Sprintf("99999999-9999-4999-8999-%012d", o.nextID), "displayName": body["displayName"], "repositoryUrl": "https://example.invalid/standalone", "defaultBranch": "main", "standalone": true, "config": orMap(body["config"]), "managedBy": body["managedBy"]}
		o.projects = append(o.projects, p)
		writeFakeJSON(w, http.StatusCreated, map[string]any{"project": p})
	})
	o.json("GET "+prefix+"/providers/claude-code/models", http.StatusOK, map[string]any{"models": []map[string]any{{"id": "sonnet", "displayName": "Sonnet", "default": true, "efforts": []string{"low", "medium", "high"}}}})
	o.route("POST "+prefix+"/runs/estimate", func(w http.ResponseWriter, r *http.Request) {
		if o.runsOff {
			fakeError(w, http.StatusNotFound, "RUNS_DISABLED", nil)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		n := int(body["items"].(float64))
		writeFakeJSON(w, http.StatusOK, map[string]any{"estimateMinutes": 12 * n, "perItemMinutes": 12, "basis": "history"})
	})
	o.route("POST "+prefix+"/runs", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		o.mu.Lock()
		defer o.mu.Unlock()
		items := []map[string]any{}
		for _, it := range body["items"].([]any) {
			items = append(items, map[string]any{"key": it.(map[string]any)["key"], "status": "pending", "minutesUsed": 0})
		}
		o.run = map[string]any{"id": oacRunID, "recipe": body["recipe"], "projectId": body["projectId"], "status": "queued", "kind": body["kind"], "harness": body["harness"], "maxParallel": body["maxParallel"], "budgetMinutes": body["budgetMinutes"], "minutesUsed": 0, "estimateMinutes": 36, "openPr": body["openPr"], "counts": map[string]any{"pending": len(items), "running": 0, "succeeded": 0, "failed": 0, "canceled": 0, "skipped": 0}, "items": items, "createdAt": "2026-12-05T00:00:00Z", "updatedAt": "2026-12-05T00:00:00Z"}
		writeFakeJSON(w, http.StatusCreated, map[string]any{"run": o.run})
	})
	runPath := prefix + "/runs/" + oacRunID
	o.route("GET "+runPath, func(w http.ResponseWriter, _ *http.Request) {
		o.mu.Lock()
		defer o.mu.Unlock()
		state := "completed"
		if o.runGets < len(o.runStates) {
			state = o.runStates[o.runGets]
		}
		o.runGets++
		writeFakeJSON(w, http.StatusOK, map[string]any{"run": fakeRun(state)})
	})
	o.route("POST "+runPath+"/resume", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusOK, map[string]any{"run": fakeRun("running")})
	})
	o.route("POST "+runPath+"/cancel", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusOK, map[string]any{"run": fakeRun("canceled")})
	})
	o.json("GET "+prefix+"/runs", http.StatusOK, map[string]any{"items": []any{fakeRun("running")}, "page": map[string]any{"hasMore": false}})
	return o
}

func orMap(v any) any {
	if v == nil {
		return map[string]any{}
	}
	return v
}

func fakeRun(status string) map[string]any {
	items := []map[string]any{
		{"key": "docs/a.md", "status": "succeeded", "minutesUsed": 9, "sessionId": fakeSessionID, "prUrl": "https://github.com/acme/api/pull/1"},
		{"key": "docs/b.md", "status": "running", "minutesUsed": 3},
		{"key": "docs/c.md", "status": "pending", "minutesUsed": 0},
	}
	counts := map[string]any{"pending": 1, "running": 1, "succeeded": 1, "failed": 0, "canceled": 0, "skipped": 0}
	switch status {
	case "completed_with_failures":
		items[1]["status"], items[1]["errorCode"], items[2]["status"] = "failed", "AGENT_FAILED", "succeeded"
		counts = map[string]any{"pending": 0, "running": 0, "succeeded": 2, "failed": 1, "canceled": 0, "skipped": 0}
	case "completed":
		items[1]["status"], items[2]["status"] = "succeeded", "succeeded"
		counts = map[string]any{"pending": 0, "running": 0, "succeeded": 3, "failed": 0, "canceled": 0, "skipped": 0}
	case "canceled":
		items[1]["status"], items[2]["status"] = "canceled", "canceled"
		counts = map[string]any{"pending": 0, "running": 0, "succeeded": 1, "failed": 0, "canceled": 2, "skipped": 0}
	}
	return map[string]any{"id": oacRunID, "recipe": "tidy-docs", "projectId": oacProjectAPI, "status": status, "kind": "worker", "harness": "claude-code", "maxParallel": 2, "budgetMinutes": 60, "minutesUsed": 12, "estimateMinutes": 36, "openPr": true, "counts": counts, "items": items, "createdAt": "2026-12-05T00:00:00Z", "updatedAt": "2026-12-05T00:01:00Z"}
}

// addProject seeds a project made by hand (no managedBy).
func (o *oacCloud) addProject(id, name, repo string, config map[string]any) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.projects = append(o.projects, map[string]any{"id": id, "displayName": name, "repositoryUrl": "https://github.com/" + repo, "defaultBranch": "main", "config": config, "managedBy": nil})
	prefix := "/api/cloud/v1/orgs/" + fakeOrgID + "/projects/" + id
	o.route("PATCH "+prefix+"/settings", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		o.mu.Lock()
		defer o.mu.Unlock()
		for _, p := range o.projects {
			if p["id"] != id {
				continue
			}
			if v, ok := body["defaultBranch"]; ok {
				p["defaultBranch"] = v
			}
			if v, ok := body["managedBy"]; ok {
				p["managedBy"] = v
			}
			if cfg, ok := body["config"].(map[string]any); ok {
				current := p["config"].(map[string]any)
				for k, v := range cfg {
					current[k] = v
				}
			}
			writeFakeJSON(w, http.StatusOK, map[string]any{"project": p})
			return
		}
	})
	o.route("GET "+prefix+"/environment", func(w http.ResponseWriter, _ *http.Request) {
		vars := []map[string]any{}
		for _, n := range o.envNames[id] {
			vars = append(vars, map[string]any{"name": n})
		}
		writeFakeJSON(w, http.StatusOK, map[string]any{"variables": vars, "editable": false})
	})
	o.route("DELETE "+prefix, func(w http.ResponseWriter, _ *http.Request) {
		o.mu.Lock()
		defer o.mu.Unlock()
		kept := o.projects[:0]
		for _, p := range o.projects {
			if p["id"] != id {
				kept = append(kept, p)
			}
		}
		o.projects = kept
		writeFakeJSON(w, http.StatusAccepted, map[string]any{"project": map[string]any{"id": id, "deleted": true}})
	})
}

func (o *oacCloud) addAutomation(id, projectID, name, rrule string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	a := map[string]any{"id": id, "projectId": projectID, "displayName": name, "prompt": "Update dependencies and open one PR", "harness": "claude-code", "rrule": rrule, "timezone": "UTC", "enabled": true, "maxRuntimeMinutes": 60, "canEdit": true, "managedBy": nil}
	o.automations = append(o.automations, a)
	o.route("PATCH /api/cloud/v1/orgs/"+fakeOrgID+"/automations/"+id, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		o.mu.Lock()
		defer o.mu.Unlock()
		for k, v := range body {
			switch k {
			case "cron":
				rule, _ := oac.ParseSchedule(v.(string))
				a["rrule"] = "DTSTART:20261205T000000Z\nRRULE:" + rule.String() + ";BYSECOND=0"
			default:
				a[k] = v
			}
		}
		writeFakeJSON(w, http.StatusOK, map[string]any{"automation": a})
	})
}

func (o *oacCloud) writes() []string {
	var out []string
	for _, p := range o.paths() {
		if !strings.HasPrefix(p, "GET ") && !strings.Contains(p, "/runs/estimate") {
			out = append(out, p)
		}
	}
	return out
}

// oacRepo makes a git checkout of github.com/acme/api with the file and
// moves into it.
func oacRepo(t *testing.T, file string) string {
	t.Helper()
	dir := t.TempDir()
	for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"remote", "add", "origin", "git@github.com:acme/api.git"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	if file != "" {
		if err := os.WriteFile(filepath.Join(dir, "orchestrator.yaml"), []byte(file), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(dir)
	return dir
}

func wantExit(t *testing.T, err error, code int) {
	t.Helper()
	if got := ExitCode(err); got != code {
		t.Fatalf("exit code %d (%v), want %d", got, err, code)
	}
}

func TestInitWritesAValidStarterAndRefusesToOverwrite(t *testing.T) {
	setConfigEnv(t)
	dir := oacRepo(t, "")
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(filepath.Join(dir, "sub"))
	out, _, err := runCloud(t, "init")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "for github.com/acme/api", "ao validate")
	data, err := os.ReadFile(filepath.Join(dir, "orchestrator.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, string(data), "# yaml-language-server: $schema="+oac.SchemaURL, "repo: github.com/acme/api", "branch: \"main\"")
	out, _, err = runCloud(t, "validate", "--offline")
	if err != nil {
		t.Fatalf("validate: %v\n%s", err, out)
	}
	wantOutput(t, out, "is valid: 1 project, 0 automations, 1 recipe")
	_, _, err = runCloud(t, "init")
	wantExit(t, err, 2)
	if _, _, err := runCloud(t, "init", "--force", "--template", "basic"); err != nil {
		t.Fatal(err)
	}
	_, _, err = runCloud(t, "init", "--force", "--template", "fancy")
	wantExit(t, err, 2)
}

func TestValidateReportsLineAndColumnAndExits2(t *testing.T) {
	setConfigEnv(t)
	oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    harness: gpt\nrecipes:\n  r:\n    project: web\n    task: x {{item}}\n    for_each: [a]\n")
	out, _, err := runCloud(t, "validate", "--offline")
	wantExit(t, err, 2)
	wantOutput(t, out, "orchestrator.yaml:5:14: error: projects.api.harness: must be one of", "orchestrator.yaml:8:14: error: recipes.r.project: no project \"web\"", "orchestrator.yaml: 2 errors, 0 warnings.")
	out, _, err = runCloud(t, "validate", "--offline", "--json")
	wantExit(t, err, 2)
	var res validateOutput
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	if res.Valid || res.Errors != 2 || res.Problems[0].Line != 5 || res.Problems[0].Column != 14 {
		t.Fatalf("json = %+v", res)
	}
}

func TestValidateChecksModelsWhenSignedIn(t *testing.T) {
	newOACCloud(t)
	oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    harness: claude-code\n    model: opus-99\n")
	out, _, err := runCloud(t, "validate")
	wantExit(t, err, 2)
	wantOutput(t, out, "6:12: error: projects.api.model: claude-code does not offer model \"opus-99\" (it offers sonnet)")
}

func TestValidateWithoutAFile(t *testing.T) {
	setConfigEnv(t)
	oacRepo(t, "")
	_, _, err := runCloud(t, "validate")
	if err == nil || !strings.Contains(err.Error(), "ao init") {
		t.Fatalf("err = %v", err)
	}
}

const oacFile = `version: 1
projects:
  api:
    repo: github.com/acme/api
    branch: develop
    harness: claude-code
    setup: ["npm ci"]
    env: [NPM_TOKEN]
  web:
    repo: github.com/acme/web
    harness: codex
automations:
  nightly-deps:
    project: api
    schedule: "0 2 * * 1-5"
    prompt: "Update dependencies and open one PR"
recipes:
  tidy-docs:
    project: api
    task: "Fix typos in {{item}}"
    for_each: ["docs/a.md", "docs/b.md", "docs/c.md"]
    max_parallel: 2
    budget: 1h
    checks: ["npm test"]
`

func TestPlanThenUpIsIdempotentAndPrunesOnlyItsOwn(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code"}})
	o.addProject("77777777-7777-4777-8777-777777777779", "Other", "acme/other", map[string]any{})
	o.addAutomation("a-1", oacProjectAPI, "nightly-deps", "FREQ=DAILY;BYHOUR=2;BYMINUTE=0")
	dir := oacRepo(t, oacFile)

	out, _, err := runCloud(t, "plan")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out,
		"orchestrator.yaml (managed as github.com/acme/api/orchestrator.yaml)",
		"~ project api: update", "branch: main -> develop", `setup: [] -> ["npm ci"]`,
		"+ project web: create",
		"~ automation nightly-deps: update", "schedule: 0 2 * * * -> 0 2 * * 1-5",
		"Project api needs NPM_TOKEN: set it with `ao cloud project env set "+oacProjectAPI+" NPM_TOKEN -`",
		"Plan: 1 to create, 2 to update, 0 to adopt, 0 to delete.")
	if strings.Contains(out, "Other") {
		t.Fatalf("plan names a project the file does not: %s", out)
	}
	if w := o.writes(); len(w) != 0 {
		t.Fatalf("plan wrote: %v", w)
	}

	// No terminal and no --yes: refused, nothing written.
	_, _, err = runCloud(t, "up")
	wantExit(t, err, 2)
	if w := o.writes(); len(w) != 0 {
		t.Fatalf("refused up wrote: %v", w)
	}

	out, _, err = runCloud(t, "up", "--yes")
	if err != nil {
		t.Fatalf("up: %v\n%s", err, out)
	}
	wantOutput(t, out, "Updated project api", "Created project web", "Updated automation nightly-deps", "Applied 3 changes.")
	settings := o.last("PATCH", "/api/cloud/v1/orgs/"+fakeOrgID+"/projects/"+oacProjectAPI+"/settings").json(t)
	if settings["managedBy"] != "github.com/acme/api/orchestrator.yaml" || settings["defaultBranch"] != "develop" {
		t.Fatalf("settings = %v", settings)
	}
	if cfg := settings["config"].(map[string]any); fmt.Sprint(cfg["postCreate"]) != "[npm ci]" || cfg["worker"] != nil {
		t.Fatalf("settings config = %v (only changed fields go out)", cfg)
	}
	created := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/github/projects").json(t)
	if created["githubRepositoryId"] != "1002" || created["managedBy"] != "github.com/acme/api/orchestrator.yaml" || created["displayName"] != "web" {
		t.Fatalf("create = %v", created)
	}
	auto := o.last("PATCH", "/api/cloud/v1/orgs/"+fakeOrgID+"/automations/a-1").json(t)
	if auto["cron"] != "0 2 * * 1-5" || auto["managedBy"] != "github.com/acme/api/orchestrator.yaml" || auto["prompt"] != nil {
		t.Fatalf("automation patch = %v", auto)
	}

	// A second up finds nothing to do and writes nothing.
	before := len(o.writes())
	out, _, err = runCloud(t, "up", "--yes")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Nothing to change")
	if after := len(o.writes()); after != before {
		t.Fatalf("second up wrote %v", o.writes()[before:])
	}

	// web leaves the file: kept without --prune, deleted with it; the
	// hand-made project is never touched.
	if err := os.WriteFile(filepath.Join(dir, "orchestrator.yaml"), []byte(strings.Replace(oacFile, "  web:\n    repo: github.com/acme/web\n    harness: codex\n", "", 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	o.addProjectRoutes(oacProjectWeb)
	out, _, err = runCloud(t, "plan")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "! project web: no longer in the file; kept (ao up --prune deletes it)", "0 to delete")
	out, _, err = runCloud(t, "up", "--yes", "--prune")
	if err != nil {
		t.Fatalf("prune: %v\n%s", err, out)
	}
	wantOutput(t, out, "Deleted project web", "Applied 1 change.")
	if o.count("DELETE", "/api/cloud/v1/orgs/"+fakeOrgID+"/projects/77777777-7777-4777-8777-777777777779") != 0 {
		t.Fatal("prune deleted a hand-made project")
	}
}

// addProjectRoutes adds the per-project routes for a project the fake made.
func (o *oacCloud) addProjectRoutes(id string) {
	prefix := "/api/cloud/v1/orgs/" + fakeOrgID + "/projects/" + id
	o.route("DELETE "+prefix, func(w http.ResponseWriter, _ *http.Request) {
		o.mu.Lock()
		defer o.mu.Unlock()
		kept := o.projects[:0]
		for _, p := range o.projects {
			if p["id"] != id {
				kept = append(kept, p)
			}
		}
		o.projects = kept
		writeFakeJSON(w, http.StatusAccepted, map[string]any{"project": map[string]any{"id": id, "deleted": true}})
	})
}

func TestExportThenValidateThenPlanShowsNoChanges(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code", "agentConfig": map[string]any{"model": "sonnet"}}, "postCreate": []any{"npm ci", map[string]any{"command": "make"}}})
	o.envNames[oacProjectAPI] = []string{"NPM_TOKEN"}
	o.addAutomation("a-1", oacProjectAPI, "Nightly deps", "DTSTART:20261205T020000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=2;BYMINUTE=0;BYSECOND=0")
	dir := oacRepo(t, "")
	out, _, err := runCloud(t, "export", "--out", "orchestrator.yaml")
	if err != nil {
		t.Fatalf("export: %v\n%s", err, out)
	}
	wantOutput(t, out, "Wrote orchestrator.yaml: 1 project, 1 automation.")
	data, _ := os.ReadFile(filepath.Join(dir, "orchestrator.yaml"))
	wantOutput(t, string(data), "repo: github.com/acme/api", "setup: [npm ci, make]", "env: [NPM_TOKEN]", "name: Nightly deps", `schedule: 0 2 * * 1-5`)
	if strings.Contains(string(data), "recipes") {
		t.Fatalf("export wrote recipes:\n%s", data)
	}
	if out, _, err := runCloud(t, "validate"); err != nil {
		t.Fatalf("validate: %v\n%s", err, out)
	}
	out, _, err = runCloud(t, "plan", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var res planOutput
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	if res.Changes || res.Counts.Create+res.Counts.Update+res.Counts.Delete != 0 || res.Counts.Adopt != 2 {
		t.Fatalf("plan after export = %+v", res.Counts)
	}
	_, _, err = runCloud(t, "export", "--out", "orchestrator.yaml")
	wantExit(t, err, 2)
}

func TestRunCloudConfirmsThenCreatesTheRun(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{})
	oacRepo(t, oacFile)

	_, _, err := runCloud(t, "run", "tidy-docs")
	wantExit(t, err, 2)
	if o.count("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs") != 0 {
		t.Fatal("a run started without confirmation")
	}

	out, _, err := runCloud(t, "run", "tidy-docs", "--dry-run")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Recipe tidy-docs on AO Cloud:", "3 items: docs/a.md, docs/b.md, docs/c.md", "2 at a time, budget 1h, claude-code", "Estimate: about 36 min (12 min per item, from this organization's recent sessions)", "Dry run: nothing started.")
	if o.count("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs") != 0 {
		t.Fatal("dry run started a run")
	}

	out, _, err = runCloud(t, "run", "tidy-docs", "--yes", "--idempotency-key", "key-1")
	if err != nil {
		t.Fatalf("run: %v\n%s", err, out)
	}
	wantOutput(t, out, "Started run "+oacRunID+" (3 items, 2 at a time).", "ao run status "+oacRunID+" --watch")
	req := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs")
	if req.Header.Get("Idempotency-Key") != "key-1" {
		t.Fatalf("Idempotency-Key = %q", req.Header.Get("Idempotency-Key"))
	}
	body := req.json(t)
	items := body["items"].([]any)
	if body["recipe"] != "tidy-docs" || body["projectId"] != oacProjectAPI || body["maxParallel"] != float64(2) || body["budgetMinutes"] != float64(60) || body["openPr"] != true || len(items) != 3 {
		t.Fatalf("body = %v", body)
	}
	if first := items[0].(map[string]any); first["key"] != "docs/a.md" || first["prompt"] != "Fix typos in docs/a.md" {
		t.Fatalf("item = %v", first)
	}
	source := body["source"].(map[string]any)
	if source["managedBy"] != "github.com/acme/api/orchestrator.yaml" || len(source["fileHash"].(string)) != 64 || fmt.Sprint(body["checks"]) != "[npm test]" {
		t.Fatalf("source/checks = %v %v", source, body["checks"])
	}

	_, _, err = runCloud(t, "run", "nope", "--yes")
	wantExit(t, err, 2)
	o.runsOff = true
	_, _, err = runCloud(t, "run", "tidy-docs", "--yes")
	if err == nil || !strings.Contains(err.Error(), "RUNS_DISABLED") {
		t.Fatalf("runs off: %v", err)
	}
}

func TestRunCloudNeedsTheProjectInTheCloud(t *testing.T) {
	newOACCloud(t)
	oacRepo(t, oacFile)
	_, _, err := runCloud(t, "run", "tidy-docs", "--yes")
	wantExit(t, err, 3)
	if !strings.Contains(err.Error(), "run `ao up` first") {
		t.Fatalf("err = %v", err)
	}
}

func TestRunStatusWatchResumeAndCancel(t *testing.T) {
	o := newOACCloud(t)
	oacRepo(t, oacFile)
	o.runStates = []string{"running", "running", "completed_with_failures"}
	out, _, err := runCloud(t, "run", "status", oacRunID, "--watch")
	wantExit(t, err, 1)
	wantOutput(t, out, "Run "+oacRunID+" (tidy-docs): running, 1 of 3 done: 1 succeeded, 1 running, 1 pending; 12 of 60 min", "completed with failures, 3 of 3 done: 2 succeeded, 1 failed", "docs/b.md", "AGENT_FAILED")
	if n := strings.Count(out, "): running,"); n != 1 {
		t.Fatalf("watch repeated an unchanged line %d times:\n%s", n, out)
	}

	o.runStates, o.runGets = nil, 0
	out, _, err = runCloud(t, "run", "status", oacRunID)
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "completed, 3 of 3 done")

	out, _, err = runCloud(t, "run", "resume", oacRunID, "--budget", "2h")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "running")
	if body := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs/"+oacRunID+"/resume").json(t); body["budgetMinutes"] != float64(120) {
		t.Fatalf("resume body = %v", body)
	}

	_, _, err = runCloud(t, "run", "cancel", oacRunID)
	wantExit(t, err, 2)
	if o.count("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs/"+oacRunID+"/cancel") != 0 {
		t.Fatal("canceled without confirmation")
	}
	out, _, err = runCloud(t, "run", "cancel", oacRunID, "--yes")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "canceled")

	out, _, err = runCloud(t, "run", "ls")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, oacRunID, "tidy-docs", "1 of 3", "12 of 60")
}

// fakeLocalDaemon serves the routes the local queue uses: projects, spawn
// and session reads. Each session works for one poll, then opens a PR.
type fakeLocalDaemon struct {
	mu        sync.Mutex
	spawned   []map[string]any
	polls     map[string]int
	active    int
	maxActive int
	telemetry []map[string]any
}

func newFakeLocalDaemon(t *testing.T, cfg testConfig) *fakeLocalDaemon {
	t.Helper()
	d := &fakeLocalDaemon{polls: map[string]int{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects":
			_, _ = io.WriteString(w, `{"projects":[{"id":"other","name":"Other"},{"id":"demo","name":"Demo"}]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/other":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"other","name":"Other","path":"/x","repo":"https://github.com/acme/other"}}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo","repo":"https://github.com/acme/api.git"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			d.spawned = append(d.spawned, body)
			d.active++
			if d.active > d.maxActive {
				d.maxActive = d.active
			}
			_, _ = fmt.Fprintf(w, `{"session":{"id":"s-%d","status":"working"}}`, len(d.spawned))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/s-"):
			id := strings.TrimPrefix(r.URL.Path, "/api/v1/sessions/")
			d.polls[id]++
			if d.polls[id] < 2 {
				_, _ = fmt.Fprintf(w, `{"session":{"id":%q,"status":"working","prs":[]}}`, id)
				return
			}
			d.active--
			_, _ = fmt.Fprintf(w, `{"session":{"id":%q,"status":"pr_open","prs":[{"url":"https://github.com/acme/api/pull/%s"}]}}`, id, strings.TrimPrefix(id, "s-"))
		case r.Method == http.MethodPost && r.URL.Path == "/internal/telemetry/cli-cloud":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			d.telemetry = append(d.telemetry, body)
			w.WriteHeader(http.StatusAccepted)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	return d
}

func TestRunLocalKeepsMaxParallelAndStartsTheNext(t *testing.T) {
	cfg := setConfigEnv(t)
	d := newFakeLocalDaemon(t, cfg)
	oacRepo(t, strings.Replace(oacFile, "    budget: 1h\n", "    budget: 1h\n    on: local\n", 1))
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "run", "tidy-docs", "--yes")
	if err != nil {
		t.Fatalf("run local: %v\n%s", err, out)
	}
	if len(d.spawned) != 3 || d.maxActive != 2 {
		t.Fatalf("spawned %d, at most %d at once; want 3 and 2", len(d.spawned), d.maxActive)
	}
	first := d.spawned[0]
	if first["projectId"] != "demo" || first["harness"] != "claude-code" || first["displayName"] != "tidy-docs: a.md" || first["async"] != true {
		t.Fatalf("spawn = %v", first)
	}
	if prompt := first["prompt"].(string); !strings.HasPrefix(prompt, "Fix typos in docs/a.md") || !strings.Contains(prompt, "- npm test") {
		t.Fatalf("prompt = %q", prompt)
	}
	wantOutput(t, out, "Recipe tidy-docs on this machine:", "docs/a.md started as session s-1", "docs/c.md succeeded: https://github.com/acme/api/pull/3", "docs/b.md  succeeded")
}

func TestRunLocalWithoutALocalProject(t *testing.T) {
	cfg := setConfigEnv(t)
	newFakeLocalDaemon(t, cfg)
	oacRepo(t, strings.Replace(strings.Replace(oacFile, "    budget: 1h\n", "    budget: 1h\n    on: local\n", 1), "project: api\n    task", "project: web\n    task", 1))
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "run", "tidy-docs", "--yes")
	wantExit(t, err, 3)
	if !strings.Contains(err.Error(), "ao project add") {
		t.Fatalf("err = %v", err)
	}
}

func TestOACTelemetryCarriesCountsOnly(t *testing.T) {
	cfg := setConfigEnv(t)
	d := newFakeLocalDaemon(t, cfg)
	oacRepo(t, oacFile)
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "validate", "--offline"); err != nil {
		t.Fatal(err)
	}
	if len(d.telemetry) != 1 {
		t.Fatalf("events = %v", d.telemetry)
	}
	ev := d.telemetry[0]
	if ev["event"] != telemetrymeta.CLIOACCommandEvent {
		t.Fatalf("event = %v", ev)
	}
	props := ev["properties"].(map[string]any)
	if props["command"] != "validate" || props["outcome"] != "ok" || props["projects"] != float64(2) || props["automations"] != float64(1) || props["recipes"] != float64(1) {
		t.Fatalf("props = %v", props)
	}
	raw, _ := json.Marshal(ev)
	for _, secret := range []string{"tidy-docs", "nightly", "acme", "orchestrator.yaml", "npm", "docs/a.md", "NPM_TOKEN"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("telemetry carries %q: %s", secret, raw)
		}
	}
	allowed := map[string]bool{}
	for _, k := range telemetrymeta.CLICloudEventKeys(telemetrymeta.CLIOACCommandEvent) {
		allowed[k] = true
	}
	for k := range props {
		if !allowed[k] {
			t.Fatalf("property %q is not allowlisted", k)
		}
	}
	// An invalid file reports its code, still without contents.
	if err := os.WriteFile("orchestrator.yaml", []byte("version: 1\nprojects:\n  api:\n    harness: gpt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "validate", "--offline")
	wantExit(t, err, 2)
	last := d.telemetry[len(d.telemetry)-1]["properties"].(map[string]any)
	if last["outcome"] != "failed" || last["error_code"] != "INVALID_FILE" {
		t.Fatalf("invalid props = %v", last)
	}
}

func TestOACEventSanitizer(t *testing.T) {
	props := telemetrymeta.SanitizeCLICloudEvent(telemetrymeta.CLIOACCommandEvent, map[string]any{
		"command": "run_status", "outcome": "ok", "items": 3, "on": "cloud", "projects": 2, "duration_ms": 10,
		"recipe": "tidy-docs", "path": "/home/me/orchestrator.yaml", "error_code": "has spaces in it",
	})
	if props["command"] != "run_status" || props["items"] != int64(3) || props["on"] != "cloud" || props["projects"] != int64(2) {
		t.Fatalf("props = %v", props)
	}
	for _, k := range []string{"recipe", "path", "error_code"} {
		if _, ok := props[k]; ok {
			t.Fatalf("%s passed the sanitizer: %v", k, props)
		}
	}
	if p := telemetrymeta.SanitizeCLICloudEvent(telemetrymeta.CLIOACCommandEvent, map[string]any{"command": "cloud session create", "on": "mars"}); len(p) != 0 {
		t.Fatalf("unknown values passed: %v", p)
	}
}

// overflow: cloud: the items beyond the local slots go to one cloud run, and
// the local queue runs the rest.
func TestRunLocalOverflowSendsTheRestToTheCloud(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{})
	d := newFakeLocalDaemon(t, o.cfg)
	oacRepo(t, strings.Replace(oacFile, "    budget: 1h\n", "    budget: 1h\n    on: local\n    overflow: cloud\n", 1))
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "run", "tidy-docs", "--yes")
	if err != nil {
		t.Fatalf("run: %v\n%s", err, out)
	}
	if len(d.spawned) != 2 {
		t.Fatalf("local spawned %d, want 2 (max_parallel)", len(d.spawned))
	}
	body := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs").json(t)
	items := body["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["key"] != "docs/c.md" || body["projectId"] != oacProjectAPI {
		t.Fatalf("cloud run body = %v", body)
	}
	if est := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs/estimate").json(t); est["items"] != float64(1) {
		t.Fatalf("estimate = %v", est)
	}
	wantOutput(t, out, "Overflow to AO Cloud: 1 item: docs/c.md", "Started cloud run "+oacRunID+" for 1 item")
}

// setRunsFeature answers /me with or without runs in the active org's
// offering; without it AO Cloud records no managedBy.
func (o *oacCloud) setRunsFeature(on bool) { o.setAccess(on, "owner", "") }

// setAccess answers /me with the runs feature on or off, the caller's role in
// the org and how it authenticated.
func (o *oacCloud) setAccess(runs bool, role, authKind string) {
	features := []string{"automations"}
	if runs {
		features = append(features, "runs")
	}
	me := map[string]any{
		"user": map[string]any{"id": "u-1", "email": "me@example.com", "displayName": "Me", "authProvider": "workos"},
		"organizations": []map[string]any{
			{"id": fakeOrgID, "slug": "acme", "displayName": "Acme", "role": role, "kind": "team", "offering": map[string]any{"features": features}},
		},
	}
	if authKind != "" {
		me["authKind"] = authKind
	}
	o.json("GET /api/cloud/v1/me", http.StatusOK, me)
}

// Without the runs feature AO Cloud refuses managedBy: ao up sends none,
// adopts nothing (matching by repository and name is all it can do), and
// --prune is refused.
func TestUpWithoutMarkersSendsNoManagedBy(t *testing.T) {
	o := newOACCloud(t)
	o.setRunsFeature(false)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code"}})
	oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    branch: develop\n  web:\n    repo: github.com/acme/web\n    harness: codex\n")
	out, _, err := runCloud(t, "plan")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "AO Cloud keeps no file markers here", "~ project api: update", "+ project web: create", "0 to adopt")
	_, _, err = runCloud(t, "plan", "--prune")
	wantExit(t, err, 2)
	if out, _, err = runCloud(t, "up", "--yes"); err != nil {
		t.Fatalf("up: %v\n%s", err, out)
	}
	settings := o.last("PATCH", "/api/cloud/v1/orgs/"+fakeOrgID+"/projects/"+oacProjectAPI+"/settings").json(t)
	created := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/github/projects").json(t)
	if _, ok := settings["managedBy"]; ok {
		t.Fatalf("settings sent managedBy: %v", settings)
	}
	if _, ok := created["managedBy"]; ok {
		t.Fatalf("create sent managedBy: %v", created)
	}
	// Matching again by repository: nothing left to do.
	if out, _, err = runCloud(t, "up", "--yes"); err != nil || !strings.Contains(out, "Nothing to change") {
		t.Fatalf("second up: %v\n%s", err, out)
	}
}

func TestRunRefusesABodyOverTheCloudLimit(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{})
	task := strings.Repeat("x", 30000) + " {{item}}"
	items := make([]string, 0, 200)
	for i := range 200 {
		items = append(items, fmt.Sprintf("%q", fmt.Sprintf("item-%d", i)))
	}
	oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    harness: codex\nrecipes:\n  big:\n    project: api\n    task: \""+task+"\"\n    for_each: ["+strings.Join(items, ", ")+"]\n")
	_, _, err := runCloud(t, "run", "big", "--yes")
	wantExit(t, err, 2)
	if !strings.Contains(err.Error(), "at most 4 MiB") || o.count("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs") != 0 {
		t.Fatalf("err = %v, runs posted %d", err, o.count("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs"))
	}
}

func TestRunResumeExplainsTheBudgetRefusal(t *testing.T) {
	o := newOACCloud(t)
	oacRepo(t, oacFile)
	o.route("POST /api/cloud/v1/orgs/"+fakeOrgID+"/runs/"+oacRunID+"/resume", func(w http.ResponseWriter, _ *http.Request) {
		fakeError(w, http.StatusConflict, "RUN_BUDGET_EXHAUSTED", nil)
	})
	_, _, err := runCloud(t, "run", "resume", oacRunID)
	if err == nil || !strings.Contains(err.Error(), "larger --budget") {
		t.Fatalf("err = %v", err)
	}
}

// Q1: a service key (or a member) may not change Setup or Cleanup, so plan
// marks those changes and up refuses before writing anything (exit 3).
func TestUpRefusesAdminOnlyChangesBeforeWriting(t *testing.T) {
	for _, tc := range []struct{ role, authKind, who string }{{"member", "service_key", "a service key"}, {"member", "cli_token", "a member"}} {
		t.Run(tc.who, func(t *testing.T) {
			o := newOACCloud(t)
			o.setAccess(true, tc.role, tc.authKind)
			o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code"}})
			oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    branch: develop\n    setup: [\"npm ci\"]\n  web:\n    repo: github.com/acme/web\n    harness: codex\n")
			out, _, err := runCloud(t, "plan")
			if err != nil {
				t.Fatal(err)
			}
			wantOutput(t, out, "~ project api: update (needs an organization owner or admin: setup)", "Signed in as "+tc.who+", ao up refuses: project api (setup)")
			if strings.Contains(out, "web: create (needs") {
				t.Fatalf("a change with no admin-only field is marked:\n%s", out)
			}
			out, _, err = runCloud(t, "plan", "--json")
			if err != nil || !strings.Contains(out, `"needsAdmin": true`) {
				t.Fatalf("plan --json: %v\n%s", err, out)
			}
			_, _, err = runCloud(t, "up", "--yes")
			wantExit(t, err, 3)
			if !strings.Contains(err.Error(), "project api (setup)") || !strings.Contains(err.Error(), "run ao up signed in as an organization owner or admin") {
				t.Fatalf("err = %v", err)
			}
			if w := o.writes(); len(w) != 0 {
				t.Fatalf("up wrote before refusing: %v", w)
			}
		})
	}
}

// Q3: standard input that is not a terminal (here /dev/null, as under
// `docker exec` without -t) never confirms: without --yes it exits 2.
func TestConfirmationNeedsATerminal(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{})
	oacRepo(t, oacFile)
	devNull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = devNull.Close() })
	for _, args := range [][]string{{"up"}, {"run", "tidy-docs"}, {"run", "cancel", oacRunID}} {
		_, _, err := executeCLI(t, Deps{In: devNull, ProcessAlive: func(int) bool { return false }}, args...)
		wantExit(t, err, 2)
		if !strings.Contains(err.Error(), "pass --yes") {
			t.Fatalf("%v: err = %v", args, err)
		}
	}
	if w := o.writes(); len(w) != 0 {
		t.Fatalf("wrote without confirmation: %v", w)
	}
	// A terminal that answers no starts nothing; yes goes ahead.
	previous := oacStdinIsTerminal
	oacStdinIsTerminal = func(io.Reader) bool { return true }
	t.Cleanup(func() { oacStdinIsTerminal = previous })
	out, _, err := runCloudIn(t, "n\n", "run", "tidy-docs")
	if err != nil || !strings.Contains(out, "Start the run? [y/N] Not started.") {
		t.Fatalf("answer no: %v\n%s", err, out)
	}
	if _, _, err := runCloudIn(t, "y\n", "run", "tidy-docs"); err != nil || o.count("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/runs") != 1 {
		t.Fatalf("answer yes: %v", err)
	}
}

// Q4: ao up creates a codex automation in a claude-code project without the
// project's Claude model.
func TestUpDoesNotGiveAnAutomationAnotherHarnesssModel(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code", "agentConfig": map[string]any{"model": "sonnet"}}})
	o.route("POST /api/cloud/v1/orgs/"+fakeOrgID+"/automations", func(w http.ResponseWriter, _ *http.Request) {
		writeFakeJSON(w, http.StatusCreated, map[string]any{"automation": map[string]any{"id": "a-new"}})
	})
	oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    harness: claude-code\n    model: sonnet\nautomations:\n  nightly:\n    project: api\n    harness: codex\n    schedule: \"0 2 * * *\"\n    prompt: x\n")
	if out, _, err := runCloud(t, "up", "--yes"); err != nil {
		t.Fatalf("up: %v\n%s", err, out)
	}
	body := o.last("POST", "/api/cloud/v1/orgs/"+fakeOrgID+"/automations").json(t)
	if body["harness"] != "codex" || body["model"] != nil || body["reasoningEffort"] != nil {
		t.Fatalf("automation body = %v", body)
	}
}

// Q11: ao export --json prints the file as orchestrator.json; --out x.json
// writes that form too.
func TestExportJSON(t *testing.T) {
	o := newOACCloud(t)
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code"}})
	dir := oacRepo(t, "")
	out, _, err := runCloud(t, "export", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var file map[string]any
	if err := json.Unmarshal([]byte(out), &file); err != nil || file["version"] != float64(1) || file["$schema"] != oac.SchemaURL {
		t.Fatalf("export --json is not the file as JSON: %v\n%s", err, out)
	}
	if _, _, err := runCloud(t, "export", "--out", "orchestrator.json"); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(dir, "orchestrator.json"))
	if !json.Valid(data) {
		t.Fatalf("orchestrator.json:\n%s", data)
	}
	if out, _, err := runCloud(t, "validate", "--offline"); err != nil || !strings.Contains(out, "orchestrator.json is valid") {
		t.Fatalf("validate: %v\n%s", err, out)
	}
}

// Q14: ao run usage lists minutes per run for a range.
func TestRunUsage(t *testing.T) {
	o := newOACCloud(t)
	oacRepo(t, "")
	o.json("GET /api/cloud/v1/orgs/"+fakeOrgID+"/usage/runs", http.StatusOK, map[string]any{"items": []map[string]any{
		{"runId": oacRunID, "recipe": "tidy-docs", "projectId": oacProjectAPI, "minutes": 42, "sessions": 3, "createdBy": "u-1"},
		{"runId": "88888888-8888-4888-8888-888888888882", "recipe": "bump", "projectId": oacProjectAPI, "minutes": 8, "sessions": 1, "createdBy": "u-1"},
	}})
	out, _, err := runCloud(t, "run", "usage", "--from", "2026-11-01", "--to", "2026-12-01T00:00:00Z")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "RUN", "tidy-docs", "42", "2 runs, 50 minutes from 2026-11-01 to 2026-12-01.")
	req := o.last("GET", "/api/cloud/v1/orgs/"+fakeOrgID+"/usage/runs")
	if req.Query != "from=2026-11-01T00%3A00%3A00Z&to=2026-12-01T00%3A00%3A00Z" {
		t.Fatalf("query = %q", req.Query)
	}
	out, _, err = runCloud(t, "run", "usage", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil || len(rows) != 2 || rows[0]["minutes"] != float64(42) {
		t.Fatalf("json = %v\n%s", err, out)
	}
	_, _, err = runCloud(t, "run", "usage", "--from", "last week")
	wantExit(t, err, 2)
	_, _, err = runCloud(t, "run", "usage", "--from", "2026-12-02", "--to", "2026-12-01")
	wantExit(t, err, 2)
}

// With --json an orchestrator file command's error is one JSON object, as
// ao cloud's are, and the exit code does not change.
func TestOACJSONErrors(t *testing.T) {
	newOACCloud(t)
	oacRepo(t, oacFile)
	for _, tc := range []struct {
		args []string
		exit int
		code string
	}{
		{[]string{"run", "nope", "--json"}, 2, ""},
		{[]string{"run", "usage", "--from", "soon", "--json"}, 2, "USAGE_ERROR"},
	} {
		out, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return false }}, tc.args...)
		if ExitCode(err) != tc.exit || out != "" {
			t.Fatalf("%v: exit %d, stdout %q", tc.args, ExitCode(err), out)
		}
		var got struct {
			Error struct {
				Code     string `json:"code"`
				Message  string `json:"message"`
				ExitCode int    `json:"exitCode"`
			} `json:"error"`
		}
		if jerr := json.Unmarshal([]byte(err.Error()), &got); jerr != nil || got.Error.Message == "" || got.Error.ExitCode != tc.exit || (tc.code != "" && got.Error.Code != tc.code) {
			t.Fatalf("%v: error is not JSON: %v %q", tc.args, jerr, err.Error())
		}
	}
}

// AO Cloud's own refusals during ao up exit 3 with the next step:
// ORG_ADMIN_REQUIRED says who can make the change, REAUTH_REQUIRED asks for
// a fresh sign-in.
func TestUpExplainsAdminAndReauthRefusals(t *testing.T) {
	for _, tc := range []struct{ code, route, want string }{
		{"ORG_ADMIN_REQUIRED", "PATCH /api/cloud/v1/orgs/" + fakeOrgID + "/projects/" + oacProjectAPI + "/settings", "Ask an owner or admin to make it"},
		{"REAUTH_REQUIRED", "POST /api/cloud/v1/orgs/" + fakeOrgID + "/github/projects", "confirm your sign-in for this change: run `ao cloud login`"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			o := newOACCloud(t)
			o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{"worker": map[string]any{"agent": "claude-code"}})
			o.route(tc.route, func(w http.ResponseWriter, _ *http.Request) {
				fakeError(w, http.StatusForbidden, tc.code, nil)
			})
			oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    setup: [\"npm ci\"]\n  web:\n    repo: github.com/acme/web\n    harness: codex\n")
			_, _, err := runCloud(t, "up", "--yes")
			wantExit(t, err, 3)
			if !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), tc.code) {
				t.Fatalf("err = %v", err)
			}
		})
	}
}

// ao up's own admin refusal names AO Cloud's code under --json.
func TestUpAdminRefusalJSONCode(t *testing.T) {
	o := newOACCloud(t)
	o.setAccess(true, "member", "service_key")
	o.addProject(oacProjectAPI, "api", "acme/api", map[string]any{})
	oacRepo(t, "version: 1\nprojects:\n  api:\n    repo: github.com/acme/api\n    cleanup: [\"make clean\"]\n")
	out, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return false }}, "up", "--yes", "--json")
	wantExit(t, err, 3)
	var got struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if out != "" || json.Unmarshal([]byte(err.Error()), &got) != nil || got.Error.Code != "ORG_ADMIN_REQUIRED" || !strings.Contains(got.Error.Message, "project api (cleanup)") {
		t.Fatalf("stdout %q, err %q", out, err.Error())
	}
	if w := o.writes(); len(w) != 0 {
		t.Fatalf("wrote: %v", w)
	}
}
