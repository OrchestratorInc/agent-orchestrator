package sessionmanager

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type leaseFixture struct {
	store     *sqlite.Store
	dataDir   string
	workspace string
	id        domain.SessionID
	conv      string
	now       time.Time
}

func newLeaseFixture(t *testing.T) *leaseFixture {
	t.Helper()
	return newLeaseFixtureForMode(t, domain.SessionModeChat)
}

func newLeaseFixtureForMode(t *testing.T, mode domain.SessionMode) *leaseFixture {
	t.Helper()
	ctx := context.Background()
	f := &leaseFixture{dataDir: t.TempDir(), workspace: t.TempDir(), now: time.Date(2026, 11, 25, 9, 0, 0, 0, time.UTC)}
	f.store = sqlitetest.MustOpenAt(t, f.dataDir)
	if err := f.store.UpsertProject(ctx, domain.ProjectRecord{ID: "lease", Path: f.dataDir, RegisteredAt: f.now}); err != nil {
		t.Fatal(err)
	}
	rec, err := f.store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "lease",
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessClaudeCode,
		Mode:      mode,
		Activity:  domain.Activity{State: domain.ActivityActive, LastActivityAt: f.now},
		Metadata:  domain.SessionMetadata{Branch: "feat/lease", WorkspacePath: f.workspace},
		CreatedAt: f.now,
		UpdatedAt: f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.id = rec.ID
	if mode == domain.SessionModeTUI {
		return f
	}
	conv, err := f.store.CreateConversation(ctx, "conv-lease", domain.ConversationScopeSession, "lease", rec.ID, f.now)
	if err != nil {
		t.Fatal(err)
	}
	f.conv = conv.ID
	if err := f.store.ClaimChatControllerGeneration(ctx, rec.ID, "gen-1"); err != nil {
		t.Fatal(err)
	}
	return f
}

// manager is a fresh Manager over the same database and data directory, as a
// daemon restart would build.
func (f *leaseFixture) manager() *Manager {
	return New(Deps{
		Store: f.store, Workspace: &fakeWorkspace{}, DataDir: f.dataDir,
		Clock: func() time.Time { return f.now }, Logger: slog.New(slog.DiscardHandler),
	})
}

// present reports whether the canonical and worktree copies of ref exist.
func (f *leaseFixture) present(t *testing.T, ref string) (canonical, worktree bool) {
	t.Helper()
	_, canonicalErr := os.Stat(filepath.Join(f.dataDir, "attachments", string(f.id), filepath.Base(ref)))
	_, worktreeErr := os.Stat(filepath.Join(f.workspace, filepath.FromSlash(ref)))
	return canonicalErr == nil, worktreeErr == nil
}

func (f *leaseFixture) requirePresent(t *testing.T, ref string, want bool) {
	t.Helper()
	canonical, worktree := f.present(t, ref)
	if canonical != want || worktree != want {
		t.Fatalf("%s: canonical=%v worktree=%v, want both %v", ref, canonical, worktree, want)
	}
}

func (f *leaseFixture) accept(t *testing.T, id, text string) {
	t.Helper()
	msg := domain.ConversationMessage{ID: id, Text: text, Origin: domain.MessageOriginHuman}
	if _, err := f.store.AppendUserMessage(context.Background(), f.conv, f.id, "gen-1", msg, "turn-"+id, f.now); err != nil {
		t.Fatal(err)
	}
}

func draftFiles(n int) []ports.SpawnAttachment {
	files := make([]ports.SpawnAttachment, n)
	for i := range files {
		files[i] = ports.SpawnAttachment{Ext: ".png", Data: []byte{byte('a' + i)}}
	}
	return files
}

// Releasing a draft deletes both copies of only the files no accepted message
// names; a release that arrives after the send (a late chip removal or a
// discard racing acceptance) leaves the sent file readable.
func TestDraftAttachmentReleaseKeepsAcceptedHistory(t *testing.T) {
	ctx := context.Background()
	f := newLeaseFixture(t)
	m := f.manager()
	refs, err := m.StageDraftAttachments(ctx, f.id, draftFiles(3))
	if err != nil {
		t.Fatal(err)
	}
	sent, removed, kept := refs[0], refs[1], refs[2]
	f.accept(t, "m1", "What is in "+sent+"?")

	missing, err := m.UpdateAttachmentLeases(ctx, f.id, []string{sent, removed}, []string{kept})
	if err != nil {
		t.Fatal(err)
	}
	if len(missing) != 0 {
		t.Fatalf("missing = %v, want none", missing)
	}
	f.requirePresent(t, sent, true)
	f.requirePresent(t, removed, false)
	f.requirePresent(t, kept, true)

	// Releasing again, or naming a path that was never a staged file, is a no-op.
	if _, err := m.UpdateAttachmentLeases(ctx, f.id, []string{removed, sent, "../../etc/passwd", "cloud:ref"}, nil); err != nil {
		t.Fatal(err)
	}
	f.requirePresent(t, sent, true)
}

// Files staged without a draft lease (spawn briefs, terminal sends, browser
// annotations) are never reclaimed, even if a caller names them.
func TestUnleasedAttachmentsAreNeverReleased(t *testing.T) {
	ctx := context.Background()
	f := newLeaseFixture(t)
	m := f.manager()
	refs, err := m.StageAttachments(ctx, f.id, draftFiles(1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.UpdateAttachmentLeases(ctx, f.id, refs, nil); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(2 * ChatAttachmentLeaseTTL)
	if err := f.manager().ReclaimChatAttachments(ctx); err != nil {
		t.Fatal(err)
	}
	f.requirePresent(t, refs[0], true)
}

// A daemon that stopped between releasing a lease and deleting its files
// finishes on the next start, and a draft nobody reopened within the TTL is
// reclaimed then too. Renewed and sent files survive; a reclaimed file is
// reported gone to the draft that still shows it. Reclaiming twice is safe.
func TestDraftAttachmentReclaimRecoversAcrossRestartAndExpiry(t *testing.T) {
	ctx := context.Background()
	f := newLeaseFixture(t)
	refs, err := f.manager().StageDraftAttachments(ctx, f.id, draftFiles(4))
	if err != nil {
		t.Fatal(err)
	}
	sent, interrupted, renewed, abandoned := refs[0], refs[1], refs[2], refs[3]
	f.accept(t, "m1", sent)
	// The release committed, then the daemon died before deleting anything.
	if err := f.store.ReleaseChatAttachmentLeases(ctx, f.id, []string{filepath.Base(interrupted)}, f.now); err != nil {
		t.Fatal(err)
	}
	f.requirePresent(t, interrupted, true)

	f.now = f.now.Add(ChatAttachmentLeaseTTL / 2)
	if missing, err := f.manager().UpdateAttachmentLeases(ctx, f.id, nil, []string{renewed}); err != nil || len(missing) != 0 {
		t.Fatalf("renew = %v, %v", missing, err)
	}
	f.now = f.now.Add(ChatAttachmentLeaseTTL/2 + time.Hour)

	restarted := f.manager()
	if err := restarted.ReclaimChatAttachments(ctx); err != nil {
		t.Fatal(err)
	}
	f.requirePresent(t, sent, true)
	f.requirePresent(t, interrupted, false)
	f.requirePresent(t, renewed, true)
	f.requirePresent(t, abandoned, false)
	if err := restarted.ReclaimChatAttachments(ctx); err != nil {
		t.Fatalf("second reclaim: %v", err)
	}

	missing, err := restarted.UpdateAttachmentLeases(ctx, f.id, nil, []string{sent, renewed, abandoned})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{abandoned}; !reflect.DeepEqual(missing, want) {
		t.Fatalf("missing = %v, want %v", missing, want)
	}
}

// Deleting the session still removes every attachment it has, leased or not.
func TestRemoveSessionAttachmentsStillRemovesDraftFiles(t *testing.T) {
	ctx := context.Background()
	f := newLeaseFixture(t)
	m := f.manager()
	refs, err := m.StageDraftAttachments(ctx, f.id, draftFiles(1))
	if err != nil {
		t.Fatal(err)
	}
	if err := m.attachments.RemoveSession(ctx, f.id); err != nil {
		t.Fatal(err)
	}
	if canonical, _ := f.present(t, refs[0]); canonical {
		t.Fatal("canonical copy survived session deletion")
	}
	if err := m.ReclaimChatAttachments(ctx); err != nil {
		t.Fatalf("reclaim after session data removal: %v", err)
	}
}

func TestAgentFileLeaseReclaimsOnlyUnacceptedCopies(t *testing.T) {
	f := newLeaseFixture(t)
	ctx := context.Background()
	files := draftFiles(1)
	files[0].Fingerprint = "a123"
	stage := func() []string {
		t.Helper()
		paths, err := f.manager().StageAttachments(ctx, f.id, files)
		if err != nil {
			t.Fatal(err)
		}
		return paths
	}
	release := func(paths []string) {
		t.Helper()
		if _, err := f.manager().UpdateAttachmentLeases(ctx, f.id, paths, nil); err != nil {
			t.Fatal(err)
		}
	}
	paths := stage()
	release(paths)
	f.requirePresent(t, paths[0], false)
	retry := stage()
	if !reflect.DeepEqual(retry, paths) {
		t.Fatalf("retry changed paths: %v vs %v", retry, paths)
	}
	// Stop a retry after the canonical write, before the lease is reset.
	release(retry)
	name := filepath.Base(paths[0])
	if err := f.manager().attachments.PutCanonicalSource(ctx, f.id, name, attachmentSource(files[0])); err != nil {
		t.Fatal(err)
	}
	if restored := stage(); !reflect.DeepEqual(restored, paths) {
		t.Fatalf("recreated retry changed paths: %v vs %v", restored, paths)
	}
	f.requirePresent(t, paths[0], true)
	release(paths)
	f.requirePresent(t, paths[0], false)
	stage()
	// Simulate a daemon stopping after release and before reclamation.
	if err := f.store.ReleaseChatAttachmentLeases(ctx, f.id, []string{filepath.Base(paths[0])}, f.now); err != nil {
		t.Fatal(err)
	}
	if restored := stage(); !reflect.DeepEqual(restored, paths) {
		t.Fatalf("released retry changed paths: %v vs %v", restored, paths)
	}
	if err := f.manager().ReclaimChatAttachments(ctx); err != nil {
		t.Fatal(err)
	}
	f.requirePresent(t, paths[0], true)
	f.accept(t, "accepted", "Read "+paths[0])
	release(paths)
	f.requirePresent(t, paths[0], true)
	if err := os.Remove(filepath.Join(f.workspace, filepath.FromSlash(paths[0]))); err != nil {
		t.Fatal(err)
	}
	release(stage())
	f.requirePresent(t, paths[0], true)
}

func TestAgentFileTerminalLeaseFollowsPaneAttempt(t *testing.T) {
	f := newLeaseFixtureForMode(t, domain.SessionModeTUI)
	ctx := t.Context()
	for _, outcome := range []string{"refused", "uncertain", "accepted"} {
		msg := &fakeMessenger{}
		m := New(Deps{
			Store: f.store, Workspace: &fakeWorkspace{}, DataDir: f.dataDir,
			Messenger: msg, Agents: singleAgent{fakeAgent{}}, Clock: func() time.Time { return f.now },
		})
		switch outcome {
		case "refused":
			m.messenger.SetTerminalMessageEncoder(func(domain.SessionRecord, string) (string, error) {
				return "", errors.New("no paste")
			})
		case "uncertain":
			msg.err = errors.New("lost result")
		}
		files := draftFiles(1)
		files[0].Fingerprint = outcome
		refs, err := m.StageAttachments(ctx, f.id, files)
		if err != nil {
			t.Fatal(err)
		}
		_, err = m.SendWithDeliveryState(ctx, f.id, "Read "+refs[0], nil, ports.MessageDeliveryOptions{ClientMessageID: outcome})
		if (err == nil) != (outcome == "accepted") || (len(msg.msgs) == 1) != (outcome != "refused") {
			t.Fatalf("%s: writes %q, err %v", outcome, msg.msgs, err)
		}
		if _, err := m.UpdateAttachmentLeases(ctx, f.id, refs, nil); err != nil {
			t.Fatal(err)
		}
		f.requirePresent(t, refs[0], outcome != "refused")
	}
}

type observedTerminalHolds struct {
	*sqlite.Store
	beforeHold func()
}

func (s *observedTerminalHolds) HoldChatAttachmentLeases(ctx context.Context, id domain.SessionID, texts []string) ([]string, error) {
	s.beforeHold()
	return s.Store.HoldChatAttachmentLeases(ctx, id, texts)
}

func TestAgentFileInlineRetryUsesOriginalReceipt(t *testing.T) {
	f := newLeaseFixtureForMode(t, domain.SessionModeTUI)
	msg := &fakeMessenger{}
	holds := 0
	store := &observedTerminalHolds{Store: f.store, beforeHold: func() {
		holds++
		receipts, err := filepath.Glob(filepath.Join(f.dataDir, "attachments", string(f.id), ".delivery-*"))
		if err != nil || len(receipts) != 0 {
			t.Fatalf("reservation visible before files were held: %v, %v", receipts, err)
		}
	}}
	send := func(data string) error {
		m := New(Deps{
			Store: store, Workspace: &fakeWorkspace{}, DataDir: f.dataDir,
			Messenger: msg, Agents: singleAgent{fakeAgent{}}, Clock: func() time.Time { return f.now },
		})
		_, err := m.SendWithDeliveryState(t.Context(), f.id, "Read", &ports.SpawnAttachment{
			Ext: ".txt", Data: []byte(data),
		}, ports.MessageDeliveryOptions{ClientMessageID: "inline"})
		return err
	}
	for range 2 {
		if err := send("one"); err != nil {
			t.Fatal(err)
		}
	}
	if err := send("two"); !errors.Is(err, domain.ErrClientMessageConflict) {
		t.Fatalf("changed file under the same ID: %v", err)
	}
	paths, err := filepath.Glob(filepath.Join(f.workspace, attachmentsDir, "*.txt"))
	if err != nil || len(paths) != 1 || len(msg.msgs) != 1 || holds != 1 {
		t.Fatalf("files %q, writes %q, holds %d, err %v", paths, msg.msgs, holds, err)
	}
	data, err := os.ReadFile(paths[0])
	if err != nil || string(data) != "one" {
		t.Fatalf("file %q, err %v", data, err)
	}
}
