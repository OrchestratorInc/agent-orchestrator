package controllers_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/artifactversions"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
)

type fakeMediaConversationService struct {
	controllers.ConversationService
	publishFn func(context.Context, domain.SessionID, chatsvc.MediaInput) (chatsvc.MediaResult, error)
	saveFn    func(context.Context, domain.SessionID, string, string) (chatsvc.RenderArtifact, error)
}

func (f *fakeMediaConversationService) PublishMedia(ctx context.Context, id domain.SessionID, in chatsvc.MediaInput) (chatsvc.MediaResult, error) {
	return f.publishFn(ctx, id, in)
}

func (f *fakeMediaConversationService) SaveMediaAsArtifact(ctx context.Context, id domain.SessionID, mediaID, title string) (chatsvc.RenderArtifact, error) {
	return f.saveFn(ctx, id, mediaID, title)
}

func newMediaTestServer(t *testing.T, svc controllers.ConversationService) (*httptest.Server, *attachmentstore.Store) {
	t.Helper()
	store := attachmentstore.New(t.TempDir())
	r := chi.NewRouter()
	r.Route("/api/v1", func(api chi.Router) {
		(&controllers.ConversationsController{Svc: svc, Renders: store}).Register(api)
	})
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return srv, store
}

func TestMediaFileServesWithSandboxAndRangeSupport(t *testing.T) {
	srv, store := newMediaTestServer(t, nil)
	ctx := context.Background()
	payload := []byte("0123456789abcdefghij")
	if err := store.PutMedia(ctx, "proj-1", "m1.mp4", bytes.NewReader(payload), 0); err != nil {
		t.Fatalf("PutMedia: %v", err)
	}

	// Full GET.
	resp, err := http.Get(srv.URL + "/api/v1/sessions/proj-1/media/m1.mp4")
	if err != nil {
		t.Fatalf("GET media: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, payload) {
		t.Fatalf("status=%d body=%q", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Content-Type"); got != "video/mp4" {
		t.Errorf("Content-Type = %q, want video/mp4", got)
	}
	if got := resp.Header.Get("Content-Security-Policy"); got != "sandbox; default-src 'none'" {
		t.Errorf("CSP = %q", got)
	}
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q", got)
	}
	etag := resp.Header.Get("ETag")
	if etag == "" {
		t.Fatal("missing ETag")
	}
	// A media ID never names new bytes, so the player's range reads stay cached.
	const immutable = "private, max-age=31536000, immutable"
	if got := resp.Header.Get("Cache-Control"); got != immutable {
		t.Errorf("Cache-Control = %q, want %q", got, immutable)
	}

	// Range GET (for video seeking).
	rangeReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/proj-1/media/m1.mp4", nil)
	rangeReq.Header.Set("Range", "bytes=4-9")
	rangeResp, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatalf("Range GET: %v", err)
	}
	rangeBody, _ := io.ReadAll(rangeResp.Body)
	_ = rangeResp.Body.Close()
	if rangeResp.StatusCode != http.StatusPartialContent || string(rangeBody) != "456789" {
		t.Fatalf("Range status=%d body=%q, want 206 '456789'", rangeResp.StatusCode, rangeBody)
	}

	// Conditional 304 when no Range header is sent.
	condReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/proj-1/media/m1.mp4", nil)
	condReq.Header.Set("If-None-Match", etag)
	condResp, err := http.DefaultClient.Do(condReq)
	if err != nil {
		t.Fatalf("304 GET: %v", err)
	}
	_ = condResp.Body.Close()
	if condResp.StatusCode != http.StatusNotModified {
		t.Fatalf("304 status = %d", condResp.StatusCode)
	}
	if got := condResp.Header.Get("Cache-Control"); got != immutable {
		t.Errorf("304 Cache-Control = %q, want %q", got, immutable)
	}

	// Path traversal or unknown extension returns 404.
	badResp, err := http.Get(srv.URL + "/api/v1/sessions/proj-1/media/..%2Fsecret.png")
	if err != nil {
		t.Fatalf("bad GET: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusNotFound {
		t.Fatalf("traversal status = %d, want 404", badResp.StatusCode)
	}
}

func TestPublishMediaAndSaveArtifactRoutes(t *testing.T) {
	var gotInput chatsvc.MediaInput
	svc := &fakeMediaConversationService{
		publishFn: func(_ context.Context, _ domain.SessionID, in chatsvc.MediaInput) (chatsvc.MediaResult, error) {
			gotInput = in
			return chatsvc.MediaResult{
				MediaID:    "m1.png",
				ActivityID: "act-1",
				Kind:       mediadetect.KindImage,
				MIMEType:   "image/png",
				Bytes:      int64(len(in.Data)),
				Path:       "/api/v1/sessions/proj-1/media/m1.png",
			}, nil
		},
		saveFn: func(_ context.Context, _ domain.SessionID, mediaID, title string) (chatsvc.RenderArtifact, error) {
			if mediaID != "m1.png" || title != "Shot" {
				t.Errorf("save args = %q %q", mediaID, title)
			}
			return chatsvc.RenderArtifact{Path: "Shot.png", Name: "Shot.png"}, nil
		},
	}
	srv, _ := newMediaTestServer(t, svc)

	payload := base64.StdEncoding.EncodeToString([]byte("pngdata"))
	resp, err := http.Post(srv.URL+"/api/v1/sessions/proj-1/media", "application/json",
		strings.NewReader(`{"data":"`+payload+`","title":"Shot","caption":"After fix","filename":"shot.png"}`))
	if err != nil {
		t.Fatalf("POST media: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	var published controllers.PublishMediaResponse
	if err := json.NewDecoder(resp.Body).Decode(&published); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if published.MediaID != "m1.png" || published.Kind != "image" || string(gotInput.Data) != "pngdata" || gotInput.Caption != "After fix" {
		t.Fatalf("published=%+v input=%+v", published, gotInput)
	}

	saveResp, err := http.Post(srv.URL+"/api/v1/sessions/proj-1/media/m1.png/artifact", "application/json",
		strings.NewReader(`{"title":"Shot"}`))
	if err != nil {
		t.Fatalf("POST media artifact: %v", err)
	}
	defer func() { _ = saveResp.Body.Close() }()
	if saveResp.StatusCode != http.StatusCreated {
		t.Fatalf("save artifact status = %d", saveResp.StatusCode)
	}
}

func TestFilesSavedFromChatStayListedOnceTheAgentRegisters(t *testing.T) {
	type step func(*savedArtifactHarness)
	write := func(name string) step { return func(h *savedArtifactHarness) { h.write(name) } }
	register := func(name string) step { return func(h *savedArtifactHarness) { h.register(name) } }
	remove := func(name string) step { return func(h *savedArtifactHarness) { h.remove(name) } }
	rename := func(from, to string) step { return func(h *savedArtifactHarness) { h.rename(from, to) } }
	save := func(h *savedArtifactHarness) { h.save() }
	// Until a file is registered the lists show every root file.
	noneRegistered := func(h *savedArtifactHarness) { h.wantRegistered() }

	for _, tc := range []struct {
		name  string
		steps []step
		want  []string
	}{
		{"saved, then the first registration", []step{write("notes.md"), save, noneRegistered, write("scratch.log"), write("report.md"), register("report.md")}, []string{"Saved.out", "report.md"}},
		{"saved twice", []step{save, save, noneRegistered, write("report.md"), register("report.md")}, []string{"Saved.out", "report.md"}},
		{"renamed before the registration", []step{save, noneRegistered, rename("Saved.out", "Kept.out"), write("report.md"), register("report.md")}, []string{"Kept.out", "report.md"}},
		{"beside a registered file", []step{write("notes.md"), write("report.md"), register("report.md"), save}, []string{"Saved.out", "report.md"}},
		{"while the registered file is gone", []step{write("notes.md"), write("report.md"), register("report.md"), remove("report.md"), save, noneRegistered, write("report.md")}, []string{"Saved.out", "report.md"}},
		{"nothing saved", []step{write("Saved.out"), write("report.md"), register("report.md")}, []string{"report.md"}},
	} {
		for _, route := range []string{"media/m1.png", "renders/r1"} {
			t.Run(tc.name+"/"+route, func(t *testing.T) {
				h := newSavedArtifactHarness(t, route)
				for _, step := range tc.steps {
					step(h)
				}
				h.wantRegistered(tc.want...)
				h.wantRegistered(tc.want...)
			})
		}
	}
}

type savedArtifactHarness struct {
	t      *testing.T
	route  string
	dir    string
	id     domain.SessionID
	svc    *sessionsvc.Service
	router http.Handler
}

func newSavedArtifactHarness(t *testing.T, route string) *savedArtifactHarness {
	t.Helper()
	store, rec, dataDir, dir := storedArtifactSession(t)
	h := &savedArtifactHarness{t: t, route: route, dir: dir, id: rec.ID}
	h.svc = sessionsvc.NewWithDeps(sessionsvc.Deps{
		Store: store, DataDir: dataDir, ArtifactTracker: artifactversions.New(store, dataDir, nil),
	})
	r := chi.NewRouter()
	(&controllers.ConversationsController{
		Svc:      &savedArtifactStub{fakeMediaConversationService: &fakeMediaConversationService{}, write: h.write},
		Sessions: &controllers.SessionsController{Svc: h.svc},
	}).Register(r)
	h.router = r
	return h
}

func (h *savedArtifactHarness) write(name string) {
	h.t.Helper()
	if err := os.WriteFile(filepath.Join(h.dir, name), []byte(name), 0o600); err != nil {
		h.t.Fatal(err)
	}
}

func (h *savedArtifactHarness) remove(name string) {
	h.t.Helper()
	if err := os.Remove(filepath.Join(h.dir, name)); err != nil {
		h.t.Fatal(err)
	}
}

func (h *savedArtifactHarness) rename(from, to string) {
	h.t.Helper()
	if err := os.Rename(filepath.Join(h.dir, from), filepath.Join(h.dir, to)); err != nil {
		h.t.Fatal(err)
	}
}

func (h *savedArtifactHarness) register(name string) {
	h.t.Helper()
	if _, err := h.svc.RegisterArtifacts(context.Background(), h.id, "", []string{name}); err != nil {
		h.t.Fatal(err)
	}
}

func (h *savedArtifactHarness) save() {
	h.t.Helper()
	rec := httptest.NewRecorder()
	h.router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sessions/"+string(h.id)+"/"+h.route+"/artifact", strings.NewReader(`{"title":"Saved"}`)))
	if rec.Code != http.StatusCreated {
		h.t.Fatalf("save: status = %d, body = %s", rec.Code, rec.Body)
	}
}

func (h *savedArtifactHarness) wantRegistered(want ...string) {
	h.t.Helper()
	sess, err := h.svc.Get(context.Background(), h.id)
	if err != nil {
		h.t.Fatal(err)
	}
	var got []string
	for _, file := range sess.ArtifactFiles {
		if file.Registered {
			got = append(got, file.Path)
		}
	}
	slices.Sort(got)
	if !slices.Equal(got, want) {
		h.t.Fatalf("registered %v of %+v, want %v", got, sess.ArtifactFiles, want)
	}
}

type savedArtifactStub struct {
	*fakeMediaConversationService
	write func(name string)
}

func (s *savedArtifactStub) SaveMediaAsArtifact(context.Context, domain.SessionID, string, string) (chatsvc.RenderArtifact, error) {
	s.write("Saved.out")
	return chatsvc.RenderArtifact{Path: "Saved.out", Name: "Saved.out"}, nil
}

func (s *savedArtifactStub) SaveRenderAsArtifact(ctx context.Context, id domain.SessionID, renderID, title string) (chatsvc.RenderArtifact, error) {
	return s.SaveMediaAsArtifact(ctx, id, renderID, title)
}
