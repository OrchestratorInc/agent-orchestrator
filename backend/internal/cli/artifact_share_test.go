package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/runfile"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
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

	sessionGone    bool
	forgetFailures int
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
	if r.Header.Get("Authorization") != "" && strings.Contains(req.path, "share-links") {
		pattern := "/api/v1/" + req.path
		if strings.HasPrefix(req.path, "sessions/") {
			pattern = "/api/v1/sessions/{sessionId}/share-links"
		} else if r.Method == http.MethodDelete {
			pattern = "/api/v1/share-links/{shareId}"
		}
		if _, ok := access.ActionForRoute(r.Method, pattern); !ok {
			w.WriteHeader(http.StatusForbidden)
			write(map[string]any{"code": "GRANT_REFUSED", "message": "the action catalog has no entry for " + pattern})
			return
		}
	}
	switch {
	case r.Method == http.MethodGet && req.path == "sessions/w1/share-links":
		records := map[string]json.RawMessage{}
		for key, record := range d.records {
			if strings.Contains(key, `"w1"`) {
				records[key] = record
			}
		}
		write(map[string]any{"records": records, "generation": 1})
	case req.path == "access/check":
		write(map[string]any{"action": "session.get", "level": "read", "allowed": true})
	case r.Method == http.MethodDelete && req.path == "sessions/w1":
		write(map[string]any{"ok": true, "sessionId": "w1"})
	case r.Method == http.MethodGet && req.path == "sessions/w1" && !d.sessionGone:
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
	case r.Method == http.MethodDelete && strings.HasPrefix(req.path, "share-links/"):
		if d.forgetFailures > 0 {
			d.forgetFailures--
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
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
	shares  map[string]map[string]any
	grants  map[string]map[string][]map[string]any
	start   map[string]any
	onStart func()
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
			if c.onStart != nil {
				c.onStart()
			}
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
			if replaced && body["privateOnly"] == true && (c.shares[id]["access"] != "restricted" || len(c.list(id)["grants"]) > 0) {
				w.WriteHeader(http.StatusConflict)
				write(map[string]any{"code": "artifact_share_user_shared", "message": "This file's link is public or shared with someone, so only its owner can change it."})
				return true
			}
			if !replaced {
				id = "00000000-0000-4000-8000-000000000001"
				c.shares[id] = map[string]any{"id": id, "viewerUrl": "https://share.example/v/abc", "contentUrl": "https://share.example/c/abc", "access": body["access"]}
				if body["access"] == nil {
					c.shares[id]["access"] = "anyone"
				}
			}
			write(map[string]any{"share": c.shares[id], "replaced": replaced})
		case mine && rest == "/uploads/abort":
			w.WriteHeader(http.StatusNoContent)
		case mine && r.Method == http.MethodDelete && strings.Count(rest, "/") == 1:
			c.shares[strings.TrimPrefix(rest, "/")]["revokedAt"] = "2026-12-14T10:00:00Z"
			w.WriteHeader(http.StatusNoContent)
		case mine && strings.HasSuffix(rest, "/grants") && r.Method == http.MethodGet:
			write(c.list(strings.TrimSuffix(strings.TrimPrefix(rest, "/"), "/grants")))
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
	const id = "00000000-0000-4000-8000-000000000001"

	out, err := runShare(t, "artifact", "share", "proof/index.html", "--json")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `"url": "https://share.example/v/abc"`, `"access": "restricted"`, `"included": 1`, "https://cdn.example/x.js (outside)")
	if feature, _ := cloud.start["feature"].(string); cloud.start["project"] != "p1" || feature != "w1/proof" || cloud.start["shareId"] != nil {
		t.Fatalf("upload start = %v", cloud.start)
	}
	finalize := f.find(http.MethodPost, "/me/artifact-shares/finalize")
	if len(finalize) != 1 || finalize[0].body["access"] != "restricted" || finalize[0].body["privateOnly"] != true || finalize[0].body["emails"] != nil {
		t.Fatalf("finalize = %v", finalize)
	}
	if files, _ := json.Marshal(finalize[0].body["files"]); string(files) != `[{"fileToken":"ft-shot.png"}]` {
		t.Fatalf("page files = %s", files)
	}
	recorded := daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots/snap1/share-record")
	if len(recorded) != 1 || recorded[0].body["artifactId"] != "a1" || recorded[0].body["pageFiles"] != true || recorded[0].body["baseUrl"] != f.url || recorded[0].body["access"] != "restricted" {
		t.Fatalf("share record = %v", recorded)
	}
	if len(daemon.find(http.MethodDelete, "sessions/w1/artifact-snapshots/snap1")) != 1 {
		t.Fatal("the snapshot was not discarded")
	}

	if out, err = runShare(t, "artifact", "share", "proof/index.html"); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Updated proof/index.html: https://share.example/v/abc", "It opens only for you.")
	if cloud.start["shareId"] != id || cloud.start["feature"] != "w1/proof" {
		t.Fatalf("republish did not reuse the link: %v", cloud.start)
	}

	refused := func(want string) {
		t.Helper()
		snapshots := len(daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots"))
		finalizes := len(f.find(http.MethodPost, "/me/artifact-shares/finalize"))
		_, err := runShare(t, "artifact", "share", "proof/index.html")
		var refusal exitError
		if !errors.As(err, &refusal) || refusal.code != exitRefused || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), "only the user can change") {
			t.Fatalf("share of a link the user shared: %v", err)
		}
		if len(daemon.find(http.MethodPost, "sessions/w1/artifact-snapshots")) != snapshots || len(f.find(http.MethodPost, "/me/artifact-shares/finalize")) != finalizes {
			t.Fatal("a refused share uploaded the file")
		}
	}
	cloud.shares[id]["access"] = "anyone"
	refused("opens for anyone with the link")
	cloud.shares[id]["access"] = "restricted"
	cloud.list(id)["grants"] = []map[string]any{{"id": "g1", "email": "dev@acme.co"}}
	refused("opens for dev@acme.co")
	cloud.list(id)["grants"] = nil

	cloud.onStart = func() { cloud.shares[id]["access"] = "anyone" }
	_, err = runShare(t, "artifact", "share", "proof/index.html")
	var refusal exitError
	if !errors.As(err, &refusal) || refusal.code != exitRefused || !strings.Contains(err.Error(), "artifact_share_user_shared") || len(f.find(http.MethodPost, "/me/artifact-shares/finalize")) != 3 || len(f.find(http.MethodPost, "/me/artifact-shares/uploads/abort")) != 1 {
		t.Fatalf("a link made public during the upload got the new file: %v", err)
	}
	cloud.onStart = nil
	cloud.shares[id]["access"] = "restricted"

	out, err = runShare(t, "artifact", "shares")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "proof/index.html", "https://share.example/v/abc", "restricted")

	out, err = runShare(t, "artifact", "unshare", "proof/index.html")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "Unpublished proof/index.html")
	if cloud.shares[id]["revokedAt"] == nil || len(daemon.records) != 0 {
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
	for _, args := range [][]string{
		{"artifact", "share", "", "proof/index.html"},
		{"artifact", "unshare", "  ", "proof/index.html"},
		{"artifact", "shares", ""},
		{"artifact", "share", "proof/index.html", "--access", "anyone"},
		{"artifact", "share", "proof/index.html", "--invite", "dev@acme.co"},
		{"artifact", "share", "proof/index.html", "--uninvite", "dev@acme.co"},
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

func TestArtifactShareIgnoresALinkIDThatMatchesThePath(t *testing.T) {
	f := newCloudFake(t)
	cloud := serveShares(f)
	daemon := newShareDaemon(t)
	t.Setenv("AO_SESSION_ID", "w1")
	const id = "proof/shot.png"
	cloud.shares[id] = map[string]any{"id": id, "viewerUrl": "https://share.example/v/page", "access": "restricted"}
	daemon.records[sessionartifacts.ArtifactRecordKey(f.url, "w1", "a1")] = json.RawMessage(`{"shareId":"` + id + `"}`)
	_, _ = runShare(t, "artifact", "share", "proof/shot.png")
	if cloud.start == nil || cloud.start["shareId"] != nil {
		t.Fatalf("upload = %v, want a new link, not the page's", cloud.start)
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
			if body["privateOnly"] == true && cloud.shares[id] != nil && cloud.shares[id]["access"] != "restricted" {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": "artifact_share_user_shared", "message": "This file's link is public or shared with someone, so only its owner can change it."})
				return true
			}
			if cloud.shares[id] == nil {
				cloud.shares[id] = map[string]any{"id": id, "viewerUrl": "https://share.example/v/cloud", "contentUrl": "https://share.example/c/cloud", "access": body["access"]}
			}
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
	if len(shared) != 1 || shared[0].body["sha256"] != hexSum(page) || shared[0].body["access"] != "restricted" || shared[0].body["privateOnly"] != true {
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
	wantOutput(t, out, "proof/index.html", "https://share.example/v/cloud", "restricted")
	cloud.shares["00000000-0000-4000-8000-000000000002"]["access"] = "anyone"
	if _, err := f.run(t, "artifact", "share", "s1", "proof/index.html"); !strings.Contains(fmt.Sprint(err), "only the user can change") ||
		len(f.find(http.MethodPost, "/orgs/org_team/sessions/s1/artifacts/share")) != 2 {
		t.Fatalf("share of a public Cloud link: %v", err)
	}
	cloud.shares["00000000-0000-4000-8000-000000000002"]["access"] = "restricted"
	if _, err = f.run(t, "artifact", "unshare", "s1", "proof/index.html"); err != nil {
		t.Fatal(err)
	}
	if len(daemon.records) != 0 {
		t.Fatalf("unshare kept the record: %v", daemon.records)
	}

	cloud.shares["00000000-0000-4000-8000-000000000002"] = map[string]any{"id": "00000000-0000-4000-8000-000000000002", "access": "anyone"}
	_, err = f.run(t, "artifact", "share", "s1", "proof/index.html")
	var refusal exitError
	if !errors.As(err, &refusal) || refusal.code != exitRefused || !strings.Contains(err.Error(), "artifact_share_user_shared") {
		t.Fatalf("share of a public Cloud link this machine has no record of: %v", err)
	}
}

func TestArtifactShareOnAHostedDaemonNeedsNoLogin(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "w1")
	var mu sync.Mutex
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.RequestURI())
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/sessions/w1/artifact-shares":
			_, _ = w.Write([]byte(`{"session":"w1","path":"proof/index.html","url":"https://share.example/v/abc","shareId":"s1","access":"restricted"}`))
		case "GET /api/v1/sessions/w1/artifact-shares":
			_, _ = w.Write([]byte(`{"shares":[{"path":"proof/index.html","url":"https://share.example/v/abc","shareId":"s1","access":"restricted","invited":[]}]}`))
		case "DELETE /api/v1/sessions/w1/artifact-shares":
			_, _ = w.Write([]byte(`{"path":"proof/index.html","shareId":"s1","url":"https://share.example/v/abc"}`))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(srv.Close)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"artifact", "share", "proof/index.html"}, "Published proof/index.html: https://share.example/v/abc"},
		{[]string{"artifact", "shares"}, "proof/index.html  https://share.example/v/abc  restricted"},
		{[]string{"artifact", "unshare", "proof/index.html"}, "Unpublished proof/index.html; https://share.example/v/abc no longer opens."},
	} {
		if out, err := runShare(t, tc.args...); err != nil || !strings.Contains(out, tc.want) {
			t.Fatalf("%v: %q (%v), want %q", tc.args, out, err, tc.want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for _, want := range []string{"POST /api/v1/sessions/w1/artifact-shares", "GET /api/v1/sessions/w1/artifact-shares", "DELETE /api/v1/sessions/w1/artifact-shares?path=proof%2Findex.html"} {
		if !slices.Contains(calls, want) {
			t.Fatalf("calls = %q, want %s", calls, want)
		}
	}
}

func TestCloudOnlyCommandsNeedAHostedDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "w1")
	poll := repoRequestPoll
	repoRequestPoll = 0
	t.Cleanup(func() { repoRequestPoll = poll })
	commands := [][]string{{"secrets"}, {"skills", "list"}, {"skills", "fetch", "review"}, {"skills", "save", "my-skill"},
		{"repo-request", "o/r", "--wait"}, {"repo-request", "o/r", "--wait", "--json"}, {"worker", "pause", "child-1"}}
	for _, args := range commands {
		if _, _, err := executeCLI(t, Deps{}, args...); err == nil || !strings.Contains(err.Error(), "works only in an Orchestrator Cloud session") {
			t.Fatalf("%v outside Cloud: %v", args, err)
		}
	}

	var mu sync.Mutex
	var calls []string
	bodies := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path)
		bodies[r.Method+" "+r.URL.Path] = string(raw)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/sessions/w1/secrets":
			_, _ = w.Write([]byte(`{"secrets":[{"name":"GH","mode":"proxy","placeholder":"ao-secret-GH","use":"base URL http://relay/GH/api.github.com"}],"note":"A proxy secret's value never reaches this machine."}`))
		case "GET /api/v1/sessions/w2/secrets":
			_, _ = w.Write([]byte(`{"secrets":[],"note":"n","withheld":"This session gets no secrets."}`))
		case "GET /api/v1/sessions/w1/personal-skills":
			_, _ = w.Write([]byte(`{"skills":[{"folder":"review","preload":true,"description":"Reviews\n  code"}]}`))
		case "POST /api/v1/sessions/w1/personal-skills/review/fetch":
			_, _ = w.Write([]byte(`{"path":"/home/u/.claude/skills/review"}`))
		case "POST /api/v1/sessions/w1/personal-skills":
			_, _ = w.Write([]byte(`{"name":"My skill","files":2,"folder":"my-skill"}`))
		case "POST /api/v1/sessions/w1/repo-requests":
			_, _ = w.Write([]byte(`{"id":"rr1","repository":"o/r","status":"pending","message":"asked"}`))
		case "POST /api/v1/sessions/w3/repo-requests":
			_, _ = w.Write([]byte(`{"id":"rr3","repository":"o/r","status":"pending","message":"asked"}`))
		case "GET /api/v1/sessions/w3/repo-requests/rr3":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"forbidden","code":"GRANT_REFUSED","message":"outside this grant"}`))
		case "GET /api/v1/sessions/w1/repo-requests/rr1":
			_, _ = w.Write([]byte(`{"id":"rr1","repository":"o/r","status":"approved","message":"Checked out o/r at /w/r"}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(srv.Close)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true}); err != nil {
		t.Fatal(err)
	}
	wants := []string{"GH    proxy  ao-secret-GH  base URL http://relay/GH/api.github.com", "review  yes        Reviews code",
		"/home/u/.claude/skills/review", `saved My skill (2 files) to your skill library as "my-skill"`,
		"Waiting for the project's owner to decide on o/r...\nChecked out o/r at /w/r", `"status": "approved"`, "worker child-1 pausing"}
	for i, args := range commands {
		if out, _, err := executeCLI(t, Deps{}, args...); err != nil || !strings.Contains(out, wants[i]) {
			t.Fatalf("%v: %q (%v), want %q", args, out, err, wants[i])
		}
	}
	t.Setenv("AO_SESSION_ID", "w3")
	if _, _, err := executeCLI(t, Deps{}, "repo-request", "o/r", "--wait"); err == nil || ExitCode(err) == exitTimedOut || !strings.Contains(err.Error(), "outside this grant") {
		t.Fatalf("refused status check: %v (exit %d), want the refusal at once", err, ExitCode(err))
	}
	t.Setenv("AO_SESSION_ID", "w2")
	if out, _, err := executeCLI(t, Deps{}, "secrets"); err != nil || out != "This session gets no secrets.\n" {
		t.Fatalf("withheld secrets: %q (%v)", out, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Contains(calls, "POST /api/v1/sessions/child-1/pause") || !slices.Contains(calls, "GET /api/v1/sessions/w1/repo-requests/rr1") {
		t.Fatalf("calls = %q", calls)
	}
	var save struct{ Folder, Dir string }
	if got := bodies["POST /api/v1/sessions/w1/personal-skills"]; json.Unmarshal([]byte(got), &save) != nil || save.Folder != "" || !filepath.IsAbs(save.Dir) {
		t.Fatalf("save body = %s, want an absolute dir", got)
	}
}
