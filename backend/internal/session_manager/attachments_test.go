package sessionmanager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestWriteSpawnAttachments(t *testing.T) {
	dir := t.TempDir()
	m := New(Deps{DataDir: t.TempDir()})
	refs, err := m.writeSpawnAttachments(context.Background(), "ao-1", dir, []ports.SpawnAttachment{
		{Ext: ".html", Data: []byte("first")},
		{Ext: ".png", Data: []byte("second")},
		{Ext: "", Data: []byte("third")},
	})
	if err != nil {
		t.Fatalf("writeSpawnAttachments: %v", err)
	}

	want := []string{".ao/attachments/attachment-1.html", ".ao/attachments/attachment-2.png", ".ao/attachments/attachment-3.bin"}
	if len(refs) != len(want) {
		t.Fatalf("refs = %v, want %v", refs, want)
	}
	for i, ref := range refs {
		if ref != want[i] {
			t.Errorf("ref[%d] = %q, want %q", i, ref, want[i])
		}
		got, readErr := os.ReadFile(filepath.Join(dir, filepath.FromSlash(ref)))
		if readErr != nil {
			t.Fatalf("read %s: %v", ref, readErr)
		}
		if len(got) == 0 {
			t.Errorf("attachment %s is empty on disk", ref)
		}
	}
}

func TestStageAttachmentsUsesNeutralFileNames(t *testing.T) {
	dir := t.TempDir()
	dataDir := t.TempDir()
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: dir},
	}
	m := New(Deps{Store: st, Workspace: &fakeWorkspace{}, DataDir: dataDir})

	refs, err := m.StageAttachments(context.Background(), "ao-1", []ports.SpawnAttachment{
		{Ext: ".html", Data: []byte("<main>hi</main>")},
	})
	if err != nil {
		t.Fatalf("StageAttachments: %v", err)
	}
	if len(refs) != 1 {
		t.Fatalf("refs = %v, want one", refs)
	}
	if !strings.HasPrefix(refs[0], ".ao/attachments/attachment-") || !strings.HasSuffix(refs[0], ".html") {
		t.Fatalf("ref = %q, want neutral attachment name with .html extension", refs[0])
	}
	if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(refs[0]))); err != nil {
		t.Fatalf("staged attachment missing on disk: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "attachments", "ao-1", filepath.Base(refs[0]))); err != nil {
		t.Fatalf("canonical attachment missing on disk: %v", err)
	}
}

func TestStageAttachmentsRetriesGeneratedNameCollisionsWithoutOverwritingHistory(t *testing.T) {
	workspace := t.TempDir()
	dataDir := t.TempDir()
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:       "ao-1",
		Metadata: domain.SessionMetadata{WorkspacePath: workspace},
	}
	m := New(Deps{Store: st, Workspace: &fakeWorkspace{}, DataDir: dataDir})
	suffixes := []string{"deadbeef00", "cafebabe00"}
	m.attachmentSuffix = func() (string, error) {
		next := suffixes[0]
		suffixes = suffixes[1:]
		return next, nil
	}

	oldName := "attachment-deadbeef00.png"
	for _, dir := range []string{
		filepath.Join(dataDir, "attachments", "ao-1"),
		filepath.Join(workspace, filepath.FromSlash(attachmentsDir)),
	} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, oldName), []byte("historical bytes"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	refs, err := m.StageAttachments(context.Background(), "ao-1", []ports.SpawnAttachment{{Ext: ".png", Data: []byte("new bytes")}})
	if err != nil {
		t.Fatalf("StageAttachments: %v", err)
	}
	if len(refs) != 1 || refs[0] != ".ao/attachments/attachment-cafebabe00.png" {
		t.Fatalf("refs = %v, want retried collision-free name", refs)
	}
	oldBytes, err := os.ReadFile(filepath.Join(workspace, filepath.FromSlash(attachmentsDir), oldName))
	if err != nil || string(oldBytes) != "historical bytes" {
		t.Fatalf("historical attachment = %q, %v; want unchanged", oldBytes, err)
	}
	newBytes, err := os.ReadFile(filepath.Join(workspace, filepath.FromSlash(refs[0])))
	if err != nil || string(newBytes) != "new bytes" {
		t.Fatalf("new attachment = %q, %v; want new bytes", newBytes, err)
	}
}

func TestAppendAttachmentReferences(t *testing.T) {
	t.Run("appends after a brief", func(t *testing.T) {
		got := appendAttachmentReferences("Fix the button", []string{".ao/attachments/attachment-1.html"})
		if !strings.HasPrefix(got, "Fix the button\n\n") {
			t.Errorf("brief not preserved: %q", got)
		}
		if !strings.Contains(got, "- .ao/attachments/attachment-1.html") {
			t.Errorf("missing reference: %q", got)
		}
	})

	t.Run("handles empty brief", func(t *testing.T) {
		got := appendAttachmentReferences("", []string{".ao/attachments/attachment-1.html"})
		if strings.HasPrefix(got, "\n") {
			t.Errorf("leading blank line for empty brief: %q", got)
		}
		if !strings.Contains(got, "Attached files") {
			t.Errorf("missing header: %q", got)
		}
		if strings.Contains(got, "Attached images") {
			t.Errorf("header still describes attachments as images: %q", got)
		}
	})

	t.Run("no refs returns prompt unchanged", func(t *testing.T) {
		if got := appendAttachmentReferences("brief", nil); got != "brief" {
			t.Errorf("got %q, want %q", got, "brief")
		}
	})
}

func TestFileSendTerminalReceiptsAcrossRestart(t *testing.T) {
	for _, human := range []bool{false, true} {
		st := newFakeStore()
		st.sessions["s1"] = pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI})
		counted := &interactionCountingStore{fakeStore: st}
		data := t.TempDir()
		msg := &fakeMessenger{}
		options := ports.MessageDeliveryOptions{ClientMessageID: "new-files", AuthoredByUser: human}
		if !human {
			options.SenderSessionID = "parent"
		}
		for range 2 {
			m := New(Deps{Store: counted, Messenger: msg, DataDir: data, Agents: singleAgent{fakeAgent{}}})
			if _, err := m.SendWithDeliveryState(context.Background(), "s1", "check the file", nil, options); err != nil {
				t.Fatal(err)
			}
		}
		if len(msg.msgs) != 1 || human && msg.msgs[0] != "check the file" || !human && counted.calls != 1 {
			t.Fatalf("human %v: writes %q, interactions %d", human, msg.msgs, counted.calls)
		}
	}
}

func TestFileSendDoesNotConfirmAnUncertainTerminalWrite(t *testing.T) {
	for _, human := range []bool{false, true} {
		st := newFakeStore()
		st.sessions["s1"] = pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode,
			Activity: domain.Activity{State: domain.ActivityIdle}})
		msg := &fakeMessenger{}
		if human {
			msg.err = errors.New("terminal write result lost")
		}
		dir := t.TempDir()
		options := ports.MessageDeliveryOptions{ClientMessageID: "test-uncertain", AuthoredByUser: human}
		send := func() error {
			m := newSendTestManager(t, signalingAgent{}, msg, st)
			m.attachments = attachmentstore.New(dir)
			_, err := m.SendWithDeliveryState(t.Context(), "s1", "check the file", nil, options)
			return err
		}
		if err := send(); err == nil {
			t.Fatal("first attempt should be uncertain")
		}
		writes := len(msg.msgs)
		msg.err = nil
		if err := send(); !errors.Is(err, ErrDeliveryUnconfirmed) || len(msg.msgs) != writes {
			t.Fatalf("retry: %v, writes: %q", err, msg.msgs)
		}
	}
}

type interruptedInteractionStore struct {
	*fakeStore
	times []time.Time
}

func (s *interruptedInteractionStore) RecordSessionInteraction(_ context.Context, _ domain.SessionID, _ string, at time.Time) error {
	s.times = append(s.times, at)
	if len(s.times) == 1 {
		return errors.New("interaction interrupted")
	}
	return nil
}

func TestFileSendRecoversOriginalInteraction(t *testing.T) {
	st := &interruptedInteractionStore{fakeStore: newFakeStore()}
	st.sessions["s1"] = pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode})
	msg := &fakeMessenger{}
	dir := t.TempDir()
	for attempt := range 2 {
		m := New(Deps{Store: st, Messenger: msg, DataDir: dir, Agents: singleAgent{fakeAgent{}}})
		_, err := m.SendWithDeliveryState(t.Context(), "s1", "check the file", nil, ports.MessageDeliveryOptions{ClientMessageID: "interaction", SenderSessionID: "parent"})
		if (err != nil) != (attempt == 0) {
			t.Fatalf("attempt %d: %v", attempt, err)
		}
	}
	if len(msg.msgs) != 1 || len(st.times) != 2 || !st.times[0].Equal(st.times[1]) {
		t.Fatalf("writes %q, interactions %v", msg.msgs, st.times)
	}
}

func TestFileSendRetriesAfterGuardError(t *testing.T) {
	st := newFakeStore()
	st.sessions["s1"] = pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI})
	msg := &fakeMessenger{}
	m := New(Deps{Store: st, Messenger: msg, DataDir: t.TempDir(), Agents: singleAgent{fakeAgent{}}})
	refused := errors.New("encoder refused the write")
	m.messenger.SetTerminalMessageEncoder(func(domain.SessionRecord, string) (string, error) { return "", refused })
	send := func() error {
		_, err := m.SendWithDeliveryState(t.Context(), "s1", "check the file", nil, ports.MessageDeliveryOptions{ClientMessageID: "retry"})
		return err
	}
	if err := send(); !errors.Is(err, refused) || len(msg.msgs) != 0 {
		t.Fatalf("guard failure: %v, writes: %q", err, msg.msgs)
	}
	m.messenger.SetTerminalMessageEncoder(nil)
	if err := send(); err != nil || len(msg.msgs) != 1 {
		t.Fatalf("retry: %v, writes: %q", err, msg.msgs)
	}
}

type fileDeliverySwitch struct{ store *fakeStore }

func (s fileDeliverySwitch) AcquireSessionInput(id domain.SessionID) (func(), bool) {
	rec := s.store.sessions[id]
	rec.Metadata.RuntimeLaunchID = "new"
	rec.Harness = domain.HarnessCodex
	s.store.sessions[id] = rec
	return func() {}, true
}

func TestFileSendReceiptUsesAdmittedLaunch(t *testing.T) {
	for _, interrupted := range []bool{false, true} {
		st := newFakeSemanticReceiptStore(newFakeStore())
		st.sessions["s1"] = pastStartupGate(domain.SessionRecord{
			ID: "s1", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
			Metadata: domain.SessionMetadata{RuntimeLaunchID: "old"},
		})
		msg := &fakeMessenger{}
		if interrupted {
			msg.err = errors.New("write result lost")
		}
		m := New(Deps{Store: st, Messenger: msg, DataDir: t.TempDir(), Agents: testAgentRegistry{
			domain.HarnessClaudeCode: signalingAgent{}, domain.HarnessCodex: fakeAgent{},
		}})
		m.messenger.SetInputLease(fileDeliverySwitch{st.fakeStore})
		send := func() error {
			_, err := m.SendWithDeliveryState(t.Context(), "s1", "check the file", nil, ports.MessageDeliveryOptions{ClientMessageID: "switch"})
			return err
		}
		if err := send(); (err != nil) != interrupted {
			t.Fatalf("interrupted %v: %v", interrupted, err)
		}
		if len(msg.msgs) != 1 {
			t.Fatalf("writes: %q", msg.msgs)
		}
		id, ok := domain.CoordinationDeliveryID(msg.msgs[0])
		if !ok || id == "switch" {
			t.Fatalf("expected a separate submission ID, got %q", id)
		}
		st.accept("s1", "new", id)
		if err := send(); err != nil || len(msg.msgs) != 1 {
			t.Fatalf("retry: %v, writes: %q", err, msg.msgs)
		}
	}
}

func TestFileSendRetryAcrossInterfaceSwitch(t *testing.T) {
	for _, first := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		st := newFakeStore()
		rec := pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode, Mode: first})
		st.sessions[rec.ID] = rec
		msg := &fakeMessenger{}
		chat := &recordingLauncher{}
		deps := Deps{Store: st, Messenger: msg, DataDir: t.TempDir(), Agents: singleAgent{fakeAgent{}}, Chat: chat}
		send := func(text string) error {
			m := New(deps)
			_, err := m.SendWithDeliveryState(t.Context(), rec.ID, text, nil, ports.MessageDeliveryOptions{ClientMessageID: "switch", SenderSessionID: "parent"})
			return err
		}
		const text = "Read .ao/attachments/attachment-orbit.txt"
		if err := send(text); err != nil {
			t.Fatal(err)
		}
		rec.Mode = domain.SessionModeChat
		if first == domain.SessionModeChat {
			rec.Mode = domain.SessionModeTUI
		}
		st.sessions[rec.ID] = rec
		if err := send(text); err != nil {
			t.Fatalf("after %s: %v", first, err)
		}
		if err := send(text + " changed"); !errors.Is(err, domain.ErrClientMessageConflict) {
			t.Fatalf("changed payload after %s: %v", first, err)
		}
		if len(msg.msgs)+len(chat.relayed) != 1 || (len(chat.relayed) == 1) != (first == domain.SessionModeChat) {
			t.Fatalf("first %s: terminal %q, chat %q", first, msg.msgs, chat.relayed)
		}
	}
}

func TestFileSendInterruptedChatNeverFallsThroughToTerminal(t *testing.T) {
	st := newFakeStore()
	rec := pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat})
	st.sessions[rec.ID] = rec
	msg := &fakeMessenger{}
	chat := &recordingLauncher{turnErr: errors.New("reply lost")}
	deps := Deps{Store: st, Messenger: msg, DataDir: t.TempDir(), Agents: singleAgent{fakeAgent{}}, Chat: chat}
	send := func() error {
		_, err := New(deps).SendWithDeliveryState(t.Context(), rec.ID, "file", nil, ports.MessageDeliveryOptions{ClientMessageID: "pending"})
		return err
	}
	if err := send(); !errors.Is(err, chat.turnErr) {
		t.Fatalf("Chat: %v", err)
	}
	rec.Mode = domain.SessionModeTUI
	st.sessions[rec.ID] = rec
	if err := send(); !errors.Is(err, ErrDeliveryUnconfirmed) || len(msg.msgs) != 0 {
		t.Fatalf("terminal retry: %v, writes: %q", err, msg.msgs)
	}
}

func TestFileSendRefusedHandoffAllowsRetryOnlyForFreshReservation(t *testing.T) {
	for _, pending := range []bool{false, true} {
		st := newFakeStore()
		rec := pastStartupGate(domain.SessionRecord{ID: "s1", Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat})
		st.sessions[rec.ID] = rec
		msg := &fakeMessenger{}
		chat := &recordingLauncher{}
		deps := Deps{Store: st, Messenger: msg, DataDir: t.TempDir(), Agents: singleAgent{fakeAgent{}}, Chat: chat}
		send := func() error {
			_, err := New(deps).SendWithDeliveryState(t.Context(), rec.ID, "file", nil, ports.MessageDeliveryOptions{ClientMessageID: "handoff"})
			return err
		}
		if pending {
			chat.turnErr = errors.New("reply lost")
			if err := send(); !errors.Is(err, chat.turnErr) {
				t.Fatalf("Chat: %v", err)
			}
		}
		chat.turnErr = ports.ErrChatControllerHandoff
		want := ErrInterfaceTransitionInProgress
		if pending {
			want = ErrDeliveryUnconfirmed
		}
		if err := send(); !errors.Is(err, want) {
			t.Fatalf("Chat handoff: %v, want %v", err, want)
		}
		rec.Mode = domain.SessionModeTUI
		st.sessions[rec.ID] = rec
		for range 2 {
			err := send()
			if pending && (!errors.Is(err, ErrDeliveryUnconfirmed) || len(msg.msgs) != 0) || !pending && (err != nil || len(msg.msgs) != 1) {
				t.Fatalf("pending %v, terminal: %v, writes: %q", pending, err, msg.msgs)
			}
		}
	}
}
