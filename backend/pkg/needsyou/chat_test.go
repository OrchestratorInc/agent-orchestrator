package needsyou

import (
	"testing"
	"time"
)

// Orchestrator Cloud's messages to the user have no turn, so two of them are not one.
func TestAMessageAfterOtherNewsClearsNothing(t *testing.T) {
	asked := time.Now()
	entry := func(id string, sequence int64, author ChatEntryAuthor, links string) ChatEntry {
		return ChatEntry{ID: id, Sequence: sequence, Author: author, Links: links, CreatedAt: asked.Add(time.Duration(sequence) * time.Second)}
	}
	item := Item{Since: asked, WorkerLink: "ao://sessions/p/w"}
	raised, other, reply := entry("a", 1, ChatEntryTold, "ao://sessions/p/w asks."), entry("b", 2, ChatEntryTold, "Tests are green."), entry("c", 3, ChatEntryUser, "")
	if NewChat([]ChatEntry{raised, other, reply}, nil).DealtWith(item) {
		t.Fatal("a message after other news cleared the question")
	}
	if !NewChat([]ChatEntry{raised, reply}, nil).DealtWith(item) {
		t.Fatal("the next message did not clear the question")
	}
}
