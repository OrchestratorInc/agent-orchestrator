package artifactsnapshot

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/sharepage"
)

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func sum(content string) string {
	digest := sha256.Sum256([]byte(content))
	return hex.EncodeToString(digest[:])
}

// Only regular files inside the session's artifact directory are prepared:
// never through "..", a symlink that leaves it, or its version history.
func TestPrepareKeepsToTheArtifactDirectory(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	write(t, filepath.Join(artifacts, "report", "notes.md"), "# notes")
	write(t, filepath.Join(artifacts, ".versions", "notes.md", "1"), "old")
	write(t, filepath.Join(root, "secret.env"), "TOKEN=x")
	if err := os.Symlink(filepath.Join(root, "secret.env"), filepath.Join(artifacts, "leak.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(artifacts, "report", "notes.md"), filepath.Join(artifacts, "alias.md")); err != nil {
		t.Fatal(err)
	}
	store := New(filepath.Join(root, "snapshots"))
	ctx := context.Background()

	view, err := store.Prepare(ctx, "s1", artifacts, "report/notes.md")
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if view.Name != "notes.md" || view.Path != "report/notes.md" || view.Size != 7 || view.SHA256 != sum("# notes") {
		t.Fatalf("view = %+v", view)
	}
	// A symlink inside the folder is followed and named by where it leads.
	if alias, err := store.Prepare(ctx, "s1", artifacts, "alias.md"); err != nil || alias.Path != "report/notes.md" {
		t.Fatalf("alias = %+v, %v", alias, err)
	}
	for _, refused := range []struct {
		path string
		want error
	}{
		{"../../secret.env", ErrInvalid},
		{"leak.md", ErrInvalid},
		{".versions/notes.md/1", ErrInvalid},
		{"report", ErrInvalid},
		{"missing.md", ErrNotFound},
	} {
		if _, err := store.Prepare(ctx, "s1", artifacts, refused.path); !errors.Is(err, refused.want) {
			t.Errorf("Prepare(%q) = %v, want %v", refused.path, err, refused.want)
		}
	}
	// A snapshot belongs to its session.
	if _, err := store.Get("s2", view.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Get from another session = %v, want ErrNotFound", err)
	}
	if err := store.Discard("s1", view.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Get("s1", view.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Get after Discard = %v", err)
	}
}

// A page is prepared with the files it uses from its own folder, as the
// desktop publishes it; the rest are named with why they were left out.
func TestPreparePageFiles(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	page := `<!doctype html><html><head><link rel="icon" href="icon.png"><style>body{background:url('img/bg.png')}</style></head>
<body>
<img src="img/chart.png" srcset="img/chart.png 1x, img/chart@2x.png 2x">
<img src="img/chart.png">
<img src="../outside.png"><img src="/abs.png"><img src="https://example.com/x.png"><img src="data:image/png;base64,AA">
<img src="img/missing.png"><video src="clip.mp4"></video>
<svg><use href="sprite.svg#a"></use></svg>
<!-- <img src="commented.png"> -->
<script>const img = "<img src='scripted.png'>";</script>
</body></html>`
	write(t, filepath.Join(artifacts, "site", "index.html"), page)
	write(t, filepath.Join(artifacts, "site", "icon.png"), "icon")
	write(t, filepath.Join(artifacts, "site", "img", "bg.png"), "bg")
	write(t, filepath.Join(artifacts, "site", "img", "chart.png"), "chart")
	write(t, filepath.Join(artifacts, "site", "img", "chart@2x.png"), "chart2")
	write(t, filepath.Join(artifacts, "outside.png"), "outside")
	write(t, filepath.Join(artifacts, "site", "commented.png"), "c")
	write(t, filepath.Join(artifacts, "site", "scripted.png"), "s")
	store := New(filepath.Join(root, "snapshots"))

	view, err := store.Prepare(context.Background(), "s1", artifacts, "site/index.html")
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	var served []string
	for _, f := range view.Files {
		served = append(served, f.Path)
		if f.ArtifactPath != "site/"+f.Path {
			t.Errorf("%s artifact path = %q", f.Path, f.ArtifactPath)
		}
	}
	want := []string{"img/bg.png", "icon.png", "img/chart.png", "img/chart@2x.png", "scripted.png"}
	if len(served) != len(want) {
		t.Fatalf("files = %v, want %v", served, want)
	}
	for i := range want {
		if served[i] != want[i] {
			t.Fatalf("files = %v, want %v", served, want)
		}
	}
	reasons := map[string]string{}
	for _, skip := range view.Skipped {
		reasons[skip.Reference] = skip.Reason
	}
	for reference, reason := range map[string]string{
		"../outside.png": sharepage.SkipOutside, "/abs.png": sharepage.SkipOutside, "img/missing.png": sharepage.SkipMissing,
		"clip.mp4": sharepage.SkipVideo, "sprite.svg#a": sharepage.SkipSVGUse,
	} {
		if reasons[reference] != reason {
			t.Errorf("skip %q = %q, want %q (all: %v)", reference, reasons[reference], reason, reasons)
		}
	}
	if len(reasons) != 5 {
		t.Errorf("skipped = %v", reasons)
	}
}

// Parts go only to https presigned URLs, carry the presign's headers and no
// credential, and their ETags are kept for finalizing.
func TestUploadSendsPartsToPresignedURLsOnly(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	content := "0123456789abcdefghij" // 20 bytes: parts of 8, 8 and 4
	write(t, filepath.Join(artifacts, "data.txt"), content)

	var mu sync.Mutex
	received := map[string]string{}
	storage := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPut || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.Header.Get("x-amz-checksum-sha256") != "signed" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		received[r.URL.Query().Get("part")] = string(body)
		mu.Unlock()
		w.Header().Set("ETag", `"etag-`+r.URL.Query().Get("part")+`"`)
	}))
	defer storage.Close()

	store := New(filepath.Join(root, "snapshots"))
	store.Client = storage.Client()
	view, err := store.Prepare(context.Background(), "s1", artifacts, "data.txt")
	if err != nil {
		t.Fatal(err)
	}
	// The largest part size is one part, not an overflow.
	if whole, err := store.PartHashes(context.Background(), "s1", view.ID, "", math.MaxInt64); err != nil || len(whole) != 1 || whole[0].SHA256 != sum(content) {
		t.Fatalf("huge part size = %+v, %v", whole, err)
	}
	hashes, err := store.PartHashes(context.Background(), "s1", view.ID, "", 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(hashes) != 3 || hashes[0].SHA256 != sum(content[:8]) || hashes[2].SHA256 != sum(content[16:]) {
		t.Fatalf("hashes = %+v", hashes)
	}

	presigned := func(number int, size int64) PresignedPart {
		return PresignedPart{
			PartNumber: number, Method: "PUT", URL: storage.URL + "/object?part=" + string(rune('0'+number)), Size: size,
			Headers: map[string]string{"x-amz-checksum-sha256": "signed", "Authorization": "Bearer leaked", "Host": "evil"},
		}
	}
	insecure := presigned(1, 8)
	insecure.URL = "http://storage.invalid/object"
	if _, err := store.Upload("s1", view.ID, "", []PresignedPart{insecure}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("http URL = %v, want ErrBadRequest", err)
	}
	wrongSize := presigned(3, 8)
	if _, err := store.Upload("s1", view.ID, "", []PresignedPart{wrongSize}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("wrong size = %v, want ErrBadRequest", err)
	}
	if _, err := store.Upload("s1", view.ID, "", []PresignedPart{presigned(1, 8), presigned(1, 8)}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("part 1 twice = %v, want ErrBadRequest", err)
	}
	if _, err := store.Upload("s1", view.ID, "", []PresignedPart{presigned(1, 8), presigned(2, 8), presigned(3, 4)}); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for {
		view, err = store.Get("s1", view.ID)
		if err != nil {
			t.Fatal(err)
		}
		done := 0
		for _, p := range view.Uploads[0].Parts {
			if p.State == PartFailed {
				t.Fatalf("part %d failed: %s", p.PartNumber, p.Error)
			}
			if p.State == PartDone {
				done++
			}
		}
		if done == 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("parts not done: %+v", view.Uploads)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if view.SentBytes != 20 || view.TotalBytes != 20 {
		t.Errorf("sent %d of %d", view.SentBytes, view.TotalBytes)
	}
	var etags []string
	for _, p := range view.Uploads[0].Parts {
		etags = append(etags, p.ETag)
	}
	sort.Strings(etags)
	if etags[0] != `"etag-1"` || etags[2] != `"etag-3"` {
		t.Errorf("etags = %v", etags)
	}
	if received["1"] != content[:8] || received["2"] != content[8:16] || received["3"] != content[16:] {
		t.Errorf("received = %v", received)
	}
}

// Storage that fails a part, leaves out its ETag or redirects it fails that
// part, without following the redirect or repeating the signed URL; a failed
// part can be sent again.
func TestUploadFailsPartsStorageRefuses(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	write(t, filepath.Join(artifacts, "data.txt"), "0123456789abcdefghij")

	var mu sync.Mutex
	healthy := false
	redirected := false
	storage := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		if r.URL.Path == "/elsewhere" {
			redirected = true
			w.Header().Set("ETag", `"elsewhere"`)
			return
		}
		if healthy {
			w.Header().Set("ETag", `"ok"`)
			return
		}
		switch r.URL.Query().Get("part") {
		case "1":
			w.WriteHeader(http.StatusInternalServerError)
		case "2": // accepted, but with no ETag to finish the upload with
		case "3":
			http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
		}
	}))
	defer storage.Close()

	store := New(filepath.Join(root, "snapshots"))
	store.Client = storage.Client()
	view, err := store.Prepare(context.Background(), "s1", artifacts, "data.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.PartHashes(context.Background(), "s1", view.ID, "", 8); err != nil {
		t.Fatal(err)
	}
	part := func(number int, size int64) PresignedPart {
		return PresignedPart{PartNumber: number, Method: "PUT", URL: storage.URL + "/object?X-Amz-Signature=secret&part=" + string(rune('0'+number)), Size: size}
	}
	settle := func(want int) []PartView {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for {
			view, err := store.Get("s1", view.ID)
			if err != nil {
				t.Fatal(err)
			}
			settled := 0
			for _, p := range view.Uploads[0].Parts {
				if p.State == PartDone || p.State == PartFailed {
					settled++
				}
			}
			if settled == want {
				return view.Uploads[0].Parts
			}
			if time.Now().After(deadline) {
				t.Fatalf("parts not settled: %+v", view.Uploads)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	if _, err := store.Upload("s1", view.ID, "", []PresignedPart{part(1, 8), part(2, 8), part(3, 4)}); err != nil {
		t.Fatal(err)
	}
	for _, p := range settle(3) {
		if p.State != PartFailed {
			t.Errorf("part %d = %s, want failed", p.PartNumber, p.State)
		}
		if strings.Contains(p.Error, "secret") || strings.Contains(p.Error, storage.URL) {
			t.Errorf("part %d error repeats the signed URL: %q", p.PartNumber, p.Error)
		}
	}
	mu.Lock()
	if redirected {
		t.Error("followed storage's redirect")
	}
	healthy = true
	mu.Unlock()

	// The phone presigns a failed part again and sends it once more.
	if _, err := store.Upload("s1", view.ID, "", []PresignedPart{part(1, 8)}); err != nil {
		t.Fatalf("resending a failed part: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		view, err := store.Get("s1", view.ID)
		if err != nil {
			t.Fatal(err)
		}
		if p := view.Uploads[0].Parts[0]; p.State == PartDone && p.ETag != "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("resent part not done: %+v", view.Uploads[0].Parts)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Progress counts the bytes storage has read of a part still being sent, not
// only parts that finished, so a large file doesn't sit at 0%.
func TestSentBytesCountPartsInFlight(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	write(t, filepath.Join(artifacts, "data.txt"), "0123456789abcdefghij")

	release := make(chan struct{})
	storage := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		<-release
		w.Header().Set("ETag", `"ok"`)
	}))
	defer storage.Close()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()

	store := New(filepath.Join(root, "snapshots"))
	store.Client = storage.Client()
	view, err := store.Prepare(context.Background(), "s1", artifacts, "data.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.PartHashes(context.Background(), "s1", view.ID, "", 8); err != nil {
		t.Fatal(err)
	}
	parts := []PresignedPart{
		{PartNumber: 1, Method: "PUT", URL: storage.URL + "/p1", Size: 8},
		{PartNumber: 2, Method: "PUT", URL: storage.URL + "/p2", Size: 8},
		{PartNumber: 3, Method: "PUT", URL: storage.URL + "/p3", Size: 4},
	}
	// As many parts as go at once (uploadConcurrency).
	if _, err := store.Upload("s1", view.ID, "", parts[:2]); err != nil {
		t.Fatal(err)
	}
	waitFor := func(what string, ok func(View) bool) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for {
			got, err := store.Get("s1", view.ID)
			if err != nil {
				t.Fatal(err)
			}
			if ok(got) {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: sent %d of %d, parts %+v", what, got.SentBytes, got.TotalBytes, got.Uploads)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	waitFor("bytes read while storage holds its answer", func(v View) bool {
		return v.Uploads[0].Parts[0].State == PartSending && v.Uploads[0].Parts[1].State == PartSending && v.SentBytes == 16
	})
	close(release)
	if _, err := store.Upload("s1", view.ID, "", parts[2:]); err != nil {
		t.Fatal(err)
	}
	waitFor("parts done", func(v View) bool {
		for _, p := range v.Uploads[0].Parts {
			if p.State != PartDone {
				return false
			}
		}
		return v.SentBytes == 20
	})
}

// A file that grows while it is copied is refused once it passes the size
// that was checked, without copying the rest of it.
func TestCopyRefusesAFileThatGrows(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "grows.log")
	write(t, source, "0123456789")
	in, err := os.Open(source)
	if err != nil {
		t.Fatal(err)
	}
	info, err := in.Stat()
	if err != nil {
		t.Fatal(err)
	}
	write(t, source, "0123456789"+strings.Repeat("x", 1<<20))
	target := filepath.Join(dir, "copy")
	if _, err := copyInto(context.Background(), in, info, target); !errors.Is(err, ErrChanged) {
		t.Fatalf("copyInto = %v, want ErrChanged", err)
	}
	if copied, err := os.Stat(target); err != nil || copied.Size() > info.Size()+1 {
		t.Fatalf("copied %v bytes (%v), want at most %d", copied, err, info.Size()+1)
	}
}

// An idle snapshot is removed without another request: the phone may never
// have received its id to discard it.
func TestIdleSnapshotsAreSweptWithoutARequest(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	write(t, filepath.Join(artifacts, "notes.md"), "# notes")
	var clock struct {
		sync.Mutex
		at time.Time
	}
	clock.at = time.Now()
	store := New(filepath.Join(root, "snapshots"))
	store.sweepEvery = 5 * time.Millisecond
	store.now = func() time.Time {
		clock.Lock()
		defer clock.Unlock()
		return clock.at
	}
	view, err := store.Prepare(context.Background(), "s1", artifacts, "notes.md")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(30 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(root, "snapshots", view.ID)); err != nil {
		t.Fatalf("snapshot swept before it was idle: %v", err)
	}
	clock.Lock()
	clock.at = clock.at.Add(IdleTTL + time.Minute)
	clock.Unlock()
	deadline := time.Now().Add(5 * time.Second)
	for {
		store.mu.Lock()
		left, sweeping := len(store.snaps), store.sweep != nil
		store.mu.Unlock()
		if left == 0 && !sweeping {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d snapshots left, sweeping %v", left, sweeping)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if _, err := os.Stat(filepath.Join(root, "snapshots", view.ID)); !os.IsNotExist(err) {
		t.Fatalf("snapshot dir still there: %v", err)
	}
}

func TestPrepareReportsGuessesThatCannotGo(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	var names strings.Builder
	for i := range sharepage.MaxFiles + 1 {
		name := fmt.Sprintf("p%d.jpg", i)
		fmt.Fprintf(&names, "%q,", name)
		write(t, filepath.Join(artifacts, "site", "photos", name), "p")
	}
	write(t, filepath.Join(artifacts, "site", "clips", "a.mp4"), "v")
	write(t, filepath.Join(artifacts, "site", "index.html"), "<script>const all = ["+names.String()+"]; i.src = `photos/${x}`; const n = 'a.mp4'; v.src = 'clips/' + n; w.src = 'gone/' + n;</script>")

	view, err := New(filepath.Join(root, "snapshots")).Prepare(context.Background(), "s1", artifacts, "site/index.html")
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if len(view.Files) != sharepage.MaxFiles {
		t.Errorf("files = %d, want %d", len(view.Files), sharepage.MaxFiles)
	}
	got := map[string]string{}
	for _, skip := range view.Skipped {
		got[skip.Reference] = skip.Reason
	}
	want := map[string]string{fmt.Sprintf("photos/p%d.jpg", sharepage.MaxFiles): sharepage.SkipLimit, "clips/a.mp4": sharepage.SkipVideo, "gone/…": sharepage.SkipScriptPath}
	if !maps.Equal(got, want) {
		t.Errorf("skipped = %v, want %v", got, want)
	}
}

func TestPrepareLooksUpWholeNamesPastOtherGuesses(t *testing.T) {
	root := t.TempDir()
	artifacts := filepath.Join(root, "artifacts", "s1")
	var words strings.Builder
	for i := range sharepage.MaxScriptGuesses + 200 {
		fmt.Fprintf(&words, "x('word%d');", i)
	}
	write(t, filepath.Join(artifacts, "images", "hero.png"), "h")
	write(t, filepath.Join(artifacts, "index.html"), "<script>"+words.String()+"i.src = `icons/${n}.png`; hero.src = 'images/hero.png';</script>")
	view, err := New(filepath.Join(root, "snapshots")).Prepare(context.Background(), "s1", artifacts, "index.html")
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if len(view.Files) != 1 {
		t.Errorf("files = %+v, want images/hero.png", view.Files)
	}
}
