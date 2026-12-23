package sessionimport

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/testenv"
)

func chatSupported(domain.AgentHarness) bool { return true }

type importStore struct {
	projects []domain.ProjectRecord
	sessions []domain.SessionRecord
	messages []Message
}

func (s *importStore) ListProjects(context.Context) ([]domain.ProjectRecord, error) {
	return s.projects, nil
}
func (s *importStore) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	return s.sessions, nil
}
func (s *importStore) CreateImportedSession(_ context.Context, r domain.SessionRecord, msg []Message) (domain.SessionRecord, bool, error) {
	r.ID = domain.SessionID(fmt.Sprintf("import-%d", len(s.sessions)+1))
	s.sessions = append(s.sessions, r)
	s.messages = msg
	return r, true, nil
}
func (s *importStore) ReplaceImportedMessages(_ context.Context, _ domain.SessionID, msg []Message) error {
	s.messages = msg
	return nil
}
func writeClaude(t *testing.T, root, id, cwd, text string, at time.Time) string {
	t.Helper()
	dir := filepath.Join(root, "projects", "project")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, id+".jsonl")
	b, err := json.Marshal(map[string]any{"type": "user", "sessionId": id, "cwd": cwd, "timestamp": at, "message": map[string]any{"role": "user", "content": text}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestImportModeUsesInjectedChatCapability(t *testing.T) {
	for _, tc := range []struct {
		name     string
		supports func(domain.AgentHarness) bool
		want     domain.SessionMode
	}{
		{name: "registered chat driver", supports: chatSupported, want: domain.SessionModeChat},
		{name: "terminal only", supports: func(domain.AgentHarness) bool { return false }, want: domain.SessionModeTUI},
		{name: "no registry", want: domain.SessionModeTUI},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			st := &importStore{}
			svc := New(st, "", tc.supports)
			svc.roots = map[domain.AgentHarness]string{domain.HarnessClaudeCode: root}
			id := "11111111-1111-4111-8111-111111111111"
			writeClaude(t, root, id, "", "synthetic prompt", time.Now())
			preview, err := svc.Scan(context.Background())
			if err != nil || len(preview.Candidates) != 1 {
				t.Fatalf("scan = %#v, %v", preview, err)
			}
			results, err := svc.Import(context.Background(), []string{preview.Candidates[0].ID})
			if err != nil || len(results) != 1 || results[0].Status != "created" {
				t.Fatalf("import = %#v, %v", results, err)
			}
			rec := st.sessions[0]
			if rec.Mode != tc.want || rec.Metadata.AgentSessionID != id || rec.Metadata.WorkspacePath != "" || !rec.NeedsImportResume() || len(st.messages) != 1 {
				t.Fatalf("record = %#v, messages = %#v", rec, st.messages)
			}
		})
	}
}

func TestPreviewAndSelectedImport(t *testing.T) {
	testenv.RequireSymlink(t)
	ctx := context.Background()
	root := t.TempDir()
	project := t.TempDir()
	st := &importStore{projects: []domain.ProjectRecord{{ID: "repo", Path: project}}}
	svc := New(st, "", chatSupported)
	svc.roots = map[domain.AgentHarness]string{domain.HarnessClaudeCode: root}
	current := "11111111-1111-4111-8111-111111111111"
	old := "22222222-2222-4222-8222-222222222222"
	path := writeClaude(t, root, current, project, "fix parser", time.Now())
	oldPath := writeClaude(t, root, old, "", "old standalone", time.Now().AddDate(0, 0, -20))
	reply, _ := json.Marshal(map[string]any{"type": "assistant", "sessionId": old, "timestamp": time.Now().AddDate(0, 0, -20), "message": map[string]any{"id": "m1", "role": "assistant", "model": "claude-haiku-5-5", "content": []map[string]any{{"type": "text", "text": "done"}}}})
	if f, err := os.OpenFile(oldPath, os.O_APPEND|os.O_WRONLY, 0); err != nil {
		t.Fatal(err)
	} else if _, err := f.Write(append(reply, '\n')); err != nil || f.Close() != nil {
		t.Fatal(err)
	}
	writeClaude(t, root, "33333333-3333-4333-8333-333333333333", t.TempDir(), "unregistered", time.Now())
	corrupt := writeClaude(t, root, "44444444-4444-4444-8444-444444444444", project, "invalid", time.Now())
	if err := os.WriteFile(corrupt, []byte("not-json\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path, filepath.Join(filepath.Dir(path), "55555555-5555-4555-8555-555555555555.jsonl")); err != nil {
		t.Fatal(err)
	}
	preview, err := svc.Scan(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.Candidates) != 2 {
		t.Fatalf("eligible = %#v", preview.Candidates)
	}
	var recentID, oldID string
	for _, c := range preview.Candidates {
		if c.Title == "fix parser" {
			recentID = c.ID
			if c.ProjectID != "repo" {
				t.Fatal(c)
			}
		} else {
			oldID = c.ID
			if c.ProjectID != "" {
				t.Fatal(c)
			}
		}
	}
	if len(st.sessions) != 0 {
		t.Fatal("scan created sessions")
	}
	results, err := svc.Import(ctx, []string{oldID})
	if err != nil || results[0].Status != "created" {
		t.Fatalf("import: %v %v", results, err)
	}
	rec := st.sessions[0]
	if rec.Activity.State != domain.ActivityIdle || rec.Metadata.WorkspacePath != "" || !rec.NeedsImportResume() || rec.Mode != domain.SessionModeChat || rec.Metadata.Model != "" {
		t.Fatal(rec)
	}
	repeated, err := svc.Import(ctx, []string{oldID})
	if err != nil || repeated[0].SessionID != rec.ID || len(st.sessions) != 1 {
		t.Fatalf("repeat: %v %v", repeated, err)
	}
	// An agent switch changes the session's harness, not the conversation it came from.
	st.sessions[0].Harness = domain.HarnessCodex
	if preview, err := svc.Scan(ctx); err != nil || !slices.ContainsFunc(preview.Candidates, func(c Candidate) bool { return c.ID == oldID && c.SessionID == rec.ID }) {
		t.Fatalf("switched session offered again: %v %v", preview, err)
	}
	moved := writeClaude(t, root, current, t.TempDir(), "moved to an unregistered folder", time.Now())
	stale, err := svc.Import(ctx, []string{recentID})
	if err != nil || stale[0].Status != "failed" || len(st.sessions) != 1 {
		t.Fatalf("stale: %v %v", stale, err)
	}
	if moved != path {
		t.Fatal(moved)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	preview, err = svc.Scan(ctx)
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("missing: %v %v", preview, err)
	}
}
func TestCodexCanonicalMessagesAndValidation(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sessions", "2026")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-10-01T10-00-00-11111111-1111-4111-8111-111111111111.jsonl")
	body := `{"type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":""}}
{"type":"event_msg","payload":{"type":"user_message","message":"hello"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}}
{"type":"response_item","payload":{"type":"function_call","content":"private tool output"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"world"}]}}
`
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	source, err := readTranscript(context.Background(), domain.HarnessCodex, root, path)
	if err != nil || len(source.messages) != 2 || source.messages[0].Text != "hello" || source.messages[1].Text != "world" {
		t.Fatalf("transcript: %#v %v", source, err)
	}
	if err := os.WriteFile(path, []byte(body+"{broken\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if torn, err := readTranscript(context.Background(), domain.HarnessCodex, root, path); err != nil || len(torn.messages) != 2 {
		t.Fatalf("a torn final record hid the conversation: %#v %v", torn, err)
	}
	misnamed := filepath.Join(dir, "rollout-2026-10-01T10-00-00-22222222-2222-4222-8222-222222222222.jsonl")
	if err := os.WriteFile(misnamed, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readTranscript(context.Background(), domain.HarnessCodex, root, misnamed); err == nil {
		t.Fatal("rollout identity mismatch accepted")
	}
	relative := writeClaude(t, root, "22222222-2222-4222-8222-222222222222", "relative-folder", "invalid source folder", time.Now())
	if _, err := readTranscript(context.Background(), domain.HarnessClaudeCode, root, relative); err == nil {
		t.Fatal("relative source working directory accepted")
	}
}

func (s *importStore) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return nil, nil
}

func TestClaudeImportFollowsActiveAncestry(t *testing.T) {
	root := t.TempDir()
	id := "11111111-1111-4111-8111-111111111111"
	path := writeClaude(t, root, id, "", "placeholder", time.Now())
	body := `{"type":"user","uuid":"u1","parentUuid":null,"message":{"content":"original"}}
{"type":"assistant","uuid":"a1","parentUuid":"u1","message":{"content":"first answer"}}
{"type":"user","uuid":"old-u2","parentUuid":"a1","message":{"content":"discarded prompt"}}
{"type":"assistant","uuid":"old-a2","parentUuid":"old-u2","message":{"content":"discarded answer"}}
{"type":"user","uuid":"u2","parentUuid":"a1","message":{"content":"edited prompt"}}
{"type":"user","uuid":"context","parentUuid":"u2","isMeta":true,"turnCompanion":true,"message":{"content":"hidden context"}}
{"type":"assistant","uuid":"a2","parentUuid":"context","message":{"content":"current answer"}}
{"type":"assistant","uuid":"side","parentUuid":"a2","isSidechain":true,"message":{"content":"subagent"}}
`
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	history, err := readTranscript(context.Background(), domain.HarnessClaudeCode, root, path)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"original", "first answer", "edited prompt", "current answer"}
	if len(history.messages) != len(want) {
		t.Fatalf("history = %#v", history.messages)
	}
	for i, message := range history.messages {
		if message.Text != want[i] {
			t.Fatalf("message %d = %q, want %q", i, message.Text, want[i])
		}
	}
	for name, tail := range map[string]string{
		"broken parent": `{"type":"user","uuid":"broken","parentUuid":"missing","message":{"content":"broken"}}`,
		"cycle":         `{"type":"user","uuid":"cycle","parentUuid":"cycle","message":{"content":"cycle"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(body+tail+"\n"), 0600); err != nil {
				t.Fatal(err)
			}
			// The reachable branch stays readable instead of hiding the conversation.
			history, err := readTranscript(context.Background(), domain.HarnessClaudeCode, root, path)
			if err != nil || len(history.messages) != 1 || history.messages[0].Text != strings.Fields(name)[0] {
				t.Fatalf("history = %#v, %v", history.messages, err)
			}
		})
	}
}

// Turns added in another app between import and first open stay visible.
func TestRefreshArchiveRereadsBeforeFirstOpen(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	st := &importStore{}
	svc := New(st, "", chatSupported)
	id := "66666666-6666-4666-8666-666666666666"
	path := writeClaude(t, root, id, "", "first", time.Now().Add(-time.Hour))
	later, err := json.Marshal(map[string]any{"type": "user", "sessionId": id, "cwd": "", "timestamp": time.Now(), "message": map[string]any{"role": "user", "content": "added later"}})
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(append(later, '\n')); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	rec := domain.SessionRecord{ID: "import-1", Harness: domain.HarnessClaudeCode, Metadata: domain.SessionMetadata{NativeTranscriptPath: path, ImportSource: &domain.SessionImportSource{NativeID: id, ConfigDir: root}}}
	if err := svc.RefreshArchive(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if len(st.messages) != 2 || st.messages[1].Text != "added later" {
		t.Fatalf("archive = %+v", st.messages)
	}
	st.messages = nil
	rec.Metadata.ImportSource.Adopted = true
	if err := svc.RefreshArchive(ctx, rec); err != nil || st.messages != nil {
		t.Fatalf("adopted archive was rewritten: %+v %v", st.messages, err)
	}
}

// An import that runs out of time still reports every row it was given.
func TestImportOutOfTimeReportsEveryRow(t *testing.T) {
	root := t.TempDir()
	st := &importStore{}
	svc := New(st, "", chatSupported)
	svc.roots = map[domain.AgentHarness]string{domain.HarnessClaudeCode: root}
	writeClaude(t, root, "11111111-1111-4111-8111-111111111111", "", "first", time.Now())
	writeClaude(t, root, "22222222-2222-4222-8222-222222222222", "", "second", time.Now())
	preview, err := svc.Scan(context.Background())
	if err != nil || len(preview.Candidates) != 2 {
		t.Fatalf("scan: %v %v", preview, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	results, err := svc.Import(ctx, []string{preview.Candidates[0].ID, preview.Candidates[1].ID})
	if err != nil || len(results) != 2 || results[0].Status != "failed" || results[1].Error == "" || len(st.sessions) != 0 {
		t.Fatalf("results = %+v, err = %v, created %d", results, err, len(st.sessions))
	}
}

// AO's own sessions are skipped before their histories are read; imported
// ones are still listed as already in AO.
func TestScanSkipsHistoriesAOStarted(t *testing.T) {
	root := t.TempDir()
	own, imported := "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	writeClaude(t, root, own, "", "started in AO", time.Now())
	writeClaude(t, root, imported, "", "imported earlier", time.Now())
	native := domain.SessionRecord{ID: "standalone-1", Harness: domain.HarnessClaudeCode}
	native.Metadata.ProviderConversationID = own
	adopted := domain.SessionRecord{ID: "standalone-2", Harness: domain.HarnessClaudeCode}
	adopted.Metadata.ProviderConversationID = imported
	adopted.Metadata.ImportSource = &domain.SessionImportSource{NativeID: imported, ConfigDir: canonical(root)}
	svc := New(&importStore{sessions: []domain.SessionRecord{native, adopted}}, "", chatSupported)
	svc.roots = map[domain.AgentHarness]string{domain.HarnessClaudeCode: root}
	preview, err := svc.Scan(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.Candidates) != 1 || preview.Candidates[0].Title != "imported earlier" || preview.Candidates[0].SessionID != "standalone-2" {
		t.Fatalf("candidates = %+v", preview.Candidates)
	}
}

// A chat from a repository no project holds names that folder; once the folder
// is a project, the next scan routes the chat there and it imports.
func TestScanOffersFolderNoProjectHolds(t *testing.T) {
	ctx := context.Background()
	root, repo := t.TempDir(), filepath.Join(t.TempDir(), "widgets")
	runGit(t, filepath.Dir(repo), "init", "-q", repo)
	writeClaude(t, root, "11111111-1111-4111-8111-111111111111", filepath.Join(repo, "pkg"), "fix parser", time.Now())
	if err := os.MkdirAll(filepath.Join(repo, "pkg"), 0o700); err != nil {
		t.Fatal(err)
	}
	st := &importStore{}
	svc := New(st, "", chatSupported)
	svc.roots = map[domain.AgentHarness]string{domain.HarnessClaudeCode: root}
	preview, err := svc.Scan(ctx)
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("scan: %v %v", preview, err)
	}
	c := preview.Candidates[0]
	if c.Folder != canonical(repo) || c.ProjectID != "" {
		t.Fatalf("candidate = %+v", c)
	}
	if results, err := svc.Import(ctx, []string{c.ID}); err != nil || results[0].Status != "failed" || len(st.sessions) != 0 {
		t.Fatalf("import before the folder is a project: %v %v", results, err)
	}
	st.projects = []domain.ProjectRecord{{ID: "widgets", Path: repo}}
	preview, err = svc.Scan(ctx)
	if err != nil || len(preview.Candidates) != 1 || preview.Candidates[0].ID != c.ID || preview.Candidates[0].ProjectID != "widgets" || preview.Candidates[0].Folder != "" {
		t.Fatalf("rescan: %v %v", preview, err)
	}
	if results, err := svc.Import(ctx, []string{c.ID}); err != nil || results[0].Status != "created" || st.sessions[0].ProjectID != "widgets" {
		t.Fatalf("import: %v %v", results, err)
	}
}

func TestScanListsNewestChatsPerProject(t *testing.T) {
	old := harnessImporters[domain.HarnessGemini]
	t.Cleanup(func() { harnessImporters[domain.HarnessGemini] = old })
	root, cwd := canonical(t.TempDir()), canonical(t.TempDir())
	now := time.Now().In(time.FixedZone("IST", 5*3600+1800))
	harnessImporters[domain.HarnessGemini] = harnessImporter{
		root: func(string) string { return root },
		discover: func(context.Context, string) ([]sourceFiles, error) {
			files := make([]sourceFiles, maxChatsPerProject+1)
			for i := range files {
				files[i] = sourceFiles{harness: domain.HarnessGemini, root: root, paths: []string{fmt.Sprint(i)}, key: fmt.Sprint(i)}
			}
			return files, nil
		},
		read: func(_ context.Context, _ string, paths ...string) (transcript, error) {
			var age int
			_, _ = fmt.Sscan(paths[0], &age)
			return transcript{harness: domain.HarnessGemini, root: root, path: paths[0], paths: paths, nativeID: paths[0], cwd: cwd, last: now.Add(-time.Duration(age) * time.Minute), messages: []Message{{Role: domain.MessageRoleUser, Text: "chat"}}}, nil
		},
	}
	svc := New(&importStore{projects: []domain.ProjectRecord{{ID: "repo", Path: cwd}}}, "", nil)
	svc.roots = map[domain.AgentHarness]string{domain.HarnessGemini: root}
	preview, err := svc.Scan(context.Background())
	if err != nil || len(preview.Candidates) != maxChatsPerProject || len(svc.selections) != maxChatsPerProject {
		t.Fatalf("listed %d, selectable %d, %v", len(preview.Candidates), len(svc.selections), err)
	}
	if oldest := preview.Candidates[maxChatsPerProject-1].LastActivity; !oldest.Equal(now.Add(-(maxChatsPerProject-1)*time.Minute)) || oldest.Location() != time.UTC {
		t.Fatalf("oldest listed chat is from %v", oldest)
	}
}

func TestScanHidesAOChatsNamedOnlyByTheirHistory(t *testing.T) {
	old := harnessImporters[domain.HarnessGemini]
	t.Cleanup(func() { harnessImporters[domain.HarnessGemini] = old })
	root, cwd := canonical(t.TempDir()), canonical(t.TempDir())
	harnessImporters[domain.HarnessGemini] = harnessImporter{
		root: func(string) string { return root },
		discover: func(context.Context, string) ([]sourceFiles, error) {
			return []sourceFiles{{harness: domain.HarnessGemini, root: root, paths: []string{"chat.json"}, key: "chat.json"}}, nil
		},
		read: func(context.Context, string, ...string) (transcript, error) {
			return transcript{harness: domain.HarnessGemini, root: root, path: "chat.json", paths: []string{"chat.json"}, nativeID: "own", cwd: cwd, last: time.Now(), messages: []Message{{Role: domain.MessageRoleUser, Text: "hi"}}}, nil
		},
	}
	st := &importStore{projects: []domain.ProjectRecord{{ID: "repo", Path: cwd}}, sessions: []domain.SessionRecord{{ID: "ao-1", Metadata: domain.SessionMetadata{AgentSessionID: "own"}}}}
	svc := New(st, "", nil)
	svc.roots = map[domain.AgentHarness]string{domain.HarnessGemini: root}
	if preview, err := svc.Scan(context.Background()); err != nil || len(preview.Candidates) != 0 {
		t.Fatalf("AO's own chat was offered: %#v, %v", preview, err)
	}
}
