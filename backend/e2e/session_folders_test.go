//go:build !windows

package e2e

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

type folderListing struct {
	Folders []struct {
		ID                 string   `json:"id"`
		ProjectID          string   `json:"projectId"`
		Name               string   `json:"name"`
		SessionIDs         []string `json:"sessionIds"`
		CreatedBy          string   `json:"createdBy"`
		CreatedBySessionID string   `json:"createdBySessionId"`
	} `json:"folders"`
}

// ao runs the CLI as session, or as the user when session is empty.
func (d *daemon) ao(session, project string, args ...string) (string, error) {
	d.t.Helper()
	cmd := exec.Command(buildDaemon(d.t), args...)
	cmd.Env = append(os.Environ(),
		"AO_DATA_DIR="+d.dataDir, "AO_RUN_FILE="+filepath.Join(d.dataDir, "running.json"), "AO_PORT="+strconv.Itoa(d.port),
		"AO_SESSION_ID="+session, "AO_PROJECT_ID="+project, "AO_SHELL_TERMINAL=", "AO_TOKEN=", "AO_TELEMETRY_REMOTE=off")
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (d *daemon) mustAO(session, project string, args ...string) string {
	d.t.Helper()
	out, err := d.ao(session, project, args...)
	if err != nil {
		d.t.Fatalf("ao %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

// folders maps each of the project's folders to its sessions.
func (d *daemon) folders(project string) map[string][]string {
	d.t.Helper()
	var list folderListing
	d.mustCall("GET", "/session-folders?project="+project, http.StatusOK, nil, &list)
	out := map[string][]string{}
	for _, f := range list.Folders {
		out[f.Name] = f.SessionIDs
	}
	return out
}

func TestSessionFolders(t *testing.T) {
	useFakeApprovalAgent(t)
	dataDir := t.TempDir()
	d := startDaemon(t, dataDir)
	shop, docs := seedProject(t, d, "shop"), seedProject(t, d, "docs")
	worker := func(project string) string {
		return spawn(t, d, map[string]any{"projectId": project, "kind": "worker", "harness": "opencode", "mode": "chat", "prompt": "Wait."}).Session.ID
	}
	a, b, c := worker(shop), worker(shop), worker(shop)
	other := worker(docs)
	expect := func(step, project string, want map[string][]string) {
		t.Helper()
		got := d.folders(project)
		if len(got) != len(want) {
			t.Fatalf("%s: folders = %v, want %v", step, got, want)
		}
		for name, sessions := range want {
			slices.Sort(sessions)
			if have, ok := got[name]; !ok || !slices.Equal(have, sessions) {
				t.Fatalf("%s: folders = %v, want %v", step, got, want)
			}
		}
	}

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.baseURL+"/events?after=latest", http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	stream, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stream.Body.Close() }()
	if stream.StatusCode != http.StatusOK {
		t.Fatalf("events stream: HTTP %d", stream.StatusCode)
	}

	d.mustAO(a, shop, "folder", "create", "Checkout redesign", a, b)
	expect("agent creates", shop, map[string][]string{"Checkout redesign": {a, b}})
	seen := ""
	for buf := make([]byte, 4096); !strings.Contains(seen, `"sessionFolders":true`); {
		n, err := stream.Body.Read(buf)
		seen += string(buf[:n])
		if err != nil && !strings.Contains(seen, `"sessionFolders":true`) {
			t.Fatalf("no folder event on the stream: %v\n%s", err, seen)
		}
	}

	var list folderListing
	if err := json.Unmarshal([]byte(d.mustAO(a, shop, "folder", "list", "--json")), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Folders) != 1 || list.Folders[0].CreatedBy != "agent" || list.Folders[0].CreatedBySessionID != a {
		t.Fatalf("folder does not name the agent that made it: %+v", list)
	}

	d.mustAO(a, shop, "folder", "create", "checkout REDESIGN", c)
	expect("a taken name is reused", shop, map[string][]string{"Checkout redesign": {a, b, c}})
	d.mustAO("", shop, "folder", "create", "Bug fixes", c)
	expect("a session is in one folder", shop, map[string][]string{"Checkout redesign": {a, b}, "Bug fixes": {c}})
	if out, err := d.ao(a, shop, "folder", "rename", "Bug fixes", "Checkout redesign"); err == nil || !strings.Contains(out, "already has a folder") {
		t.Fatalf("rename to a taken name: %v\n%s", err, out)
	}

	for _, foreign := range [][]string{
		{"folder", "create", "Mine now", "--project", shop},
		{"folder", "rename", "Bug fixes", "Mine now", "--project", shop},
		{"folder", "delete", "Bug fixes", "--project", shop},
		{"folder", "add", "Bug fixes", a, "--project", shop},
		{"folder", "remove", a, "--project", shop},
	} {
		if out, err := d.ao(other, docs, foreign...); err == nil || !strings.Contains(out, "own project") {
			t.Fatalf("an agent of another project ran ao %s: %v\n%s", strings.Join(foreign, " "), err, out)
		}
	}
	if out, err := d.ao(a, shop, "folder", "add", "Bug fixes", a, other); err == nil || !strings.Contains(out, "nothing was filed") {
		t.Fatalf("filed another project's session: %v\n%s", err, out)
	}
	expect("refused changes left no trace", shop, map[string][]string{"Checkout redesign": {a, b}, "Bug fixes": {c}})

	lead := spawn(t, d, map[string]any{"projectId": shop, "kind": "orchestrator", "harness": "opencode", "mode": "chat"}).Session.ID
	abroad := spawn(t, d, map[string]any{"projectId": docs, "kind": "worker", "harness": "opencode", "mode": "chat", "prompt": "Wait.", "parentSessionId": lead}).Session.ID
	if out, err := d.ao(other, docs, "folder", "create", "Loose ends", abroad); err == nil {
		t.Fatalf("a project filed a worker that another project's orchestrator lists: %s", out)
	}
	if out, err := d.ao(lead, shop, "folder", "create", "Loose ends", lead); err == nil {
		t.Fatalf("filed an orchestrator: %s", out)
	}
	d.mustAO(lead, shop, "folder", "create", "Other repositories", abroad)
	expect("an orchestrator files its worker in another project", shop, map[string][]string{"Checkout redesign": {a, b}, "Bug fixes": {c}, "Other repositories": {abroad}})
	placed := spawn(t, d, map[string]any{"projectId": docs, "kind": "worker", "harness": "opencode", "mode": "chat", "prompt": "Wait.", "parentSessionId": lead, "folder": "other REPOSITORIES"}).Session.ID
	spike := spawn(t, d, map[string]any{"projectId": shop, "kind": "worker", "harness": "opencode", "mode": "chat", "prompt": "Wait.", "folder": "Spikes"}).Session.ID
	expect("a spawn files its worker, making a new folder", shop, map[string][]string{"Checkout redesign": {a, b}, "Bug fixes": {c}, "Other repositories": {abroad, placed}, "Spikes": {spike}})
	if status, err := d.call("POST", "/sessions", map[string]any{"projectId": shop, "kind": "orchestrator", "harness": "opencode", "mode": "chat", "folder": "Spikes"}, nil); err != nil || status != http.StatusBadRequest {
		t.Fatalf("an orchestrator spawn took a folder: HTTP %d, %v", status, err)
	}
	var docsOnly struct {
		Secret string `json:"secret"`
	}
	d.mustCall("POST", "/access/tokens", http.StatusCreated, map[string]any{"name": "docs only", "level": "operate", "projects": []string{docs}}, &docsOnly)
	tokenBody, err := json.Marshal(map[string]any{"projectId": docs, "kind": "worker", "harness": "opencode", "mode": "chat", "prompt": "Wait.", "parentSessionId": lead, "folder": "Token made"})
	if err != nil {
		t.Fatal(err)
	}
	tokenSpawn, err := http.NewRequest(http.MethodPost, d.baseURL+"/sessions", strings.NewReader(string(tokenBody)))
	if err != nil {
		t.Fatal(err)
	}
	tokenSpawn.Header.Set("content-type", "application/json")
	tokenSpawn.Header.Set("Authorization", "Bearer "+docsOnly.Secret)
	tokenRes, err := httpClient.Do(tokenSpawn)
	if err != nil {
		t.Fatal(err)
	}
	var tokenWorker struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
	}
	decodeErr := json.NewDecoder(tokenRes.Body).Decode(&tokenWorker)
	_ = tokenRes.Body.Close()
	if tokenRes.StatusCode != http.StatusCreated || decodeErr != nil {
		t.Fatalf("a docs-only token's spawn: HTTP %d, %v", tokenRes.StatusCode, decodeErr)
	}
	if got := d.folders(docs)["Token made"]; !slices.Equal(got, []string{tokenWorker.Session.ID}) {
		t.Fatalf("a token's worker is filed in its own project's folder: docs folders %v", d.folders(docs))
	}
	expect("a token reaches no folder outside its grant", shop, map[string][]string{"Checkout redesign": {a, b}, "Bug fixes": {c}, "Other repositories": {abroad, placed}, "Spikes": {spike}})
	d.mustAO(lead, shop, "folder", "delete", "Other repositories")
	d.mustAO(lead, shop, "folder", "delete", "Spikes")

	d.mustAO(a, shop, "folder", "add", "Bug fixes", a, b)
	d.mustAO(a, shop, "folder", "remove", a)
	expect("several moved, one taken out", shop, map[string][]string{"Checkout redesign": {}, "Bug fixes": {b, c}})

	const standalone = "__standalone__"
	solo, solo2 := worker(""), worker("")
	d.mustAO("", "", "folder", "create", "Research", solo, "--project", standalone)
	d.mustAO("", "", "folder", "create", "RESEARCH", "--project", standalone)
	d.mustAO(solo2, "", "folder", "add", "Research", solo2)
	expect("standalone sessions have folders of their own", standalone, map[string][]string{"Research": {solo, solo2}})
	solo3 := spawn(t, d, map[string]any{"kind": "worker", "harness": "opencode", "mode": "chat", "prompt": "Wait.", "folder": "research"}).Session.ID
	expect("a standalone spawn files in a standalone folder", standalone, map[string][]string{"Research": {solo, solo2, solo3}})
	if out, err := d.ao(a, shop, "folder", "create", "Mine now", "--project", standalone); err == nil || !strings.Contains(out, "own project") {
		t.Fatalf("a project's agent changed the standalone folders: %v\n%s", err, out)
	}
	if out, err := d.ao("", "", "folder", "add", "Research", c, "--project", standalone); err == nil || !strings.Contains(out, "nothing was filed") {
		t.Fatalf("filed a project's worker with the standalone sessions: %v\n%s", err, out)
	}
	if out, err := d.ao("", shop, "folder", "add", "Bug fixes", solo); err == nil || !strings.Contains(out, "nothing was filed") {
		t.Fatalf("filed a standalone session in a project: %v\n%s", err, out)
	}

	d.mustCall("POST", "/sessions/"+b+"/kill", http.StatusOK, nil, nil)
	expect("an archived session keeps its place", shop, map[string][]string{"Checkout redesign": {}, "Bug fixes": {b, c}})
	d.mustCall("DELETE", "/sessions/"+b, http.StatusOK, nil, nil)
	expect("a deleted session leaves", shop, map[string][]string{"Checkout redesign": {}, "Bug fixes": {c}})

	d.stop()
	d = startDaemon(t, dataDir)
	expect("restart", shop, map[string][]string{"Checkout redesign": {}, "Bug fixes": {c}})
	expect("restart", standalone, map[string][]string{"Research": {solo, solo2, solo3}})
	d.mustAO(a, shop, "folder", "delete", "Bug fixes")
	expect("delete", shop, map[string][]string{"Checkout redesign": {}})
	d.mustCall("GET", "/sessions/"+c, http.StatusOK, nil, nil)
}
