package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/pkg/oacfile"
)

const oacTestFile = `# yaml-language-server: $schema=https://api.aoagents.dev/api/cloud/v1/oac/schema
apiVersion: ao/v1
kind: Setup
metadata:
  name: platform
x-team: keep me   # tooling note
computers:
  qa-box:            # the shared box
    image: api-dev
    shared: org
    x-cost-center: qa
`

type oacFake struct {
	*cloudFake
	plan        oacfile.Plan
	planErr     string
	applyErr    string
	applies     []oacfile.Apply
	polls       int
	export      string
	computers   []map[string]any
	linked      string
	sleepBusy   bool
	managedRm   bool
	plans       []map[string]any
	applyBodies []cloudFakeRequest
	empty       map[string]bool
	onExport    func()
}

func newOACFake(t *testing.T) *oacFake {
	t.Helper()
	f := &oacFake{cloudFake: newCloudFake(t), linked: `[]`}
	f.public = func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/api/cloud/v1/oac/schema" {
			return false
		}
		_, _ = io.WriteString(w, `{"$schema":"https://json-schema.org/draft/2020-12/schema","title":"served"}`)
		return true
	}
	f.orgExtra = f.serve
	return f
}

func (f *oacFake) writeError(w http.ResponseWriter, status int, body string) {
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func (f *oacFake) serve(w http.ResponseWriter, r *http.Request, orgPath string, req cloudFakeRequest) bool {
	write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	byKey := r.Header.Get("Authorization") == "Bearer aok_test"
	route := r.Method + " " + orgPath
	if f.empty[route] {
		return true
	}
	switch {
	case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/api/cloud/v1/me/hosts") && f.linked == "fail":
		f.writeError(w, http.StatusBadGateway, `{"code":"UNAVAILABLE","message":"try later"}`)
	case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/api/cloud/v1/me/hosts"):
		_, _ = io.WriteString(w, `{"hosts":`+f.linked+`}`)
	case route == "POST /oac/validate":
		_, problems := oacfile.Validate("f", []byte(req.body["file"].(string)))
		write(map[string]any{"problems": append(problemsOrEmpty(problems), oacfile.Problem{Severity: "warning", Code: "UNKNOWN_MEMBER", Message: "nobody", Path: "x"})})
	case route == "POST /oac/plans":
		f.plans = append(f.plans, req.body)
		if f.planErr != "" {
			f.writeError(w, http.StatusUnprocessableEntity, f.planErr)
			return true
		}
		w.WriteHeader(http.StatusCreated)
		write(f.plan)
	case route == "POST /oac/applies":
		f.applyBodies = append(f.applyBodies, req)
		if byKey {
			f.writeError(w, http.StatusForbidden, `{"code":"SERVICE_KEY_FORBIDDEN","message":"This key cannot apply."}`)
			return true
		}
		if f.applyErr != "" {
			f.writeError(w, http.StatusConflict, f.applyErr)
			return true
		}
		w.WriteHeader(http.StatusAccepted)
		write(f.applies[0])
	case r.Method == http.MethodGet && strings.HasPrefix(orgPath, "/oac/applies/"):
		f.polls++
		write(f.applies[min(f.polls, len(f.applies)-1)])
	case route == "GET /oac/sets":
		write(map[string]any{"sets": []map[string]any{{"name": "oac:platform", "revision": 3, "resources": 1}}})
	case route == "POST /oac/export":
		if f.onExport != nil {
			f.onExport()
		}
		write(map[string]any{"file": f.export, "warnings": []any{}})
	case route == "GET /computers":
		var out []map[string]any
		for _, c := range f.computers {
			if name := r.URL.Query().Get("name"); name == "" || c["name"] == name {
				out = append(out, c)
			}
		}
		write(map[string]any{"computers": append([]map[string]any{}, out...)})
	case route == "POST /computers":
		w.WriteHeader(http.StatusCreated)
		write(computerJSON(req.body["name"].(string), "creating", nil))
	case strings.HasPrefix(orgPath, "/computers/"):
		name, action, _ := strings.Cut(strings.TrimPrefix(orgPath, "/computers/"), "/")
		switch {
		case action == "sleep" && f.sleepBusy && req.body["force"] != true:
			f.writeError(w, http.StatusConflict, `{"code":"COMPUTER_BUSY","message":"2 sessions are running on it","details":{"sessions":["s1","s2"]}}`)
		case r.Method == http.MethodDelete && f.managedRm:
			f.writeError(w, http.StatusConflict, `{"code":"MANAGED_BY_FILE","message":"oac:platform manages it","details":{"set":"oac:platform"}}`)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusAccepted)
		case action == "sleep":
			w.WriteHeader(http.StatusAccepted)
			write(computerJSON(name, "asleep", nil))
		case action == "wake":
			w.WriteHeader(http.StatusAccepted)
			write(computerJSON(name, "asleep", map[string]any{"transition": "waking"}))
		default:
			f.polls++
			state := "asleep"
			if f.polls > 2 {
				state = "awake"
			}
			write(computerJSON(name, state, nil))
		}
	case route == "POST /sessions":
		w.WriteHeader(http.StatusCreated)
		write(map[string]any{"session": cloudSessionJSON("s-new", req.body["projectId"].(string), "worker", map[string]any{"displayName": req.body["displayName"]})})
	default:
		return false
	}
	return true
}

func computerJSON(name, state string, extra map[string]any) map[string]any {
	c := map[string]any{
		"id": "c_" + name, "name": name, "state": state, "desiredState": "awake", "stateSince": "2026-12-15T10:00:00Z",
		"shared": map[string]any{"all": true, "members": []any{}}, "image": map[string]any{"name": "api-dev", "version": 1, "desiredVersion": 1, "latestVersion": 1},
		"size": "default", "desiredSize": "default", "desktop": true, "maxSessions": 3, "sessions": map[string]any{"running": 1, "ids": []string{}},
		"sleep": map[string]any{"after": "15m", "deepAfter": "1d"}, "compute": "freestyle", "managedBy": "oac:platform",
		"project": map[string]any{"id": "p1", "name": "Web app"}, "createdAt": "2026-12-15T10:00:00Z", "updatedAt": "2026-12-15T10:00:00Z",
	}
	for k, v := range extra {
		c[k] = v
	}
	return c
}

func (f *oacFake) exec(t *testing.T, args ...string) (string, string, error) {
	t.Helper()
	out, errOut, err := executeCLI(t, (&fakeClock{}).deps(), args...)
	if strings.Contains(out+errOut, "access-") {
		t.Fatalf("output leaks a credential: %q %q", out, errOut)
	}
	return out, errOut, err
}

func writeOACTestFile(t *testing.T, content string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "orchestrator.yaml")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	return path
}

func readyPlan(changes ...oacfile.Change) oacfile.Plan {
	p := oacfile.Plan{APIVersion: oacfile.APIVersion, Kind: oacfile.KindPlan, ID: "pln_A", OrgID: "org_team", Set: "oac:platform",
		FileHash: "sha256:x", Status: oacfile.PlanReady, ETag: `"r3"`, CreatedBy: oacfile.Actor{Kind: "user", ID: "u", Name: "me@example.com", Via: "cli"}, Changes: changes}
	p.Count()
	return p
}

func createComputerChange() oacfile.Change {
	return oacfile.Change{ID: "chg_1", Address: oacfile.Address{Type: oacfile.TypeComputer, Name: "qa-box"}, Type: oacfile.TypeComputer, Name: "qa-box", Action: oacfile.ActionCreate,
		After: map[string]any{"image": "api-dev", "size": "large", "desktop": true, "max_sessions": 3, "sleep": map[string]any{"after": "30m", "deep_after": "3d"}}}
}

func TestOACValidateOfflineAndOnline(t *testing.T) {
	f := newOACFake(t)
	path := writeOACTestFile(t, oacTestFile)
	out, _, err := f.exec(t, "validate", "--offline")
	if err != nil || !strings.Contains(out, path+": valid, 1 warning.") || !strings.Contains(out, "UNKNOWN_IMAGE") {
		t.Fatalf("valid file: %q %v", out, err)
	}
	if len(f.find(http.MethodPost, "/orgs/org_team/oac/validate")) != 0 {
		t.Fatal("--offline called AO Cloud")
	}
	out, _, err = f.exec(t, "validate", "--json")
	var res oacValidation
	if err != nil || json.Unmarshal([]byte(out), &res) != nil || !res.Valid || len(res.Problems) != 2 || res.Problems[1].Code != "UNKNOWN_MEMBER" {
		t.Fatalf("online validate: %q %v", out, err)
	}
	bad := writeOACTestFile(t, strings.Replace(oacTestFile, "    shared: org\n", "    shared: org\n    sise: large\n", 1))
	out, _, err = f.exec(t, "validate", "--offline", "-f", bad)
	if ExitCode(err) != 2 || !strings.Contains(out, bad+":11:5: error: UNKNOWN_FIELD: computers.qa-box.sise") || !strings.Contains(out, "1 error, 1 warning.") {
		t.Fatalf("invalid file: exit %d %q", ExitCode(err), out)
	}
	var printed strings.Builder
	PrintError(&printed, err)
	if printed.Len() != 0 {
		t.Fatalf("a printed result must not repeat as an error: %q", printed.String())
	}
	if _, _, err := f.exec(t, "validate", "-f", filepath.Join(t.TempDir(), "missing.yaml")); ExitCode(err) != 2 {
		t.Fatalf("missing file exit = %d", ExitCode(err))
	}
	t.Chdir(t.TempDir())
	if _, _, err := f.exec(t, "validate"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "no orchestrator file") {
		t.Fatalf("no file: %v", err)
	}
}

func TestOACSchemaEmbeddedAndRemote(t *testing.T) {
	f := newOACFake(t)
	out, _, err := f.exec(t, "schema")
	if err != nil || out != string(oacfile.Schema()) {
		t.Fatalf("schema = %.80q, %v", out, err)
	}
	out, _, err = f.exec(t, "schema", "--remote", "--json")
	if err != nil || !strings.Contains(out, `"served"`) || !json.Valid([]byte(out)) {
		t.Fatalf("remote schema = %q, %v", out, err)
	}
}

func TestOACPlanExitCodes(t *testing.T) {
	f := newOACFake(t)
	writeOACTestFile(t, oacTestFile)

	f.plan = readyPlan(oacfile.Change{ID: "chg_n", Address: oacfile.Address{Type: oacfile.TypeComputer, Name: "qa-box"}, Type: oacfile.TypeComputer, Name: "qa-box", Action: oacfile.ActionNoop})
	if out, _, err := f.exec(t, "plan"); err != nil || !strings.Contains(out, "No changes.") || strings.Contains(out, "Saved as plan") {
		t.Fatalf("no changes: %q %v", out, err)
	}
	sent := f.plans[len(f.plans)-1]
	if sent["file"] != oacTestFile || sent["fileName"] != "orchestrator.yaml" || sent["prune"] != false {
		t.Fatalf("plan sent %v", sent)
	}

	adopt := oacfile.Change{ID: "chg_a", Address: oacfile.Address{Type: oacfile.TypeComputer, Name: "qa-box"}, Type: oacfile.TypeComputer, Name: "qa-box", Action: oacfile.ActionAdopt}
	f.plan = readyPlan(adopt, adopt, adopt)
	if out, _, err := f.exec(t, "plan"); err != nil || !strings.Contains(out, "No changes. 3 resources will be marked as managed by oac:platform on the next apply.") || !strings.Contains(out, "ao apply pln_A") {
		t.Fatalf("adopt only: %q %v", out, err)
	}

	f.plan = readyPlan(createComputerChange())
	out, _, err := f.exec(t, "plan", "--prune", "--allow-destroy")
	if ExitCode(err) != exitPendingChanges || !strings.Contains(out, "+ computer qa-box (large, desktop, 3 sessions, sleep 30m / 3d)") ||
		!strings.Contains(out, "Plan: 1 to add, 0 to change, 0 to replace, 0 to destroy.") || !strings.Contains(out, "Saved as plan pln_A. Apply exactly this with: ao apply pln_A") {
		t.Fatalf("changes: exit %d %q", ExitCode(err), out)
	}
	if sent := f.plans[len(f.plans)-1]; sent["prune"] != true || sent["allowDestroy"] != true {
		t.Fatalf("flags not sent: %v", sent)
	}
	if last, err := loadLastPlan(); err != nil || last.PlanID != "pln_A" {
		t.Fatalf("last plan = %+v, %v", last, err)
	}
	out, _, err = f.exec(t, "plan", "--json")
	var plan oacfile.Plan
	if ExitCode(err) != exitPendingChanges || json.Unmarshal([]byte(out), &plan) != nil || plan.Kind != "Plan" || plan.ID != "pln_A" {
		t.Fatalf("--json: exit %d %q", ExitCode(err), out)
	}
	if out, _, err := f.exec(t, "plan", "--markdown"); ExitCode(err) != exitPendingChanges || !strings.Contains(out, "```diff\n+ computer qa-box") || !strings.Contains(out, "`ao apply pln_A`") {
		t.Fatalf("--markdown: %q", out)
	}
	if _, _, err := f.exec(t, "plan", "--markdown", "--json"); ExitCode(err) != 2 {
		t.Fatalf("--markdown --json exit = %d", ExitCode(err))
	}

	f.plan = readyPlan()
	f.plan.Status = oacfile.PlanBlocked
	f.plan.Errors = oacfile.Problems{{Severity: "error", Code: oacfile.CodeExistsUnmanaged, Path: "computers.qa-box", Message: "qa-box exists and no file manages it", Hint: "ao adopt computer qa-box", Pos: oacfile.Pos{Line: 8, Column: 3}}}
	if out, _, err := f.exec(t, "plan"); ExitCode(err) != exitNeedsInput || !strings.Contains(out, "EXISTS_UNMANAGED") || !strings.Contains(out, "(ao adopt computer qa-box)") {
		t.Fatalf("blocked: exit %d %q", ExitCode(err), out)
	}
	f.plan.Errors[0].Code = oacfile.CodeUnknownMember
	if _, _, err := f.exec(t, "plan"); ExitCode(err) != 2 {
		t.Fatalf("server-side invalid exit = %d", ExitCode(err))
	}

	f.planErr = `{"code":"OAC_FILE_INVALID","message":"the file is invalid","details":{"problems":[{"severity":"error","code":"UNKNOWN_FIELD","message":"is not a known key","path":"computers.qa-box.sise","line":12,"column":5}]}}`
	out, _, err = f.exec(t, "plan")
	if ExitCode(err) != 2 || !strings.Contains(out, ":12:5: error: UNKNOWN_FIELD: computers.qa-box.sise") {
		t.Fatalf("422: exit %d %q", ExitCode(err), out)
	}
	f.planErr = ""
	t.Setenv(cloudKeyEnv, "aok_test")
	f.plan = readyPlan(createComputerChange())
	if _, _, err := f.exec(t, "plan"); ExitCode(err) != exitPendingChanges {
		t.Fatalf("a read key plans: exit %d (%v)", ExitCode(err), err)
	}
}

func appliesFor(statuses ...oacfile.ApplyStatus) []oacfile.Apply {
	var out []oacfile.Apply
	for i, status := range statuses {
		step := oacfile.ApplyStep{ChangeID: "chg_1", Address: oacfile.Address{Type: oacfile.TypeComputer, Name: "qa-box"}, Action: oacfile.ActionCreate, Status: oacfile.StepRunning, Progress: "creating"}
		switch status {
		case oacfile.ApplySucceeded:
			step.Status, step.Progress = oacfile.StepSucceeded, ""
		case oacfile.ApplyFailed:
			step.Status, step.Progress, step.ErrorCode, step.Message = oacfile.StepFailed, "", "SIZE_UNAVAILABLE", "large is not offered"
		}
		out = append(out, oacfile.Apply{ID: "apl_1", PlanID: "pln_A", Set: "oac:platform", Status: status, Revision: int64(4 + i), Steps: []oacfile.ApplyStep{step}})
	}
	return out
}

func TestOACApply(t *testing.T) {
	f := newOACFake(t)
	path := writeOACTestFile(t, oacTestFile)
	f.plan = readyPlan(createComputerChange())
	t.Setenv("AO_SESSION_ID", "")

	f.applies = appliesFor(oacfile.ApplyRunning, oacfile.ApplyRunning, oacfile.ApplySucceeded)
	out, _, err := f.exec(t, "apply", "pln_A", "-f", path)
	if err != nil || !strings.Contains(out, "computer.qa-box creating...") || !strings.Contains(out, "computer.qa-box succeeded") || !strings.Contains(out, "Apply apl_1 succeeded") {
		t.Fatalf("apply by id: %q %v", out, err)
	}
	sent := f.applyBodies[len(f.applyBodies)-1]
	if sent.key != "ao-apply-pln_A" || sent.body["planId"] != "pln_A" || sent.body["expectFileHash"] != oacfile.FileHash([]byte(oacTestFile)) {
		t.Fatalf("apply sent %+v", sent)
	}
	if len(f.plans) != 0 {
		t.Fatal("applying by id made a new plan")
	}

	f.polls = 0
	f.applies = appliesFor(oacfile.ApplyRunning, oacfile.ApplyFailed)
	if out, _, err := f.exec(t, "apply", "pln_A", "--json"); ExitCode(err) != 1 || !strings.Contains(out, `"status": "failed"`) || !strings.Contains(out, "SIZE_UNAVAILABLE") {
		t.Fatalf("failed apply: exit %d %q", ExitCode(err), out)
	}

	f.polls = 0
	f.applies = appliesFor(oacfile.ApplyRunning)
	if _, _, err := f.exec(t, "apply", "pln_A", "--timeout", "5s"); ExitCode(err) != exitTimedOut {
		t.Fatalf("timeout exit = %d (%v)", ExitCode(err), err)
	}
	if out, _, err := f.exec(t, "apply", "pln_A", "--wait=false", "--json"); err != nil || !strings.Contains(out, `"id": "apl_1"`) {
		t.Fatalf("--wait=false: %q %v", out, err)
	}

	f.applyErr = `{"code":"PLAN_STALE","message":"stale","details":{"revisionNow":119,"lastApply":{"id":"apl_9","by":"mohak@acme.dev","at":"2026-12-15T11:20:00Z"},"changed":["computer.qa-box"]}}`
	_, _, err = f.exec(t, "apply", "pln_A")
	if ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "Refused: plan pln_A is stale. AO Cloud changed since it was made (change 119 by mohak@acme.dev,") || !strings.Contains(err.Error(), "Run ao plan again.") {
		t.Fatalf("stale: exit %d %v", ExitCode(err), err)
	}
	var printed strings.Builder
	PrintError(&printed, jsonModeError{err})
	if !strings.Contains(printed.String(), `"code":"PLAN_STALE"`) || !strings.Contains(printed.String(), `"exitCode":3`) {
		t.Fatalf("stale --json error = %s", printed.String())
	}
	f.applyErr = `{"code":"PLAN_FILE_MISMATCH","message":"the file differs"}`
	if _, _, err := f.exec(t, "apply", "pln_A", "-f", path); ExitCode(err) != exitNeedsInput {
		t.Fatalf("file mismatch exit = %d", ExitCode(err))
	}
	f.applyErr = `{"code":"ORG_ADMIN_REQUIRED","message":"only owners and admins apply"}`
	if _, _, err := f.exec(t, "apply", "pln_A"); ExitCode(err) != exitNeedsInput {
		t.Fatalf("admin required exit = %d", ExitCode(err))
	}
	f.applyErr = ""

	f.polls = 0
	f.applies = appliesFor(oacfile.ApplySucceeded)
	if _, _, err := f.exec(t, "apply"); ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "needs a confirmation") {
		t.Fatalf("no terminal, no --yes: exit %d %v", ExitCode(err), err)
	}
	if out, errOut, err := f.exec(t, "apply", "--yes"); err != nil || !strings.Contains(out+errOut, "+ computer qa-box") || !strings.Contains(out, "succeeded") {
		t.Fatalf("--yes: %q %q %v", out, errOut, err)
	}
	if sent := f.applyBodies[len(f.applyBodies)-1]; sent.body["expectFileHash"] != "sha256:x" {
		t.Fatalf("a planned apply must pin the planned file: %+v", sent.body)
	}
	f.plan = readyPlan()
	before := len(f.applyBodies)
	if out, _, err := f.exec(t, "apply", "--yes"); err != nil || !strings.Contains(out, "No changes.") || len(f.applyBodies) != before {
		t.Fatalf("nothing to apply: %q %v", out, err)
	}
	if _, _, err := f.exec(t, "apply", "--last"); ExitCode(err) != 2 {
		t.Fatalf("--last before any ao plan: exit %d", ExitCode(err))
	}
	f.plan = readyPlan(createComputerChange())
	if _, _, err := f.exec(t, "plan"); ExitCode(err) != exitPendingChanges {
		t.Fatal(err)
	}
	if _, _, err := f.exec(t, "apply", "--last"); err != nil || f.applyBodies[len(f.applyBodies)-1].body["planId"] != "pln_A" {
		t.Fatalf("--last after ao plan: %v", err)
	}
	defaultMe := f.me
	f.me = `{"organizations":[{"id":"org_team","slug":"team","offering":{"kind":"b2b"}},{"id":"org_other","slug":"other","offering":{"kind":"b2b"}}],"activeOrganizationId":"org_other"}`
	before = len(f.applyBodies)
	if _, _, err := f.exec(t, "apply", "--last", "--org", "other"); ExitCode(err) != 2 || len(f.applyBodies) != before {
		t.Fatalf("--last in another organization: exit %d %v", ExitCode(err), err)
	}
	if _, _, err := f.exec(t, "apply", "--last"); err != nil || len(f.find(http.MethodPost, "/orgs/org_team/oac/applies")) == 0 {
		t.Fatalf("--last applies where the plan was made: %v", err)
	}
	f.me = defaultMe

	if _, _, err := f.exec(t, "apply", "nope"); ExitCode(err) != 2 {
		t.Fatalf("bad id exit = %d", ExitCode(err))
	}
	t.Setenv("AO_SESSION_ID", "ao-1")
	if _, _, err := f.exec(t, "apply", "pln_A"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "refused inside an AO session") {
		t.Fatalf("in a session: exit %d %v", ExitCode(err), err)
	}
	t.Setenv(cloudKeyEnv, "aok_test")
	if _, _, err := f.exec(t, "apply", "pln_A"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "SERVICE_KEY_FORBIDDEN") {
		t.Fatalf("read key apply: exit %d %v", ExitCode(err), err)
	}
}

const oacExported = `apiVersion: ao/v1
kind: Setup
metadata:
  name: platform
computers:
  qa-box:
    image: api-dev
    shared: org
    max_sessions: 3
  scratch:
    image: api-dev
    owner: me@example.com
    adopt: true
`

func TestOACExportAndAdoptKeepCommentsAndExtensionKeys(t *testing.T) {
	f := newOACFake(t)
	f.export = oacExported
	path := writeOACTestFile(t, oacTestFile)

	out, _, err := f.exec(t, "export")
	if err != nil || out != oacExported {
		t.Fatalf("export = %q, %v", out, err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/oac/export"); sent[0].body["set"] != "oac:platform" {
		t.Fatalf("export of an applied file's set sent %v", sent[0].body)
	}
	if _, _, err := f.exec(t, "export", "--all", "--out", path); ExitCode(err) != 2 {
		t.Fatalf("overwrite without --force exit = %d", ExitCode(err))
	}
	if out, _, err := f.exec(t, "export", "computer", "scratch", "--json"); err != nil || !strings.Contains(out, `"file"`) {
		t.Fatalf("export one --json: %q %v", out, err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/oac/export"); sent[len(sent)-1].body["addresses"].([]any)[0] != "computer.scratch" {
		t.Fatalf("export one sent %v", sent[len(sent)-1].body)
	}
	if _, _, err := f.exec(t, "export", "vm", "x"); ExitCode(err) != 2 {
		t.Fatalf("unknown type exit = %d", ExitCode(err))
	}

	f.export = strings.Replace(oacExported, "    adopt: true\n", "", 1)
	if out, _, err := f.exec(t, "adopt", "computer", "scratch"); err != nil || !strings.Contains(out, "Added computer scratch") {
		t.Fatalf("adopt: %q %v", out, err)
	}
	data, _ := os.ReadFile(path)
	adopted := string(data)
	for _, want := range []string{"# yaml-language-server: $schema=", "x-team: keep me # tooling note", "qa-box: # the shared box", "x-cost-center: qa", "scratch:\n    image: api-dev\n    owner: me@example.com\n    adopt: true"} {
		if !strings.Contains(adopted, want) {
			t.Fatalf("adopt lost %q:\n%s", want, adopted)
		}
	}
	if strings.Contains(adopted, "max_sessions") {
		t.Fatalf("adopt changed another block:\n%s", adopted)
	}
	if f2, problems := oacfile.Validate("orchestrator.yaml", data); f2 == nil || problems.Errors() != 0 {
		t.Fatalf("adopted file is invalid: %+v", problems)
	}
	if _, _, err := f.exec(t, "adopt", "computer", "qa-box"); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(path)
	if !strings.Contains(string(data), "x-cost-center: qa\n    adopt: true") || strings.Contains(string(data), "max_sessions") {
		t.Fatalf("adopting a block in the file only adds adopt: true:\n%s", data)
	}

	f.export = oacExported
	if out, _, err := f.exec(t, "export", "--merge"); err != nil || !strings.Contains(out, "Wrote "+path) {
		t.Fatalf("merge: %q %v", out, err)
	}
	data, _ = os.ReadFile(path)
	for _, want := range []string{"x-team: keep me # tooling note", "max_sessions: 3", "x-cost-center: qa", "qa-box: # the shared box"} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("merge lost %q:\n%s", want, data)
		}
	}
}

func TestHostsListsCloudComputers(t *testing.T) {
	f := newOACFake(t)
	f.linked = `[{"hostId":"h_b","label":"build"}]`
	f.computers = []map[string]any{computerJSON("qa-box", "awake", nil)}

	out, _, err := f.exec(t, "hosts")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "NAME", "KIND", "MANAGED BY", "build", "linked", "qa-box", "cloud", "awake", "org", "api-dev@1", "1/3", "oac:platform")
	if f.refreshes != 1 {
		t.Fatalf("ao hosts refreshed the sign-in %d times, want once", f.refreshes)
	}
	out, _, err = f.exec(t, "hosts", "--json")
	var res struct {
		Hosts []accountHostJSON `json:"hosts"`
	}
	if err != nil || json.Unmarshal([]byte(out), &res) != nil || len(res.Hosts) != 2 || res.Hosts[0].Kind != "linked" || res.Hosts[1].Kind != "cloud" ||
		res.Hosts[1].Sessions.Max != 3 || res.Hosts[1].State != "awake" || res.Hosts[1].HostID != "c_qa-box" {
		t.Fatalf("--json = %q, %v", out, err)
	}
	if out, _, err := f.exec(t, "hosts", "--kind", "linked"); err != nil || !strings.Contains(out, "STATUS") || strings.Contains(out, "qa-box") {
		t.Fatalf("--kind linked = %q, %v", out, err)
	}
	if _, _, err := f.exec(t, "hosts", "--kind", "vm"); ExitCode(err) != 2 {
		t.Fatalf("bad --kind exit = %d", ExitCode(err))
	}

	t.Setenv(cloudKeyEnv, "aok_test")
	t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", f.url)
	if login, _ := cliLoginPath(); login != "" {
		_ = os.Remove(login)
	}
	out, errOut, err := f.exec(t, "hosts")
	if err != nil || !strings.Contains(out, "qa-box") || !strings.Contains(errOut, "need `ao login`") {
		t.Fatalf("key only: %q %q %v", out, errOut, err)
	}
}

func TestHostsComputerLifecycleCommands(t *testing.T) {
	f := newOACFake(t)
	out, _, err := f.exec(t, "hosts", "create", "lab", "--image", "api-dev", "--size", "large", "--max-sessions", "2", "--deep-sleep-after", "never", "--shared", "a@b.co, c@d.co")
	if err != nil || !strings.Contains(out, "Created lab: creating") {
		t.Fatalf("create: %q %v", out, err)
	}
	created := f.find(http.MethodPost, "/orgs/org_team/computers")[0]
	if created.key == "" || created.body["size"] != "large" || created.body["maxSessions"] != float64(2) || created.body["deepSleepAfter"] != "never" || len(created.body["shared"].([]any)) != 2 {
		t.Fatalf("create sent %+v", created)
	}
	for _, args := range [][]string{
		{"hosts", "create", "lab"}, {"hosts", "create", "lab", "--image", "x", "--max-sessions", "17"},
		{"hosts", "create", "lab", "--image", "x", "--sleep-after", "1w"}, {"hosts", "set", "lab"}, {"hosts", "rm", "lab"},
	} {
		if _, _, err := f.exec(t, args...); ExitCode(err) != 2 {
			t.Fatalf("%v exit = %d (%v), want 2", args, ExitCode(err), err)
		}
	}
	if _, _, err := f.exec(t, "hosts", "set", "lab", "--max-sessions", "2", "--project", ""); err != nil {
		t.Fatal(err)
	}
	if patched := f.find(http.MethodPatch, "/orgs/org_team/computers/lab")[0].body; patched["maxSessions"] != float64(2) || patched["project"] != nil || len(patched) != 2 {
		t.Fatalf("set sent %v", patched)
	}

	f.sleepBusy = true
	if _, _, err := f.exec(t, "hosts", "sleep", "lab"); ExitCode(err) != exitNeedsInput || !strings.Contains(hintFor(err), "--force") {
		t.Fatalf("busy sleep: exit %d %v", ExitCode(err), err)
	}
	if out, _, err := f.exec(t, "hosts", "sleep", "lab", "--force", "--deep", "--json"); err != nil || !strings.Contains(out, `"state": "asleep"`) {
		t.Fatalf("forced sleep: %q %v", out, err)
	}
	if out, _, err := f.exec(t, "hosts", "wake", "lab", "--wait"); err != nil || !strings.Contains(out, "Awake: lab: awake") {
		t.Fatalf("wake --wait: %q %v", out, err)
	}
	f.polls = 0
	if _, _, err := f.exec(t, "hosts", "rebuild", "lab", "--wait", "--timeout", "1s"); ExitCode(err) != exitTimedOut {
		t.Fatalf("rebuild timeout exit = %d (%v)", ExitCode(err), err)
	}
	if _, _, err := f.exec(t, "hosts", "rm", "lab", "--force"); err != nil || len(f.find(http.MethodDelete, "/orgs/org_team/computers/lab")) != 1 {
		t.Fatalf("rm: %v", err)
	}
	f.managedRm = true
	if _, _, err := f.exec(t, "hosts", "rm", "lab", "--force"); ExitCode(err) != exitNeedsInput {
		t.Fatalf("managed rm exit = %d", ExitCode(err))
	}
}

func TestSpawnResolvesCloudComputers(t *testing.T) {
	f := newOACFake(t)
	f.computers = []map[string]any{computerJSON("qa-box", "asleep", nil)}
	f.me = `{"organizations":[{"id":"org_team","offering":{"kind":"b2b","features":["session.nameFromPrompt"]}}]}`

	out, _, err := f.exec(t, "spawn", "--computer", "qa-box", "Reproduce the checkout bug")
	if err != nil || !strings.Contains(out, "on cloud computer qa-box (asleep;") {
		t.Fatalf("spawn --computer: %q %v", out, err)
	}
	body := f.find(http.MethodPost, "/orgs/org_team/sessions")[0].body
	if body["computerId"] != "c_qa-box" || body["projectId"] != "p1" || body["harness"] != "claude-code" || body["prompt"] != "Reproduce the checkout bug" ||
		body["displayName"] != "Reproduce the checkout bug" || body["nameFromPrompt"] != true || body["interfaceMode"] != nil {
		t.Fatalf("spawn sent %v", body)
	}
	if _, _, err := f.exec(t, "spawn", "--computer", "qa-box", "--mode", "chat", "Reproduce it"); err != nil {
		t.Fatalf("spawn --mode chat: %v", err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions"); sent[len(sent)-1].body["interfaceMode"] != "chat" {
		t.Fatalf("spawn --mode chat sent %v", sent[len(sent)-1].body)
	}
	out, _, err = f.exec(t, "spawn", "--host", "qa-box", "--prompt", "Run the e2e suite", "--name", "e2e", "--json")
	var res struct {
		Session  spawnedSession   `json:"session"`
		Computer *spawnedComputer `json:"computer"`
	}
	if err != nil || json.Unmarshal([]byte(out), &res) != nil || res.Session.ID != "s-new" || res.Computer == nil || res.Computer.Name != "qa-box" {
		t.Fatalf("spawn --host qa-box --json: %q %v", out, err)
	}

	login, err := readCLILogin()
	if err != nil {
		t.Fatal(err)
	}
	login.Hosts = []accountHost{{HostID: "h_q", Label: "QA-Box", URL: "https://example.invalid"}}
	if err := writeCLILogin(login); err != nil {
		t.Fatal(err)
	}
	_, _, err = f.exec(t, "spawn", "--host", "qa-box", "--prompt", "x")
	var apiErr apiResponseError
	if ExitCode(err) != 2 || !errors.As(err, &apiErr) || apiErr.ErrorBody.Code != "HOST_AMBIGUOUS" {
		t.Fatalf("ambiguous host: exit %d %v", ExitCode(err), err)
	}
	if _, _, err := f.exec(t, "spawn", "--host", "c_qa-box", "--prompt", "x"); err != nil {
		t.Fatalf("a computer id is never ambiguous: %v", err)
	}
	if login, err = readCLILogin(); err != nil {
		t.Fatal(err)
	}
	login.Hosts = nil
	if err := writeCLILogin(login); err != nil {
		t.Fatal(err)
	}
	f.linked = `[{"hostId":"h_q","label":"QA-Box","url":"https://example.invalid"}]`
	if _, _, err = f.exec(t, "spawn", "--host", "qa-box", "--prompt", "x"); !errors.As(err, &apiErr) || apiErr.ErrorBody.Code != "HOST_AMBIGUOUS" {
		t.Fatalf("a machine linked since the last listing: %v", err)
	}
	if login, err = readCLILogin(); err != nil {
		t.Fatal(err)
	}
	login.Hosts = nil
	if err := writeCLILogin(login); err != nil {
		t.Fatal(err)
	}
	f.linked = "fail"
	if _, _, err = f.exec(t, "spawn", "--host", "qa-box", "--prompt", "x"); err == nil || !strings.Contains(err.Error(), "--computer qa-box") {
		t.Fatalf("a failed check of the linked machines: %v", err)
	}
	if _, _, err := f.exec(t, "spawn", "--computer", "qa-box", "--prompt", "x"); err != nil {
		t.Fatalf("--computer needs no check of the linked machines: %v", err)
	}
	f.linked = "[]"
	if _, _, err := f.exec(t, "spawn", "--computer", "qa-box", "--prompt", "x", "--name", strings.Repeat("n", maxDisplayNameLen+1)); ExitCode(err) != 2 {
		t.Fatalf("a cloud spawn with a long --name: exit %d %v", ExitCode(err), err)
	}
	if _, _, err := f.exec(t, "spawn", "--computer", "gone", "--prompt", "x"); ExitCode(err) != 1 || !errors.As(err, &apiErr) || apiErr.ErrorBody.Code != "COMPUTER_NOT_FOUND" {
		t.Fatalf("unknown computer: exit %d %v", ExitCode(err), err)
	}
	for _, args := range [][]string{
		{"spawn", "--computer", "qa-box", "--host", "cloud", "--prompt", "x"},
		{"spawn", "--computer", "qa-box", "--branch", "b", "--prompt", "x"},
		{"spawn", "--computer", "qa-box", "--prompt", "x", "y"},
	} {
		if _, _, err := f.exec(t, args...); ExitCode(err) != 2 {
			t.Fatalf("%v exit = %d (%v), want 2", args, ExitCode(err), err)
		}
	}
	t.Setenv(agentTokenEnv, "aoa_x")
	if _, _, err := f.exec(t, "spawn", "--computer", "qa-box", "--prompt", "x"); ExitCode(err) != exitRefused {
		t.Fatalf("--computer under AO_TOKEN exit = %d (%v), want %d", ExitCode(err), err, exitRefused)
	}
	t.Setenv(agentTokenEnv, "")
	f.projects = append(f.projects, map[string]any{"id": "p2", "displayName": "Docs", "config": map[string]any{}})
	if _, _, err := f.exec(t, "spawn", "--host", "cloud", "--prompt", "x"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "pass -p PROJECT") {
		t.Fatalf("several projects without -p: %v", err)
	}
	if _, _, err := f.exec(t, "spawn", "--host", "cloud", "-p", "docs", "--agent", "codex", "--prompt", "x"); err != nil {
		t.Fatalf("spawn -p by name: %v", err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions"); sent[len(sent)-1].body["projectId"] != "p2" || sent[len(sent)-1].body["computerId"] != nil {
		t.Fatalf("spawn --host cloud sent %v", sent[len(sent)-1].body)
	}
}

func TestMergeKeepsTheFileWhenItIsEmpty(t *testing.T) {
	addr := oacfile.Address{Type: oacfile.TypeComputer, Name: "scratch"}
	merged, written, err := mergeOACFile(nil, []byte(oacExported), &addr)
	if err != nil || len(written) != 1 || strings.Contains(string(merged), "qa-box") || !strings.Contains(string(merged), "adopt: true") {
		t.Fatalf("merge into an empty file = %q %v %v", merged, written, err)
	}
	if _, _, err := mergeOACFile([]byte("- a\n- b\n"), []byte(oacExported), nil); err == nil {
		t.Fatal("a list is not an orchestrator file")
	}
}

func TestMergeReplacesAnAliasedResourceWithoutTouchingItsAnchor(t *testing.T) {
	existing := `apiVersion: ao/v1
kind: Setup
metadata:
  name: platform
x-base: &base
  image: old
computers:
  qa-box: *base
  other: *base
`
	check := func(merged []byte) map[string]any {
		t.Helper()
		var doc map[string]any
		if err := yaml.Unmarshal(merged, &doc); err != nil {
			t.Fatalf("merged file does not parse: %v\n%s", err, merged)
		}
		if strings.Count(string(merged), "qa-box:") != 1 {
			t.Fatalf("qa-box is written more than once:\n%s", merged)
		}
		if base := doc["x-base"].(map[string]any); base["image"] != "old" || base["adopt"] != nil {
			t.Fatalf("the anchor changed: %v\n%s", base, merged)
		}
		if other := doc["computers"].(map[string]any)["other"].(map[string]any); other["image"] != "old" || other["adopt"] != nil {
			t.Fatalf("another alias changed: %v", other)
		}
		return doc["computers"].(map[string]any)["qa-box"].(map[string]any)
	}
	addr := oacfile.Address{Type: oacfile.TypeComputer, Name: "qa-box"}
	merged, _, err := mergeOACFile([]byte(existing), []byte(oacExported), &addr)
	if err != nil {
		t.Fatal(err)
	}
	if qa := check(merged); qa["adopt"] != true || qa["image"] != "old" {
		t.Fatalf("adopt into an alias = %v", qa)
	}
	merged, _, err = mergeOACFile([]byte(existing), []byte(oacExported), nil)
	if err != nil {
		t.Fatal(err)
	}
	if qa := check(merged); qa["image"] != "api-dev" || qa["max_sessions"] != 3 {
		t.Fatalf("export into an alias = %v", qa)
	}
}

func TestMergeKeepsTheEntriesOfAnAliasedSection(t *testing.T) {
	existing := `apiVersion: ao/v1
kind: Setup
metadata:
  name: platform
x-boxes: &boxes
  qa-box:
    image: old
computers: *boxes
`
	addr := oacfile.Address{Type: oacfile.TypeComputer, Name: "scratch"}
	merged, _, err := mergeOACFile([]byte(existing), []byte(oacExported), &addr)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Boxes     map[string]any `yaml:"x-boxes"`
		Computers map[string]any `yaml:"computers"`
	}
	if err := yaml.Unmarshal(merged, &doc); err != nil {
		t.Fatalf("merged file does not parse: %v\n%s", err, merged)
	}
	if computers := doc.Computers; computers["qa-box"] == nil || computers["scratch"] == nil {
		t.Fatalf("computers = %v\n%s", computers, merged)
	}
	if boxes := doc.Boxes; len(boxes) != 1 || boxes["qa-box"] == nil {
		t.Fatalf("the anchor changed: %v\n%s", boxes, merged)
	}
}

func TestMergeKeepsCommentsAndNestedExtensionsOnceEach(t *testing.T) {
	existing := `apiVersion: ao/v1
kind: Setup
metadata:
  name: platform
computers:
  qa-box:
    image: old # pinned for QA
    shared: org
    sleep:
      after: 30m
      x-note: keep me
    gone: true
    x-cost-center: local
`
	exported := `apiVersion: ao/v1
kind: Setup
metadata:
  name: platform
computers:
  qa-box:
    image: api-dev
    shared: org
    sleep:
      after: 1h
    x-cost-center: cloud
`
	merged, _, err := mergeOACFile([]byte(existing), []byte(exported), nil)
	if err != nil {
		t.Fatal(err)
	}
	got := string(merged)
	for _, want := range []string{"image: api-dev # pinned for QA", "after: 1h", "x-note: keep me", "x-cost-center: local"} {
		if !strings.Contains(got, want) {
			t.Fatalf("merge lost %q:\n%s", want, got)
		}
	}
	if strings.Count(got, "x-cost-center") != 1 || strings.Contains(got, "cloud") || strings.Contains(got, "gone") {
		t.Fatalf("merge kept a duplicate or a removed field:\n%s", got)
	}
	if f, problems := oacfile.Validate("orchestrator.yaml", merged); f == nil || problems.Errors() != 0 {
		t.Fatalf("merged file is invalid: %+v\n%s", problems, got)
	}
}

func TestOACRefusesMissingResults(t *testing.T) {
	f := newOACFake(t)
	path := writeOACTestFile(t, oacTestFile)
	f.export = oacExported
	f.empty = map[string]bool{"POST /oac/validate": true, "POST /oac/export": true, "POST /oac/applies": true}
	if out, _, err := f.exec(t, "validate"); err == nil || strings.Contains(out, "valid") {
		t.Fatalf("validate with no answer: %q %v", out, err)
	}
	if _, _, err := f.exec(t, "export", "--out", path, "--force"); err == nil {
		t.Fatal("export with no answer succeeded")
	}
	if data, _ := os.ReadFile(path); string(data) != oacTestFile {
		t.Fatalf("export with no answer changed the file:\n%s", data)
	}
	if _, _, err := f.exec(t, "apply", "pln_A", "--wait=false"); err == nil {
		t.Fatal("apply with no answer succeeded")
	}
	f.empty = nil

	f.planErr = `{"code":"OAC_FILE_INVALID","message":"The file is invalid."}`
	if out, _, err := f.exec(t, "plan"); ExitCode(err) != 2 || strings.Contains(out, "valid") || !strings.Contains(err.Error(), "The file is invalid.") {
		t.Fatalf("invalid without details: exit %d %q %v", ExitCode(err), out, err)
	}
}

func TestOACApplyTimeoutBoundsTheWait(t *testing.T) {
	f := newOACFake(t)
	writeOACTestFile(t, oacTestFile)
	f.applies = appliesFor(oacfile.ApplyRunning, oacfile.ApplySucceeded)
	if _, _, err := f.exec(t, "apply", "pln_A", "--timeout", "1s"); ExitCode(err) != exitTimedOut {
		t.Fatalf("timeout exit = %d (%v)", ExitCode(err), err)
	}
	if f.polls != 0 {
		t.Fatalf("read the apply %d times after its time was up", f.polls)
	}
}

func TestOACPlanSaysWhenLastIsNotSaved(t *testing.T) {
	f := newOACFake(t)
	writeOACTestFile(t, oacTestFile)
	target, err := oacLastPlanPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatal(err)
	}
	f.plan = readyPlan(createComputerChange())
	_, errOut, err := f.exec(t, "plan")
	if ExitCode(err) != exitPendingChanges || !strings.Contains(errOut, "could not save plan pln_A for `ao apply --last`") {
		t.Fatalf("plan: exit %d %q %v", ExitCode(err), errOut, err)
	}
}

func TestOACFileWritesKeepTheFile(t *testing.T) {
	f := newOACFake(t)
	path := writeOACTestFile(t, oacTestFile)
	f.export = oacExported
	if _, _, err := f.exec(t, "export", "--out", path); ExitCode(err) != 2 {
		t.Fatalf("export over an existing file without --force: exit %d %v", ExitCode(err), err)
	}
	if err := os.Chmod(path, 0o640); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.exec(t, "export", "--out", path, "--force"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o640 {
		t.Fatalf("--force changed the mode: %v %v", info.Mode(), err)
	}

	if err := os.WriteFile(path, []byte(oacTestFile), 0o600); err != nil {
		t.Fatal(err)
	}
	edited := strings.Replace(oacTestFile, "metadata:", "# saved meanwhile\nmetadata:", 1)
	f.onExport = func() { _ = os.WriteFile(path, []byte(edited), 0o600) }
	if _, _, err := f.exec(t, "adopt", "computer", "scratch"); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(path); !strings.Contains(string(data), "# saved meanwhile") || !strings.Contains(string(data), "scratch:") {
		t.Fatalf("adopt lost an edit saved while AO Cloud answered:\n%s", data)
	}
}

func TestOACAccountCommandsRefuseAnAgentToken(t *testing.T) {
	f := newOACFake(t)
	writeOACTestFile(t, oacTestFile)
	t.Setenv(agentTokenEnv, "aoa_test")
	for _, args := range [][]string{
		{"plan"}, {"apply", "pln_A"}, {"export"}, {"adopt", "computer", "qa-box"}, {"validate"},
		{"hosts", "rm", "qa-box", "--force"}, {"hosts", "create", "box"}, {"images"}, {"images", "build", "api-dev"},
	} {
		if _, _, err := f.exec(t, args...); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), agentTokenEnv) {
			t.Fatalf("%v under %s: exit %d %v", args, agentTokenEnv, ExitCode(err), err)
		}
	}
	if len(f.requests) != 0 {
		t.Fatalf("refused commands called AO Cloud: %v", f.requests)
	}
	if _, _, err := f.exec(t, "validate", "--offline"); err != nil {
		t.Fatalf("validate --offline: %v", err)
	}
	if _, _, err := f.exec(t, "schema"); err != nil {
		t.Fatalf("schema: %v", err)
	}
	t.Setenv(cloudKeyEnv, "aok_test")
	if _, _, err := f.exec(t, "export", "computer", "qa-box"); ExitCode(err) == exitRefused {
		t.Fatalf("export with %s under %s: %v", cloudKeyEnv, agentTokenEnv, err)
	}
}

func TestOACExportTakesOneSelector(t *testing.T) {
	f := newOACFake(t)
	for _, args := range [][]string{{"export", "computer", "qa-box", "--all"}, {"export", "computer", "qa-box", "--set", "platform"}} {
		if _, _, err := f.exec(t, args...); ExitCode(err) != 2 {
			t.Fatalf("%v: exit %d %v", args, ExitCode(err), err)
		}
	}
	if len(f.requests) != 0 {
		t.Fatalf("refused export called AO Cloud: %v", f.requests)
	}
}

func TestMergeResolvesAliasesInTheExportedFile(t *testing.T) {
	existing := "apiVersion: ao/v1\nkind: Setup\nmetadata:\n  name: platform\n"
	exported := existing + "computers:\n  qa-box: &box\n    image: api-dev\n    shared: org\n  qa-two: *box\n"
	merged, _, err := mergeOACFile([]byte(existing), []byte(exported), nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(merged), "*box") || strings.Contains(string(merged), "&box") {
		t.Fatalf("merged file keeps the export's alias:\n%s", merged)
	}
	var back map[string]any
	if err := yaml.Unmarshal(merged, &back); err != nil {
		t.Fatalf("merged file does not parse: %v\n%s", err, merged)
	}
	if two, _ := back["computers"].(map[string]any)["qa-two"].(map[string]any); two["image"] != "api-dev" {
		t.Fatalf("qa-two = %v", back["computers"])
	}
}

func TestOACFileReadIsBounded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "orchestrator.yaml")
	if err := os.WriteFile(path, bytes.Repeat([]byte("#"), oacfile.MaxFileBytes+10), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readOACFile(path); ExitCode(err) != 2 || !strings.Contains(err.Error(), "larger than") {
		t.Fatalf("a file over the limit: exit %d %v", ExitCode(err), err)
	}
	f := newOACFake(t)
	t.Chdir(filepath.Dir(path))
	if _, _, err := f.exec(t, "export"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--all") {
		t.Fatalf("export beside a file over the limit: exit %d %v", ExitCode(err), err)
	}
	if len(f.find(http.MethodPost, "/orgs/org_team/oac/export")) != 0 {
		t.Fatal("export beside a file over the limit exported")
	}
}

func TestMergeRefusesToEditWhatAnAliasShares(t *testing.T) {
	head := "apiVersion: ao/v1\nkind: Setup\nmetadata:\n  name: platform\n"
	for name, existing := range map[string]string{
		"an anchored resource": head + "computers:\n  qa-box: &base\n    image: old\n    shared: org\n  other: *base\n",
		"an anchored field":    head + "computers:\n  qa-box:\n    image: &img old\n    shared: org\n  other:\n    image: *img\n    shared: org\n",
		"an anchored section":  head + "computers: &all\n  qa-box:\n    image: old\n    shared: org\nx-copy: *all\n",
	} {
		for _, adopt := range []*oacfile.Address{nil, {Type: oacfile.TypeComputer, Name: "qa-box"}} {
			if _, _, err := mergeOACFile([]byte(existing), []byte(oacExported), adopt); ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "YAML anchor") {
				t.Errorf("%s (adopt %v): exit %d %v", name, adopt != nil, ExitCode(err), err)
			}
		}
	}
	unused := head + "computers:\n  qa-box: &base\n    image: old\n    shared: org\n"
	if _, _, err := mergeOACFile([]byte(unused), []byte(oacExported), nil); err != nil {
		t.Fatalf("an anchor nothing uses: %v", err)
	}
}

func TestOACEditsTheFileASymlinkPointsAt(t *testing.T) {
	f := newOACFake(t)
	path := writeOACTestFile(t, oacTestFile)
	target := filepath.Join(filepath.Dir(path), "real.yaml")
	if err := os.Rename(path, target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real.yaml", path); err != nil {
		t.Skip("no symlinks here:", err)
	}
	f.export = oacExported
	if _, _, err := f.exec(t, "adopt", "computer", "scratch"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the link was replaced: %v %v", info, err)
	}
	if data, _ := os.ReadFile(target); !strings.Contains(string(data), "scratch:") {
		t.Fatalf("the target was not updated:\n%s", data)
	}
}
