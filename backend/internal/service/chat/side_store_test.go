package chat

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestSideStoreRetainsCreationAliases(t *testing.T) {
	ctx := t.Context()
	store := newSideStore(nil)
	one := domain.SideConversation{ID: "one", SessionID: "session", MainConversationID: "main", AnchorTurnID: "first", CreateKey: "original"}
	if _, _, err := store.CreateSideConversation(ctx, one); err != nil {
		t.Fatal(err)
	}
	reused := one
	reused.ID, reused.CreateKey = "unused", "alias"
	if got, created, err := store.CreateSideConversation(ctx, reused); err != nil || created || got.ID != one.ID {
		t.Fatalf("reuse: %+v %v %v", got, created, err)
	}
	reused.AnchorTurnID = "advanced"
	if got, created, err := store.CreateSideConversation(ctx, reused); err != nil || created || got.ID != one.ID {
		t.Fatalf("alias after advance: %+v %v %v", got, created, err)
	}
	if _, found, err := store.SideConversationByCreateKey(ctx, "other-session", "alias"); err != nil || found {
		t.Fatalf("cross-session alias: %v %v", found, err)
	}
	if _, err := store.CloseSideConversation(ctx, one.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.SideConversationByCreateKey(ctx, "session", "alias"); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("closed alias: %v", err)
	}
}

// Closing a primary destination must preserve the existing /btw retry contract.
func TestSideStoreClosedPrimaryKeyCanCreateAgain(t *testing.T) {
	ctx := t.Context()
	store := newSideStore(nil)
	one := domain.SideConversation{ID: "one", SessionID: "session", MainConversationID: "main", AnchorTurnID: "first", CreateKey: "original"}
	if _, _, err := store.CreateSideConversation(ctx, one); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.CreateSideConversation(ctx, one); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CloseSideConversation(ctx, one.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, found, err := store.SideConversationByCreateKey(ctx, "session", "original"); err != nil || found {
		t.Fatalf("closed primary lookup: %v %v", found, err)
	}
	one.ID = "replacement"
	if got, created, err := store.CreateSideConversation(ctx, one); err != nil || !created || got.ID != "replacement" {
		t.Fatalf("retry closed primary: %+v %v %v", got, created, err)
	}
}

func TestSideStoreReusesAnchorAcrossConcurrentCreates(t *testing.T) {
	ctx := context.Background()
	store := newSideStore(nil)
	const workers = 32
	ids := make(chan string, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			side, _, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1,
				ID: string(rune('a' + n)), SessionID: "session-1", MainConversationID: "main-1",
				AnchorTurnID: "anchor-1", CreateKey: string(rune('A' + n)), Generation: "g",
			})
			if err != nil {
				t.Error(err)
				return
			}
			ids <- side.ID
		}(i)
	}
	wg.Wait()
	close(ids)
	first := ""
	for id := range ids {
		if first == "" {
			first = id
		}
		if id != first {
			t.Fatalf("created multiple sides: %q and %q", first, id)
		}
	}
	next, created, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1,
		ID: "next-anchor", SessionID: "session-1", MainConversationID: "main-1", AnchorTurnID: "anchor-2",
	})
	if err != nil || !created || next.ID != "next-anchor" {
		t.Fatalf("next anchor create = %#v, %v, %v", next, created, err)
	}
	listed, err := store.ListSideConversations(ctx, "session-1")
	if err != nil || len(listed) != 2 {
		t.Fatalf("open sides = %#v, %v", listed, err)
	}
	for i := 3; i <= 12; i++ {
		if _, created, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1,
			ID: fmt.Sprintf("side-%d", i), SessionID: "session-1", MainConversationID: "main-1",
			AnchorTurnID: fmt.Sprintf("anchor-%d", i),
		}); err != nil || !created {
			t.Fatalf("side %d: created=%v err=%v", i, created, err)
		}
	}
	listed, err = store.ListSideConversations(ctx, "session-1")
	if err != nil || len(listed) != 12 {
		t.Fatalf("open sides above previous limits = %d, %v", len(listed), err)
	}
	if _, err := store.CloseSideConversation(ctx, first, time.Now()); err != nil {
		t.Fatal(err)
	}
	other, created, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1, ID: "replacement", SessionID: "session-1", MainConversationID: "main-1", AnchorTurnID: "anchor-1"})
	if err != nil || !created || other.ID != "replacement" {
		t.Fatalf("close then create = %#v, %v, %v", other, created, err)
	}
}

func TestSideStoreFreezesReferencesAndIncrementsMessageRevision(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	store := newSideStore(nil)
	_, _, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1, ID: "side-1", SessionID: "session-1", MainConversationID: "main-1", Generation: "g", State: "ready"})
	if err != nil {
		t.Fatal(err)
	}
	turn := domain.SideTurn{ID: "turn-1", SideID: "side-1", ClientMessageID: "client-1", Text: "What is this?", CreatedAt: now,
		References: []domain.SideReference{{ConversationID: "side-1", MessageID: "source", Revision: 1, Selection: "sun"}}}
	if _, created, err := store.ReserveSideTurn(ctx, turn); err != nil || !created {
		t.Fatalf("reserve: %v, %v", created, err)
	}
	if _, created, err := store.ReserveSideTurn(ctx, turn); err != nil || created {
		t.Fatalf("duplicate: %v, %v", created, err)
	}
	changed := turn
	changed.References = []domain.SideReference{{ConversationID: "side-1", MessageID: "source", Revision: 1, Selection: "moon"}}
	if _, _, err := store.ReserveSideTurn(ctx, changed); !errors.Is(err, ErrSideIdempotencyConflict) {
		t.Fatalf("reference mismatch: %v", err)
	}
	first := domain.SideMessage{ID: "source", SideID: "side-1", TurnID: "turn-1", Role: "assistant", Text: "sun", Streaming: true, CreatedAt: now, UpdatedAt: now}
	if err := store.UpsertSideMessage(ctx, first, "g"); err != nil {
		t.Fatal(err)
	}
	first.Text = "sun and moon"
	first.Streaming = false
	if err := store.UpsertSideMessage(ctx, first, "g"); err != nil {
		t.Fatal(err)
	}
	messages, err := store.SideMessages(ctx, "side-1", []string{"turn-1"})
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range messages {
		if message.ID == "source" && message.Revision != 2 {
			t.Fatalf("revision = %d, want 2", message.Revision)
		}
	}
}

func TestSideStoreResolvesProjectedUserInput(t *testing.T) {
	ctx := context.Background()
	store := newSideStore(nil)
	_, _, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1,
		ID: "side-1", SessionID: "session-1", MainConversationID: "main-1", Generation: "g",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertSideActivity("side-1", "g", domain.SideActivity{
		ID: "activity-1", SideID: "side-1", Kind: "user_input", Status: "pending", RequestID: "request-1",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SideInput("side-1", "request-1"); err != nil {
		t.Fatalf("pending user input unavailable: %v", err)
	}
}

func TestSideStoreLateActivityDeltaCannotReopenCompletedActivity(t *testing.T) {
	ctx := context.Background()
	store := newSideStore(nil)
	_, _, err := store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1,
		ID: "side-1", SessionID: "session-1", MainConversationID: "main-1", Generation: "g",
	})
	if err != nil {
		t.Fatal(err)
	}
	completed := domain.SideActivity{ID: "activity-1", SideID: "side-1", TurnID: "turn-1", Kind: "command", Status: "completed", Summary: "run"}
	if err := store.UpsertSideActivity("side-1", "g", completed); err != nil {
		t.Fatal(err)
	}
	late := completed
	late.Status = "running"
	late.Text = "late output"
	if err := store.UpsertSideActivity("side-1", "g", late); err != nil {
		t.Fatal(err)
	}
	activities := store.SideActivities("side-1", []string{"turn-1"})
	if len(activities) != 1 || activities[0].Status != "completed" || activities[0].Text != "late output" {
		t.Fatalf("late activity delta = %#v", activities)
	}
}

func TestSideStoreHasNoTurnLimit(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	store := newSideStore(nil)
	side := domain.SideConversation{PolicyVersion: 1, ID: "side-1", SessionID: "session-1", MainConversationID: "main-1", State: "ready"}
	_, _, _ = store.CreateSideConversation(ctx, side)
	for i := 0; i < 60; i++ {
		turn := domain.SideTurn{ID: string(rune(1000 + i)), SideID: side.ID, ClientMessageID: string(rune(2000 + i)), Text: "question", CreatedAt: now.Add(time.Duration(i) * time.Second)}
		if _, created, err := store.ReserveSideTurn(ctx, turn); err != nil || !created {
			t.Fatalf("turn %d: created=%v err=%v", i, created, err)
		}
	}
	turns, _, err := store.SideTurns(ctx, side.ID, time.Time{}, 100)
	if err != nil || len(turns) != 60 {
		t.Fatalf("turns=%d err=%v", len(turns), err)
	}
}

func TestSideStoreEmptyTurnsAreAnArray(t *testing.T) {
	store := newSideStore(nil)
	turns, more, err := store.SideTurns(context.Background(), "missing", time.Time{}, 50)
	if err != nil || more || turns == nil || len(turns) != 0 {
		t.Fatalf("empty turns = %#v, more=%v, err=%v", turns, more, err)
	}
}

func TestClosedSideRejectsLateProviderEvents(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()
	store := newSideStore(nil)
	_, _, _ = store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1, ID: "side-1", MainConversationID: "main-1", Generation: "generation-1"})
	_, _ = store.CloseSideConversation(ctx, "side-1", now)
	if err := store.UpsertSideMessage(ctx, domain.SideMessage{ID: "late", SideID: "side-1"}, "generation-1"); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("late message err=%v", err)
	}
	if err := store.UpsertSideActivity("side-1", "generation-1", domain.SideActivity{ID: "late"}); !errors.Is(err, ErrSideClosed) {
		t.Fatalf("late activity err=%v", err)
	}
}

func TestSideReservationUsesOnlySubmittedReferences(t *testing.T) {
	ctx := context.Background()
	now := time.Now()
	store := newSideStore(nil)
	_, _, _ = store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1, ID: "side", State: "ready", Generation: "g", SelectedText: "removed sun"})
	turn, _, err := store.ReserveSideTurn(ctx, domain.SideTurn{ID: "t", SideID: "side", ClientMessageID: "c", Text: "question"})
	if err != nil {
		t.Fatal(err)
	}
	if turn.SelectionText != "" || turn.ReferenceContext != "" || len(turn.References) != 0 {
		t.Fatalf("removed reference sent: %+v", turn)
	}
	_ = store.SetSideFailed(ctx, "side", "g", "offline", now)
	duplicate, created, err := store.ReserveSideTurn(ctx, turn)
	if err != nil || created || duplicate.ID != turn.ID {
		t.Fatalf("accepted retry while offline: %+v %v %v", duplicate, created, err)
	}
	if _, _, err := store.ReserveSideTurn(ctx, domain.SideTurn{ID: "new", SideID: "side", ClientMessageID: "new", Text: "new"}); !errors.Is(err, ErrSideNotReady) {
		t.Fatalf("offline admission: %v", err)
	}
}

func TestSideClaimsAreIndependentAndOrdered(t *testing.T) {
	ctx := context.Background()
	now := time.Now()
	store := newSideStore(nil)
	for _, id := range []string{"a", "b"} {
		_, _, _ = store.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1, ID: id, MainConversationID: id, State: "ready", Generation: "g"})
	}
	for i, id := range []string{"a", "a", "b"} {
		_, _, err := store.ReserveSideTurn(ctx, domain.SideTurn{ID: fmt.Sprint(i), SideID: id, ClientMessageID: fmt.Sprint(i), Text: "q", CreatedAt: now.Add(time.Duration(i) * time.Second)})
		if err != nil {
			t.Fatal(err)
		}
	}
	first, _, _, _ := store.ClaimNextSideTurn(ctx, map[string]bool{"a": true, "b": true}, now)
	second, _, _, _ := store.ClaimNextSideTurn(ctx, map[string]bool{"a": true, "b": true}, now)
	if first.ID != "0" || second.ID != "2" {
		t.Fatalf("cross-side dispatch: %s %s", first.ID, second.ID)
	}
	if _, _, found, _ := store.ClaimNextSideTurn(ctx, map[string]bool{"a": true, "b": true}, now); found {
		t.Fatal("second turn claimed on running side")
	}
	_ = store.SettleSideTurn(ctx, domain.SideConversation{ID: "a", Generation: "g"}, first, "completed", "", "", now)
	if _, _, found, _ := store.ClaimNextSideTurn(ctx, map[string]bool{"b": true}, now); found {
		t.Fatal("compacting side claimed")
	}
	next, _, found, _ := store.ClaimNextSideTurn(ctx, map[string]bool{"a": true, "b": true}, now)
	if !found || next.ID != "1" {
		t.Fatalf("FIFO: %+v", next)
	}
}

func TestSideRetryRetainsReceiptAndUsesANewProviderAttempt(t *testing.T) {
	ctx := context.Background()
	now := time.Now()
	st := newSideStore(nil)
	_, _, _ = st.CreateSideConversation(ctx, domain.SideConversation{PolicyVersion: 1, ID: "side", State: "ready", Generation: "g"})
	original, _, err := st.ReserveSideTurn(ctx, domain.SideTurn{ID: "turn", SideID: "side", ClientMessageID: "receipt", Text: "it", CreatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	side := domain.SideConversation{ID: "side", Generation: "g"}
	_ = st.SettleSideTurn(ctx, side, original, "failed", "accepted-provider", "failed", now)
	if err := st.RetrySideTurn(ctx, "side", original.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.SettleSideTurn(ctx, side, original, "completed", "accepted-provider", "", now); err != nil {
		t.Fatal(err)
	}
	retry, _, found, err := st.ClaimNextSideTurn(ctx, map[string]bool{"side": true}, now)
	if err != nil || !found || retry.DispatchAttempt != 1 || retry.ProviderTurnID != "" || retry.ClientMessageID != "receipt" || retry.RetryOfTurnID != original.ID || retry.CompletedAt != nil {
		t.Fatalf("retry: %+v, %v", retry, err)
	}
	duplicate, created, err := st.ReserveSideTurn(ctx, original)
	if err != nil || created || duplicate.ID != original.ID {
		t.Fatalf("receipt duplicated: %+v %v %v", duplicate, created, err)
	}
}

func TestSideNamesUseLargestCurrentlyOpenNumber(t *testing.T) {
	for _, tc := range []struct {
		name      string
		labels    []string
		closeLast bool
		want      string
	}{
		{name: "empty", want: "Side Chat"},
		{name: "first counts as one", labels: []string{"Side Chat"}, want: "Side Chat 2"},
		{name: "highest stays open", labels: []string{"Side Chat 3", "Side Chat 4"}, want: "Side Chat 5"},
		{name: "highest closed", labels: []string{"Side Chat 3", "Side Chat 4"}, closeLast: true, want: "Side Chat 4"},
		{name: "custom title", labels: []string{"Investigation"}, want: "Side Chat 2"},
		{name: "hundredth chat", labels: []string{"Side Chat 99"}, want: "Side Chat 100"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, now := context.Background(), time.Now()
			st := newSideStore(nil)
			for i, label := range tc.labels {
				id := fmt.Sprint(i)
				st.sides[id] = domain.SideConversation{ID: id, SessionID: "session", MainConversationID: "main", Label: label}
				if tc.closeLast && i == len(tc.labels)-1 {
					_, _ = st.CloseSideConversation(ctx, id, now)
				}
			}
			// An unrelated parent session must not reserve this session's numbers.
			st.sides["other"] = domain.SideConversation{SessionID: "other", Label: "Side Chat 99"}
			side, _, err := st.CreateSideConversation(ctx, domain.SideConversation{ID: "new", SessionID: "session", MainConversationID: "main", ForceNew: true})
			if err != nil || side.Label != tc.want {
				t.Fatalf("name=%q want=%q err=%v", side.Label, tc.want, err)
			}
		})
	}
}

// savedSideStore returns a side store on a database, and a function that opens
// the same database again like a restarted daemon does.
func savedSideStore(t *testing.T) (*sideStore, func() *sideStore) {
	t.Helper()
	st, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.UpsertProject(t.Context(), domain.ProjectRecord{ID: "session", Path: t.TempDir(), RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateSession(t.Context(), domain.SessionRecord{ProjectID: "session", Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	current := newSideStore(st)
	return current, func() *sideStore {
		if err := current.flush(context.Background()); err != nil {
			t.Fatal(err)
		}
		current = newSideStore(st)
		return current
	}
}

func fillValue(v reflect.Value) {
	switch v.Kind() {
	case reflect.Pointer:
		v.Set(reflect.New(v.Type().Elem()))
		fillValue(v.Elem())
	case reflect.Struct:
		if v.Type() == reflect.TypeFor[time.Time]() {
			v.Set(reflect.ValueOf(time.Unix(1700000000, 0).UTC()))
			return
		}
		for i := range v.NumField() {
			fillValue(v.Field(i))
		}
	case reflect.Slice:
		if v.Type().Elem().Kind() == reflect.Uint8 {
			v.SetBytes([]byte(`{"a":1}`))
			return
		}
		v.Set(reflect.MakeSlice(v.Type(), 1, 1))
		fillValue(v.Index(0))
	case reflect.Map:
		key, value := reflect.New(v.Type().Key()).Elem(), reflect.New(v.Type().Elem()).Elem()
		fillValue(key)
		fillValue(value)
		v.Set(reflect.MakeMap(v.Type()))
		v.SetMapIndex(key, value)
	case reflect.Interface:
		v.Set(reflect.ValueOf("text"))
	case reflect.String:
		v.SetString("text")
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Int, reflect.Int64:
		v.SetInt(7)
	case reflect.Uint64:
		v.SetUint(7)
	case reflect.Float64:
		v.SetFloat(7)
	default:
		panic("no value for " + v.Type().String())
	}
}

// A field that is added to a side chat but not saved would be lost in a restart.
func TestSavedSideChatKeepsEveryField(t *testing.T) {
	check := func(want, got any, err error) {
		t.Helper()
		if err != nil || !reflect.DeepEqual(want, got) {
			t.Errorf("saved %T differs (%v)\nwant %+v\n got %+v", want, err, want, got)
		}
	}
	var side domain.SideConversation
	fillValue(reflect.ValueOf(&side).Elem())
	side.ClosedAt = nil // The record says whether a side is closed.
	rec, err := encodeSide(side)
	if err != nil {
		t.Fatal(err)
	}
	rec.HasWork = true
	decoded, err := decodeSide(rec)
	check(side, decoded, err)

	var turn domain.SideTurn
	fillValue(reflect.ValueOf(&turn).Elem())
	item, err := encodeSideTurn(0, turn)
	if err != nil {
		t.Fatal(err)
	}
	decodedTurn, err := decodeSideTurn(item.Body)
	check(turn, decodedTurn, err)

	var message domain.SideMessage
	fillValue(reflect.ValueOf(&message).Elem())
	item, err = encodeSideMessage(0, message)
	if err != nil {
		t.Fatal(err)
	}
	decodedMessage, err := decodeSideMessage(item.Body)
	check(message, decodedMessage, err)

	var activity domain.SideActivity
	fillValue(reflect.ValueOf(&activity).Elem())
	item, err = encodeSideActivity(0, activity)
	if err != nil {
		t.Fatal(err)
	}
	decodedActivity, err := decodeSideActivity(item.Body)
	check(activity, decodedActivity, err)
}

// A provider can ask without waiting: its turn completes while the question is open.
func TestSideStoreClosesQuestionsWhoseProviderIsGone(t *testing.T) {
	ctx, now := context.Background(), time.Now().UTC()
	for _, how := range []string{"restart", "disconnect"} {
		t.Run(how, func(t *testing.T) {
			store, side, reopen := newSideTitleStore(t)
			turn := domain.SideTurn{ID: "asked", SideID: side.ID, ClientMessageID: "asked", Text: "question", CreatedAt: now}
			turn, _, err := store.ReserveSideTurn(ctx, turn)
			if err != nil {
				t.Fatal(err)
			}
			if err := store.UpsertSideActivity(side.ID, side.Generation, domain.SideActivity{
				ID: "open", SideID: side.ID, TurnID: turn.ID, Kind: "user_input", Status: "pending", RequestID: "request",
			}); err != nil {
				t.Fatal(err)
			}
			if err := store.SettleSideTurn(ctx, side, turn, "completed", "provider-turn", "", now); err != nil {
				t.Fatal(err)
			}
			if _, err := store.SideInput(side.ID, "request"); err != nil {
				t.Fatalf("open question unavailable: %v", err)
			}
			if how == "restart" {
				store = reopen()
			} else if err := store.DisconnectSide(ctx, side.ID, sideAnswerStopped, now); err != nil {
				t.Fatal(err)
			}
			if _, _, err := store.SideTurns(ctx, side.ID, time.Time{}, 0); err != nil {
				t.Fatal(err)
			}
			if got := store.SideActivities(side.ID, []string{turn.ID}); len(got) != 1 || got[0].Status != "failed" {
				t.Fatalf("question after %s = %#v", how, got)
			}
		})
	}
}
