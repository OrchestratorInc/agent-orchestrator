package chat_test

import (
	"cmp"
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// The artifacts a turn changed are read from the artifact directory, not from the
// provider's diff: an agent that writes a file through a shell command and
// registers it with `ao artifact add` reports no diff at all.

func artifactDirFor(t *testing.T, h *harness) string {
	t.Helper()
	record, found, err := h.st.GetSession(context.Background(), testSession)
	if err != nil || !found {
		t.Fatalf("read session: found=%v err=%v", found, err)
	}
	dir := cmp.Or(record.Metadata.ArtifactDir, filepath.Join(h.rendersDir, "artifacts", string(testSession)))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeTurnArtifact(t *testing.T, dir, rel, content string, mtime time.Time) {
	t.Helper()
	path := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func TestTurnRecordsArtifactsWrittenWithoutAProviderDiff(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	dir := artifactDirFor(t, h)
	earlier := time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC)
	writeTurnArtifact(t, dir, "notes.md", "# Notes\n", earlier)
	writeTurnArtifact(t, dir, "untouched.md", "same\n", earlier)

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "generate some artifacts", ClientMessageID: "c1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	// What a Bash tool call would leave behind: a new file, an edited one, a new
	// file in a subdirectory. The provider reports none of it.
	later := earlier.Add(time.Hour)
	writeTurnArtifact(t, dir, "chart.svg", "<svg/>", later)
	writeTurnArtifact(t, dir, "notes.md", "# Notes\n\nMore.\n", later)
	writeTurnArtifact(t, dir, "data/rows.csv", "a,b\n", later)

	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted},
	)

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].Artifacts != nil
	})
	turn := snapshot.Turns[0]
	if turn.Diff != nil {
		t.Errorf("turn diff = %+v, want none: the provider reported no diff", turn.Diff)
	}
	want := []domain.ConversationTurnArtifact{
		{Path: "chart.svg", Status: domain.TurnArtifactAdded},
		{Path: "data/rows.csv", Status: domain.TurnArtifactAdded},
		{Path: "notes.md", Status: domain.TurnArtifactModified},
	}
	got := turn.Artifacts.Files
	if len(got) != len(want) {
		t.Fatalf("turn artifacts = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("artifact %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestTurnThatChangesNoArtifactRecordsNone(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	dir := artifactDirFor(t, h)
	writeTurnArtifact(t, dir, "notes.md", "# Notes\n", time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC))

	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "just answer", ClientMessageID: "c1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	// Deleting an artifact is not something to show a card for.
	if err := os.Remove(filepath.Join(dir, "notes.md")); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(
		ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted},
	)
	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	if snapshot.Turns[0].Artifacts != nil {
		t.Fatalf("turn artifacts = %+v, want none", snapshot.Turns[0].Artifacts)
	}
}

func awaitTurnArtifacts(t *testing.T, h *harness, state domain.TurnState, want ...string) {
	t.Helper()
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		if len(s.Turns) != 1 || s.Turns[0].State != state {
			return false
		}
		var got []string
		if s.Turns[0].Artifacts != nil {
			for _, file := range s.Turns[0].Artifacts.Files {
				got = append(got, file.Path)
			}
		}
		return slices.Equal(got, want)
	})
}

func registerArtifact(t *testing.T, sessions *sessionsvc.Service, path string) {
	t.Helper()
	if _, err := sessions.RegisterArtifacts(context.Background(), testSession, "", []string{path}); err != nil {
		t.Errorf("register %s: %v", path, err)
	}
}

func registeringSessions(h *harness) *sessionsvc.Service {
	sessions := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: h.st, DataDir: h.rendersDir})
	sessions.SetArtifactsRegistered(h.svc.ArtifactsRegistered)
	return sessions
}

func TestRegisteringAnArtifactShowsItOnTheRunningTurn(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	dir := artifactDirFor(t, h)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "make a report", ClientMessageID: "c1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	now := time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC)
	writeTurnArtifact(t, dir, "report.html", "<p>one</p>", now)
	writeTurnArtifact(t, dir, "second.html", "<p>two</p>", now)

	sessions := registeringSessions(h)
	registerArtifact(t, sessions, "report.html")
	awaitTurnArtifacts(t, h, domain.TurnStateRunning, "report.html")
	registerArtifact(t, sessions, "second.html")
	awaitTurnArtifacts(t, h, domain.TurnStateRunning, "report.html", "second.html")

	if err := os.Remove(filepath.Join(dir, "report.html")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "second.html")); err != nil {
		t.Fatal(err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateFailed})
	awaitTurnArtifacts(t, h, domain.TurnStateFailed)

	writeTurnArtifact(t, dir, "late.html", "<p>late</p>", now)
	registerArtifact(t, sessions, "late.html")
	awaitTurnArtifacts(t, h, domain.TurnStateFailed)
}

func TestRegistrationsReportingInReverseOrderKeepBothFiles(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	dir := artifactDirFor(t, h)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "make a report", ClientMessageID: "c1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	now := time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC)
	writeTurnArtifact(t, dir, "report.html", "<p>one</p>", now)
	writeTurnArtifact(t, dir, "second.html", "<p>two</p>", now)

	first := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: h.st, DataDir: h.rendersDir})
	first.SetArtifactsRegistered(func(ctx context.Context, id domain.SessionID) {
		registerArtifact(t, registeringSessions(h), "second.html")
		h.svc.ArtifactsRegistered(ctx, id)
	})
	registerArtifact(t, first, "report.html")
	awaitTurnArtifacts(t, h, domain.TurnStateRunning, "report.html", "second.html")
}

type heldRegistrationStore struct {
	*store.Store
	held, release chan struct{}
}

func (s *heldRegistrationStore) SetRunningTurnArtifacts(ctx context.Context, conversationID, providerTurnID string, artifacts []domain.ConversationTurnArtifact) (bool, error) {
	close(s.held)
	<-s.release
	return s.Store.SetRunningTurnArtifacts(ctx, conversationID, providerTurnID, artifacts)
}

func TestTurnEndingDuringARegistrationKeepsItsFinalArtifacts(t *testing.T) {
	held := &heldRegistrationStore{held: make(chan struct{}), release: make(chan struct{})}
	h := newHarnessWithConversationAndStore(t, nil, func(st *store.Store) chatsvc.Store {
		held.Store = st
		return held
	})
	ctx := context.Background()
	dir := artifactDirFor(t, h)
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{
		Text: "make a report", ClientMessageID: "c1", Origin: domain.MessageOriginHuman,
	}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})
	now := time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC)
	writeTurnArtifact(t, dir, "report.html", "<p>one</p>", now)
	registered := make(chan struct{})
	go func() {
		defer close(registered)
		registerArtifact(t, registeringSessions(h), "report.html")
	}()
	<-held.held

	writeTurnArtifact(t, dir, "second.html", "<p>two</p>", now)
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: "provider-turn-1", TurnState: domain.TurnStateCompleted})
	awaitTurnArtifacts(t, h, domain.TurnStateCompleted, "report.html", "second.html")

	close(held.release)
	<-registered
	awaitTurnArtifacts(t, h, domain.TurnStateCompleted, "report.html", "second.html")
}
