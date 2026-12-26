package store_test

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func artifactRows(t *testing.T, s *sqlite.Store, id domain.SessionID) map[string]domain.SessionArtifactRecord {
	t.Helper()
	rows, err := s.ListSessionArtifacts(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	out := make(map[string]domain.SessionArtifactRecord, len(rows))
	for _, row := range rows {
		out[row.Path] = row
	}
	return out
}

func appendVersion(t *testing.T, s *sqlite.Store, id domain.SessionID, path, sum string) {
	t.Helper()
	if _, _, err := s.AppendSessionArtifactVersion(context.Background(), domain.SessionArtifactVersion{
		SessionID: id, Path: path, SHA256: sum, Size: 1, ContentType: "text/plain", ModTime: time.Now(), CreatedAt: time.Now(),
	}, 0); err != nil {
		t.Fatal(err)
	}
}

func versionSums(t *testing.T, s *sqlite.Store, id domain.SessionID, path string) []string {
	t.Helper()
	versions, err := s.ListSessionArtifactVersions(context.Background(), id, path)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, v := range versions {
		out = append(out, fmt.Sprintf("%d:%s", v.Version, v.SHA256))
	}
	return out
}

// Deleting a session and keeping its artifacts happens in one step: a refused
// delete changes nothing, and a finished one leaves each artifact its row and,
// when it was saved, its newest version.
func TestKeptArtifactsOutliveTheirSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "kep")
	sess := terminalSession(t, s, "kep", 0)
	other := terminalSession(t, s, "kep", 0)
	now := time.Date(2026, 11, 16, 10, 0, 0, 0, time.UTC)
	for _, id := range []domain.SessionID{sess.ID, other.ID} {
		if _, _, err := s.AddSessionArtifacts(ctx, id, []domain.SessionArtifactRegistration{{Path: "report.html"}}, now); err != nil {
			t.Fatal(err)
		}
		for _, sum := range []string{"one", "two"} {
			for _, path := range []string{"report.html", "unsaved.bin"} {
				appendVersion(t, s, id, path, sum)
			}
		}
	}
	before := artifactRows(t, s, sess.ID)
	kept := domain.KeptArtifactSession{SessionID: sess.ID, ProjectID: "kep", Title: "Quarterly report", KeptAt: now}
	files := domain.KeptArtifactFiles{Saved: []string{before["report.html"].ID}}

	live, err := s.CreateSession(ctx, sampleRecord("kep"))
	if err != nil {
		t.Fatal(err)
	}
	appendVersion(t, s, live.ID, "draft.md", "one")
	if deleted, err := s.DeleteTerminatedSessionKeepingArtifacts(ctx, domain.KeptArtifactSession{SessionID: live.ID, KeptAt: now}, domain.KeptArtifactFiles{}); err != nil || deleted {
		t.Fatalf("delete of a live session = %v, %v", deleted, err)
	}
	if got := versionSums(t, s, live.ID, "draft.md"); !slices.Equal(got, []string{"1:one"}) {
		t.Fatalf("versions after a refused delete = %v", got)
	}

	if deleted, err := s.DeleteTerminatedSessionKeepingArtifacts(ctx, kept, files); err != nil || !deleted {
		t.Fatalf("delete = %v, %v", deleted, err)
	}
	list, err := s.ListKeptArtifactSessions(ctx)
	if err != nil || len(list) != 1 || list[0].SessionID != sess.ID || list[0].ProjectID != "kep" || list[0].Title != "Quarterly report" || !list[0].KeptAt.Equal(now) {
		t.Fatalf("kept list = %+v, %v", list, err)
	}
	after := artifactRows(t, s, sess.ID)
	if len(after) != 2 || after["report.html"].ID != before["report.html"].ID || after["report.html"].RegisteredAt == nil || after["unsaved.bin"].ID != before["unsaved.bin"].ID {
		t.Fatalf("kept rows = %+v; want both, unchanged", after)
	}
	if _, _, err := s.AppendSessionArtifactVersion(ctx, domain.SessionArtifactVersion{
		SessionID: sess.ID, Path: "report.html", SHA256: "late", Size: 1, ContentType: "text/plain", ModTime: now, CreatedAt: now,
	}, 0); err == nil {
		t.Fatal("a save that began before the delete added a version after it")
	}
	if got := versionSums(t, s, sess.ID, "report.html"); !slices.Equal(got, []string{"2:two"}) {
		t.Fatalf("versions of the saved artifact = %v, want only its newest", got)
	}
	if got := versionSums(t, s, sess.ID, "unsaved.bin"); len(got) != 0 {
		t.Fatalf("versions of the unsaved artifact = %v, want none", got)
	}
	for _, path := range []string{"report.html", "unsaved.bin"} {
		if got := versionSums(t, s, other.ID, path); len(got) != 2 {
			t.Fatalf("another session's versions of %s = %v", path, got)
		}
	}

	if ok, err := s.ArchiveProject(ctx, "kep", now); err != nil || !ok {
		t.Fatalf("archive project = %v, %v", ok, err)
	}
	got, found, err := s.GetKeptArtifactSession(ctx, sess.ID)
	if err != nil || !found || got.ProjectID != "" {
		t.Fatalf("after project removal = %+v, %v, %v; want no project", got, found, err)
	}
	removed, err := s.ListRemovedProjectSessionIDs(ctx)
	if err != nil || !slices.Contains(removed, other.ID) || slices.Contains(removed, sess.ID) {
		t.Fatalf("removed project sessions = %v, %v; want %s and not %s", removed, err, other.ID, sess.ID)
	}

	if err := s.ForgetKeptArtifactSession(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}
	if list, err := s.ListKeptArtifactSessions(ctx); err != nil || len(list) != 0 {
		t.Fatalf("listed after forget: %v, %v", list, err)
	}
	if rows := artifactRows(t, s, sess.ID); len(rows) != 0 {
		t.Fatalf("rows after forget = %v", rows)
	}
	if err := s.ForgetKeptArtifactSession(ctx, other.ID); err != nil {
		t.Fatal(err)
	}
	if rows := artifactRows(t, s, other.ID); len(rows) != 2 {
		t.Fatalf("forgetting a session that still exists took its artifacts: %v", rows)
	}
}

// Nothing saved means no version stays, whatever the lists look like in JSON.
func TestKeepingUnsavedArtifactsKeepsNoVersions(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "kep")
	sess := terminalSession(t, s, "kep", 0)
	appendVersion(t, s, sess.ID, "unsaved.bin", "one")
	if deleted, err := s.DeleteTerminatedSessionKeepingArtifacts(ctx, domain.KeptArtifactSession{SessionID: sess.ID, KeptAt: time.Now()}, domain.KeptArtifactFiles{}); err != nil || !deleted {
		t.Fatalf("delete = %v, %v", deleted, err)
	}
	if rows := artifactRows(t, s, sess.ID); len(rows) != 1 || rows["unsaved.bin"].HasVersions {
		t.Fatalf("kept rows = %+v, want one without versions", rows)
	}
}
