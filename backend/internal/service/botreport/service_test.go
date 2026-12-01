package botreport

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeStore struct {
	sessions map[domain.SessionID]domain.SessionRecord
	bots     map[domain.BotID]domain.Bot
	reports  map[string]*domain.BotReport
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f.sessions[id]
	return rec, ok, nil
}

func (f *fakeStore) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	bot, ok := f.bots[id]
	return bot, ok, nil
}

func (f *fakeStore) InsertBotReport(_ context.Context, r domain.BotReport) error {
	f.reports[r.ID] = &r
	return nil
}

func (f *fakeStore) ListDueBotReports(_ context.Context, now time.Time) ([]domain.BotReport, error) {
	// Like the store: every undelivered report of a bot with one due.
	dueBots := map[domain.BotID]bool{}
	for _, r := range f.reports {
		if r.DeliveredAt.IsZero() && !r.AvailableAt.After(now) {
			dueBots[r.BotID] = true
		}
	}
	var out []domain.BotReport
	for _, r := range f.reports {
		if r.DeliveredAt.IsZero() && dueBots[r.BotID] {
			out = append(out, *r)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].BotID != out[j].BotID {
			return out[i].BotID < out[j].BotID
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (f *fakeStore) MarkBotReportDelivered(_ context.Context, id string, at time.Time) error {
	f.reports[id].DeliveredAt = at
	return nil
}

func (f *fakeStore) DeferBotReport(_ context.Context, id string, next time.Time, cause string) error {
	f.reports[id].AvailableAt = next
	f.reports[id].Attempts++
	f.reports[id].LastError = cause
	return nil
}

type fakeSender struct {
	err  error
	sent map[domain.SessionID][]string
}

func (f *fakeSender) Send(_ context.Context, id domain.SessionID, message string) error {
	if f.err != nil {
		return f.err
	}
	f.sent[id] = append(f.sent[id], message)
	return nil
}

func newTest() (*Service, *fakeStore, *fakeSender, *time.Time) {
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	store := &fakeStore{
		sessions: map[domain.SessionID]domain.SessionRecord{
			"home": {ID: "home", Kind: domain.KindBot, BotID: "bot-1"},
			"w-1":  {ID: "w-1", Kind: domain.KindWorker, BotID: "bot-1", DisplayName: "Fix login"},
			"w-2":  {ID: "w-2", Kind: domain.KindWorker, BotID: "bot-1"},
			"p-1":  {ID: "p-1", Kind: domain.KindWorker, ProjectID: "mer"},
		},
		bots:    map[domain.BotID]domain.Bot{"bot-1": {ID: "bot-1", HomeSessionID: "home"}},
		reports: map[string]*domain.BotReport{},
	}
	sender := &fakeSender{sent: map[domain.SessionID][]string{}}
	n := 0
	svc := New(Deps{Store: store, Sender: sender, Clock: func() time.Time { return now }, NewID: func() string {
		n++
		return fmt.Sprintf("r-%d", n)
	}})
	return svc, store, sender, &now
}

func TestReportsReachTheHomeSessionInOneMessage(t *testing.T) {
	svc, store, sender, now := newTest()
	ctx := context.Background()
	if _, err := svc.Create(ctx, store.sessions["w-1"], Input{State: domain.ReportDone, Note: "Fixed the crash",
		Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputPRCreated, Reference: "https://example.com/pr/7"}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Create(ctx, store.sessions["w-2"], Input{State: domain.ReportNeedsInput, Note: "Which DB?"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Create(ctx, store.sessions["w-2"], Input{State: domain.ReportCheckpoint, Note: "Tests pass"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	msgs := sender.sent["home"]
	if len(msgs) != 1 {
		t.Fatalf("home got %d messages, want 1", len(msgs))
	}
	// The waiting checkpoint goes out with the reports the bot must act on.
	for _, want := range []string{"Reports since your previous turn", "Fix login (w-1) [done]: Fixed the crash", "pr_created: https://example.com/pr/7", "w-2 [needs_input]: Which DB?", "Tests pass"} {
		if !strings.Contains(msgs[0], want) {
			t.Errorf("message missing %q:\n%s", want, msgs[0])
		}
	}

	*now = now.Add(domain.ReportBatchFallback)
	if err := svc.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	if len(sender.sent["home"]) != 1 {
		t.Fatalf("a report was delivered twice: %q", sender.sent["home"])
	}
}

// A checkpoint alone waits for its batch window.
func TestACheckpointAloneWaitsForItsWindow(t *testing.T) {
	svc, store, sender, now := newTest()
	ctx := context.Background()
	if _, err := svc.Create(ctx, store.sessions["w-1"], Input{State: domain.ReportCheckpoint, Note: "Tests pass"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	if len(sender.sent["home"]) != 0 {
		t.Fatalf("a checkpoint went out before its batch window: %q", sender.sent["home"])
	}
	*now = now.Add(domain.ReportBatchFallback)
	if err := svc.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	if len(sender.sent["home"]) != 1 || !strings.Contains(sender.sent["home"][0], "Tests pass") {
		t.Fatalf("checkpoint after its window = %q", sender.sent["home"])
	}
}

func TestReportsWaitForAStoppedHomeSession(t *testing.T) {
	svc, store, sender, now := newTest()
	ctx := context.Background()
	home := store.sessions["home"]
	home.IsTerminated = true
	store.sessions["home"] = home
	if _, err := svc.Create(ctx, store.sessions["w-1"], Input{State: domain.ReportStuck, Note: "Blocked"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	if len(sender.sent["home"]) != 0 || store.reports["r-1"].LastError == "" {
		t.Fatalf("delivered to a stopped home session: %v %+v", sender.sent, store.reports["r-1"])
	}
	home.IsTerminated = false
	store.sessions["home"] = home
	*now = now.Add(time.Minute)
	if err := svc.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	if len(sender.sent["home"]) != 1 || store.reports["r-1"].DeliveredAt.IsZero() {
		t.Fatalf("report not delivered once the home session ran again: %v", sender.sent)
	}
}

func TestFailedDeliveryBacksOff(t *testing.T) {
	svc, store, sender, now := newTest()
	ctx := context.Background()
	sender.err = errors.New("chat closed")
	if _, err := svc.Create(ctx, store.sessions["w-1"], Input{State: domain.ReportDone, Note: "Done"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.RunDue(ctx); err == nil {
		t.Fatal("failed delivery reported no error")
	}
	r := store.reports["r-1"]
	if r.Attempts != 1 || !r.AvailableAt.Equal(now.Add(10*time.Second)) || !r.DeliveredAt.IsZero() {
		t.Fatalf("report after failure = %+v", r)
	}
}

func TestOnlyBotWorkersReportToABot(t *testing.T) {
	svc, store, _, _ := newTest()
	for _, id := range []domain.SessionID{"p-1", "home"} {
		if _, err := svc.Create(context.Background(), store.sessions[id], Input{State: domain.ReportDone, Note: "x"}); !errors.Is(err, ErrNotABotWorker) {
			t.Fatalf("%s: err = %v", id, err)
		}
	}
}
