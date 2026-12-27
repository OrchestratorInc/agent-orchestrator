package sessionartifacts

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const shareLinksFixture = `{
	"[\"https://cp.test\",\"sess-1\",\"report.html\"]": {"shareId": "a", "fingerprint": "f", "url": "https://share.test/a"},
	"[\"https://cp.test\",\"sess-1\",\"charts/q3.html\"]": {"shareId": "q", "url": "https://share.test/q"},
	"[\"https://cp.test\",\"sess-1\",\"old.html\"]": "b",
	"[\"https://cp.test\",\"sess-1\",\"bad.html\"]": {"shareId": "c", "url": "javascript:alert(1)"},
	"[\"https://other.test\",\"sess-1\",\"notes.md\"]": {"shareId": "d", "url": "https://other.test/d"},
	"[\"https://cp.test\",\"sess-2\",\"notes.md\"]": {"shareId": "e", "url": "https://share.test/e"}
}`

func applied(links *ShareLinks, id domain.SessionID, paths ...string) map[string]string {
	files := make([]domain.SessionArtifactFile, len(paths))
	for i, path := range paths {
		files[i].Path = path
	}
	links.Apply(id, files)
	out := map[string]string{}
	for _, file := range files {
		if file.ShareURL != "" {
			out[file.Path] = file.ShareURL
		}
	}
	return out
}

func TestShareLinksApply(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, ShareLinksFile)
	if err := os.WriteFile(file, []byte(shareLinksFixture), 0o600); err != nil {
		t.Fatal(err)
	}
	links := NewShareLinks(dir, "https://cp.test")

	got := applied(links, "sess-1", "report.html", "charts/q3.html", "old.html", "bad.html", "notes.md")
	if len(got) != 2 || got["report.html"] != "https://share.test/a" || got["charts/q3.html"] != "https://share.test/q" {
		t.Fatalf("sess-1 links = %v, want report.html and charts/q3.html", got)
	}

	if err := os.WriteFile(file, []byte(`{"[\"https://cp.test\",\"sess-1\",\"report.html\"]": {"shareId": "a", "fingerprint": "f"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(time.Second)
	if err := os.Chtimes(file, later, later); err != nil {
		t.Fatal(err)
	}
	if got := applied(links, "sess-1", "report.html"); len(got) != 0 {
		t.Fatalf("after unpublish links = %v, want none", got)
	}

	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if got := applied(links, "sess-1", "report.html"); len(got) != 0 {
		t.Fatalf("without the file links = %v, want none", got)
	}
	var none *ShareLinks
	if got := applied(none, "sess-1", "report.html"); len(got) != 0 {
		t.Fatalf("nil ShareLinks set %v", got)
	}
}

// A record kept by artifact ID follows the file to its new path.
func TestShareLinksApplyByArtifactID(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ShareLinksFile), []byte(`{
		"[\"https://cp.test\",\"sess-1\",\"\",\"art-1\"]": {"shareId": "a", "url": "https://share.test/a"},
		"[\"https://cp.test\",\"sess-1\",\"old.html\"]": {"shareId": "b", "url": "https://share.test/b"}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	files := []domain.SessionArtifactFile{
		{ID: "art-1", Path: "final/renamed.html"},
		{ID: "art-2", Path: "old.html"},
		{Path: "untracked.html"},
	}
	NewShareLinks(dir, "https://cp.test").Apply("sess-1", files)
	if files[0].ShareURL != "https://share.test/a" || files[1].ShareURL != "https://share.test/b" || files[2].ShareURL != "" {
		t.Fatalf("share URLs = %q, %q, %q", files[0].ShareURL, files[1].ShareURL, files[2].ShareURL)
	}
}

// A record's access says who its link opens for; anything else is not recorded.
func TestShareLinksApplyAccess(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ShareLinksFile), []byte(`{
		"[\"https://cp.test\",\"sess-1\",\"\",\"art-1\"]": {"shareId": "a", "url": "https://share.test/a", "access": "restricted"},
		"[\"https://cp.test\",\"sess-1\",\"public.html\"]": {"shareId": "b", "url": "https://share.test/b", "access": "anyone"},
		"[\"https://cp.test\",\"sess-1\",\"odd.html\"]": {"shareId": "c", "url": "https://share.test/c", "access": "everyone"},
		"[\"https://cp.test\",\"sess-1\",\"old.html\"]": {"shareId": "d", "url": "https://share.test/d"}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	files := []domain.SessionArtifactFile{
		{ID: "art-1", Path: "private.html"},
		{Path: "public.html"},
		{Path: "odd.html"},
		{Path: "old.html"},
	}
	NewShareLinks(dir, "https://cp.test").Apply("sess-1", files)
	want := []string{"restricted", "anyone", "", ""}
	for i, file := range files {
		if file.ShareURL == "" || file.ShareAccess != want[i] {
			t.Fatalf("%s: url %q access %q, want access %q", file.Path, file.ShareURL, file.ShareAccess, want[i])
		}
	}
}

func TestShareLinksWrites(t *testing.T) {
	dir := t.TempDir()
	links := NewShareLinks(dir, "https://cp.test")
	path := ShareRecordKey("https://cp.test", "sess-1", "report.html")
	byID := ArtifactRecordKey("https://cp.test", "sess-1", "art-1")
	if err := links.Set(path, ShareRecord{ShareID: "a"}); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, ShareLinksFile))
	if err != nil || string(raw) != `{"[\"https://cp.test\",\"sess-1\",\"report.html\"]":"a"}` {
		t.Fatalf("file = %s, %v; a record with only its link is the link's ID, as the desktop writes it", raw, err)
	}
	if err := links.Adopt(byID, path); err != nil {
		t.Fatal(err)
	}
	if err := links.Set(byID, ShareRecord{ShareID: "a", Fingerprint: "1:2", URL: "https://share.test/a", Access: ShareAccessAnyone, PageFiles: map[string]string{"img.png": "img.png\n3:4"}, PageSHA256: "own", UploadedSHA256: "copy"}); err != nil {
		t.Fatal(err)
	}
	files := []domain.SessionArtifactFile{{ID: "art-1", Path: "renamed.html"}}
	links.Apply("sess-1", files)
	if files[0].ShareURL != "https://share.test/a" || files[0].ShareAccess != ShareAccessAnyone {
		t.Fatalf("applied %+v", files[0])
	}

	_, before, _ := links.Records()
	if err := links.SetAccess("a", ShareAccessRestricted); err != nil {
		t.Fatal(err)
	}
	if err := links.Sync("https://cp.test", nil, before); err != nil {
		t.Fatal(err)
	}
	if record, _ := recordAt(t, links, byID); record.URL == "" || record.Access != ShareAccessRestricted {
		t.Fatalf("a list requested before the access change undid it: %+v", record)
	}
	_, now, _ := links.Records()
	if err := links.Sync("https://cp.test", []ShareLinkState{{ShareID: "a", URL: "https://share.test/a2", Access: ShareAccessAnyone}}, now); err != nil {
		t.Fatal(err)
	}
	if record, _ := recordAt(t, links, byID); record.URL != "https://share.test/a2" || record.Access != ShareAccessAnyone || record.Fingerprint != "1:2" {
		t.Fatalf("after sync %+v", record)
	}

	reread := NewShareLinks(dir, "https://cp.test")
	if record, ok := recordAt(t, reread, byID); !ok || record.PageFiles["img.png"] != "img.png\n3:4" || record.PageSHA256 != "own" || record.UploadedSHA256 != "copy" {
		t.Fatalf("reread %+v %v", record, ok)
	}
	if err := links.Forget("a"); err != nil {
		t.Fatal(err)
	}
	if records, _, _ := reread.Records(); len(records) != 0 {
		t.Fatalf("after forget %v", records)
	}
	if err := links.Set(`["https://cp.test","sess-1"]`, ShareRecord{ShareID: "b"}); err == nil {
		t.Fatal("a key without a path or artifact was accepted")
	}
	if err := links.Set(path, ShareRecord{ShareID: "b", URL: "javascript:alert(1)"}); err == nil {
		t.Fatal("a record with a script URL was accepted")
	}
}

func TestShareLinksSessionRecordsLeaveOutOtherSessions(t *testing.T) {
	links := NewShareLinks(t.TempDir(), "https://cp.test")
	own := []string{ShareRecordKey("https://cp.test", "sess-1", "old.html"), ArtifactRecordKey("https://cp.test", "sess-1", "art-1")}
	others := []string{ShareRecordKey("https://cp.test", "sess-10", "sess-1"), ShareRecordKey("https://cp.test", "host:h/sess-1", "a.html")}
	for _, key := range append(own, others...) {
		if err := links.Set(key, ShareRecord{ShareID: "a"}); err != nil {
			t.Fatal(err)
		}
	}
	records, _, err := links.SessionRecords("sess-1")
	if err != nil || len(records) != 2 || records[own[0]].ShareID == "" || records[own[1]].ShareID == "" {
		t.Fatalf("records = %v, %v, want only sess-1's", records, err)
	}
	if all, _, _ := links.Records(); len(all) != 4 {
		t.Fatalf("reading one session's records changed the rest: %v", all)
	}
}

func TestShareLinksKeepAFileTheyCannotRead(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, ShareLinksFile), 0o700); err != nil {
		t.Fatal(err)
	}
	links := NewShareLinks(dir, "https://cp.test")
	if err := links.Set(ShareRecordKey("https://cp.test", "sess-1", "a.html"), ShareRecord{ShareID: "a", URL: "https://share.test/a"}); err == nil {
		t.Fatal("a write went ahead without reading the records it would replace")
	}
	if _, _, err := links.Records(); err == nil {
		t.Fatal("unreadable records were listed as none")
	}
	if info, err := os.Stat(filepath.Join(dir, ShareLinksFile)); err != nil || !info.IsDir() {
		t.Fatalf("the unreadable records were replaced: %v", err)
	}
}

func recordAt(t *testing.T, links *ShareLinks, key string) (ShareRecord, bool) {
	t.Helper()
	records, _, err := links.Records()
	if err != nil {
		t.Fatal(err)
	}
	record, ok := records[key]
	return record, ok
}

func TestShareLinksReplaceMovesARecordOnlyWhenTheNewOneIsValid(t *testing.T) {
	links := NewShareLinks(t.TempDir(), "https://cp.test")
	byPath := ShareRecordKey("https://cp.test", "sess-1", "a.html")
	byID := ArtifactRecordKey("https://cp.test", "sess-1", "art-1")
	if err := links.Set(byPath, ShareRecord{ShareID: "a", URL: "https://share.test/a"}); err != nil {
		t.Fatal(err)
	}
	if err := links.Replace(byID, byPath, ShareRecord{ShareID: "a", URL: "javascript:alert(1)"}); err == nil {
		t.Fatal("a record with a script URL was accepted")
	}
	if _, ok := recordAt(t, links, byID); ok {
		t.Fatal("a refused record still moved the old one")
	}
	if record, ok := recordAt(t, links, byPath); !ok || record.URL != "https://share.test/a" {
		t.Fatalf("the old record changed: %+v %v", record, ok)
	}
	if err := links.Replace(byID, byPath, ShareRecord{ShareID: "a", URL: "https://share.test/a2"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := recordAt(t, links, byPath); ok {
		t.Fatal("the path record was kept beside the ID record")
	}
	if record, _ := recordAt(t, links, byID); record.URL != "https://share.test/a2" {
		t.Fatalf("record by ID %+v", record)
	}
}
