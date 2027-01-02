package controllers_test

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
	previewutil "github.com/OrchestratorInc/agent-orchestrator/backend/internal/preview"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/renderpage"
)

func TestArtifactFileRemoteCompressionPreservesRangesAndValidators(t *testing.T) {
	body := `{"values":[` + strings.Repeat(`"scratch",`, 100) + `"last"]}`
	local, _ := artifactFileServer(t, map[string]string{"data.json": body})
	remote := httpd.NewMobileLAN(local.Config.Handler, "h_scratch", 0, nil, nil)
	remote.SetPasswordHash(mobilebridge.HashPassword("test-password"))
	port, err := remote.StartLoopback(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = remote.Stop(context.Background()) })
	transport := &http.Transport{DisableCompression: true}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	url := fmt.Sprintf("http://127.0.0.1:%d/api/v1/sessions/ao-1/artifact-files/data.json", port)
	identity, _ := getArtifactFile(t, local, "data.json", "")
	strongETag := identity.Header.Get("ETag")
	if !strings.HasPrefix(strongETag, `"`) {
		t.Fatalf("fixture ETag=%q, want a strong validator", strongETag)
	}
	for _, tc := range []struct {
		name, accept, byteRange, ifRange, ifNoneMatch string
		status                                        int
		encoding, etag, contentRange, wantBody        string
	}{
		{"identity", "identity", "", "", "", 200, "", strongETag, "", body},
		{"gzip", "gzip", "", "", "", 200, "gzip", "W/" + strongETag, "", body},
		{"deflate", "deflate", "", "", "", 200, "deflate", "W/" + strongETag, "", body},
		{"gzip_range", "gzip", "bytes=0-99", "", "", 206, "", strongETag, fmt.Sprintf("bytes 0-99/%d", len(body)), body[:100]},
		{"deflate_range", "deflate", "bytes=0-99", "", "", 206, "", strongETag, fmt.Sprintf("bytes 0-99/%d", len(body)), body[:100]},
		{"matching_if_range", "gzip", "bytes=0-99", strongETag, "", 206, "", strongETag, fmt.Sprintf("bytes 0-99/%d", len(body)), body[:100]},
		{"mismatched_if_range", "gzip", "bytes=0-99", `"stale"`, "", 200, "", strongETag, "", body},
		{"weak_if_range", "deflate", "bytes=0-99", "W/" + strongETag, "", 200, "", strongETag, "", body},
		{"weak_revalidation", "gzip", "", "", "W/" + strongETag, 304, "", "W/" + strongETag, "", ""},
		{"deflate_revalidation", "deflate", "", "", "W/" + strongETag, 304, "", "W/" + strongETag, "", ""},
		{"strong_revalidation", "gzip", "", "", strongETag, 304, "", "W/" + strongETag, "", ""},
		{"list_revalidation", "gzip", "", "", `"stale", W/` + strongETag, 304, "", "W/" + strongETag, "", ""},
		{"wildcard_revalidation", "gzip", "", "", "*", 304, "", "W/" + strongETag, "", ""},
		{"identity_revalidation", "identity", "", "", "W/" + strongETag, 304, "", strongETag, "", ""},
		{"rejected_compression_revalidation", "gzip;q=0, deflate;q=0", "", "", "W/" + strongETag, 304, "", strongETag, "", ""},
		{"range_revalidation", "gzip", "bytes=0-99", "", "W/" + strongETag, 304, "", strongETag, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, url, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer test-password")
			req.Header.Set("Accept-Encoding", tc.accept)
			req.Header.Set("Range", tc.byteRange)
			req.Header.Set("If-Range", tc.ifRange)
			req.Header.Set("If-None-Match", tc.ifNoneMatch)
			response, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			if response.StatusCode != tc.status {
				t.Fatalf("status=%d, want %d", response.StatusCode, tc.status)
			}
			for name, want := range map[string]string{"Content-Encoding": tc.encoding, "ETag": tc.etag, "Content-Range": tc.contentRange} {
				if got := response.Header.Get(name); got != want {
					t.Errorf("%s=%q, want %q", name, got, want)
				}
			}
			if !strings.Contains(strings.ToLower(strings.Join(response.Header.Values("Vary"), ",")), "accept-encoding") {
				t.Errorf("Vary=%q, missing Accept-Encoding", response.Header.Values("Vary"))
			}
			if tc.status == http.StatusPartialContent && response.ContentLength != 100 {
				t.Errorf("partial Content-Length=%d, want100", response.ContentLength)
			}
			var decoded io.Reader = response.Body
			switch tc.encoding {
			case "gzip":
				reader, err := gzip.NewReader(response.Body)
				if err != nil {
					t.Fatal(err)
				}
				defer reader.Close()
				decoded = reader
			case "deflate":
				reader, err := zlib.NewReader(response.Body)
				if err != nil {
					t.Fatal(err)
				}
				defer reader.Close()
				decoded = reader
			}
			got, err := io.ReadAll(decoded)
			if err != nil || string(got) != tc.wantBody {
				t.Fatalf("file body changed: bytes=%d err=%v", len(got), err)
			}
		})
	}
}

// artifactFileServer serves session ao-1 with the given artifact files.
func artifactFileServer(t *testing.T, files map[string]string) (*httptest.Server, string) {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		file := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.ArtifactDir = dir
	svc.sessions["ao-1"] = s
	return newSessionTestServer(t, svc), dir
}

func getArtifactFile(t *testing.T, srv *httptest.Server, rawPath, ifNoneMatch string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/artifact-files/"+rawPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	if ifNoneMatch != "" {
		req.Header.Set("If-None-Match", ifNoneMatch)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, string(body)
}

func wantSandboxHeaders(t *testing.T, resp *http.Response, contentType string) {
	t.Helper()
	for header, want := range map[string]string{
		"Content-Security-Policy": "sandbox allow-scripts allow-forms; worker-src 'none'",
		"Content-Type":            contentType,
		"X-Content-Type-Options":  "nosniff",
		"Referrer-Policy":         "no-referrer",
		"Cache-Control":           "private, no-cache",
	} {
		if got := resp.Header.Get(header); got != want {
			t.Errorf("%s = %q, want %q", header, got, want)
		}
	}
}

func TestArtifactFileRouteServesAPageSandboxedWithTheBootstrap(t *testing.T) {
	srv, _ := artifactFileServer(t, map[string]string{"report/index.html": "<p>report</p>"})

	resp, body := getArtifactFile(t, srv, "report/index.html", "")
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `<style id="ao-theme">`) || !strings.HasSuffix(body, "<p>report</p>") {
		t.Fatalf("status=%d body=%.200q", resp.StatusCode, body)
	}
	wantSandboxHeaders(t, resp, "text/html; charset=utf-8")
	// The ETag names the bootstrap and the file's size and modification time,
	// all known before the file is read.
	etag := resp.Header.Get("ETag")
	if want := `"` + renderpage.Version + "-" + strconv.Itoa(len("<p>report</p>")) + "-"; !strings.HasPrefix(etag, want) {
		t.Fatalf("ETag = %q, want %s<mtime>\"", etag, want)
	}
	if again, _ := getArtifactFile(t, srv, "report/index.html", etag); again.StatusCode != http.StatusNotModified {
		t.Fatalf("If-None-Match: %s = %d, want 304", etag, again.StatusCode)
	}

	source, body := getArtifactFile(t, srv, "report/index.html?source=1", "")
	if source.StatusCode != http.StatusOK || body != "<p>report</p>" {
		t.Fatalf("source: status=%d body=%q, want the raw page", source.StatusCode, body)
	}
	wantSandboxHeaders(t, source, "text/plain; charset=utf-8")
}

func TestArtifactFileRouteServesTheFilesNextToAPage(t *testing.T) {
	srv, _ := artifactFileServer(t, map[string]string{
		"report/index.html":      `<img src="chart (1).png">`,
		"report/chart (1).png":   "\x89PNG\r\n",
		"report/notes.unknownxt": "x",
	})

	// A browser resolves the page's relative link with the space escaped and
	// the parentheses as they are.
	resp, body := getArtifactFile(t, srv, "report/chart%20(1).png", "")
	if resp.StatusCode != http.StatusOK || body != "\x89PNG\r\n" {
		t.Fatalf("status=%d body=%q", resp.StatusCode, body)
	}
	wantSandboxHeaders(t, resp, "image/png")
	etag := resp.Header.Get("ETag")
	if !strings.HasPrefix(etag, `"6-`) || strings.Contains(etag, renderpage.Version) {
		t.Fatalf("ETag = %q, want the file's size and modification time alone", etag)
	}
	if again, _ := getArtifactFile(t, srv, "report/chart%20%281%29.png", etag); again.StatusCode != http.StatusNotModified {
		t.Fatalf("If-None-Match: %s = %d, want 304", etag, again.StatusCode)
	}

	unknown, _ := getArtifactFile(t, srv, "report/notes.unknownxt", "")
	wantSandboxHeaders(t, unknown, "application/octet-stream")
}

// recordOnlySessionService fails a read of the session's full model.
type recordOnlySessionService struct{ *fakeSessionService }

func (s recordOnlySessionService) Get(context.Context, domain.SessionID) (domain.Session, error) {
	return domain.Session{}, errors.New("full session read")
}

func (s recordOnlySessionService) ArtifactSession(context.Context, domain.SessionID) (domain.Session, bool, error) {
	return domain.Session{}, false, errors.New("full session read")
}

func (s recordOnlySessionService) ArtifactRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, err := s.GetRecord(ctx, id)
	return rec, false, err
}

func TestVideoFilesStreamWithoutTheSessionReadModel(t *testing.T) {
	const size = attachmentstore.MaxFileBytes + 1<<20
	root := t.TempDir()
	for _, name := range []string{"clip.mp4", "clip.mov", "clip.M4V", "page.html"} {
		file, err := os.Create(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		err = file.Truncate(size)
		if err == nil {
			_, err = file.WriteAt([]byte("tail"), size-4)
		}
		if closeErr := file.Close(); err != nil || closeErr != nil {
			t.Fatal(err, closeErr)
		}
	}
	svc := newFakeSessionService()
	sess := svc.sessions["ao-1"]
	sess.Metadata = domain.SessionMetadata{ArtifactDir: root, WorkspacePath: root}
	svc.sessions["ao-1"] = sess
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Sessions: recordOnlySessionService{svc}}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	inline, err := previewutil.InlineArtifactFileURL(srv.URL, "ao-1", "clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	artifact, err := previewutil.ArtifactFileURL(srv.URL, "ao-1", "clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	request := func(method, target string, headers map[string]string) (*http.Response, string) {
		t.Helper()
		u, err := url.Parse(target)
		if err != nil {
			t.Fatal(err)
		}
		host := u.Host
		u.Host = strings.TrimPrefix(srv.URL, "http://")
		req, err := http.NewRequest(method, u.String(), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = host
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp, string(body)
	}

	api := srv.URL + "/api/v1/sessions/ao-1"
	tail := fmt.Sprintf("bytes=%d-", size-4)
	for _, target := range []string{
		api + "/artifact-files/clip.mp4",
		api + "/preview/files/clip.mp4?source=artifact&raw=true",
		api + "/preview/files/clip.mp4",
		api + "/preview/artifacts/clip.mp4",
		inline,
		artifact,
	} {
		t.Run(strings.TrimPrefix(target, api), func(t *testing.T) {
			head, body := request(http.MethodHead, target, nil)
			if head.StatusCode != http.StatusOK || head.ContentLength != size || body != "" || head.Header.Get("Accept-Ranges") != "bytes" {
				t.Fatalf("HEAD: status=%d length=%d headers=%v", head.StatusCode, head.ContentLength, head.Header)
			}
			if got := head.Header.Get("Access-Control-Expose-Headers"); got != "ETag, Content-Length, Content-Range, Accept-Ranges" {
				t.Fatalf("Access-Control-Expose-Headers = %q", got)
			}
			etag := head.Header.Get("ETag")

			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			ranged, body := request(http.MethodGet, target, map[string]string{"Range": tail, "If-None-Match": `"stale"`, "If-Range": etag})
			runtime.ReadMemStats(&after)
			if ranged.StatusCode != http.StatusPartialContent || body != "tail" || ranged.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", size-4, size-1, size) {
				t.Fatalf("range: status=%d body=%q headers=%v", ranged.StatusCode, body, ranged.Header)
			}
			if allocated := after.TotalAlloc - before.TotalAlloc; allocated > size/2 {
				t.Fatalf("a 4-byte range allocated %d bytes: the file was buffered", allocated)
			}
			if full, body := request(http.MethodGet, target, map[string]string{"Range": tail, "If-Range": `"stale"`}); full.StatusCode != http.StatusOK || len(body) != size {
				t.Fatalf("stale If-Range: status=%d bytes=%d, want the whole file", full.StatusCode, len(body))
			}
			if same, _ := request(http.MethodGet, target, map[string]string{"Range": tail, "If-None-Match": etag}); same.StatusCode != http.StatusNotModified || same.Header.Get("ETag") != etag {
				t.Fatalf("matching If-None-Match with a range: status=%d headers=%v, want 304", same.StatusCode, same.Header)
			}
		})
	}

	for name, want := range map[string]string{"clip.mov": "video/quicktime", "clip.M4V": "video/mp4"} {
		for _, route := range []string{"/artifact-files/", "/preview/files/"} {
			if resp, _ := request(http.MethodHead, api+route+name, nil); resp.Header.Get("Content-Type") != want {
				t.Errorf("%s%s Content-Type = %q, want %q", route, name, resp.Header.Get("Content-Type"), want)
			}
		}
	}
	if page, _ := request(http.MethodHead, api+"/artifact-files/page.html", nil); page.StatusCode != http.StatusNotFound {
		t.Fatalf("oversized page: status=%d, want 404", page.StatusCode)
	}
}

func TestArtifactFileRouteServesOnlyRegularFilesInsideTheDirectory(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "secret.html")
	if err := os.WriteFile(outside, []byte("<p>secret</p>"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, dir := artifactFileServer(t, map[string]string{"report/index.html": "<p>report</p>"})
	if err := os.Symlink(outside, filepath.Join(dir, "escape.html")); err != nil {
		t.Fatal(err)
	}
	// One byte past the cap; sparse, so cheap.
	if err := os.WriteFile(filepath.Join(dir, "huge.html"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(filepath.Join(dir, "huge.html"), attachmentstore.MaxFileBytes+1); err != nil {
		t.Fatal(err)
	}

	for name, rawPath := range map[string]string{
		"dot-dot":          "report/../../secret.html",
		"escaped dot-dot":  "..%2Fsecret.html",
		"escaping symlink": "escape.html",
		"directory":        "report",
		"over the cap":     "huge.html",
		"missing":          "report/gone.html",
	} {
		resp, body := getArtifactFile(t, srv, rawPath, "")
		var apiErr struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal([]byte(body), &apiErr)
		if resp.StatusCode != http.StatusNotFound || apiErr.Code != "ARTIFACT_FILE_NOT_FOUND" {
			t.Errorf("%s: status=%d body=%.200q, want 404 ARTIFACT_FILE_NOT_FOUND", name, resp.StatusCode, body)
		}
	}
}

// An HTML artifact framed in the chat runs on its own origin, so its module
// scripts, fetches and fonts load same-origin, yet that origin is refused
// everywhere else: the page cannot call the daemon API.
func TestInlineArtifactOriginServesItsFilesButNotTheAPI(t *testing.T) {
	srv, _ := artifactFileServer(t, map[string]string{
		"q3/report.html": `<script type="module" src="app.js"></script>`,
		"q3/app.js":      "export const ok = true;",
		"q3/data.json":   `{"x":1}`,
	})
	inline, err := previewutil.InlineArtifactFileURL(srv.URL, "ao-1", "q3/report.html")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(inline, "://ao-inline-artifact.") || !strings.HasSuffix(inline, "/q3/report.html") {
		t.Fatalf("inline URL = %q", inline)
	}

	body, status, header := doPreviewOriginRequest(t, srv, inline, "/q3/report.html")
	if status != http.StatusOK || !strings.Contains(string(body), `<style id="ao-theme">`) {
		t.Fatalf("page: status=%d body=%.200q", status, body)
	}
	if got := header.Get("Content-Security-Policy"); got != "sandbox allow-scripts allow-forms allow-same-origin; worker-src 'none'" {
		t.Fatalf("page CSP = %q, want the inline sandbox with allow-same-origin", got)
	}
	// Same-origin requests carry the page's own Origin and are served.
	for path, want := range map[string]string{"/q3/app.js": "export const ok = true;", "/q3/data.json": `{"x":1}`} {
		if body, status, _ := doPreviewOriginRequest(t, srv, inline, path); status != http.StatusOK || string(body) != want {
			t.Fatalf("%s: status=%d body=%q", path, status, body)
		}
	}
	if _, status, _ := doPreviewOriginRequest(t, srv, inline, "/q3/../../etc/passwd"); status != http.StatusNotFound {
		t.Fatalf("escape: status=%d, want 404", status)
	}
	if _, status, _ := doPreviewOriginMethod(t, srv, http.MethodPost, inline, "/q3/report.html"); status != http.StatusMethodNotAllowed {
		t.Fatalf("POST: status=%d, want 405", status)
	}

	// The same origin calling the daemon API, on the daemon's own host, is refused.
	u, _ := url.Parse(inline)
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions", nil)
	req.Header.Set("Origin", u.Scheme+"://"+u.Host)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("API from the inline origin: status=%d ACAO=%q, want 403 and no ACAO", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}
}

// deleteArtifactFileServer serves session ao-1 with the given artifact files
// on disk, of which listed are the ones its session read reports.
func deleteArtifactFileServer(t *testing.T, files map[string]string, listed ...string) (*httptest.Server, string) {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		file := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.ArtifactDir = dir
	for _, name := range listed {
		s.ArtifactFiles = append(s.ArtifactFiles, domain.SessionArtifactFile{Path: name, Name: path.Base(name)})
	}
	svc.sessions["ao-1"] = s
	return newSessionTestServer(t, svc), dir
}

func deleteArtifactFile(t *testing.T, srv *httptest.Server, relPath string) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodDelete, srv.URL+"/api/v1/sessions/ao-1/artifact-files?path="+url.QueryEscape(relPath), nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}

func TestDeleteArtifactFileRemovesAListedFile(t *testing.T) {
	srv, dir := deleteArtifactFileServer(t, map[string]string{"plans/notes.md": "# notes", "keep.md": "keep"}, "plans/notes.md", "keep.md")

	if status := deleteArtifactFile(t, srv, "plans/notes.md"); status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
	if _, err := os.Stat(filepath.Join(dir, "plans", "notes.md")); !os.IsNotExist(err) {
		t.Fatalf("notes.md still exists: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "keep.md")); err != nil {
		t.Fatalf("keep.md was removed: %v", err)
	}
}

func TestDeleteArtifactFileDeletesItsVersions(t *testing.T) {
	srv, fake, dir := artifactVersionServer(t)

	if status := deleteArtifactFile(t, srv, "plan.md"); status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
	if _, err := os.Stat(filepath.Join(dir, "plan.md")); !os.IsNotExist(err) {
		t.Fatalf("plan.md still exists: %v", err)
	}
	if len(fake.versions) != 0 {
		t.Fatalf("versions after delete = %+v, want none", fake.versions)
	}
}

func TestDeleteArtifactFileRefusesAnythingButAListedRegularFile(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, dir := deleteArtifactFileServer(t, map[string]string{"unlisted.md": "x", "plans/a.md": "a"}, "gone.md", "plans", "link.md", "../outside.md")
	if err := os.Symlink(outside, filepath.Join(dir, "link.md")); err != nil {
		t.Logf("symlink unavailable: %v", err)
	}

	for _, relPath := range []string{"unlisted.md", "gone.md", "plans", "link.md", "../outside.md", ""} {
		if status := deleteArtifactFile(t, srv, relPath); status != http.StatusNotFound {
			t.Errorf("DELETE %q status = %d, want 404", relPath, status)
		}
	}
	for _, file := range []string{filepath.Join(dir, "unlisted.md"), filepath.Join(dir, "plans", "a.md"), outside} {
		if _, err := os.Stat(file); err != nil {
			t.Errorf("%s was removed: %v", file, err)
		}
	}
}

// artifactRegistrationServer serves a session listing plan.md and returns its
// fake service, which the registration routes call.
func artifactRegistrationServer(t *testing.T, sides ...controllers.SideArtifactOwner) (*httptest.Server, *fakeSessionService) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "plan.md"), []byte("plan"), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.ArtifactDir = dir
	s.ArtifactFiles = []domain.SessionArtifactFile{{Path: "plan.md", Name: "plan.md"}}
	svc.sessions["ao-1"] = s
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	deps := httpd.APIDeps{Sessions: svc}
	if len(sides) > 0 {
		deps.SideArtifacts = sides[0]
	}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, deps, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv, svc
}

type fakeSideArtifacts struct{ claimed []string }

func (f *fakeSideArtifacts) SideArtifactSession(host domain.SessionID) (domain.SessionID, bool) {
	return "ao-1", host == "btw-run-side"
}

func (f *fakeSideArtifacts) ClaimSideArtifacts(_ context.Context, _ domain.SessionID, paths []string) {
	f.claimed = append(f.claimed, paths...)
}

func TestRegisterArtifactsFromSideChatUsesParentSession(t *testing.T) {
	sides := &fakeSideArtifacts{}
	srv, fake := artifactRegistrationServer(t, sides)
	for _, host := range []string{"btw-run-side", "ao-1"} {
		resp, err := http.Post(srv.URL+"/api/v1/sessions/"+host+"/artifact-registrations", "application/json", strings.NewReader(`{"paths":["plan.md"]}`))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || fake.artifactsSession != "ao-1" {
			t.Fatalf("%s: status %d, registered on %q", host, resp.StatusCode, fake.artifactsSession)
		}
	}
	if len(sides.claimed) != 1 || sides.claimed[0] != "plan.md" {
		t.Fatalf("claimed %v, want only the side chat's plan.md", sides.claimed)
	}
}

func TestRegisterArtifacts(t *testing.T) {
	srv, fake := artifactRegistrationServer(t)
	post := func(body string) (*http.Response, string) {
		t.Helper()
		resp, err := http.Post(srv.URL+"/api/v1/sessions/ao-1/artifact-registrations", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp, string(raw)
	}
	resp, body := post(`{"paths":["plan.md"],"workingDir":"/data/artifacts/ao-1/screens"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, body %s", resp.StatusCode, body)
	}
	var got struct {
		Registered     []string `json:"registered"`
		OtherFiles     int      `json:"otherFiles"`
		OtherRootFiles []string `json:"otherRootFiles"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Registered) != 1 || got.Registered[0] != "plan.md" || got.OtherFiles != 2 || len(got.OtherRootFiles) != 1 {
		t.Fatalf("response = %+v", got)
	}
	if len(fake.artifactsRegistered) != 1 || fake.artifactsWorkingDir != "/data/artifacts/ao-1/screens" {
		t.Fatalf("registered = %v from %q", fake.artifactsRegistered, fake.artifactsWorkingDir)
	}
	if resp, _ := post(`{"paths":[]}`); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty paths status = %d, want 400", resp.StatusCode)
	}
}

func TestDeleteArtifactFileForgetsItsRegistration(t *testing.T) {
	srv, fake := artifactRegistrationServer(t)
	if status := deleteArtifactFile(t, srv, "plan.md"); status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
	if len(fake.artifactsUnregistered) != 1 || fake.artifactsUnregistered[0] != "plan.md" {
		t.Fatalf("unregistered = %v", fake.artifactsUnregistered)
	}
}

func artifactSHA(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func putArtifactFile(t *testing.T, srv *httptest.Server, body map[string]string) (int, map[string]any) {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/sessions/ao-1/artifact-files", strings.NewReader(string(data)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func TestUpdateArtifactFileReplacesAListedFile(t *testing.T) {
	srv, dir := deleteArtifactFileServer(t, map[string]string{"plans/notes.md": "# notes"}, "plans/notes.md")

	status, out := putArtifactFile(t, srv, map[string]string{"path": "plans/notes.md", "content": "# edited", "expectedFileFingerprint": artifactSHA("# notes")})
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%v)", status, out)
	}
	if out["fileFingerprint"] != artifactSHA("# edited") || out["path"] != "plans/notes.md" || out["size"] != float64(len("# edited")) {
		t.Fatalf("response = %v", out)
	}
	got, err := os.ReadFile(filepath.Join(dir, "plans", "notes.md"))
	if err != nil || string(got) != "# edited" {
		t.Fatalf("file = %q, %v", got, err)
	}
}

func TestUpdateArtifactFileRefusesAStaleEdit(t *testing.T) {
	srv, dir := deleteArtifactFileServer(t, map[string]string{"notes.md": "agent rewrote this"}, "notes.md")

	status, _ := putArtifactFile(t, srv, map[string]string{"path": "notes.md", "content": "mine", "expectedFileFingerprint": artifactSHA("what I loaded")})
	if status != http.StatusConflict {
		t.Fatalf("status = %d, want 409", status)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "notes.md")); string(got) != "agent rewrote this" {
		t.Fatalf("file = %q, want it untouched", got)
	}
}

func TestUpdateArtifactFileRefusesAnAgentWriteDuringTheSave(t *testing.T) {
	srv, dir := deleteArtifactFileServer(t, map[string]string{"notes.md": "# notes"}, "notes.md")
	file := filepath.Join(dir, "notes.md")
	t.Cleanup(controllers.SetArtifactTempWritten(func() {
		if err := os.WriteFile(file, []byte("agent wrote this"), 0o600); err != nil {
			t.Error(err)
		}
	}))

	status, out := putArtifactFile(t, srv, map[string]string{"path": "notes.md", "content": "mine", "expectedFileFingerprint": artifactSHA("# notes")})
	details, _ := out["details"].(map[string]any)
	if status != http.StatusConflict || out["code"] != "ARTIFACT_FILE_STALE" || details["fileFingerprint"] != artifactSHA("agent wrote this") {
		t.Fatalf("status = %d, body = %v, want 409 ARTIFACT_FILE_STALE with the agent's fingerprint", status, out)
	}
	if got, _ := os.ReadFile(file); string(got) != "agent wrote this" {
		t.Fatalf("file = %q, want the agent's write", got)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Errorf("dir holds %v, want only notes.md", entries)
	}
}

func TestUpdateArtifactFileRefusesAnythingButAListedRegularFileWithText(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv, dir := deleteArtifactFileServer(t, map[string]string{"unlisted.md": "x", "plans/a.md": "a", "ok.md": "ok"}, "gone.md", "plans", "link.md", "../outside.md", "ok.md")
	if err := os.Symlink(outside, filepath.Join(dir, "link.md")); err != nil {
		t.Logf("symlink unavailable: %v", err)
	}

	for _, relPath := range []string{"unlisted.md", "gone.md", "plans", "link.md", "../outside.md", ""} {
		if status, _ := putArtifactFile(t, srv, map[string]string{"path": relPath, "content": "y", "expectedFileFingerprint": artifactSHA("outside")}); status != http.StatusNotFound {
			t.Errorf("PUT %q status = %d, want 404", relPath, status)
		}
	}
	for _, body := range []map[string]string{
		{"path": "ok.md", "content": "y"},
		{"path": "ok.md", "content": "nul\x00byte", "expectedFileFingerprint": artifactSHA("ok")},
	} {
		if status, _ := putArtifactFile(t, srv, body); status != http.StatusBadRequest {
			t.Errorf("PUT %v status = %d, want 400", body, status)
		}
	}
	if got, _ := os.ReadFile(outside); string(got) != "outside" {
		t.Errorf("outside file = %q", got)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "ok.md")); string(got) != "ok" {
		t.Errorf("ok.md = %q", got)
	}
}

func TestUpdateArtifactFileKeepsPermissionsAndLeavesNoTemporaryFile(t *testing.T) {
	srv, dir := deleteArtifactFileServer(t, map[string]string{"plans/notes.md": "# notes"}, "plans/notes.md")
	file := filepath.Join(dir, "plans", "notes.md")
	if err := os.Chmod(file, 0o640); err != nil {
		t.Fatal(err)
	}

	if status, out := putArtifactFile(t, srv, map[string]string{"path": "plans/notes.md", "content": "# edited", "expectedFileFingerprint": artifactSHA("# notes")}); status != http.StatusOK {
		t.Fatalf("status = %d (%v)", status, out)
	}
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o640 {
		t.Errorf("mode = %v, want 0640", info.Mode().Perm())
	}
	entries, err := os.ReadDir(filepath.Join(dir, "plans"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "notes.md" {
		t.Errorf("plans/ holds %v, want only notes.md", entries)
	}
}

func TestUpdateArtifactFileLeavesTheOriginalIntactWhenTheWriteFails(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a read-only directory does not block file creation on Windows")
	}
	srv, dir := deleteArtifactFileServer(t, map[string]string{"plans/notes.md": "# notes"}, "plans/notes.md")
	plans := filepath.Join(dir, "plans")
	if err := os.Chmod(plans, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(plans, 0o755) })
	if probe, err := os.Create(filepath.Join(plans, "probe")); err == nil {
		_ = probe.Close()
		t.Skip("running with privileges that ignore directory permissions")
	}

	if status, _ := putArtifactFile(t, srv, map[string]string{"path": "plans/notes.md", "content": "# edited", "expectedFileFingerprint": artifactSHA("# notes")}); status != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", status)
	}
	if got, _ := os.ReadFile(filepath.Join(plans, "notes.md")); string(got) != "# notes" {
		t.Fatalf("notes.md = %q, want the original", got)
	}
}

func TestArtifactFileServesJFIFAsJPEGCaseInsensitively(t *testing.T) {
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 1, 1)), nil); err != nil {
		t.Fatal(err)
	}
	jpegBytes := encoded.String()
	srv, _ := artifactFileServer(t, map[string]string{"image.JFIF": jpegBytes})
	res, body := getArtifactFile(t, srv, "image.JFIF", "")
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if got := res.Header.Get("Content-Type"); got != "image/jpeg" {
		t.Fatalf("Content-Type = %q, want image/jpeg", got)
	}
	if body != jpegBytes {
		t.Fatalf("body len = %d, want %d", len(body), len(jpegBytes))
	}
}
