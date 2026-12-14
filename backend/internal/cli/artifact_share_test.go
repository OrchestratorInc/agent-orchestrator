package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

func hexSum(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

type shareDaemonFake struct {
	mu       sync.Mutex
	records  map[string]json.RawMessage
	requests []cloudFakeRequest
	uploaded map[string]bool
}

func newShareDaemon(t *testing.T) *shareDaemonFake {
	t.Helper()
	d := &shareDaemonFake{records: map[string]json.RawMessage{}, uploaded: map[string]bool{}}
	srv := httptest.NewServer(http.HandlerFunc(d.serve))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, testConfig{runFile: os.Getenv("AO_RUN_FILE"), dataDir: os.Getenv("AO_DATA_DIR")}, srv)
	return d
}

func (d *shareDaemonFake) serve(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	defer d.mu.Unlock()
	req := cloudFakeRequest{method: r.Method, path: strings.TrimPrefix(r.URL.Path, "/api/v1/")}
	_ = json.NewDecoder(r.Body).Decode(&req.body)
	d.requests = append(d.requests, req)
	write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	snapshot := func() map[string]any {
		uploads := []map[string]any{}
		for file := range d.uploaded {
			uploads = append(uploads, map[string]any{"file": file, "partSize": 8, "parts": []map[string]any{{"partNumber": 1, "state": "done", "etag": "etag-" + file}}})
		}
		return map[string]any{"snapshot": map[string]any{
			"id": "snap1", "path": "proof/index.html", "name": "index.html", "size": 30, "sha256": hexSum("page"),
			"files":   []map[string]any{{"path": "shot.png", "artifactPath": "proof/shot.png", "size": 3, "sha256": hexSum("png")}},
			"skipped": []map[string]any{{"reference": "https://cdn.example/x.js", "reason": "outside"}},
			"uploads": uploads,
		}}
	}
	switch {
	case req.path == "access/check":
		write(map[string]any{"action": "session.get", "level": "read", "allowed": true})
	case r.Method == http.MethodGet && req.path == "sessions/w1":
		write(map[string]any{"session": map[string]any{"id": "w1", "projectId": "p1", "artifactFiles": []map[string]any{
			{"id": "a1", "path": "proof/index.html", "name": "index.html", "kind": "html"},
			{"id": "a2", "path": "proof/shot.png", "name": "shot.png", "kind": "file"},
		}}})
	case r.Method == http.MethodGet && req.path == "share-links":
		write(map[string]any{"records": d.records, "generation": 1})
	case r.Method == http.MethodPut && req.path == "share-links":
		record, _ := json.Marshal(req.body["record"])
		if from, _ := req.body["from"].(string); from != req.body["key"] {
			delete(d.records, from)
		}
		d.records[req.body["key"].(string)] = record
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPost && req.path == "share-links/adopt":
		from, to := req.body["from"].(string), req.body["to"].(string)
		if record, ok := d.records[from]; ok {
			d.records[to] = record
			delete(d.records, from)
		}
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPost && req.path == "share-links/access":
		for key, raw := range d.records {
			var record map[string]any
			_ = json.Unmarshal(raw, &record)
			if record["shareId"] == req.body["shareId"] {
				record["access"] = req.body["access"]
				d.records[key], _ = json.Marshal(record)
			}
		}
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodDelete && strings.HasPrefix(req.path, "share-links/"):
		id := strings.TrimPrefix(req.path, "share-links/")
		for key, raw := range d.records {
			var record map[string]any
			_ = json.Unmarshal(raw, &record)
			if record["shareId"] == id {
				delete(d.records, key)
			}
		}
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPost && req.path == "sessions/w1/artifact-snapshots":
		clear(d.uploaded)
		write(snapshot())
	case r.Method == http.MethodGet && req.path == "sessions/w1/artifact-snapshots/snap1":
		write(snapshot())
	case r.Method == http.MethodDelete && req.path == "sessions/w1/artifact-snapshots/snap1":
		w.WriteHeader(http.StatusNoContent)
	case req.path == "sessions/w1/artifact-snapshots/snap1/part-hashes":
		write(map[string]any{"parts": []map[string]any{{"partNumber": 1, "sha256": hexSum(req.body["file"].(string))}}})
	case req.path == "sessions/w1/artifact-snapshots/snap1/uploads":
		file, _ := req.body["file"].(string)
		d.uploaded[file] = true
		write(snapshot())
	case req.path == "sessions/w1/artifact-snapshots/snap1/share-record":
		key := sessionartifacts.ArtifactRecordKey(req.body["baseUrl"].(string), "w1", req.body["artifactId"].(string))
		d.records[key], _ = json.Marshal(map[string]any{"shareId": req.body["shareId"], "url": req.body["url"], "access": req.body["access"]})
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func (d *shareDaemonFake) find(method, path string) []cloudFakeRequest {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []cloudFakeRequest
	for _, req := range d.requests {
		if req.method == method && req.path == path {
			out = append(out, req)
		}
	}
	return out
}

// shareCloud serves the person's share-link routes the way Orchestrator Cloud does.
type shareCloud struct {
	shares map[string]map[string]any
	grants map[string]map[string][]map[string]any
	start  map[string]any
}

func serveShares(f *cloudFake) *shareCloud {
	c := &shareCloud{shares: map[string]map[string]any{}, grants: map[string]map[string][]map[string]any{}}
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		rest, mine := strings.CutPrefix(path, "/me/artifact-shares")
		switch {
		case mine && rest == "" && r.Method == http.MethodGet:
			list := []map[string]any{}
			for _, share := range c.shares {
				list = append(list, share)
			}
			write(map[string]any{"shares": list, "limit": 10, "used": len(list)})
		case mine && rest == "/uploads":
			c.start = body
			write(map[string]any{"uploadToken": "up-main", "partSize": 8, "partCount": 1})
		case mine && rest == "/uploads/files" && body["path"] == "":
			w.WriteHeader(http.StatusBadRequest)
		case mine && rest == "/uploads/files":
			write(map[string]any{"uploadToken": "up-" + body["path"].(string), "partSize": 8, "partCount": 1})
		case mine && rest == "/uploads/parts":
			write(map[string]any{"parts": []map[string]any{{"partNumber": 1, "method": "PUT", "url": "https://storage.example/part", "size": 8}}})
		case mine && rest == "/uploads/files/complete":
			write(map[string]any{"fileToken": "ft-" + strings.TrimPrefix(body["uploadToken"].(string), "up-")})
		case mine && rest == "/finalize":
			id, _ := c.start["shareId"].(string)
			replaced := id != ""
			if !replaced {
				id = "00000000-0000-4000-8000-000000000001"
				c.shares[id] = map[string]any{"id": id, "viewerUrl": "https://share.example/v/abc", "contentUrl": "https://share.example/c/abc", "access": body["access"]}
				if body["access"] == nil {
					c.shares[id]["access"] = "anyone"
				}
			}
			write(map[string]any{"share": c.shares[id], "replaced": replaced})
		case mine && r.Method == http.MethodPatch:
			share := c.shares[strings.TrimPrefix(rest, "/")]
			share["access"] = body["access"]
			write(share)
		case mine && r.Method == http.MethodDelete && strings.Count(rest, "/") == 1:
			c.shares[strings.TrimPrefix(rest, "/")]["revokedAt"] = "2026-12-14T10:00:00Z"
			w.WriteHeader(http.StatusNoContent)
		case mine && strings.HasSuffix(rest, "/grants") && r.Method == http.MethodPost:
			id := strings.TrimSuffix(strings.TrimPrefix(rest, "/"), "/grants")
			grants := c.list(id)
			for _, email := range body["emails"].([]any) {
				grants["grants"] = append(grants["grants"], map[string]any{"id": "g-" + email.(string), "email": email})
			}
			for _, team := range body["teamIds"].([]any) {
				grants["teams"] = append(grants["teams"], map[string]any{"id": "gt-" + team.(string), "teamId": team, "name": "Design", "orgId": body["orgId"]})
			}
			write(grants)
		case mine && strings.HasSuffix(rest, "/grants") && r.Method == http.MethodGet:
			write(c.list(strings.TrimSuffix(strings.TrimPrefix(rest, "/"), "/grants")))
		case mine && strings.Contains(rest, "/grants/") && r.Method == http.MethodDelete:
			id, grant, _ := strings.Cut(strings.TrimPrefix(rest, "/"), "/grants/")
			grants := c.list(id)
			grants["grants"] = slices.DeleteFunc(grants["grants"], func(g map[string]any) bool { return g["id"] == grant })
			w.WriteHeader(http.StatusNoContent)
		case path == "/orgs/org_team/teams":
			write(map[string]any{"teams": []map[string]any{{"id": "team-1", "name": "Design"}}})
		default:
			return false
		}
		return true
	}
	return c
}

func (c *shareCloud) list(id string) map[string][]map[string]any {
	if c.grants[id] == nil {
		c.grants[id] = map[string][]map[string]any{"grants": {}, "teams": {}, "workspaces": {}}
	}
	return c.grants[id]
}

func runShare(t *testing.T, args ...string) (string, error) {
	t.Helper()
	out, _, err := executeCLI(t, (&fakeClock{}).deps(), args...)
	if strings.Contains(out, "access-") {
		t.Fatalf("output leaks a credential: %q", out)
	}
	return out, err
}

func TestArtifactShareFromALocalSession(t *testing.T) {
	f := newCloudFake(t)
	cloud := serveShares(f)
	daemon := newShareDaemon(t)
	t.Setenv("AO_SESSION_ID", "w1")

	out, err := runShare(t, "artifact", "share", "proof/index.html", "--json")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `"url": "https://share.example/v/abc"`, `"access": "anyone"`, `"included": 1`, "https://cdn.example/x.js (outside)")
	if cloud.start["project"] != "p1" || cloud.start["feature"] != "w1/proof" || cloud.start["shareId"] != nil {
		t.Fatalf("upload start = %v", cloud.start)
	}
	finalize := f.find(http.MethodPost, "/me/artifact-shares/finalize")
	if len(finalize) != 1 || finalize[0].body["access"] != nil {
		t.Fatalf("finalize = %v", finalize)
	}
	if files, _ := json.Marshal(finalize[0].body["files"]); string(files) != `[{"fileToken":"ft-shot.png"}]` {
		t.Fatalf("page files = %s", files)
	}
	recorded := daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots/snap1/share-record")
	if len(recorded) != 1 || recorded[0].body["artifactId"] != "a1" || recorded[0].body["pageFiles"] != true || recorded[0].body["baseUrl"] != f.url {
		t.Fatalf("share record = %v", recorded)
	}
	if len(daemon.find(http.MethodDelete, "sessions/w1/artifact-snapshots/snap1")) != 1 {
		t.Fatal("the snapshot was not discarded")
	}

	if out, err = runShare(t, "artifact", "share", "proof/index.html"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Updated proof/index.html: https://share.example/v/abc")
	if cloud.start["shareId"] != "00000000-0000-4000-8000-000000000001" {
		t.Fatalf("republish did not reuse the link: %v", cloud.start)
	}

	out, err = runShare(t, "artifact", "share", "proof/index.html", "--access", "restricted", "--invite", "dev@acme.co", "--invite", "team:design")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Changed who proof/index.html opens for: https://share.example/v/abc", "It opens for you and dev@acme.co, team:Design.")
	if finalize := f.find(http.MethodPost, "/me/artifact-shares/finalize"); len(finalize) != 2 || len(daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots")) != 2 {
		t.Fatalf("changing who a link opens for published the file again: %d finalizes", len(finalize))
	}
	if patch := f.find(http.MethodPatch, "/me/artifact-shares/00000000-0000-4000-8000-000000000001"); len(patch) != 1 || patch[0].body["access"] != "restricted" {
		t.Fatalf("access change = %v", patch)
	}
	grants := f.find(http.MethodPost, "/me/artifact-shares/00000000-0000-4000-8000-000000000001/grants")
	if len(grants) != 1 || grants[0].body["orgId"] != "org_team" {
		t.Fatalf("grants = %v", grants)
	}
	if access := daemon.find(http.MethodPost, "share-links/access"); len(access) != 1 || access[0].body["access"] != "restricted" {
		t.Fatalf("access record = %v", access)
	}

	if out, err = runShare(t, "artifact", "share", "proof/index.html", "--uninvite", "dev@acme.co"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "It opens for you and team:Design.")
	if _, err = runShare(t, "artifact", "share", "proof/index.html", "--uninvite", "nobody@acme.co"); err == nil || !strings.Contains(err.Error(), "not shared with nobody@acme.co") {
		t.Fatalf("uninvite a stranger: %v", err)
	}

	out, err = runShare(t, "artifact", "shares")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "proof/index.html", "https://share.example/v/abc", "restricted", "team:Design")

	out, err = runShare(t, "artifact", "unshare", "proof/index.html")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Unpublished proof/index.html")
	if cloud.shares["00000000-0000-4000-8000-000000000001"]["revokedAt"] == nil || len(daemon.records) != 0 {
		t.Fatalf("unshare left the link: %v %v", cloud.shares, daemon.records)
	}
	if out, err = runShare(t, "artifact", "shares"); err != nil || !strings.Contains(out, "w1 has no share links") {
		t.Fatalf("shares after unshare: %v %q", err, out)
	}
}

func TestArtifactShareStaysInItsOwnSession(t *testing.T) {
	f := newCloudFake(t)
	serveShares(f)
	daemon := newShareDaemon(t)
	t.Setenv("AO_SESSION_ID", "w1")
	for _, args := range [][]string{
		{"artifact", "share", "w2", "report.html"},
		{"artifact", "unshare", "w2", "report.html"},
		{"artifact", "shares", "w2"},
	} {
		_, err := runShare(t, args...)
		var refused exitError
		if !errors.As(err, &refused) || refused.code != exitRefused || !strings.Contains(err.Error(), "only its own session") {
			t.Fatalf("%v: %v", args, err)
		}
	}
	if _, err := runShare(t, "artifact", "share", "report.html", "--access", "public"); err == nil || !strings.Contains(err.Error(), "anyone or restricted") {
		t.Fatalf("bad access: %v", err)
	}
	for _, args := range [][]string{
		{"artifact", "share", "proof/index.html", "--invite", "not an email"},
		{"artifact", "share", "proof/index.html", "--uninvite", "not an email"},
		{"artifact", "share", "../w2/report.html"},
		{"artifact", "share", "proof/../.."},
	} {
		var usage usageError
		if _, err := runShare(t, args...); !errors.As(err, &usage) {
			t.Fatalf("%v: %v", args, err)
		}
	}
	if len(daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots")) != 0 || len(f.find(http.MethodPost, "/me/artifact-shares/uploads")) != 0 {
		t.Fatal("a refused share published")
	}

	key := sessionartifacts.ArtifactRecordKey(f.url, "w1", "a1")
	daemon.records[key] = json.RawMessage(`{"shareId":"someone-elses","url":"https://share.example/v/other"}`)
	_, err := runShare(t, "artifact", "unshare", "proof/index.html")
	var refused exitError
	if !errors.As(err, &refused) || refused.code != exitRefused || daemon.records[key] == nil {
		t.Fatalf("unshare of another account's link: %v, record %s", err, daemon.records[key])
	}
	if len(f.find(http.MethodDelete, "/me/artifact-shares/someone-elses")) != 0 {
		t.Fatal("unshare deleted another account's link")
	}
	if _, _, err := executeCLI(t, (&fakeClock{}).deps(), "artifact", "unshare", "proof/index.html", "--dry-run"); !errors.As(err, &refused) {
		t.Fatalf("a dry run allowed unsharing another account's link: %v", err)
	}
}

func TestArtifactShareDryRunChangesNothing(t *testing.T) {
	f := newCloudFake(t)
	serveShares(f)
	daemon := newShareDaemon(t)
	t.Setenv("AO_SESSION_ID", "w1")
	_, _, err := executeCLI(t, (&fakeClock{}).deps(), "artifact", "share", "proof/index.html", "--dry-run")
	var dry dryRunResult
	if !errors.As(err, &dry) || !dry.allowed {
		t.Fatalf("dry run: %v", err)
	}
	if len(daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots")) != 0 || len(f.find(http.MethodPost, "/me/artifact-shares/uploads")) != 0 {
		t.Fatal("a dry run started an upload")
	}
}

func TestArtifactShareOnCloud(t *testing.T) {
	f := newCloudFake(t)
	cloud := serveShares(f)
	daemon := newShareDaemon(t)
	page := `<img src="shot.png"><img src="gone.png"><script src="../up.js"></script>`
	f.sessions["s1"] = cloudSessionJSON("s1", "p1", "worker", nil)
	f.files["proof/index.html"] = page
	inner := f.extra
	f.extra = func(w http.ResponseWriter, r *http.Request, path string, body map[string]any) bool {
		switch {
		case r.Method == http.MethodGet && path == "/orgs/org_team/sessions/s1/artifacts":
			_ = json.NewEncoder(w).Encode(map[string]any{"artifacts": []map[string]any{
				{"id": "c1", "path": "proof/index.html", "size": len(page), "sha256": hexSum(page)},
				{"path": "proof/shot.png", "size": 3, "sha256": hexSum("png")},
				{"path": "up.js", "size": 3, "sha256": hexSum("js")},
			}})
		case path == "/orgs/org_team/sessions/s1/artifacts/share":
			id := "00000000-0000-4000-8000-000000000002"
			cloud.shares[id] = map[string]any{"id": id, "viewerUrl": "https://share.example/v/cloud", "contentUrl": "https://share.example/c/cloud", "access": "anyone"}
			_ = json.NewEncoder(w).Encode(map[string]any{"share": cloud.shares[id], "replaced": false,
				"pageFiles": map[string]any{"included": 1, "missing": []string{}, "refusedVideos": []string{}, "tooLargeVideos": []string{}}})
		default:
			return inner(w, r, path, body)
		}
		return true
	}

	out, err := f.run(t, "artifact", "share", "s1", "proof/index.html")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Published proof/index.html: https://share.example/v/cloud", "Files the page uses that went with it: 1.", "gone.png (missing)")
	shared := f.find(http.MethodPost, "/orgs/org_team/sessions/s1/artifacts/share")
	if len(shared) != 1 || shared[0].body["sha256"] != hexSum(page) {
		t.Fatalf("share = %v", shared)
	}
	if files, _ := json.Marshal(shared[0].body["files"]); string(files) != `[{"artifactPath":"proof/shot.png","path":"shot.png","sha256":"`+hexSum("png")+`"}]` {
		t.Fatalf("page files = %s", files)
	}
	pathKey := sessionartifacts.ShareRecordKey(f.url, "cloud:org_team/s1", "proof/index.html")
	key := sessionartifacts.ArtifactRecordKey(f.url, "cloud:org_team/s1", "c1")
	daemon.records[pathKey] = json.RawMessage(`{"shareId":"00000000-0000-4000-8000-000000000002"}`)
	if _, err := f.run(t, "artifact", "share", "s1", "proof/index.html"); err != nil {
		t.Fatal(err)
	}
	if put := daemon.find(http.MethodPut, "share-links"); len(put) != 2 || put[1].body["from"] != pathKey || daemon.records[pathKey] != nil {
		t.Fatalf("the record was not moved to the artifact's ID: %v", daemon.records)
	}
	var record sessionartifacts.ShareRecord
	if err := json.Unmarshal(daemon.records[key], &record); err != nil || record.ShareID != "00000000-0000-4000-8000-000000000002" || record.Fingerprint != hexSum(page) ||
		record.PageFiles["proof/shot.png"] != hexSum("png") || record.PageFiles["proof/gone.png"] != "" {
		t.Fatalf("record %s = %+v (%v); have %v", key, record, err, daemon.records)
	}

	out, err = f.run(t, "artifact", "shares", "s1")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "proof/index.html", "https://share.example/v/cloud", "anyone")
	if _, err = f.run(t, "artifact", "unshare", "s1", "proof/index.html"); err != nil {
		t.Fatal(err)
	}
	if len(daemon.records) != 0 {
		t.Fatalf("unshare kept the record: %v", daemon.records)
	}
}
