package store_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// Walking a conversation's pages from the newest returns every message exactly
// once, and never shows a turn (by a message or a tool row) on a page that lacks
// its prompt, when the turn fits in one page. a00ef3c770 (#7165) fixed pages
// that held the newest N rows: 96 of 232 worker chats on a real database opened
// with a turn whose prompt sat behind "Load earlier messages". The input under
// testdata/fuzz is the one the fuzzer found on its parent.
func FuzzConversationPagesNeverOrphanATurn(f *testing.F) {
	f.Add([]byte{0, 0}, uint8(0)) // one turn, no tools
	f.Add([]byte{1, 0, 0}, uint8(2))

	s := sqlitetest.MustOpenAt(f, f.TempDir())
	if err := s.UpsertProject(context.Background(), domain.ProjectRecord{ID: "hist", Path: "/tmp/hist", RegisteredAt: histClock}); err != nil {
		f.Fatal(err)
	}
	iteration := 0
	f.Fuzz(func(t *testing.T, shape []byte, limitSel uint8) {
		next := func() int {
			if len(shape) == 0 {
				return 0
			}
			b := shape[0]
			shape = shape[1:]
			return int(b)
		}
		ctx := context.Background()
		iteration++
		rec := sampleRecord("hist")
		rec.Mode = domain.SessionModeChat
		session, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatal(err)
		}
		conversation, err := s.CreateConversation(ctx, fmt.Sprintf("conv-%d", iteration), domain.ConversationScopeSession, "hist", session.ID, histClock)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.ClaimChatControllerGeneration(ctx, session.ID, "gen-1"); err != nil {
			t.Fatal(err)
		}

		turns := 1 + next()%5
		limit := int64(2 + int(limitSel)%4) // 2..5 messages; every turn has 2
		for i := 0; i < turns; i++ {
			turnID := fmt.Sprintf("c%dt%d", iteration, i) // turn ids are global keys
			providerTurn := "provider-" + turnID
			at := histClock.Add(time.Duration(i) * time.Minute)
			if created, err := s.AppendUserMessage(ctx, conversation.ID, session.ID, "gen-1", domain.ConversationMessage{
				ID: turnID + "-prompt", Text: turnID + " prompt", Origin: domain.MessageOriginAutomation,
			}, turnID, at); err != nil || !created {
				t.Fatalf("prompt %s: created=%v err=%v", turnID, created, err)
			}
			if err := s.BindTurnToProvider(ctx, turnID, providerTurn, at); err != nil {
				t.Fatal(err)
			}
			for j, tools := 0, next()%6; j < tools; j++ {
				if err := s.UpsertActivity(ctx, conversation.ID, providerTurn, domain.ConversationActivity{
					ID: fmt.Sprintf("%s-tool-%d", turnID, j), Kind: domain.ActivityKindCommand,
					Status: domain.ActivityStatusCompleted, Summary: "go test", ProviderItemID: fmt.Sprintf("%s-exec-%d", turnID, j),
				}, at); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.AppendAssistantDelta(ctx, conversation.ID, turnID+"-reply", providerTurn, turnID+" reply", turnID+"-reply", at); err != nil {
				t.Fatal(err)
			}
			if err := s.SettleTurn(ctx, conversation.ID, providerTurn, domain.TurnStateCompleted, "", at); err != nil {
				t.Fatal(err)
			}
		}

		seen := map[string]int{}
		before := int64(0)
		for page := 0; ; page++ {
			if page > 4*turns+4 {
				t.Fatal("paging did not terminate")
			}
			snapshot, err := s.LoadConversationSnapshotPage(ctx, conversation.ID, before, limit)
			if err != nil {
				t.Fatal(err)
			}
			prompts, shown := map[string]bool{}, map[string]string{}
			var rows []string
			for _, m := range snapshot.Messages {
				turn, kind, _ := strings.Cut(m.Text, " ")
				seen[m.Text]++
				rows = append(rows, m.Text)
				if kind == "prompt" {
					prompts[turn] = true
				}
				shown[turn] = m.Text
			}
			for _, a := range snapshot.Activities {
				turn, _, _ := strings.Cut(a.ID, "-")
				rows = append(rows, a.ID)
				shown[turn] = a.ID
			}
			for turn, row := range shown {
				if !prompts[turn] {
					t.Fatalf("%d turns, limit %d: page %d shows %s of turn %s without its prompt; page rows %v",
						turns, limit, page, row, turn, rows)
				}
			}
			if !snapshot.HasMoreBefore {
				break
			}
			before = snapshot.OldestSequence
		}
		for i := 0; i < turns; i++ {
			for _, kind := range []string{"prompt", "reply"} {
				text := fmt.Sprintf("c%dt%d %s", iteration, i, kind)
				if n := seen[text]; n != 1 {
					t.Fatalf("%q seen %d times across pages, want 1", text, n)
				}
			}
		}
	})
}
