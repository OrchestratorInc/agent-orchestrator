package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// placesRig is a computer whose project web can run in other places, with the
// Cloud account of the person.
type placesRig struct {
	*linkDaemon
	cloud *cloudFake
	// setting is the orchestrator's workersRunOn.
	setting string
	busy    bool
	billing string
	granted string
	// refuse answers the next starts in Cloud with a code; "lost" is a gateway that lost the answer.
	refuse []string
	// inCloud are the repositories of the project's Cloud place.
	inCloud string
	// app answers the next requests to the desktop app; without it no app runs.
	app []string
	// noRecord makes the daemon refuse to record workers elsewhere.
	noRecord bool
	// noOrigin is a project whose repository is on this computer only.
	noOrigin bool
}

const (
	placesLinked   = `{"hostId":"h_here","available":true,"projects":[{"projectId":"web","orgId":"org_team","cloudProjectId":"p1","places":[{"place":"cloud","name":"Cloud","reachable":true},{"place":"h_studio","name":"Studio","localProjectId":"web-app","reachable":true}],"sessions":[]}]}`
	placesUnlinked = `{"hostId":"h_here","available":true,"projects":[]}`
	placesOff      = `{"hostId":"h_here","projects":[]}`

	roomInPlan   = `{"enabled":true,"billingMode":"self_serve","entitled":true,"limits":{"maxActiveSandboxes":10,"maxRunningSandboxes":4,"orchestratorSlots":1},"usage":{"activeWorkers":2,"runningWorkers":2}}`
	noRoomInPlan = `{"enabled":true,"billingMode":"self_serve","entitled":true,"limits":{"maxActiveSandboxes":10,"maxRunningSandboxes":4,"orchestratorSlots":1},"usage":{"activeWorkers":3,"runningWorkers":3}}`

	webInCloud = `{"repositories":[{"name":"web","url":"https://github.com/acme/web","main":true}]}`
)

func newPlacesRig(t *testing.T, linked string) *placesRig {
	t.Helper()
	f, d := linkCloud(t, "")
	d.linked = linked
	rig := &placesRig{linkDaemon: d, cloud: f, billing: roomInPlan, granted: `{"items":[{"githubRepositoryId":"42","fullName":"Acme/web","htmlUrl":"https://github.com/Acme/web"}]}`, inCloud: webInCloud}
	d.extra = rig.daemon
	rest := f.extra
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		return rig.answer(w, r, path) || rest(w, r, path, body)
	}
	return rig
}

func (rig *placesRig) daemon(w http.ResponseWriter, call string) bool {
	switch {
	case call == "GET projects/web":
		_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"web","name":"Web","path":"/r/web","repo":"git@github.com:acme/web.git","config":{"agentConfig":{"effort":"high"},"worker":{"agent":"claude-code","agentConfig":{"model":"claude-haiku-5-5","permissions":"auto"}},"orchestrator":{"agent":"goose"}},"otherPlaces":`+strconv.FormatBool(strings.Contains(rig.linked, `"available":true`))+`,"identity":{"orchestratorId":"orc-1","name":"Weber","workersRunOn":"`+rig.setting+`"}}}`)
	case call == "GET projects/web/repos" && rig.noOrigin:
		_, _ = io.WriteString(w, `{"repos":[{"name":"web","relativePath":".","repo":""}]}`)
	case call == "GET projects/web/repos":
		_, _ = io.WriteString(w, `{"repos":[{"name":"web","relativePath":".","repo":"git@github.com:acme/web.git"}]}`)
	case strings.HasPrefix(call, "GET desktop/cloud-suggestions/sessions/web-1/advice"):
		_, _ = io.WriteString(w, `{"available":true,"signals":{"strained":`+strconv.FormatBool(rig.busy)+`}}`)
	case strings.HasPrefix(call, startThroughApp) && len(rig.app) > 0:
		answer := rig.app[0]
		rig.app = rig.app[1:]
		status, body, _ := strings.Cut(answer, " ")
		if status == "lost" {
			conn, _, _ := w.(http.Hijacker).Hijack()
			_ = conn.Close()
			return true
		}
		code, _ := strconv.Atoi(status)
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
	case strings.HasPrefix(call, "POST sessions "):
		_, _ = io.WriteString(w, `{"session":{"id":"web-9","status":"working","displayName":"fix"}}`)
	case strings.HasPrefix(call, "POST orchestrators/delegate "):
		_, _ = io.WriteString(w, `{"workerId":"web-9"}`)
	case strings.HasPrefix(call, "POST agents/"):
		_, _ = io.WriteString(w, `{"agent":{"id":"claude-code","authStatus":"configured"},"supported":true,"installed":true}`)
	case strings.HasPrefix(call, "POST linked-projects/web/workers "):
		if rig.noRecord {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"code":"INTERNAL","message":"disk full"}`)
			return true
		}
		w.WriteHeader(http.StatusNoContent)
	case strings.HasPrefix(call, "PATCH projects/web/identity "), strings.HasPrefix(call, "PUT projects/web/config "):
		_, _ = io.WriteString(w, `{"project":{"id":"web"}}`)
	default:
		return false
	}
	return true
}

func (rig *placesRig) answer(w http.ResponseWriter, r *http.Request, path string) bool {
	switch {
	case path == "/orgs/org_team/billing":
		_, _ = io.WriteString(w, rig.billing)
	case strings.HasSuffix(path, "/repos") && r.Method == http.MethodGet:
		_, _ = io.WriteString(w, rig.inCloud)
	case strings.HasSuffix(path, "/repos"):
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{}`)
	case path == "/orgs/org_team/github/repositories":
		_, _ = io.WriteString(w, rig.granted)
	case path == "/orgs/org_team/sessions" && r.Method == http.MethodPost && len(rig.refuse) > 0:
		refusal := rig.refuse[0]
		rig.refuse = rig.refuse[1:]
		if refusal == "lost" {
			w.WriteHeader(http.StatusBadGateway)
			return true
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"code":"`+refusal+`","message":"Cloud says no."}`)
	default:
		return false
	}
	return true
}

func (rig *placesRig) spawn(t *testing.T, args ...string) (string, error) {
	t.Helper()
	return rig.run(t, append([]string{"spawn", "--project", "web", "--name", "fix", "--prompt", "Fix it", "--skip-agent-check"}, args...)...)
}

// asAgent runs the commands as the project's orchestrator.
func asAgent(t *testing.T) {
	t.Helper()
	t.Setenv("AO_SESSION_ID", "web-1")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap")
}

func (rig *placesRig) wantStarts(t *testing.T, here, inCloud int) {
	t.Helper()
	started := 0
	rig.mu.Lock()
	for _, call := range rig.calls {
		if strings.HasPrefix(call, "POST sessions ") {
			started++
		}
	}
	rig.mu.Unlock()
	if cloud := rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions"); started != here || len(cloud) != inCloud {
		t.Errorf("started %d here and %d in Cloud, want %d and %d", started, len(cloud), here, inCloud)
	}
}

const recordedInCloud = `POST linked-projects/web/workers {"place":"cloud","sessionId":"new-1"}`

func TestWhereAWorkerRuns(t *testing.T) {
	for name, tc := range map[string]struct {
		args, setting string
		busy          bool
		billing       string
		here, cloud   int
		want          string
	}{
		"nobody says and it is not busy":    {here: 1, want: "Runs on this computer. It is not busy."},
		"nobody says and it is busy":        {busy: true, cloud: 1, want: "Runs in Cloud. This computer is busy."},
		"the setting is Cloud":              {setting: "cloud", cloud: 1, want: "Runs in Cloud."},
		"the setting is this computer":      {setting: "computer", busy: true, here: 1, want: "Runs on this computer."},
		"words win over the setting":        {args: "--runs-on here", setting: "cloud", busy: true, here: 1, want: "Runs on this computer."},
		"words for Cloud win too":           {args: "--runs-on cloud", setting: "computer", cloud: 1, want: "Runs in Cloud."},
		"auto wins over the setting":        {args: "--runs-on auto", setting: "cloud", here: 1, want: "It is not busy."},
		"auto with a flag for here":         {args: "--branch feat/x", busy: true, here: 1, want: "--branch works only on this computer"},
		"auto and a temporary browser":      {args: "--temporary-browser", busy: true, here: 1, want: "--temporary-browser does not work in Cloud"},
		"auto and an agent without a login": {args: "--agent amp", busy: true, here: 1, want: "amp has no login in Orchestrator Cloud"},
	} {
		t.Run(name, func(t *testing.T) {
			rig := newPlacesRig(t, placesLinked)
			asAgent(t)
			rig.setting, rig.busy = tc.setting, tc.busy
			if tc.billing != "" {
				rig.billing = tc.billing
			}
			out, err := rig.spawn(t, strings.Fields(tc.args)...)
			if err != nil {
				t.Fatal(err)
			}
			wantOutput(t, out, tc.want)
			rig.wantStarts(t, tc.here, tc.cloud)
			if recorded := rig.called(recordedInCloud); recorded != (tc.cloud == 1) {
				t.Errorf("recorded = %v\n%s", recorded, strings.Join(rig.calls, "\n"))
			}
		})
	}
}

func TestAWorkerStartedInCloudIsTheProjectsOwn(t *testing.T) {
	rig := newPlacesRig(t, placesLinked)
	asAgent(t)
	out, err := rig.spawn(t, "--runs-on", "cloud", "--model", "opus", "--effort", "high", "--permission", "auto", "--output", "artifact", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var res spawnResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.Session.ID != "new-1" || res.RunsOn == nil || res.RunsOn.Place != "cloud" || res.RunsOn.Name != "Cloud" {
		t.Errorf("output = %s", out)
	}
	sent := rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions")
	if len(sent) != 1 || sent[0].key == "" {
		t.Fatalf("started %+v", sent)
	}
	got, _ := json.Marshal(sent[0].body)
	if want := `{"approvalMode":"auto","displayName":"fix","forOrchestrator":true,"harness":"claude-code","interfaceMode":"chat","kind":"worker","model":"opus","projectId":"p1","prompt":"Fix it","reasoningEffort":"high","requestedOutput":"artifact"}`; string(got) != want {
		t.Errorf("sent %s, want %s", got, want)
	}
}

func TestAFullPlanIsAQuestionForThePerson(t *testing.T) {
	for name, change := range map[string]func(*placesRig){
		"known before": func(rig *placesRig) { rig.billing = noRoomInPlan },
		"no plan":      func(rig *placesRig) { rig.billing = `{"enabled":true,"billingMode":"self_serve"}` },
		"hours are used": func(rig *placesRig) {
			rig.billing = strings.Replace(roomInPlan, `"usage":{`, `"usage":{"weeklyUsedMinutes":600,"weeklyLimitMinutes":600,`, 1)
		},
		"Cloud refuses":   func(rig *placesRig) { rig.refuse = []string{"WORKER_SLOTS_FULL"} },
		"Cloud has moved": func(rig *placesRig) { rig.billing, rig.refuse = `{}`, []string{"PLAN_REQUIRED"} },
	} {
		for _, setting := range []string{"", "cloud"} {
			t.Run(name+", setting "+setting, func(t *testing.T) {
				rig := newPlacesRig(t, placesLinked)
				asAgent(t)
				change(rig)
				rig.setting = setting
				var args []string
				if setting == "" {
					args = []string{"--runs-on", "cloud"}
				}
				_, err := rig.spawn(t, args...)
				if ExitCode(err) != 5 || !strings.Contains(err.Error(), "Cloud has no room") {
					t.Errorf("err = %v, exit %d", err, ExitCode(err))
				}
				wantHint(t, err, "--runs-on here")
				if rig.called(recordedInCloud) {
					t.Error("recorded a worker that did not start")
				}
				rig.wantStarts(t, 0, len(rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions")))
			})
		}
	}
	t.Run("this computer is busy too", func(t *testing.T) {
		for name, change := range map[string]func(*placesRig){
			"known before":  func(rig *placesRig) { rig.billing = noRoomInPlan },
			"Cloud refuses": func(rig *placesRig) { rig.refuse = []string{"WORKER_SLOTS_FULL"} },
			"the app says":  func(rig *placesRig) { rig.app = []string{appFull} },
		} {
			rig := newPlacesRig(t, placesLinked)
			asAgent(t)
			change(rig)
			rig.busy = true
			_, err := rig.spawn(t)
			if ExitCode(err) != 5 || !strings.Contains(err.Error(), "this computer is busy, and Cloud has no room for another worker: ") {
				t.Errorf("%s: err = %v, exit %d", name, err, ExitCode(err))
			}
			wantHint(t, err, "run it here anyway (--runs-on here)")
			rig.wantStarts(t, 0, len(rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions")))
		}
	})
	t.Run("busy, and no place in Cloud to wait for", func(t *testing.T) {
		rig := newPlacesRig(t, placesUnlinked)
		asAgent(t)
		rig.busy, rig.billing = true, noRoomInPlan
		out, err := rig.spawn(t)
		if err != nil {
			t.Fatal(err)
		}
		wantOutput(t, out, "no place in Cloud yet")
		rig.wantStarts(t, 1, 0)
	})
	t.Run("credits go on", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		rig.billing = strings.Replace(roomInPlan, `"usage":{`, `"credits":{"enabled":true,"balanceMinutes":60,"overflowEnabled":true},"usage":{"weeklyUsedMinutes":600,"weeklyLimitMinutes":600,`, 1)
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err != nil {
			t.Error(err)
		}
	})
}

func TestALostAnswerStartsNoSecondWorker(t *testing.T) {
	t.Run("the second try finds it", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		rig.refuse = []string{"lost"}
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err != nil {
			t.Fatal(err)
		}
		sent := rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions")
		if len(sent) != 2 || sent[0].key == "" || sent[0].key != sent[1].key {
			t.Errorf("asked with %+v, want one key twice", sent)
		}
		rig.wantStarts(t, 0, 2)
	})
	t.Run("nobody knows", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		asAgent(t)
		rig.busy, rig.refuse = true, []string{"lost", "lost"}
		_, err := rig.spawn(t)
		if err == nil || !strings.Contains(err.Error(), "could not confirm that the worker started in Cloud") {
			t.Errorf("err = %v", err)
		}
		rig.wantStarts(t, 0, 2)
	})
}

func TestCloudAskedForMakesTheProjectsPlaceThere(t *testing.T) {
	const link = "/orgs/org_team/projects/%s/computers/h_here"
	t.Run("none yet", func(t *testing.T) {
		rig := newPlacesRig(t, placesUnlinked)
		rig.inCloud = `{"repositories":[]}`
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err != nil {
			t.Fatal(err)
		}
		made := rig.cloud.find(http.MethodPost, "/orgs/org_team/orchestrators")
		if len(made) != 1 || made[0].body["orchestratorId"] != "orc-1" {
			t.Errorf("made %+v", made)
		}
		if repos := rig.cloud.find(http.MethodPost, "/orgs/org_team/projects/p9/repos"); len(repos) != 1 || repos[0].body["githubRepositoryId"] != "42" {
			t.Errorf("added %+v", repos)
		}
		// The agents and models chosen here, without the one that Cloud does not run.
		want := map[string]any{"worker": map[string]any{"agent": "claude-code", "agentConfig": map[string]any{"model": "claude-haiku-5-5", "effort": "high"}}}
		if chosen := rig.cloud.find(http.MethodPatch, "/orgs/org_team/projects/p9/settings"); len(chosen) != 1 || !reflect.DeepEqual(chosen[0].body["config"], want) {
			t.Errorf("its agents: %+v, want %v", chosen, want)
		}
		linked := rig.cloud.find(http.MethodPut, strings.Replace(link, "%s", "p9", 1))
		if len(linked) != 1 || linked[0].body["localProjectId"] != "web" || linked[0].body["ownWorkers"] != true {
			t.Errorf("linked %+v", linked)
		}
		if sent := rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions"); len(sent) != 1 || sent[0].body["projectId"] != "p9" {
			t.Errorf("started %+v", sent)
		}
		if !rig.called("POST projects/sync-nudge") {
			t.Error("the daemon was not told about the link")
		}
	})
	t.Run("one with the same orchestrator", func(t *testing.T) {
		rig := newPlacesRig(t, placesUnlinked)
		rig.cloud.projects = append(rig.cloud.projects, map[string]any{"id": "p7", "displayName": "Weber", "identity": map[string]any{"orchestratorId": "orc-1"}})
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err != nil {
			t.Fatal(err)
		}
		if made := rig.cloud.find(http.MethodPost, "/orgs/org_team/orchestrators"); len(made) != 0 {
			t.Errorf("made %+v", made)
		}
		if linked := rig.cloud.find(http.MethodPut, strings.Replace(link, "%s", "p7", 1)); len(linked) != 1 {
			t.Errorf("Cloud got %+v", rig.cloud.requests)
		}
		if chosen := rig.cloud.find(http.MethodPatch, "/orgs/org_team/projects/p7/settings"); len(chosen) != 0 {
			t.Errorf("changed the agents of a project that was there: %+v", chosen)
		}
	})
	t.Run("a name or a repository is not enough", func(t *testing.T) {
		rig := newPlacesRig(t, placesUnlinked)
		rig.cloud.projects = append(rig.cloud.projects, map[string]any{"id": "p7", "displayName": "Weber", "repositoryUrl": "https://github.com/acme/web"})
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err != nil {
			t.Fatal(err)
		}
		if made := rig.cloud.find(http.MethodPost, "/orgs/org_team/orchestrators"); len(made) != 1 {
			t.Errorf("made %+v", made)
		}
	})
	t.Run("auto makes none", func(t *testing.T) {
		rig := newPlacesRig(t, placesUnlinked)
		asAgent(t)
		rig.busy = true
		out, err := rig.spawn(t)
		if err != nil {
			t.Fatal(err)
		}
		wantOutput(t, out, "no place in Cloud yet")
		rig.wantStarts(t, 1, 0)
		if made := rig.cloud.find(http.MethodPost, "/orgs/org_team/orchestrators"); len(made) != 0 {
			t.Errorf("made %+v", made)
		}
	})
	t.Run("no repository on GitHub", func(t *testing.T) {
		rig := newPlacesRig(t, placesUnlinked)
		rig.noOrigin = true
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err == nil || !strings.Contains(err.Error(), "no GitHub repository yet") {
			t.Errorf("err = %v", err)
		}
		if made := rig.cloud.find(http.MethodPost, "/orgs/org_team/orchestrators"); len(made) != 0 {
			t.Errorf("made %+v", made)
		}
		rig = newPlacesRig(t, placesLinked)
		rig.noOrigin = true
		if _, err := rig.spawn(t, "--runs-on", "cloud"); err != nil {
			t.Errorf("a place that was made and linked already: %v", err)
		}
		rig.wantStarts(t, 0, 1)
	})
	t.Run("the GitHub App cannot reach the repository", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		rig.inCloud, rig.granted = `{"repositories":[]}`, `{"items":[]}`
		_, err := rig.spawn(t, "--runs-on", "cloud")
		if err == nil || !strings.Contains(err.Error(), "GitHub App access to acme/web") {
			t.Errorf("err = %v", err)
		}
		rig.wantStarts(t, 0, 0)
	})
}

func TestAWorkerOnAnotherComputer(t *testing.T) {
	var starts []string
	studio := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/identity" {
			_, _ = io.WriteString(w, `{"hostId":"h_studio","apiVersion":1}`)
			return
		}
		body, _ := io.ReadAll(r.Body)
		starts = append(starts, r.Method+" "+r.URL.Path+" "+string(body))
		if len(starts) == 1 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = io.WriteString(w, `{"session":{"id":"app-4","status":"working"}}`)
	}))
	t.Cleanup(studio.Close)
	for _, tc := range []struct{ name, setting, runsOn string }{{"named", "", "studio"}, {"by the setting", "h_studio", ""}} {
		t.Run(tc.name, func(t *testing.T) {
			starts = nil
			rig := newPlacesRig(t, placesLinked)
			asAgent(t)
			rig.setting = tc.setting
			login, err := readCLILogin()
			if err != nil {
				t.Fatal(err)
			}
			login.Hosts = []accountHost{{HostID: "h_studio", Label: "Studio", URL: studio.URL, Token: "tok"}}
			if err := writeCLILogin(login); err != nil {
				t.Fatal(err)
			}
			out, err := rig.spawn(t, "--runs-on", tc.runsOn, "--temporary-browser")
			if err != nil {
				t.Fatal(err)
			}
			wantOutput(t, out, "Runs on Studio.")
			var first, second map[string]any
			if len(starts) != 2 || json.Unmarshal([]byte(strings.TrimPrefix(starts[0], "POST /api/v1/sessions ")), &first) != nil ||
				json.Unmarshal([]byte(strings.TrimPrefix(starts[1], "POST /api/v1/sessions ")), &second) != nil {
				t.Fatalf("Studio got %v", starts)
			}
			if first["clientRequestId"] == nil || first["clientRequestId"] != second["clientRequestId"] {
				t.Errorf("the second try could start a second worker: %v", starts)
			}
			if second["projectId"] != "web-app" || second["parentSessionId"] != nil || second["harness"] != nil || second["browserTemporary"] != true {
				t.Errorf("Studio got %v", second)
			}
			if !rig.called(`POST linked-projects/web/workers {"place":"h_studio","sessionId":"app-4"}`) {
				t.Errorf("not recorded:\n%s", strings.Join(rig.calls, "\n"))
			}
			rig.wantStarts(t, 0, 0)
		})
	}
	t.Run("one that does not have the project", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		if _, err := rig.spawn(t, "--runs-on", "box"); err == nil || !strings.Contains(err.Error(), `none of your other computers named "box" has project web`) {
			t.Errorf("err = %v", err)
		}
		rig.wantStarts(t, 0, 0)
	})
}

// Without the feature a spawn is what it was, and a place that was asked for is
// refused instead of ignored.
func TestSpawnWhereProjectsRunInOnePlaceOnly(t *testing.T) {
	for name, linked := range map[string]string{"not offered": placesOff, "an older daemon": ""} {
		t.Run(name, func(t *testing.T) {
			rig := newPlacesRig(t, linked)
			asAgent(t)
			rig.busy, rig.setting = true, "cloud"
			out, err := rig.spawn(t)
			if err != nil {
				t.Fatal(err)
			}
			if want := "spawned session web-9 \"fix\" (working)\n"; out != want {
				t.Errorf("output = %q, want %q", out, want)
			}
			out, err = rig.spawn(t, "--json")
			if err != nil || strings.Contains(out, "runsOn") {
				t.Errorf("output = %s, err = %v", out, err)
			}
			if asked := strings.Join(rig.calls, "\n"); len(rig.cloud.requests) != 0 || strings.Contains(asked, "linked-projects") || strings.Contains(asked, "/advice") {
				t.Errorf("Cloud got %+v, and the daemon\n%s", rig.cloud.requests, asked)
			}
			if _, err := rig.spawn(t, "--runs-on", "cloud"); err == nil || !strings.Contains(err.Error(), "not connected to Orchestrator Cloud") {
				t.Errorf("err = %v", err)
			}
			if _, err := rig.spawn(t, "--runs-on", "here"); err != nil {
				t.Error(err)
			}
			rig.wantStarts(t, 3, 0)
		})
	}
}

func TestRunsOnMisuse(t *testing.T) {
	rig := newPlacesRig(t, placesLinked)
	for _, args := range [][]string{
		{"spawn", "--project", "web", "--name", "x", "--kind", "orchestrator", "--runs-on", "cloud"},
		{"spawn", "--standalone", "--agent", "codex", "--name", "x", "--runs-on", "cloud"},
		{"spawn", "--project", "web", "--name", "x", "--runs-on", "cloud", "--branch", "b", "--claim-pr", "7"},
		{"spawn", "--project", "web", "--name", "x", "--runs-on", "cloud", "--temporary-browser"},
		{"task", "start", "Fix it", "--project", "web", "--runs-on", "cloud"},
	} {
		if _, err := rig.run(t, args...); ExitCode(err) != 2 {
			t.Errorf("%v: err = %v, want a usage error", args, err)
		}
	}
	t.Setenv(agentTokenEnv, "aot_x")
	if _, err := rig.spawn(t, "--runs-on", "cloud"); ExitCode(err) != 5 {
		t.Errorf("err = %v, want a refusal for an agent token", err)
	}
	rig.wantStarts(t, 0, 0)
}

func TestAWorkerWhoseReportsCannotArriveStillRuns(t *testing.T) {
	rig := newPlacesRig(t, placesLinked)
	rig.noRecord = true
	out, err := rig.spawn(t, "--runs-on", "cloud")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "spawned session new-1")
	wantOutput(t, out, "its reports may not arrive here")
	rig.wantStarts(t, 0, 1)
}

func TestTaskForAWorkerInCloud(t *testing.T) {
	rig := newPlacesRig(t, placesLinked)
	asAgent(t)
	out, err := rig.run(t, "task", "start", "Fix the login page", "--project", "web", "--worker", "--runs-on", "cloud", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var res taskResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.TaskID != "new-1" || res.Status != "running" || res.RunsOn == nil || res.RunsOn.Place != "cloud" {
		t.Errorf("output = %s", out)
	}
	if sent := rig.cloud.find(http.MethodPost, "/orgs/org_team/sessions"); len(sent) != 1 || sent[0].body["displayName"] != "Fix the login page" {
		t.Errorf("started %+v", sent)
	}
	if !rig.called(recordedInCloud) {
		t.Error("the worker's reports have no one to go to")
	}
	rig.billing = noRoomInPlan
	if _, err := rig.run(t, "task", "start", "Fix it", "--project", "web", "--worker", "--runs-on", "cloud"); ExitCode(err) != 5 {
		t.Errorf("err = %v, exit %d", err, ExitCode(err))
	}
}

func TestSetWhereNewWorkersRun(t *testing.T) {
	for runsOn, want := range map[string]string{"auto": "", "here": "computer", "Cloud": "cloud", "studio": "h_studio"} {
		t.Run(runsOn, func(t *testing.T) {
			rig := newPlacesRig(t, placesLinked)
			if _, err := rig.run(t, "orchestrator", "set-config", "web", "--workers-run-on", runsOn); err != nil {
				t.Fatal(err)
			}
			if !rig.called(`PATCH projects/web/identity {"workersRunOn":"` + want + `"}`) {
				t.Errorf("calls:\n%s", strings.Join(rig.calls, "\n"))
			}
			for _, call := range rig.calls {
				if strings.HasPrefix(call, "PUT projects/web/config") {
					t.Errorf("also wrote the config: %s", call)
				}
			}
		})
	}
	t.Run("with another setting", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		if _, err := rig.run(t, "project", "set-config", "web", "--workers-run-on", "cloud", "--digest", "on"); err != nil {
			t.Fatal(err)
		}
		calls := strings.Join(rig.calls, "\n")
		if !strings.Contains(calls, `PATCH projects/web/identity {"workersRunOn":"cloud"}`) || !strings.Contains(calls, "PUT projects/web/config ") {
			t.Errorf("calls:\n%s", strings.Join(rig.calls, "\n"))
		}
	})
	t.Run("a place that is not there", func(t *testing.T) {
		rig := newPlacesRig(t, placesOff)
		for _, runsOn := range []string{"cloud", "studio"} {
			if _, err := rig.run(t, "project", "set-config", "web", "--workers-run-on", runsOn); err == nil {
				t.Errorf("%s was taken", runsOn)
			}
		}
	})
}

const (
	startThroughApp = "POST desktop/cloud-workers/sessions/web-1/requests "
	appStarted      = `200 {"sessionId":"app-1"}`
	appGone         = `409 {"code":"CLOUD_APP_UNAVAILABLE","message":"The app is not running"}`
	appUnconfirmed  = `504 {"code":"CLOUD_WORKER_UNCONFIRMED","message":"It may have started"}`
	appFull         = `409 {"code":"WORKER_SLOTS_FULL","message":"Every worker slot is in use.","details":{"full":true}}`
)

// asked lists what the desktop app was asked for.
func (rig *placesRig) asked(t *testing.T) []map[string]any {
	t.Helper()
	rig.mu.Lock()
	defer rig.mu.Unlock()
	var out []map[string]any
	for _, call := range rig.calls {
		if body, ok := strings.CutPrefix(call, startThroughApp); ok {
			var req map[string]any
			if err := json.Unmarshal([]byte(body), &req); err != nil {
				t.Fatal(err)
			}
			out = append(out, req)
		}
	}
	return out
}

func signOut(t *testing.T) {
	t.Helper()
	path, err := cliLoginPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
}

func TestTheAppStartsAWorkerInCloud(t *testing.T) {
	rig := newPlacesRig(t, placesUnlinked)
	asAgent(t)
	signOut(t)
	rig.app = []string{appStarted}
	out, err := rig.spawn(t, "--runs-on", "cloud", "--agent", "codex", "--model", "m", "--effort", "high", "--permission", "auto", "--output", "artifact")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Runs in Cloud.")
	asked := rig.asked(t)
	if len(asked) != 1 || asked[0]["clientRequestId"] == "" {
		t.Fatalf("asked %+v", asked)
	}
	delete(asked[0], "clientRequestId")
	got, _ := json.Marshal(asked[0])
	if want := `{"approvalMode":"auto","asked":true,"displayName":"fix","harness":"codex","harnessAsked":true,"model":"m","projectId":"web","prompt":"Fix it","reasoningEffort":"high","requestedOutput":"artifact"}`; string(got) != want {
		t.Errorf("asked %s, want %s", got, want)
	}
	if !rig.called(`POST linked-projects/web/workers {"place":"cloud","sessionId":"app-1"}`) {
		t.Error("the worker's reports have no one to go to")
	}
	if len(rig.cloud.requests) != 0 {
		t.Errorf("the CLI also asked Cloud: %+v", rig.cloud.requests)
	}

	rig.busy, rig.app = true, []string{`409 {"code":"CLOUD_PLACE_MISSING","message":"This project has no place in Cloud yet"}`}
	if out, err = rig.spawn(t); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Cloud can't take this worker: This project has no place in Cloud yet")
	if asked = rig.asked(t); len(asked) != 2 || asked[1]["asked"] != false || asked[1]["harness"] != "claude-code" || asked[1]["harnessAsked"] != nil {
		t.Errorf("asked %+v", asked)
	}
	rig.wantStarts(t, 1, 0)
}

func TestWhenTheAppDoesNotStartAWorker(t *testing.T) {
	for name, tc := range map[string]struct {
		app       []string
		signedOut bool
		code      int
		want      string
		hint      string
		// asked counts the requests to the app, cloud those of the CLI itself.
		asked, cloud int
	}{
		"no app, but ao login":             {app: []string{appGone}, asked: 1, cloud: 1},
		"an older daemon":                  {asked: 1, cloud: 1},
		"a daemon without the broker":      {app: []string{`501 {"code":"NOT_IMPLEMENTED","message":"no"}`}, asked: 1, cloud: 1},
		"no sign-in at all":                {app: []string{appGone}, signedOut: true, code: 1, want: "nothing here is signed in", hint: "sign in to Orchestrator Cloud, or run `ao login`", asked: 1},
		"the plan is full":                 {app: []string{appFull}, code: 5, want: "Cloud has no room for another worker: Every worker slot is in use.", hint: "--runs-on here", asked: 1},
		"another refusal":                  {app: []string{`409 {"code":"REPOSITORY_NOT_ALLOWED","message":"Give the GitHub App access to acme/web first."}`}, code: 1, want: "Give the GitHub App access to acme/web first.", asked: 1},
		"unconfirmed, then joined":         {app: []string{appUnconfirmed, appStarted}, asked: 2},
		"lost, then joined":                {app: []string{"lost", appStarted}, asked: 2},
		"unconfirmed, then the plan":       {app: []string{appUnconfirmed, appFull}, code: 5, want: "Cloud has no room", asked: 2},
		"unconfirmed twice":                {app: []string{appUnconfirmed, appUnconfirmed}, code: 1, want: "could not confirm that the worker started in Cloud", hint: "ao session ls --everywhere", asked: 2},
		"unconfirmed, then the app closed": {app: []string{appUnconfirmed, appGone}, code: 1, want: "could not confirm that the worker started in Cloud", asked: 2},
	} {
		t.Run(name, func(t *testing.T) {
			rig := newPlacesRig(t, placesLinked)
			asAgent(t)
			if tc.signedOut {
				signOut(t)
			}
			rig.app = tc.app
			_, err := rig.spawn(t, "--runs-on", "cloud")
			if ExitCode(err) != tc.code || (err != nil && !strings.Contains(err.Error(), tc.want)) {
				t.Errorf("err = %v, exit %d", err, ExitCode(err))
			}
			if tc.hint != "" {
				wantHint(t, err, tc.hint)
			}
			asked := rig.asked(t)
			if len(asked) != tc.asked {
				t.Errorf("asked the app %d times, want %d", len(asked), tc.asked)
			}
			for _, req := range asked {
				if req["clientRequestId"] == "" || req["clientRequestId"] != asked[0]["clientRequestId"] {
					t.Errorf("the second try could start a second worker: %+v", asked)
				}
			}
			rig.wantStarts(t, 0, tc.cloud)
		})
	}
	t.Run("a flag for here", func(t *testing.T) {
		rig := newPlacesRig(t, placesLinked)
		asAgent(t)
		rig.app = []string{appStarted}
		if _, err := rig.spawn(t, "--runs-on", "cloud", "--branch", "b"); ExitCode(err) != 2 || len(rig.asked(t)) != 0 {
			t.Errorf("err = %v, asked %d times", err, len(rig.asked(t)))
		}
	})
}

func TestATaskThatTheAppStartedInCloud(t *testing.T) {
	for _, wait := range []bool{false, true} {
		rig := newPlacesRig(t, placesLinked)
		asAgent(t)
		signOut(t)
		rig.app = []string{appStarted}
		args := []string{"task", "start", "Fix the login page", "--project", "web", "--worker", "--runs-on", "cloud", "--json"}
		if wait {
			args = append(args, "--wait")
		}
		out, err := rig.run(t, args...)
		if want := map[bool]int{false: 0, true: 4}[wait]; ExitCode(err) != want {
			t.Errorf("exit %d, want %d: %v", ExitCode(err), want, err)
		}
		var res taskResult
		if err := json.Unmarshal([]byte(out), &res); err != nil || res.TaskID != "app-1" || res.Status != "starting" || res.RunsOn == nil || res.RunsOn.Place != "cloud" || !strings.Contains(res.Fix, "--place cloud") {
			t.Errorf("output = %s", out)
		}
	}
}
