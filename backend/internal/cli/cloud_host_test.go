package cli

import (
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
)

type cloudFakeEvent struct {
	Sequence  int64          `json:"sequence"`
	Type      string         `json:"type"`
	Payload   map[string]any `json:"payload"`
	CreatedAt string         `json:"createdAt"`
}

type cloudFakeRequest struct {
	method, path, key string
	body              map[string]any
}

type cloudFake struct {
	mu        sync.Mutex
	url       string
	me        string
	sessions  map[string]map[string]any
	events    map[string][]cloudFakeEvent
	projects  []map[string]any
	providers string
	files     map[string]string
	keys      []map[string]any
	refresh   string
	access    string
	refreshes int
	reject401 int
	forward   bool
	requests  []cloudFakeRequest
	extra     func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool
}

func newCloudFake(t *testing.T) *cloudFake {
	t.Helper()
	setConfigEnv(t)
	for _, name := range []string{cloudKeyEnv, "AO_CLOUD_CONTROL_PLANE_URL"} {
		t.Setenv(name, "")
		_ = os.Unsetenv(name)
	}
	f := &cloudFake{
		me:        `{"organizations":[{"id":"org_personal","offering":{"kind":"b2c"}},{"id":"org_team","offering":{"kind":"b2b"}}]}`,
		sessions:  map[string]map[string]any{},
		events:    map[string][]cloudFakeEvent{},
		providers: `{"providerConnections":[{"provider":"codex","label":"default","validationState":"invalid"},{"provider":"claude-code","label":"default","validationState":"valid"}]}`,
		files:     map[string]string{},
		refresh:   "refresh-1",
		projects: []map[string]any{{
			"id": "p1", "displayName": "Web app", "repositoryUrl": "https://github.com/acme/web", "defaultBranch": "main",
			"config": map[string]any{"sessionPrefix": "web", "worker": map[string]any{"agent": "claude-code", "agentConfig": map[string]any{"model": "opus", "effort": "high"}}, "agentRules": map[string]any{"text": "x"}},
		}},
	}
	cloud := httptest.NewServer(http.HandlerFunc(f.cloud))
	t.Cleanup(cloud.Close)
	f.url = cloud.URL
	workos := httptest.NewServer(http.HandlerFunc(f.workos))
	t.Cleanup(workos.Close)
	previous := workOSAPIBase
	workOSAPIBase = workos.URL
	t.Cleanup(func() { workOSAPIBase = previous })
	if err := writeCLILogin(&cliLogin{CloudURL: cloud.URL + "/", ClientID: defaultWorkOSClientID, RefreshToken: "refresh-1", UserID: "user_1", Email: "me@example.com"}); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *cloudFake) workos(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_ = r.ParseForm()
	if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != f.refresh {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
		return
	}
	f.refreshes++
	f.refresh = "refresh-" + strconv.Itoa(f.refreshes+1)
	f.access = "access-" + strconv.Itoa(f.refreshes)
	_, _ = io.WriteString(w, `{"access_token":"`+f.access+`","refresh_token":"`+f.refresh+`","user":{"id":"user_1","email":"me@example.com"}}`)
}

func (f *cloudFake) cloud(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rest, ok := strings.CutPrefix(r.URL.EscapedPath(), "/files/tok-secret/"); ok {
		name, _ := url.PathUnescape(rest)
		content, found := f.files[name]
		if !found || rest != (&url.URL{Path: name}).EscapedPath() {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"code":"not_found","message":"no such artifact file"}`)
			return
		}
		_, _ = io.WriteString(w, content)
		return
	}
	byKey := r.Header.Get("Authorization") == "Bearer aok_test"
	if !byKey && r.Header.Get("Authorization") != "Bearer "+f.access {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	path := strings.TrimPrefix(r.URL.Path, "/api/cloud/v1")
	if path != "/me" && f.reject401 > 0 {
		f.reject401--
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"code":"unauthorized","message":"token expired"}`)
		return
	}
	req := cloudFakeRequest{method: r.Method, path: path, key: r.Header.Get("Idempotency-Key")}
	if messagefiles.IsUpload(r) {
		files, err := messagefiles.Open(r)
		if err != nil || json.Unmarshal(files.Request, &req.body) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if err := files.Receive(r.Context(), func(f messagefiles.File, src io.Reader) error {
			data, err := io.ReadAll(src)
			req.body[f.Name] = string(data)
			return err
		}); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
	} else {
		_ = json.NewDecoder(r.Body).Decode(&req.body)
	}
	f.requests = append(f.requests, req)
	if f.extra != nil && f.extra(w, r, path, req.body) {
		return
	}
	write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	orgPath, inOrg := strings.CutPrefix(path, "/orgs/org_team")
	parts := strings.Split(strings.Trim(orgPath, "/"), "/")
	switch {
	case path == "/me":
		_, _ = io.WriteString(w, f.me)
	case path == "/me/providers":
		_, _ = io.WriteString(w, f.providers)
	case !inOrg:
		w.WriteHeader(http.StatusForbidden)
	case byKey && (parts[0] == "service-keys" || r.Method != http.MethodGet):
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"code":"SERVICE_KEY_FORBIDDEN","message":"This key cannot do that."}`)
	case r.Method == http.MethodGet && orgPath == "/service-keys":
		write(map[string]any{"keys": f.keys})
	case r.Method == http.MethodPost && orgPath == "/service-keys":
		write(map[string]any{"key": map[string]any{"id": "k2", "name": req.body["name"], "level": req.body["level"], "last4": "new1", "createdAt": "2026-12-05T10:00:00Z", "expiresAt": nil}, "secret": "aok_new"})
	case r.Method == http.MethodDelete && len(parts) == 2 && parts[0] == "service-keys":
		for _, key := range f.keys {
			if key["id"] == parts[1] && key["revokedAt"] == nil {
				key["revokedAt"] = "2026-12-05T11:00:00Z"
			}
		}
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodGet && orgPath == "/projects":
		write(map[string]any{"items": f.projects, "page": map[string]any{"hasMore": false}})
	case r.Method == http.MethodGet && len(parts) == 2 && parts[0] == "projects":
		for _, p := range f.projects {
			if p["id"] == parts[1] {
				write(map[string]any{"project": p})
				return
			}
		}
		w.WriteHeader(http.StatusNotFound)
	case r.Method == http.MethodGet && orgPath == "/sessions":
		cursor, _ := strconv.Atoi(r.URL.Query().Get("cursor"))
		var ids []string
		for id, s := range f.sessions {
			if project := r.URL.Query().Get("projectId"); project == "" || s["projectId"] == project {
				ids = append(ids, id)
			}
		}
		slices.Sort(ids)
		page := map[string]any{"hasMore": false}
		if cursor == 0 && len(ids) > 1 {
			ids, page = ids[:1], map[string]any{"hasMore": true, "nextCursor": "1"}
		} else if cursor == 1 {
			ids = ids[1:]
		}
		items := []map[string]any{}
		for _, id := range ids {
			items = append(items, f.sessions[id])
		}
		write(map[string]any{"items": items, "page": page})
	case r.Method == http.MethodPost && orgPath == "/sessions":
		id := "new-" + strconv.Itoa(len(f.sessions)+1)
		session := map[string]any{"id": id, "projectId": req.body["projectId"], "kind": req.body["kind"], "harness": req.body["harness"],
			"displayName": req.body["displayName"], "interfaceMode": "chat", "activityState": "idle", "status": "working", "isTerminated": false,
			"createdAt": "2026-12-05T10:00:00Z", "updatedAt": "2026-12-05T10:00:00Z"}
		f.sessions[id] = session
		if req.body["prompt"] != "" {
			f.events[id] = []cloudFakeEvent{
				{1, "chat.user_message", map[string]any{"turnId": "t1", "text": req.body["prompt"]}, "2026-12-05T10:00:01Z"},
				{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T10:00:02Z"},
			}
		}
		write(map[string]any{"session": session})
	case len(parts) == 2 && parts[0] == "sessions" && r.Method == http.MethodGet:
		if s, ok := f.sessions[parts[1]]; ok {
			write(map[string]any{"session": s})
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"code":"not_found","message":"session not found"}`)
	case len(parts) == 3 && parts[2] == "messages" && r.Method == http.MethodPost:
		events := f.events[parts[1]]
		turn := "t" + strconv.Itoa(len(events)+9)
		events = append(events, cloudFakeEvent{int64(len(events) + 1), "chat.user_message", map[string]any{"turnId": turn, "text": req.body["text"]}, "2026-12-05T11:00:00Z"})
		f.events[parts[1]] = events
		write(map[string]any{"event": events[len(events)-1]})
	case len(parts) == 3 && parts[2] == "chat-events":
		write(f.chatEvents(parts[1], r.URL.Query()))
	case len(parts) == 4 && parts[2] == "artifacts" && parts[3] == "access":
		write(map[string]any{"filesPrefix": "/files/tok-secret/", "expiresAt": "2026-12-05T11:10:00Z"})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func (f *cloudFake) chatEvents(session string, q url.Values) map[string]any {
	types := strings.Split(q.Get("types"), ",")
	limit, _ := strconv.Atoi(q.Get("limit"))
	var matched []cloudFakeEvent
	for _, e := range f.events[session] {
		if q.Get("types") == "" || slices.Contains(types, e.Type) {
			matched = append(matched, e)
		}
	}
	if before := q.Get("before"); before != "" && !f.forward {
		limitSeq, _ := strconv.ParseInt(before, 10, 64)
		var below []cloudFakeEvent
		for _, e := range matched {
			if e.Sequence < limitSeq {
				below = append(below, e)
			}
		}
		start := max(len(below)-limit, 0)
		page := below[start:]
		out := map[string]any{"events": page, "hasMore": false, "nextAfter": 0, "hasOlder": start > 0}
		if len(page) > 0 {
			out["nextBefore"] = page[0].Sequence
		}
		return out
	}
	after, _ := strconv.ParseInt(q.Get("after"), 10, 64)
	var page []cloudFakeEvent
	for _, e := range matched {
		if e.Sequence > after && len(page) < limit {
			page = append(page, e)
		}
	}
	next := after
	if len(page) > 0 {
		next = page[len(page)-1].Sequence
	}
	return map[string]any{"events": page, "hasMore": len(page) == limit, "nextAfter": next}
}

func (f *cloudFake) run(t *testing.T, args ...string) (string, error) {
	t.Helper()
	out, _, err := executeCLI(t, (&fakeClock{}).deps(), append(args, "--host", "cloud")...)
	if strings.Contains(out, "access-") || strings.Contains(out, "tok-secret") {
		t.Fatalf("output leaks a credential: %q", out)
	}
	return out, err
}

func (f *cloudFake) find(method, path string) []cloudFakeRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []cloudFakeRequest
	for _, req := range f.requests {
		if req.method == method && req.path == path {
			out = append(out, req)
		}
	}
	return out
}

func cloudSessionJSON(id, project, kind string, extra map[string]any) map[string]any {
	s := map[string]any{"id": id, "projectId": project, "kind": kind, "harness": "codex", "displayName": id, "branch": "ao/" + id,
		"model": "gpt-5", "interfaceMode": "chat", "activityState": "idle", "status": "working", "runtimeConnected": true,
		"isTerminated": false, "createdAt": "2026-12-05T09:00:00Z", "updatedAt": "2026-12-05T09:30:00Z"}
	for k, v := range extra {
		s[k] = v
	}
	return s
}

func TestCloudPicksTheDesktopsOrganization(t *testing.T) {
	for _, tc := range []struct{ me, want string }{
		{`{"organizations":[{"id":"org_personal","offering":{"kind":"b2c"}},{"id":"org_team","offering":{"kind":"b2b"}}]}`, ""},
		{`{"organizations":[{"id":"org_team"},{"id":"org_other","offering":{"kind":"both"}}],"activeOrganizationId":"org_team"}`, ""},
		{`{"organizations":[{"id":"org_team"},{"id":"org_other"}]}`, ""},
		{`{"organizations":[]}`, "your account has no Orchestrator Cloud organization"},
	} {
		f := newCloudFake(t)
		f.me = tc.me
		out, err := f.run(t, "project", "ls")
		if tc.want != "" {
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("me %s: err = %v, want %q", tc.me, err, tc.want)
			}
			continue
		}
		if err != nil {
			t.Fatalf("me %s: %v", tc.me, err)
		}
		wantOutput(t, out, "p1", "Web app", "web")
	}
}

const cloudTwoOrgsMe = `{"organizations":[{"id":"org_personal","slug":"me","displayName":"Personal"},{"id":"org_team","slug":"acme","displayName":"Acme Inc"}],"activeOrganizationId":"org_personal"}`

func TestCloudOrgFlagPicksByIDSlugOrName(t *testing.T) {
	for _, org := range []string{"org_team", "ACME", "acme inc"} {
		f := newCloudFake(t)
		f.me = cloudTwoOrgsMe
		out, err := f.run(t, "project", "ls", "--org", org)
		if err != nil {
			t.Fatalf("--org %s: %v", org, err)
		}
		wantOutput(t, out, "p1", "Web app")
	}
	f := newCloudFake(t)
	f.me = `{"organizations":[{"id":"org_personal","displayName":"org_team"},{"id":"org_team"}],"activeOrganizationId":"org_personal"}`
	if _, err := f.run(t, "project", "ls", "--org", "org_team"); err != nil {
		t.Fatalf("an ID loses to another organization's name: %v", err)
	}
}

func TestCloudOrgFlagListsOrganizationsWhenNoneMatch(t *testing.T) {
	f := newCloudFake(t)
	f.me = cloudTwoOrgsMe
	_, err := f.run(t, "session", "ls", "--org", "nope")
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), `no Orchestrator Cloud organization matches --org "nope"`) ||
		!strings.Contains(err.Error(), "Personal (org_personal)") || !strings.Contains(err.Error(), "Acme Inc (org_team)") {
		t.Fatalf("err = %v", err)
	}
	if len(f.find(http.MethodGet, "/orgs/org_team/sessions"))+len(f.find(http.MethodGet, "/orgs/org_personal/sessions")) != 0 {
		t.Fatalf("an organization was read: %+v", f.requests)
	}
}

func TestOrgFlagNeedsHostCloud(t *testing.T) {
	setConfigEnv(t)
	_, _, err := executeCLI(t, (&fakeClock{}).deps(), "project", "ls", "--org", "acme")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), "--org applies only with --host cloud") {
		t.Fatalf("err = %v", err)
	}
}

func TestCloudSessionListAndGet(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", map[string]any{"currentModel": "gpt-5.5", "currentReasoningEffort": "high",
		"activeTurn":    map[string]any{"state": "running"},
		"prs":           []map[string]any{{"url": "https://github.com/acme/web/pull/12", "number": 12, "state": "open", "ci": "failing", "review": "approved"}},
		"artifactFiles": []map[string]any{{"path": "out/report.html", "name": "report.html", "kind": "html", "size": 12, "updatedAt": "2026-12-05T09:10:00Z", "sha256": "x"}}})
	f.sessions["s2"] = cloudSessionJSON("s2", "p1", "worker", map[string]any{"isTerminated": true})
	f.sessions["s3"] = cloudSessionJSON("s3", "p2", "worker", map[string]any{"runtimeConnected": false, "runtimeState": "terminated",
		"startupError": map[string]any{"code": "worker_never_started", "message": "The worker never started."}})
	f.sessions["s4"] = cloudSessionJSON("s4", "p2", "worker", map[string]any{"runtimeConnected": false,
		"startupError": map[string]any{"code": "workspace_not_ready", "message": "Waiting for the workspace."}})
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "hi"}, "2026-12-05T09:00:01Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:40:00Z"},
	}

	out, err := f.run(t, "session", "ls", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var list sessionListOutput
	if err := json.Unmarshal([]byte(out), &list); err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, s := range list.Data {
		ids = append(ids, s.ID)
	}
	if !slices.Equal(ids, []string{"s1", "s3", "s4"}) || list.Meta.HiddenTerminatedCount != 1 {
		t.Fatalf("listed %v hidden %d, want s1 s3 s4 and one terminated", ids, list.Meta.HiddenTerminatedCount)
	}
	if out, err = f.run(t, "session", "ls"); err != nil {
		t.Fatal(err)
	}
	var row []string
	for _, line := range strings.Split(out, "\n") {
		if fields := strings.Fields(line); len(fields) > 0 && fields[0] == "s1" {
			row = fields
		}
	}
	if !slices.Contains(row, "#12") || !slices.Contains(row, "failing") || slices.Contains(row, "0") {
		t.Fatalf("a Cloud PR row must show the PR and an unknown thread count: %q", out)
	}

	out, err = f.run(t, "session", "get", "s1", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var got sessionResponse
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	s := got.Session
	if s.Activity.State != "active" || s.Model != "gpt-5.5" || s.Effort != "high" || s.ProvisionState != "ready" ||
		s.Activity.LastActivityAt.Format("15:04") != "09:40" || len(s.ArtifactFiles) != 1 || s.ArtifactFiles[0].Size != 12 {
		t.Fatalf("session = %+v", s)
	}
	if s.URL != "https://orchestrator.inc/open/session/p1/s1?host=cloud&org=org_team" {
		t.Fatalf("url = %q", s.URL)
	}

	out, err = f.run(t, "session", "get", "s3")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "start failed: The worker never started.")
	out, err = f.run(t, "session", "get", "s4", "--json")
	if err != nil || !strings.Contains(out, `"provisionState": "provisioning"`) {
		t.Fatalf("s4: %v %s", err, out)
	}
	if _, err = f.run(t, "session", "get", "missing"); err == nil || !strings.Contains(err.Error(), "session missing was not found in this Orchestrator Cloud organization") {
		t.Fatalf("missing session: %v", err)
	}

	f.sessions["o1"] = cloudSessionJSON("o1", "p1", "orchestrator", nil)
	if out, err = f.run(t, "orchestrator", "ls"); err != nil || !strings.Contains(out, "p1:\n  o1 ") || strings.Contains(out, "s1") {
		t.Fatalf("orchestrator ls: %v %s", err, out)
	}
	if out, err = f.run(t, "session", "ls"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Use --all or `ao orchestrator ls --host cloud --org org_team` to show.")
}

func TestCloudTranscript(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "build it"}, "2026-12-05T09:00:01Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:02Z"},
		{3, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "a", "text": "Reading additional input from stdin..."}, "2026-12-05T09:00:03Z"},
		{4, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "b", "text": "Done"}, "2026-12-05T09:00:04Z"},
		{5, "chat.approval_requested", map[string]any{"turnId": "t1", "requestId": "r1", "summary": "Run npm test"}, "2026-12-05T09:00:05Z"},
		{6, "chat.approval_decided", map[string]any{"turnId": "t1", "requestId": "r1", "decision": "allow"}, "2026-12-05T09:00:06Z"},
		{7, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "b", "text": " "}, "2026-12-05T09:00:07Z"},
		{8, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "b", "text": "now."}, "2026-12-05T09:00:07Z"},
		{9, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:08Z"},
		{10, "chat.user_message", map[string]any{"turnId": "t2", "origin": "automation", "text": "inlined", "displayText": "CI failed", "senderDisplayName": "CI"}, "2026-12-05T09:01:00Z"},
		{11, "chat.approval_requested", map[string]any{"turnId": "t2", "requestId": "r2"}, "2026-12-05T09:01:01Z"},
	}
	out, err := f.run(t, "session", "get", "s1", "--transcript", "10")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "user/human turn t1", "build it", "assistant/provider turn t1", "Done now.", "approval completed turn t1", "Run npm test",
		"user/automation turn t2 from CI", "CI failed", "approval pending turn t2 request r2")
	if strings.Contains(out, "stdin") || strings.Contains(out, "inlined") {
		t.Fatalf("transcript shows hidden text: %s", out)
	}

	out, err = f.run(t, "session", "get", "s1", "--transcript", "2", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var doc sessionTranscriptResponse
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Transcript.Returned != 2 || !doc.Transcript.HasMoreBefore || doc.Transcript.Next == nil || doc.Transcript.Next.Before != 9 {
		t.Fatalf("page = %+v", doc.Transcript)
	}
	if doc.Transcript.Next.Command != "ao session get s1 --transcript 2 --before 9 --host cloud --org org_team" {
		t.Fatalf("next = %+v", doc.Transcript.Next)
	}

	if out, err = f.run(t, "session", "get", "s1", "--transcript", "1", "--before", "9", "--cap", "0"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "#8 ", "Done now.")
	seen := map[string]bool{}
	for before := "9"; before != ""; {
		if out, err = f.run(t, "session", "get", "s1", "--transcript", "1", "--before", before, "--json"); err != nil {
			t.Fatal(err)
		}
		doc = sessionTranscriptResponse{}
		if err := json.Unmarshal([]byte(out), &doc); err != nil || len(seen) > 10 {
			t.Fatalf("%v: %s", err, out)
		}
		for _, entry := range doc.Transcript.Entries {
			seen[entry.(map[string]any)["id"].(string)] = true
		}
		if len(doc.Transcript.Incomplete) > 0 {
			t.Fatalf("an older page shows finished turn t1 as unfinished: %+v", doc.Transcript.Incomplete)
		}
		before = ""
		if doc.Transcript.Next != nil {
			before = strconv.FormatInt(doc.Transcript.Next.Before, 10)
		}
	}
	if !seen["cloud-approval-r1"] || !seen["cloud-event-1"] {
		t.Fatalf("paging back skipped an entry: %v", seen)
	}
}

func TestCloudHistoryCountsEveryTurnAndPagesBack(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	seq := int64(0)
	add := func(kind string, payload map[string]any) {
		seq++
		f.events["s1"] = append(f.events["s1"], cloudFakeEvent{seq, kind, payload, "2026-12-05T09:00:00Z"})
	}
	for i := 1; i <= 3; i++ {
		turn := "t" + strconv.Itoa(i)
		add("chat.user_message", map[string]any{"turnId": turn, "text": "ask " + turn})
		add("chat.assistant_delta", map[string]any{"turnId": turn, "itemId": "x", "text": "thinking"})
		for range 600 {
			add("chat.assistant_delta", map[string]any{"turnId": turn, "itemId": "y", "text": "."})
		}
		if i == 3 {
			add("chat.assistant_delta", map[string]any{"turnId": turn, "itemId": "z", "text": "Reading additional input from stdin..."})
		}
		switch i {
		case 2:
			add("chat.turn_aborted", map[string]any{"turnId": turn, "error": "model refused"})
		default:
			add("chat.turn_completed", map[string]any{"turnId": turn})
		}
	}
	out, err := f.run(t, "session", "history", "s1", "--limit", "2", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var res sessionHistoryResponse
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	if res.Total != 3 || len(res.Turns) != 2 || res.Turns[0].UserRequest != "ask t3" || res.Turns[1].UserRequest != "ask t2" ||
		res.Turns[0].AgentResponse != strings.Repeat(".", 600) || !res.Turns[1].Unfinished ||
		!strings.HasSuffix(res.Turns[1].AgentResponse, "\n\n(turn failed: model refused)") {
		t.Fatalf("history = %+v", res)
	}
	out, err = f.run(t, "session", "history", "s1", "--offset", "2", "--limit", "1")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "## Turn 1 of 3", "ask t1")
	if out, err = f.run(t, "session", "history", "s1", "--limit", "1", "--org", "org_team"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "`ao session history s1 --offset 1 --limit 1 --host cloud --org org_team`")
}

func TestCloudTranscriptShowsActivitiesAndLateDecisions(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "test it"}, "2026-12-05T09:00:00Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		{3, "chat.approval_requested", map[string]any{"turnId": "t1", "requestId": "r1", "summary": "Run npm test"}, "2026-12-05T09:00:02Z"},
		{4, "chat.activity", map[string]any{"turnId": "t1", "activity": map[string]any{"id": "c1", "kind": "command", "status": "running",
			"detail": map[string]any{"command": "npm test", "outputDelta": "FAIL a\n"}}}, "2026-12-05T09:00:03Z"},
		{5, "chat.activity", map[string]any{"turnId": "t1", "activity": map[string]any{"id": "c1", "kind": "command", "status": "failed",
			"summary": "npm test", "detail": map[string]any{"outputDelta": "FAIL b", "exitCode": 1}}}, "2026-12-05T09:00:04Z"},
		{6, "chat.activity", map[string]any{"turnId": "t1", "activity": map[string]any{"id": "u1", "kind": "usage", "detail": map[string]any{}}}, "2026-12-05T09:00:05Z"},
		{7, "chat.approval_decided", map[string]any{"turnId": "t1", "requestId": "r1", "decision": "allow"}, "2026-12-05T09:00:06Z"},
	}
	out, err := f.run(t, "session", "get", "s1", "--transcript", "1", "--cap", "0")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "#5 ", "command failed exit 1 turn t1", "$ npm test", "| FAIL a", "| FAIL b")
	if out, err = f.run(t, "session", "get", "s1", "--transcript", "1", "--before", "4", "--json"); err != nil {
		t.Fatal(err)
	}
	var doc sessionTranscriptResponse
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Transcript.Entries) != 1 || doc.Transcript.Entries[0].(map[string]any)["status"] != "completed" {
		t.Fatalf("an approval answered on a newer page reads as pending: %+v", doc.Transcript.Entries)
	}
}

func TestCloudTranscriptReadsAsTheDesktopDoes(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	quote := []map[string]any{{"type": "excerpt", "text": "QUOTED SOURCE"}}
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "QUOTED SOURCE\nfix this", "displayText": "fix this", "content": quote}, "2026-12-05T09:00:00Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		{3, "chat.activity", map[string]any{"turnId": "t1", "activity": map[string]any{"id": "c1", "kind": "command", "status": "running",
			"detail": map[string]any{"command": "npm test"}}}, "2026-12-05T09:00:02Z"},
		{4, "chat.user_message", map[string]any{"turnId": "t2", "text": "WITHDRAWN DRAFT"}, "2026-12-05T09:00:03Z"},
		{5, "chat.turn_interrupted", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:04Z"},
		{6, "chat.turn_interrupted", map[string]any{"turnId": "t2", "reason": "deleted"}, "2026-12-05T09:00:05Z"},
		{7, "chat.user_message", map[string]any{"turnId": "t3", "text": "QUOTED SOURCE", "content": quote}, "2026-12-05T09:00:06Z"},
	}
	out, err := f.run(t, "session", "get", "s1", "--transcript", "10", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "QUOTED SOURCE") || strings.Contains(out, "WITHDRAWN DRAFT") {
		t.Fatalf("a capture or a withdrawn prompt reads as typed text: %s", out)
	}
	var doc sessionTranscriptResponse
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatal(err)
	}
	statuses := map[string]any{}
	for _, entry := range doc.Transcript.Entries {
		e := entry.(map[string]any)
		text, _ := e["text"].(string)
		kind, _ := e["activityKind"].(string)
		statuses[text+"|"+kind] = e["status"]
	}
	if _, ok := statuses["fix this|"]; !ok || statuses["|command"] != "cancelled" {
		t.Fatalf("entries = %+v", doc.Transcript.Entries)
	}
	if out, err = f.run(t, "task", "status", "s1:t2", "--json"); err == nil || !strings.Contains(out, "cancelled") {
		t.Fatalf("a withdrawn prompt's task: %v %s", err, out)
	}
	if out, err = f.run(t, "session", "history", "s1", "--json"); err != nil || strings.Contains(out, "WITHDRAWN DRAFT") || !strings.Contains(out, `"total": 1`) {
		t.Fatalf("history must leave out a withdrawn prompt: %v %s", err, out)
	}
}

func TestCloudTaskFollowsASteeredTurn(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "first"}, "2026-12-05T09:00:00Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		{3, "chat.user_message", map[string]any{"turnId": "t2", "text": "the brief"}, "2026-12-05T09:00:02Z"},
		{4, "chat.turn_steered", map[string]any{"turnId": "t1", "queuedTurnId": "t2", "text": "the brief"}, "2026-12-05T09:00:03Z"},
		{5, "chat.turn_interrupted", map[string]any{"turnId": "t2", "reason": "steered"}, "2026-12-05T09:00:03Z"},
		{6, "chat.turn_steered", map[string]any{"turnId": "t1", "text": "also run lint"}, "2026-12-05T09:00:04Z"},
		{7, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:05Z"},
	}
	out, err := f.run(t, "task", "status", "s1:t2", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	wantOutput(t, out, `"status": "done"`)
	if out, err = f.run(t, "session", "get", "s1", "--transcript", "10"); err != nil {
		t.Fatal(err)
	}
	if strings.Count(out, "the brief") != 1 || !strings.Contains(out, "also run lint") {
		t.Fatalf("each steer must show once on the running turn: %s", out)
	}
	if out, err = f.run(t, "session", "history", "s1", "--json"); err != nil || !strings.Contains(out, `"total": 1`) {
		t.Fatalf("history must count the steered prompt with the turn it joined: %v %s", err, out)
	}
}

func TestCloudFinishedTaskOutlivesALaterStartupError(t *testing.T) {
	f := newCloudFake(t)
	for _, id := range []string{"s1", "s2"} {
		f.sessions[id] = cloudSessionJSON(id, "p1", "worker", map[string]any{"runtimeConnected": false,
			"startupError": map[string]any{"code": "conversation_restore_failed", "message": "could not restore the conversation"}})
	}
	f.sessions["s3"] = cloudSessionJSON("s3", "p1", "worker", map[string]any{"runtimeConnected": false,
		"startupError": map[string]any{"code": "workspace_not_ready", "message": "Waiting for the workspace."}})
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "go"}, "2026-12-05T09:00:00Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		{3, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:02Z"},
	}
	f.events["s3"] = f.events["s1"]
	for _, id := range []string{"s1", "s1:t1", "s3"} {
		out, err := f.run(t, "task", "status", id, "--json")
		if err != nil {
			t.Fatalf("%s: %v: %s", id, err, out)
		}
		wantOutput(t, out, `"status": "done"`)
	}
	f.events["s2"] = f.events["s1"][:2]
	if out, err := f.run(t, "task", "status", "s2", "--json"); err == nil || !strings.Contains(out, "could not restore the conversation") {
		t.Fatalf("a turn that has not ended must show the startup error: %v %s", err, out)
	}
}

func TestCloudTaskStartAndStatus(t *testing.T) {
	f := newCloudFake(t)
	if _, err := f.run(t, "task", "start", "Fix the login bug", "--worker"); err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "--project is required with --host cloud") {
		t.Fatalf("no project: %v", err)
	}
	if _, err := f.run(t, "task", "start", "x", "--worker", "--org", "Acme Inc"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "`ao project ls --host cloud --org 'Acme Inc'`") {
		t.Fatalf("no project with --org: %v", err)
	}
	if _, err := f.run(t, "task", "start", "x", "--worker", "--project", "p1", "--base", "dev"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--base is not available on Orchestrator Cloud") {
		t.Fatalf("--base: %v", err)
	}

	out, err := f.run(t, "task", "start", "Fix the login bug\non Safari", "--worker", "--project", "p1", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	created := f.find(http.MethodPost, "/orgs/org_team/sessions")
	if len(created) != 1 {
		t.Fatalf("creates = %+v", created)
	}
	body := created[0].body
	if body["kind"] != "worker" || body["harness"] != "claude-code" || body["displayName"] != "Fix the login bug on Safari" ||
		body["prompt"] != "Fix the login bug\non Safari" || body["interfaceMode"] != "chat" || body["defaultInterfaceMode"] != nil || !strings.HasPrefix(created[0].key, "ao-task-") {
		t.Fatalf("create = %+v", created[0])
	}
	wantOutput(t, out, `"status": "running"`, `"taskId": "new-1"`)

	out, err = f.run(t, "task", "start", "Plan the release", "--project", "p1", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	created = f.find(http.MethodPost, "/orgs/org_team/sessions")
	if len(created) != 2 || created[1].body["kind"] != "orchestrator" || created[1].body["harness"] != "claude-code" || created[1].body["prompt"] != "" ||
		created[1].body["defaultInterfaceMode"] != "chat" {
		t.Fatalf("orchestrator create = %+v", created)
	}
	sent := f.find(http.MethodPost, "/orgs/org_team/sessions/new-2/messages")
	if len(sent) != 1 || sent[0].body["text"] != "Plan the release" || !strings.HasPrefix(sent[0].key, "ao-task-") {
		t.Fatalf("message = %+v", sent)
	}
	wantOutput(t, out, `"taskId": "new-2:t9"`, `"status": "queued"`)

	if _, err = f.run(t, "task", "start", "Second task", "--project", "p1", "--json"); err != nil {
		t.Fatal(err)
	}
	if created = f.find(http.MethodPost, "/orgs/org_team/sessions"); len(created) != 2 {
		t.Fatalf("a second orchestrator was created: %+v", created)
	}

	f.mu.Lock()
	f.events["new-2"] = append(f.events["new-2"],
		cloudFakeEvent{10, "chat.turn_started", map[string]any{"turnId": "t9"}, "2026-12-05T11:00:01Z"},
		cloudFakeEvent{11, "chat.approval_requested", map[string]any{"turnId": "t9", "requestId": "r1"}, "2026-12-05T11:00:02Z"})
	f.mu.Unlock()
	out, err = f.run(t, "task", "status", "new-2:t9", "--json")
	if ExitCode(err) != taskExitNeedsInput {
		t.Fatalf("status err = %v: %s", err, out)
	}
	wantOutput(t, out, `"status": "needs_input"`)
}

func TestCloudTaskStartUsesTheNewestOrchestrator(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["o0"] = cloudSessionJSON("o0", "p1", "orchestrator", map[string]any{"createdAt": "2026-12-05T09:30:00Z"})
	f.sessions["o1"] = cloudSessionJSON("o1", "p1", "orchestrator", map[string]any{"createdAt": "2026-12-05T08:00:00Z"})
	f.sessions["o2"] = cloudSessionJSON("o2", "p1", "orchestrator", map[string]any{"createdAt": "2026-12-05T09:30:00Z",
		"activeTurn": map[string]any{"state": "provisioning"}})
	f.sessions["o3"] = cloudSessionJSON("o3", "p1", "orchestrator", map[string]any{"createdAt": "2026-12-05T10:00:00Z", "isTerminated": true})
	f.sessions["o4"] = cloudSessionJSON("o4", "p1", "orchestrator", map[string]any{"createdAt": "2026-12-05T10:30:00Z", "status": "terminated"})
	f.events["o2"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "earlier"}, "2026-12-05T09:31:00Z"},
		{2, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:32:00Z"},
	}
	out, err := f.run(t, "task", "start", "Ship it", "--project", "p1", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if len(f.find(http.MethodPost, "/orgs/org_team/sessions/o2/messages")) != 1 || len(f.find(http.MethodPost, "/orgs/org_team/sessions")) != 0 {
		t.Fatalf("requests = %+v", f.requests)
	}
	wantOutput(t, out, `"status": "queued"`, `"taskId": "o2:t11"`)
	if out, err = f.run(t, "task", "status", "o2:t1", "--json"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	wantOutput(t, out, `"status": "done"`)
}

func TestCloudLongRunningTurnStaysRunning(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "go"}, "2026-12-05T09:00:00Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
	}
	for i := range 600 {
		f.events["s1"] = append(f.events["s1"], cloudFakeEvent{int64(i + 3), "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "a", "text": "."}, "2026-12-05T09:00:02Z"})
	}
	out, err := f.run(t, "task", "status", "s1:t1", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	wantOutput(t, out, `"status": "running"`)
}

func TestCloudSendFiles(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.reject401 = 1
	path := filepath.Join(t.TempDir(), "notes.txt")
	if err := os.WriteFile(path, []byte("launch"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.run(t, "send", "s1", "--attach", path, "--client-message-id", "launch-notes"); err != nil {
		t.Fatal(err)
	}
	sent := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/messages")
	if len(sent) != 1 || sent[0].body["notes.txt"] != "launch" || sent[0].key != "launch-notes" {
		t.Fatalf("sent = %+v", sent)
	}
}

func TestCloudSendAndWait(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "hi"}, "2026-12-05T09:00:01Z"},
		{2, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:02Z"},
	}
	if _, err := f.run(t, "send", "--session", "s1", "--message", "please rebase"); err != nil {
		t.Fatal(err)
	}
	sent := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/messages")
	if len(sent) != 1 || !strings.HasSuffix(sent[0].body["text"].(string), "] please rebase") || sent[0].key == "" {
		t.Fatalf("sent = %+v", sent)
	}
	if _, err := f.run(t, "send", "--session", "s1", "--steer", "--recover-only", "--client-message-id", "k1"); err == nil || !strings.Contains(err.Error(), "--recover-only is not available on Orchestrator Cloud") {
		t.Fatalf("recover only: %v", err)
	}
	if sent = f.find(http.MethodPost, "/orgs/org_team/sessions/s1/messages"); len(sent) != 1 {
		t.Fatalf("recover only sent a message: %+v", sent)
	}
	out, err := f.run(t, "session", "wait", "s1")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "s1: idle")
	f.events["s1"] = append(f.events["s1"],
		cloudFakeEvent{3, "chat.user_message", map[string]any{"turnId": "t2", "text": "again"}, "2026-12-05T09:00:03Z"},
		cloudFakeEvent{4, "chat.turn_aborted", map[string]any{"turnId": "t2", "error": "model refused"}, "2026-12-05T09:00:04Z"},
		cloudFakeEvent{5, "chat.turn_interrupted", map[string]any{"turnId": "t3", "reason": "deleted"}, "2026-12-05T09:00:05Z"})
	if out, err = f.run(t, "session", "wait", "s1"); ExitCode(err) != 1 || !strings.Contains(err.Error(), "failed: model refused") {
		t.Fatalf("a failed turn: exit %d, out %q, err %v", ExitCode(err), out, err)
	}
	wantOutput(t, out, "s1: turn_failed")
	var got sessionResponse
	if out, err = f.run(t, "session", "get", "s1", "--json"); err != nil || json.Unmarshal([]byte(out), &got) != nil ||
		got.Session.LastTurnError != "model refused" || got.Session.Activity.LastActivityAt.Format("15:04:05") != "09:00:04" {
		t.Fatalf("the failure must carry its own time, not the withdrawn turn's: %v %s", err, out)
	}
	f.forward = true
	for seq := int64(6); seq <= 23; seq++ {
		e := cloudFakeEvent{seq, "chat.turn_completed", map[string]any{"turnId": "t" + strconv.FormatInt(seq, 10)}, "2026-12-05T09:01:00Z"}
		if seq == 22 {
			e.Type, e.Payload["error"] = "chat.turn_aborted", "an older failure"
		}
		f.events["s1"] = append(f.events["s1"], e)
	}
	if out, err = f.run(t, "session", "wait", "s1"); err != nil {
		t.Fatalf("a control plane that reads forward ends its first page on an older failure: %v %q", err, out)
	}
	wantOutput(t, out, "s1: idle")
	f.sessions["s2"] = cloudSessionJSON("s2", "p1", "worker", nil)
	f.events["s2"] = []cloudFakeEvent{
		{1, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		{2, "chat.turn_aborted", map[string]any{"turnId": "t1", "error": "quota"}, "2026-12-05T09:00:02Z"},
	}
	if out, err = f.run(t, "session", "wait", "s2"); ExitCode(err) != 1 || !strings.Contains(err.Error(), "failed: quota") {
		t.Fatalf("a complete forward page still shows its failure: exit %d, out %q, err %v", ExitCode(err), out, err)
	}
}

func TestCloudSendToABusySession(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "orchestrator", map[string]any{"activityState": "active"})
	f.events["s1"] = []cloudFakeEvent{
		{1, "chat.user_message", map[string]any{"turnId": "t1", "text": "write a story"}, "2026-12-05T09:00:00Z"},
		{2, "chat.turn_started", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		{3, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "a", "text": "Once upon"}, "2026-12-05T09:00:02Z"},
	}
	messages := "/orgs/org_team/sessions/s1/messages"
	if _, err := f.run(t, "send", "s1", "the code?", "--wait"); err == nil || !strings.Contains(err.Error(), "`ao session wait s1 --host cloud --org org_team`") || f.find(http.MethodPost, messages) != nil {
		t.Fatalf("a plain --wait must send nothing and name a command that works: %v", err)
	}
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		if strings.HasSuffix(path, "/steer-queued") {
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"code":"TURN_NOT_QUEUED","message":"no longer queued"}`)
			return true
		}
		if r.Method != http.MethodPost || path != messages {
			return false
		}
		f.events["s1"] = append(f.events["s1"],
			cloudFakeEvent{4, "chat.user_message", map[string]any{"turnId": "t2", "text": body["text"]}, "2026-12-05T09:00:03Z"},
			cloudFakeEvent{5, "chat.turn_steered", map[string]any{"turnId": "t1", "queuedTurnId": "t2", "text": body["text"]}, "2026-12-05T09:00:04Z"},
			cloudFakeEvent{6, "chat.turn_interrupted", map[string]any{"turnId": "t2", "reason": "steered"}, "2026-12-05T09:00:04Z"},
			cloudFakeEvent{7, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "b", "text": "KI"}, "2026-12-05T09:00:05Z"},
			cloudFakeEvent{8, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "b", "text": "WI"}, "2026-12-05T09:00:05Z"},
			cloudFakeEvent{9, "chat.assistant_delta", map[string]any{"turnId": "t1", "itemId": "c", "text": "The end."}, "2026-12-05T09:00:06Z"},
			cloudFakeEvent{10, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:07Z"})
		f.sessions["s1"]["activityState"] = "idle"
		return false
	}
	out, err := f.run(t, "send", "s1", "the code?", "--steer", "--wait", "--json", "--client-message-id", "k1")
	if err != nil {
		t.Fatal(err)
	}
	var got sendResult
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	if sent := f.find(http.MethodPost, messages); len(sent) != 1 || sent[0].key != "k1" || got.Reply != "Once upon\n\nKIWI\n\nThe end." {
		t.Fatalf("sent %+v, reply %q", sent, got.Reply)
	}
	if out, err = f.run(t, "session", "history", "s1", "--json"); err != nil {
		t.Fatal(err)
	}
	var history sessionHistoryResponse
	if err := json.Unmarshal([]byte(out), &history); err != nil {
		t.Fatal(err)
	}
	if len(history.Turns) != 1 || !strings.HasPrefix(history.Turns[0].UserRequest, "write a story\n\n[") || !strings.HasSuffix(history.Turns[0].UserRequest, "] the code?") {
		t.Fatalf("history = %+v", history)
	}
}

func TestCloudSteerMovesAQueuedMessageIntoTheRunningTurn(t *testing.T) {
	for _, tc := range []struct{ name, activity, code, event, want, outcome string }{
		{"taken", "active", "", "chat.turn_steered", "accepted the message", "accepted"},
		{"no answer yet", "active", "", "", "accepted the message", "accepted"},
		{"turned down later", "active", "", "chat.turn_steer_failed", "queued the message", "queued"},
		{"already taken", "active", "TURN_NOT_QUEUED", "", "accepted the message", "accepted"},
		{"stays queued", "active", "TURN_NOT_STEERABLE", "", "queued the message", "queued"},
		{"idle", "idle", "TURN_NOT_STEERABLE", "", "accepted the message", "accepted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newCloudFake(t)
			f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
			steer := "/orgs/org_team/sessions/s1/turns/t9/steer-queued"
			f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
				if path == "/orgs/org_team/sessions/s1/messages" {
					f.sessions["s1"]["activityState"] = tc.activity
				}
				if path != steer {
					return false
				}
				if tc.code != "" {
					w.WriteHeader(http.StatusConflict)
					_, _ = io.WriteString(w, `{"code":"`+tc.code+`","message":"no"}`)
					return true
				}
				f.events["s1"] = append(f.events["s1"],
					cloudFakeEvent{2, "chat.turn_steer_failed", map[string]any{"turnId": "t1", "queuedTurnId": "t9"}, "2026-12-05T11:00:01Z"},
					cloudFakeEvent{3, "chat.turn_steer_requested", map[string]any{"turnId": "t1", "queuedTurnId": "t9"}, "2026-12-05T11:00:02Z"})
				if tc.event != "" {
					f.events["s1"] = append(f.events["s1"], cloudFakeEvent{4, tc.event, map[string]any{"turnId": "t1", "queuedTurnId": "t9"}, "2026-12-05T11:00:03Z"})
				}
				w.WriteHeader(http.StatusAccepted)
				_, _ = io.WriteString(w, `{"event":{"sequence":3}}`)
				return true
			}
			out, err := f.run(t, "send", "s1", "stop", "--steer")
			if err != nil || !strings.Contains(out, tc.want) {
				t.Fatalf("send = %q, %v", out, err)
			}
			if asked := len(f.find(http.MethodPost, steer)); asked != map[string]int{"active": 1}[tc.activity] {
				t.Fatalf("asked for the steer %d times", asked)
			}
			if tc.outcome != "queued" {
				return
			}
			f.events["s1"] = nil
			out, err = f.run(t, "send", "s1", "stop", "--steer", "--wait", "--json")
			if err == nil || !strings.Contains(err.Error(), "do not send it again") || !strings.Contains(err.Error(), "--host cloud --org org_team`") || !strings.Contains(out, `"outcome": "queued"`) {
				t.Fatalf("wait = %q, %v", out, err)
			}
		})
	}
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	sent := false
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
		sent = sent || strings.HasSuffix(path, "/messages")
		if !sent || r.Method != http.MethodGet {
			return false
		}
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"code":"RATE_LIMITED","message":"slow down"}`)
		return true
	}
	if _, err := f.run(t, "send", "s1", "stop", "--steer", "--wait"); err == nil || !strings.Contains(err.Error(), "the message was sent") || !strings.Contains(err.Error(), "retry safely with --client-message-id") {
		t.Fatalf("a failed read after the send must keep the retry handle: %v", err)
	}
}

func TestCloudSendKeepsAnOpenQuestion(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "orchestrator", nil)
	asked := func(async bool) []cloudFakeEvent {
		return []cloudFakeEvent{
			{1, "chat.input_requested", map[string]any{"turnId": "t1", "requestId": "q1", "async": async, "message": "What first?"}, "2026-12-05T09:00:00Z"},
			{2, "chat.turn_completed", map[string]any{"turnId": "t1"}, "2026-12-05T09:00:01Z"},
		}
	}
	messages := "/orgs/org_team/sessions/s1/messages"
	f.events["s1"] = asked(true)
	for _, args := range [][]string{{"send", "s1", "hi"}, {"send", "s1", "hi", "--steer"}, {"send", "s1", "hi", "--wait"}} {
		if _, err := f.run(t, args...); ExitCode(err) != exitNeedsInput || !strings.Contains(err.Error(), "`ao session answer s1 --host cloud --org org_team`") || f.find(http.MethodPost, messages) != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	out, err := f.run(t, "session", "answer", "s1")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "s1 asks: What first?")
	f.sessions["s1"]["activityState"] = "active"
	if _, err := f.run(t, "send", "s1", "hi", "--wait"); ExitCode(err) != exitNeedsInput {
		t.Fatalf("a busy session's question comes before its turn: %v", err)
	}
	f.sessions["s1"]["activityState"] = "idle"
	if _, err := f.run(t, "send", "s1", "hi", "--steer", "--client-message-id", "m1"); err == nil || strings.Contains(err.Error(), "The message was not sent") || !strings.Contains(err.Error(), "--client-message-id m1") {
		t.Fatalf("a repeated send may have arrived before: %v", err)
	}
	for i := range 600 {
		f.events["s1"] = append(f.events["s1"], cloudFakeEvent{int64(3 + i), "chat.assistant_delta", map[string]any{"turnId": "t2", "itemId": "a", "text": "x"}, "2026-12-05T09:00:03Z"})
	}
	if out, err = f.run(t, "session", "answer", "s1"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "s1 asks: What first?")
	for name, events := range map[string][]cloudFakeEvent{
		"answered":            append(asked(true), cloudFakeEvent{3, "chat.input_resolved", map[string]any{"turnId": "t1", "requestId": "q1", "action": "accept"}, "2026-12-05T09:00:02Z"}),
		"ended with its turn": asked(false),
	} {
		before := len(f.find(http.MethodPost, messages))
		f.events["s1"] = events
		if _, err := f.run(t, "send", "s1", "hi"); err != nil || len(f.find(http.MethodPost, messages)) != before+1 {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

func TestCloudSendNamesASafeRetryAfterALostReply(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "orchestrator", nil)
	messages := "/orgs/org_team/sessions/s1/messages"
	for _, reply := range []func(http.ResponseWriter){
		func(w http.ResponseWriter) {
			w.Header().Set("Content-Length", "99")
			_, _ = io.WriteString(w, `{"event":`)
		},
		func(w http.ResponseWriter) { _, _ = io.WriteString(w, `{"event":`) },
		func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadGateway) },
	} {
		f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
			if path != messages {
				return false
			}
			reply(w)
			return true
		}
		f.requests = nil
		_, err := f.run(t, "send", "s1", "hi")
		sent := f.find(http.MethodPost, messages)
		if len(sent) != 1 || err == nil || !strings.Contains(err.Error(), "--steer --client-message-id "+sent[0].key+",") {
			t.Fatalf("sent %+v, err %v", sent, err)
		}
	}
	sent := f.find(http.MethodPost, messages)
	f.extra = nil
	if _, err := f.run(t, "send", "s1", "hi", "--steer", "--client-message-id", sent[0].key); err != nil {
		t.Fatal(err)
	}
	if again := f.find(http.MethodPost, messages); len(again) != 2 || again[1].key != again[0].key || !reflect.DeepEqual(again[1].body, again[0].body) {
		t.Fatalf("the retry must repeat the same request: %+v", again)
	}
}

func TestCloudSessionErrorsSayWhatToDo(t *testing.T) {
	f := newCloudFake(t)
	f.me = `{"organizations":[{"id":"org_personal","displayName":"Me","offering":{"kind":"b2c"}},{"id":"org_team","offering":{"kind":"b2b"}}]}`
	f.sessions["gone"] = cloudSessionJSON("gone", "p1", "orchestrator", map[string]any{"isTerminated": true})
	f.sessions["busy"] = cloudSessionJSON("busy", "p1", "orchestrator", nil)
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
		if r.Method != http.MethodPost || strings.Contains(path, "/other/") {
			return false
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"code":"conflict","message":"The resource conflicts with an existing record."}`)
		return true
	}
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"send", "gone", "hi"}, "session gone has ended; list the running ones with `ao session ls --all --host cloud --org org_team`"},
		{[]string{"send", "busy", "hi"}, "The resource conflicts with an existing record."},
		{[]string{"session", "get", "other"}, "session other was not found in this Orchestrator Cloud organization"},
		{[]string{"session", "wait", "other"}, "pass --org for another of your organizations: Me (org_personal)"},
	} {
		if _, err := f.run(t, tc.args...); ExitCode(err) != 1 || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%v: %v, want %q", tc.args, err, tc.want)
		}
	}
}

func TestCloudRefusesWhatItCannotRun(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	if _, err := f.run(t, "session", "restore", "s1"); err == nil || !strings.Contains(err.Error(), "this command is not available on Orchestrator Cloud yet (POST sessions/s1/restore)") {
		t.Fatalf("restore: %v", err)
	}
	if f.find(http.MethodPost, "/orgs/org_team/sessions/s1/restore") != nil {
		t.Fatalf("restore reached Cloud: %+v", f.requests)
	}
	f.requests = nil
	if _, err := f.run(t, "agent", "default", "standalone", "--agent", "codex", "--model", "example"); err == nil || !strings.Contains(err.Error(), "not available on Orchestrator Cloud") {
		t.Fatalf("agent default: %v", err)
	}
	if _, err := f.run(t, "spawn", "--name", "w", "--project", "p1", "--agent", "codex", "--account", "work", "--model", "example", "--effort", "high", "--skip-agent-check"); err == nil || !strings.Contains(err.Error(), "--account is not available on Orchestrator Cloud") {
		t.Fatalf("spawn: %v", err)
	}
	for _, r := range f.requests {
		if r.method != http.MethodGet {
			t.Fatalf("spawn sent %s %s to Cloud", r.method, r.path)
		}
	}
	f.requests = nil
	if _, err := f.run(t, "session", "ls", "--dry-run"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--dry-run is not available on Orchestrator Cloud") {
		t.Fatalf("dry run: %v", err)
	}
	t.Setenv("AO_TOKEN", "aoa_x")
	if _, err := f.run(t, "session", "ls", "--dry-run"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "--host is refused while AO_TOKEN is set") {
		t.Fatalf("token: %v", err)
	}
	if len(f.requests) != 0 {
		t.Fatalf("refused commands reached Cloud: %+v", f.requests)
	}
}

func TestCloudFolders(t *testing.T) {
	f := newCloudFake(t)
	old := false
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, _ map[string]any) bool {
		if !strings.Contains(path, "session-folders") {
			return false
		}
		switch {
		case old:
			w.WriteHeader(http.StatusNotFound)
		case r.Method == http.MethodGet:
			_, _ = io.WriteString(w, `{"folders":[{"id":"fld_0123456789ab","projectId":"p1","name":"Bugs","sessionIds":["s1"],"createdBy":"user"}]}`)
		case strings.HasSuffix(path, "/assign"):
			w.WriteHeader(http.StatusNoContent)
		default:
			_, _ = io.WriteString(w, `{"folder":{"id":"fld_0123456789ab","name":"Bugs","sessionIds":["s1"]},"created":true}`)
		}
		return true
	}
	if out, err := f.run(t, "folder", "create", "Bugs", "s1", "--project", "p1"); err != nil || !strings.Contains(out, `created folder "Bugs"`) {
		t.Fatalf("create: %s, %v", out, err)
	}
	if out, err := f.run(t, "folder", "add", "bugs", "s2", "--project", "p1"); err != nil {
		t.Fatalf("add: %s, %v", out, err)
	}
	moved := f.find(http.MethodPost, "/orgs/org_team/projects/p1/session-folders/assign")
	if len(moved) != 1 || moved[0].body["folderId"] != "fld_0123456789ab" {
		t.Fatalf("moved = %+v", moved)
	}
	if out, err := f.run(t, "spawn", "--name", "Fix", "--project", "p1", "--prompt", "fix it", "--folder", "Bugs", "--permission", "auto"); err != nil {
		t.Fatalf("spawn: %s, %v", out, err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions"); len(sent) != 1 || sent[0].key == "" || sent[0].body["folder"] != "Bugs" || sent[0].body["approvalMode"] != "auto" || sent[0].body["kind"] != "worker" || sent[0].body["harness"] != "claude-code" {
		t.Fatalf("spawned = %+v", sent)
	}
	if _, err := f.run(t, "spawn", "--name", "Fix", "--project", "p1", "--permission", "auto", "--mode", "tui"); ExitCode(err) != 2 {
		t.Fatalf("a terminal worker took --permission auto: %v", err)
	}

	f.requests = nil
	t.Setenv("AO_SESSION_ID", "shop-1")
	if _, err := f.run(t, "folder", "rename", "Bugs", "Mine", "--project", "p1"); err == nil || !strings.Contains(err.Error(), "only the folders of its own project") {
		t.Fatalf("an agent renamed a Cloud project's folder: %v", err)
	}
	if sent := f.find(http.MethodPatch, "/orgs/org_team/projects/p1/session-folders/fld_0123456789ab"); sent != nil {
		t.Fatalf("an agent's change reached Cloud: %+v", sent)
	}
	t.Setenv("AO_SESSION_ID", "shop-1")
	if _, err := f.run(t, "spawn", "--name", "Fix", "--project", "p1", "--prompt", "fix it", "--folder", "Mine"); err == nil || !strings.Contains(err.Error(), "only the folders of its own project") {
		t.Fatalf("an agent's spawn made a Cloud project's folder: %v", err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions"); sent != nil {
		t.Fatalf("an agent's spawn into a folder reached Cloud: %+v", sent)
	}
	t.Setenv("AO_SESSION_ID", "")

	old = true
	if out, err := f.run(t, "folder", "list", "--project", "p1"); err != nil || !strings.Contains(out, "no folders") {
		t.Fatalf("an older control plane: %s, %v", out, err)
	}
}

func TestCloudRetriesOnceWithAFreshSignIn(t *testing.T) {
	f := newCloudFake(t)
	f.reject401 = 1
	out, err := f.run(t, "project", "get", "p1", "--json")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `"model": "opus"`, `"effort": "high"`)
	if f.refreshes != 2 || len(f.find(http.MethodGet, "/me")) != 1 {
		t.Fatalf("refreshes = %d, /me reads = %d, want 2 and 1", f.refreshes, len(f.find(http.MethodGet, "/me")))
	}
	f.reject401 = 2
	if _, err := f.run(t, "project", "get", "p1"); err == nil || !strings.Contains(err.Error(), "token expired") {
		t.Fatalf("second 401: %v", err)
	}
}

func TestCloudArtifacts(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", map[string]any{
		"artifactFiles": []map[string]any{{"path": "dir/my report.html", "name": "my report.html", "kind": "html", "size": 7, "updatedAt": "2026-12-05T09:10:00Z"}}})
	f.files["dir/my report.html"] = "<p>hi</p>"
	out, err := f.run(t, "artifact", "ls", "s1")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "dir/my report.html", "html", "7", "2026-12-05T09:10:00Z")
	out, err = f.run(t, "artifact", "get", "s1", "dir/my report.html", "-o", "-")
	if err != nil || out != "<p>hi</p>" {
		t.Fatalf("get = %q, %v", out, err)
	}
	if _, err = f.run(t, "artifact", "get", "s1", "gone.txt", "-o", "-"); err == nil || !strings.Contains(err.Error(), "no such artifact file") {
		t.Fatalf("missing file: %v", err)
	}

	deps := (&fakeClock{}).deps()
	deps.HTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasPrefix(r.URL.Path, "/files/") {
			return nil, errors.New("connection reset")
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
	_, _, err = executeCLI(t, deps, "artifact", "get", "s1", "dir/my report.html", "-o", "-", "--host", "cloud")
	if err == nil || strings.Contains(err.Error(), "tok-secret") || !strings.Contains(err.Error(), "reach Orchestrator Cloud: connection reset") {
		t.Fatalf("transport error = %v", err)
	}
}

func TestArtifactLsAndGetOnThisMachine(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/sessions/w1":
			_, _ = io.WriteString(w, `{"session":{"id":"w1","artifactFiles":[{"path":"report.html","name":"report.html","kind":"html","size":9,"registered":true,"updatedAt":"2026-12-05T09:10:00Z"},{"path":"images/chart.png"}]}}`)
		case accessCheckPath:
			_, _ = io.WriteString(w, `{"action":"session.artifact-file","level":"read","target":{"session":"w1"},"allowed":true}`)
		case "/api/v1/sessions/w1/artifact-files/-":
			_, _ = io.WriteString(w, "dash")
		case "/api/v1/sessions/w1/artifact-files/late.html":
			if err := os.WriteFile("late.html", []byte("other"), 0o600); err != nil {
				t.Error(err)
			}
			_, _ = io.WriteString(w, "mine")
		case "/api/v1/sessions/w1/artifact-files/report.html":
			if r.URL.Query().Get("source") != "1" {
				http.Error(w, "want source=1", http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, "<p>hi</p>")
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, _, err := executeCLI(t, deps, "artifact", "ls", "w1", "--json")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `"artifacts"`, `"path": "report.html"`, `"size": 9`, `"path": "images/chart.png"`)
	var listing struct {
		Artifacts []struct {
			Registered bool `json:"registered"`
		} `json:"artifacts"`
	}
	if err := json.Unmarshal([]byte(out), &listing); err != nil {
		t.Fatal(err)
	}
	if len(listing.Artifacts) != 2 || !listing.Artifacts[0].Registered || listing.Artifacts[1].Registered {
		t.Fatalf("only the entry file should be registered: %s", out)
	}
	t.Chdir(t.TempDir())
	var dry dryRunResult
	if out, _, err = executeCLI(t, deps, "artifact", "get", "w1", "report.html", "--dry-run"); !errors.As(err, &dry) || !dry.allowed || !strings.Contains(out, "Would run session.artifact-file on w1") {
		t.Fatalf("dry run: %v %s", err, out)
	}
	if _, err := os.Stat("report.html"); !os.IsNotExist(err) {
		t.Fatalf("a dry run wrote the file: %v", err)
	}
	if out, _, err = executeCLI(t, deps, "artifact", "get", "w1", "-"); err != nil || out != "Saved - (4 bytes)\n" {
		t.Fatalf("a file named -: %v %q", err, out)
	}
	if out, _, err = executeCLI(t, deps, "artifact", "get", "w1", "report.html"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Saved report.html (9 bytes)")
	if data, _ := os.ReadFile("report.html"); string(data) != "<p>hi</p>" {
		t.Fatalf("saved %q", data)
	}
	if _, _, err = executeCLI(t, deps, "artifact", "get", "w1", "report.html"); err == nil || !strings.Contains(err.Error(), "report.html already exists here; pass -o") {
		t.Fatalf("existing file: %v", err)
	}
	if _, _, err = executeCLI(t, deps, "artifact", "get", "w1", "report.html", "-o", filepath.Join("sub", "x.html")); err == nil {
		t.Fatal("writing into a missing folder should fail")
	}
	if _, _, err = executeCLI(t, deps, "artifact", "get", "w1", "late.html"); err == nil {
		t.Fatal("a file created during the download was overwritten")
	}
	if data, _ := os.ReadFile("late.html"); string(data) != "other" {
		t.Fatalf("late.html = %q", data)
	}
	if _, _, err = executeCLI(t, deps, "artifact", "get", "w1", "late.html", "-o", "late.html"); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile("late.html"); string(data) != "mine" {
		t.Fatalf("-o did not replace late.html: %q", data)
	}
}

func TestCloudSubagents(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	subagents := map[string]map[string]any{}
	subagent := func(id, parent, state, result string) map[string]any {
		s := map[string]any{"id": id, "sessionId": "s1", "name": "Review " + id, "agent": "claude-code", "state": state, "result": result,
			"startedByAgent": false, "createdAt": "2026-12-05T10:00:00Z", "updatedAt": "2026-12-05T10:00:0" + strconv.Itoa(len(subagents)) + "Z"}
		if parent != "" {
			s["parentId"] = parent
		}
		subagents[id] = s
		return s
	}
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		parts := strings.Split(strings.Trim(strings.TrimPrefix(path, "/orgs/org_team"), "/"), "/")
		switch {
		case len(parts) == 2 && parts[0] == "subagents":
			if s, ok := subagents[parts[1]]; ok {
				write(map[string]any{"subagent": s})
				return true
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"code":"SUBAGENT_NOT_FOUND","message":"no such subagent"}`)
		case len(parts) == 3 && parts[0] == "sessions" && parts[2] == "subagents" && r.Method == http.MethodPost:
			if parts[1] != "s1" {
				w.WriteHeader(http.StatusNotFound)
				return true
			}
			parent, _ := body["parentId"].(string)
			created := subagent("sa"+strconv.Itoa(len(subagents)+1), parent, "working", "")
			created["model"], created["effort"] = body["model"], body["effort"]
			write(map[string]any{"subagent": created})
		case len(parts) == 3 && parts[0] == "sessions" && parts[2] == "subagents":
			list := []map[string]any{}
			for _, id := range slices.Sorted(maps.Keys(subagents)) {
				list = append(list, subagents[id])
			}
			write(map[string]any{"subagents": list})
		case len(parts) >= 2 && parts[0] == "sessions" && subagents[parts[1]] != nil:
			w.WriteHeader(http.StatusNotFound)
		case len(parts) == 5 && parts[2] == "side-chats" && parts[4] == "events":
			write(map[string]any{"hasMore": false, "nextAfter": 5, "events": []cloudFakeEvent{
				{1, "side_chat.user_message", map[string]any{"sideTurnId": "t1", "text": "Review auth"}, "2026-12-05T10:00:01Z"},
				{2, "side_chat.assistant_delta", map[string]any{"sideTurnId": "t1", "itemId": "i1", "text": "No bugs."}, "2026-12-05T10:00:02Z"},
				{3, "side_chat.turn_completed", map[string]any{"sideTurnId": "t1"}, "2026-12-05T10:00:03Z"},
				{4, "side_chat.turn_started", map[string]any{"sideTurnId": "t2"}, "2026-12-05T10:00:04Z"},
				{5, "side_chat.approval_requested", map[string]any{"sideTurnId": "t2", "requestId": "r1", "summary": "Run go test",
					"decisions": []map[string]string{{"id": "allow_once", "label": "Allow"}, {"id": "reject_once", "label": "Reject"}}}, "2026-12-05T10:00:05Z"},
				{6, "side_chat.input_requested", map[string]any{"sideTurnId": "t2", "requestId": "q1", "mode": "form", "message": "Which database?",
					"schema": map[string]any{"properties": map[string]any{"question_1": map[string]any{"type": "string", "enum": []string{"Postgres", "SQLite"}}}}}, "2026-12-05T10:00:06Z"},
			}})
		case len(parts) >= 4 && parts[2] == "side-chats", len(parts) == 3 && parts[0] == "sessions" && parts[2] == "interrupt":
			w.WriteHeader(http.StatusAccepted)
		default:
			return false
		}
		return true
	}

	out, err := f.run(t, "subagent", "start", "Review auth", "--session", "s1", "--agent", "claude-code", "--model", "opus", "--effort", "high", "--permission", "auto", "--json")
	var started subagentResult
	if err != nil || json.Unmarshal([]byte(out), &started) != nil || started.SessionID != "sa1" || started.ParentSessionID != "s1" {
		t.Fatalf("start: %v %q", err, out)
	}
	wantOutput(t, out, `"model": "opus"`, `"effort": "high"`)
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/subagents"); len(sent) != 1 || sent[0].body["brief"] != "Review auth" ||
		sent[0].body["mode"] != "trusted" || sent[0].body["agent"] != "claude-code" {
		t.Fatalf("start request %+v", sent)
	}
	if out, err = f.run(t, "subagent", "start", "Dig deeper", "--session", "sa1", "--json"); err != nil || !strings.Contains(out, `"parentSessionId": "sa1"`) {
		t.Fatalf("nested start: %v %q", err, out)
	}
	if _, err = f.run(t, "subagent", "start", "Isolated", "--session", "s1", "--worktree"); err != nil {
		t.Fatalf("--worktree: %v", err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/subagents"); sent[0].body["worktree"] != nil || sent[len(sent)-1].body["worktree"] != true {
		t.Fatalf("worktree requests %+v", sent)
	}
	delete(subagents, "sa3")
	if out, err = f.run(t, "subagent", "ls", "s1"); err != nil || !strings.Contains(out, "sa1") || !strings.Contains(out, "  sa2") || !strings.Contains(out, "working") {
		t.Fatalf("ls: %v %q", err, out)
	}
	f.sessions["s9"] = cloudSessionJSON("s9", "p1", "worker", map[string]any{"isTerminated": true})
	for _, args := range [][]string{{"subagent", "ls"}, {"subagent", "ls", "--include-terminated"}} {
		if _, err = f.run(t, args...); err != nil {
			t.Fatal(err)
		}
	}
	if got := f.find(http.MethodGet, "/orgs/org_team/sessions/s9/subagents"); len(got) != 1 {
		t.Fatalf("archived parent listed %d times, want only with --include-terminated", len(got))
	}
	subagents["sa1"]["state"], subagents["sa1"]["result"] = "done", "No bugs."
	if out, err = f.run(t, "subagent", "wait", "sa1"); err != nil || out != "No bugs.\n" {
		t.Fatalf("wait: %v %q", err, out)
	}
	subagents["sa2"]["state"] = "paused"
	if out, _ = f.run(t, "subagent", "wait", "sa2", "--timeout", "2s", "--json"); !strings.Contains(out, `"state": "failed"`) {
		t.Fatalf("a state the CLI does not know: %q, want failed", out)
	}
	if out, err = f.run(t, "session", "history", "sa1"); err != nil || !strings.Contains(out, "Review auth") || !strings.Contains(out, "No bugs.") {
		t.Fatalf("history: %v %q", err, out)
	}
	if out, err = f.run(t, "session", "answer", "sa1"); err != nil || !strings.Contains(out, "Run go test") || !strings.Contains(out, "Allow") {
		t.Fatalf("answer list: %v %q", err, out)
	}
	if _, err := f.run(t, "session", "answer", "sa1", "allow", "--request", "r1"); err != nil {
		t.Fatal(err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/side-chats/sa1/approvals/r1/decide"); len(sent) != 1 || sent[0].body["decisionId"] != "allow_once" {
		t.Fatalf("answer request %+v", sent)
	}
	if out, err = f.run(t, "session", "answer", "sa1"); err != nil || !strings.Contains(out, "sa1 asks: Which database?") || !strings.Contains(out, "Postgres, SQLite") {
		t.Fatalf("question: %v %q", err, out)
	}
	if _, err := f.run(t, "session", "answer", "sa1", "postgres", "--request", "q1"); err != nil {
		t.Fatal(err)
	}
	if sent := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/side-chats/sa1/inputs/q1/resolve"); len(sent) != 1 || sent[0].body["action"] != "accept" ||
		!reflect.DeepEqual(sent[0].body["content"], map[string]any{"question_1": "Postgres"}) {
		t.Fatalf("question answer %+v", sent)
	}
	if _, err := f.run(t, "session", "interrupt", "s1"); err != nil {
		t.Fatal(err)
	}
	if len(f.find(http.MethodPost, "/orgs/org_team/sessions/s1/interrupt")) != 1 || len(f.find(http.MethodPost, "/orgs/org_team/sessions/s1/side-chats/sa1/interrupt")) != 0 {
		t.Fatalf("a session's interrupt: %+v", f.requests)
	}
	f.requests = nil
	if _, err := f.run(t, "send", "--session", "sa1", "--message", "and tests?"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.run(t, "session", "interrupt", "sa1"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.run(t, "session", "kill", "sa1"); err != nil {
		t.Fatal(err)
	}
	for _, want := range []cloudFakeRequest{{method: http.MethodPost, path: "/orgs/org_team/sessions/s1/side-chats/sa1/messages"},
		{method: http.MethodPost, path: "/orgs/org_team/sessions/s1/side-chats/sa1/interrupt"},
		{method: http.MethodDelete, path: "/orgs/org_team/sessions/s1/side-chats/sa1"}} {
		if len(f.find(want.method, want.path)) != 1 {
			t.Fatalf("no %s %s in %+v", want.method, want.path, f.requests)
		}
	}
}

func TestCloudTaskRequiresAnEligibleDefaultWhenUnspecified(t *testing.T) {
	for _, role := range []string{"worker", "orchestrator"} {
		t.Run(role, func(t *testing.T) {
			f := newCloudFake(t)
			f.projects[0]["config"] = map[string]any{}
			f.providers = `{"providerConnections":[{"provider":"codex","label":"other","validationState":"valid"},{"provider":"agy","label":"default","validationState":"valid"}]}`
			args := []string{"task", "start", "test", "-p", "p1", "--json"}
			if role == "worker" {
				args = append(args, "--worker")
			}
			out, err := f.run(t, args...)
			if ExitCode(err) != 1 || !strings.Contains(out, "connect a coding agent") || len(f.find(http.MethodPost, "/orgs/org_team/sessions")) != 0 {
				t.Fatalf("implicit selection: out=%s err=%v requests=%v", out, err, f.requests)
			}
			f.projects[0]["config"] = map[string]any{role: map[string]any{"agent": "agy"}}
			out, err = f.run(t, args...)
			sent := f.find(http.MethodPost, "/orgs/org_team/sessions")
			if err != nil || len(sent) != 1 || sent[0].body["harness"] != "agy" {
				t.Fatalf("explicit selection: sent=%v out=%s err=%v", sent, out, err)
			}
		})
	}
}

func TestCloudTaskKeepsSelectedHarness(t *testing.T) {
	f := newCloudFake(t)
	f.projects[0]["config"].(map[string]any)["orchestrator"] = map[string]any{"agent": "codex"}
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		if r.Method == http.MethodPost && path == "/orgs/org_team/sessions" && body["harness"] == "codex" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"code":"AGENT_ACCOUNT_SIGNED_OUT","message":"connect codex"}`)
			return true
		}
		return false
	}
	out, err := f.run(t, "task", "start", "plan", "-p", "p1", "--json")
	if ExitCode(err) != 1 || !strings.Contains(out, "AGENT_ACCOUNT_SIGNED_OUT") || !strings.Contains(out, "connect codex") {
		t.Fatalf("configured orchestrator: %s, %v", out, err)
	}
	sent := f.find(http.MethodPost, "/orgs/org_team/sessions")
	if len(sent) != 1 || sent[0].body["harness"] != "codex" || len(f.find(http.MethodGet, "/me/providers")) != 0 {
		t.Fatalf("substituted the connected agent: %+v", f.requests)
	}
}

func TestCloudWorkerPinsSelectionAcrossLostReply(t *testing.T) {
	f := newCloudFake(t)
	first := true
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		if first && r.Method == http.MethodPost && path == "/orgs/org_team/sessions" {
			first = false
			f.projects[0]["config"] = map[string]any{"worker": map[string]any{"agent": "codex"}}
			_, _ = io.WriteString(w, `{"session":`)
			return true
		}
		return false
	}
	out, err := f.run(t, "task", "start", "work", "--worker", "-p", "p1", "--json")
	sent := f.find(http.MethodPost, "/orgs/org_team/sessions")
	if err != nil || len(sent) != 2 || sent[0].key == "" || sent[0].key != sent[1].key || !reflect.DeepEqual(sent[0].body, sent[1].body) || len(f.find(http.MethodGet, "/orgs/org_team/projects/p1")) != 1 {
		t.Fatalf("retry changed the selection: %+v, %s, %v", f.requests, out, err)
	}
	wantOutput(t, out, `"value": "claude-code"`, `"source": "project worker agent"`)
}

func TestSwitchBetweenLocalAndCloudTargets(t *testing.T) {
	f := newCloudFake(t)
	f.sessions["demo-1"] = cloudSessionJSON("demo-1", "p1", "worker", nil)
	srv, calls := switchCommandServer(t, 0, "")
	writeRunFileFor(t, testConfig{runFile: os.Getenv("AO_RUN_FILE")}, srv)
	local := func() {
		t.Helper()
		out, _, err := executeCLIRoot(t, fakeClockDeps(), "session", "switch", "demo-1", "--model", "opus", "--json")
		var result sessionSwitchResult
		if err != nil || json.Unmarshal([]byte(out), &result) != nil || result.Agent != "claude-code" {
			t.Fatalf("local switch: %s %v", out, err)
		}
	}
	local()
	out, err := f.run(t, "session", "switch", "demo-1", "--model", "gpt-5", "--json")
	var result sessionSwitchResult
	if ExitCode(err) != 1 || !strings.Contains(err.Error(), "not available on Orchestrator Cloud") || json.Unmarshal([]byte(out), &result) != nil || result.Agent != "codex" || result.Outcome != "failed" {
		t.Fatalf("cloud switch: %s %v", out, err)
	}
	if _, _, err := executeCLIRoot(t, fakeClockDeps(), "account", "switch", "demo-1", "work", "--host", "cloud", "--wait"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--host") {
		t.Fatalf("cloud account switch: %v", err)
	}
	local()
	if len(calls.switches) != 2 || len(f.find(http.MethodPost, "/orgs/org_team/sessions/demo-1/provider-switch")) != 0 {
		t.Fatalf("local switches=%v, cloud calls=%v", calls.switches, f.requests)
	}
}
