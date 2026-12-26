package sessionmanager

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// rebootLauncher reports no host for reconnect-only checks and records every
// full start, as a resume after an OS restart does.
type rebootLauncher struct {
	recordingLauncher
	mu     sync.Mutex
	checks []ChatStart
}

func (l *rebootLauncher) StartChat(_ context.Context, cfg ChatStart) (ChatStarted, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.checks = append(l.checks, cfg)
	if cfg.ReconnectOnly {
		return ChatStarted{}, ports.ErrChatHostNotRunning
	}
	return ChatStarted{}, nil
}

func (l *rebootLauncher) fullStarts() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, c := range l.checks {
		if !c.ReconnectOnly {
			n++
		}
	}
	return n
}

func rebootChatRecord() domain.SessionRecord {
	return domain.SessionRecord{
		ID: "mer-chat", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/chat", Branch: "ao/chat/root", ProviderConversationID: "thread-1"},
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
}

func TestStartupKeepsChatStoppedByRebootWhenAutoResumeIsOff(t *testing.T) {
	m, st, _, _ := newLifecycleManager()
	launcher := &rebootLauncher{}
	m.chat = launcher
	var asked []domain.SessionID
	m.chatHostStoppedByReboot = func(id domain.SessionID) bool { asked = append(asked, id); return true }
	m.resumeChatAfterReboot = false
	st.sessions["mer-chat"] = rebootChatRecord()

	if err := m.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(asked) != 1 || asked[0] != "mer-chat" {
		t.Fatalf("reboot check calls = %v", asked)
	}
	if got := st.sessions["mer-chat"]; got.Activity.State != domain.ActivityExited || got.IsTerminated {
		t.Fatalf("chat stopped by reboot must stay stopped and resumable: %+v", got)
	}
	time.Sleep(50 * time.Millisecond)
	if n := launcher.fullStarts(); n != 0 {
		t.Fatalf("auto-resume off started the chat %d times", n)
	}
	if left := m.takeRebootStoppedChats(); len(left) != 0 {
		t.Fatalf("startup pass left reboot records: %v", left)
	}
}

func TestStartupResumesChatStoppedByRebootWhenAutoResumeIsOn(t *testing.T) {
	m, st, _, _ := newLifecycleManager()
	launcher := &rebootLauncher{}
	m.chat = launcher
	m.chatHostStoppedByReboot = func(domain.SessionID) bool { return true }
	m.resumeChatAfterReboot = true
	st.sessions["mer-chat"] = rebootChatRecord()

	if err := m.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for launcher.fullStarts() == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("chat stopped by reboot was not resumed; checks=%+v", launcher.checks)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestStartupDoesNotResumeChatThatStoppedWithoutAReboot(t *testing.T) {
	m, st, _, _ := newLifecycleManager()
	launcher := &rebootLauncher{}
	m.chat = launcher
	m.chatHostStoppedByReboot = func(domain.SessionID) bool { return false }
	m.resumeChatAfterReboot = true
	st.sessions["mer-chat"] = rebootChatRecord()

	if err := m.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if n := launcher.fullStarts(); n != 0 {
		t.Fatalf("a chat host that stopped in this boot was resumed %d times", n)
	}
	if st.sessions["mer-chat"].Activity.State != domain.ActivityExited {
		t.Fatalf("chat must stay stopped: %+v", st.sessions["mer-chat"])
	}
}
