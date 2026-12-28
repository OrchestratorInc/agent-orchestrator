package chat

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

func TestClientPayloadHashPreservesLegacyEmptySenderHash(t *testing.T) {
	msg := ports.ChatUserMessage{ClientMessageID: "c1", Text: "hi"}
	got, err := chatflow.ClientPayloadHash(msg)
	if err != nil {
		t.Fatalf("clientPayloadHash: %v", err)
	}

	legacyPayload, err := json.Marshal(struct {
		Text           string
		Content        []ports.ChatContent
		Origin         domain.MessageOrigin
		AuthoredByUser bool
		Settings       ports.ChatTurnSettings
	}{msg.Text, nil, chatflow.NormalizeOrigin(msg.Origin), msg.AuthoredByUser, msg.Settings})
	if err != nil {
		t.Fatalf("marshal legacy payload: %v", err)
	}
	want := fmt.Sprintf("%x", sha256.Sum256(legacyPayload))
	if got != want {
		t.Fatalf("empty sender hash = %s, want legacy %s", got, want)
	}

	withSender, err := chatflow.ClientPayloadHash(ports.ChatUserMessage{
		ClientMessageID: "c1", Text: "hi", SenderSessionID: "worker-1",
	})
	if err != nil {
		t.Fatalf("clientPayloadHash with sender: %v", err)
	}
	if withSender == got {
		t.Fatal("sender identity did not change the payload hash")
	}
}

func TestClientPayloadHashDistinguishesContinuation(t *testing.T) {
	ordinary := ports.ChatUserMessage{ClientMessageID: "c1", Text: "Continue from where you stopped."}
	continued := ordinary
	continued.Continuation = true
	first, err := chatflow.ClientPayloadHash(ordinary)
	if err != nil {
		t.Fatal(err)
	}
	second, err := chatflow.ClientPayloadHash(continued)
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("continuation must change the client payload hash")
	}
	stored := domain.ConversationMessage{Text: ordinary.Text, Origin: domain.MessageOriginHuman}
	if chatflow.LegacyMessageMatches(stored, continued) {
		t.Fatal("ordinary message must not match a continuation")
	}
	stored.Continuation = true
	if !chatflow.LegacyMessageMatches(stored, continued) {
		t.Fatal("matching continuation must remain idempotent")
	}
}

func TestClientPayloadFileFormattingPreservesLegacyRetryIdentity(t *testing.T) {
	ref := testFileReference()
	msg := ports.ChatUserMessage{ClientMessageID: "receipt", Text: "question", Content: []ports.ChatContent{{Type: "file_reference", FileReference: &ref}}}
	legacy, err := chatflow.ClientPayloadHash(msg)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(msg.Content)
	stored := domain.ConversationMessage{Text: msg.Text, Origin: domain.MessageOriginHuman, DeliveryContentJSON: string(raw)}
	msg.Content[0].Text = FileReferenceQuotedPath
	current, err := chatflow.ClientPayloadHash(msg)
	if err != nil {
		t.Fatal(err)
	}
	if current != legacy || !chatflow.LegacyMessageMatches(stored, msg) {
		t.Fatal("prompt format changed a frozen client receipt")
	}
	if msg.Content[0].Text != FileReferenceQuotedPath {
		t.Fatal("hashing mutated the saved dispatch format")
	}
	ref.Lines[0].Text = "different code"
	changed, err := chatflow.ClientPayloadHash(msg)
	if err != nil {
		t.Fatal(err)
	}
	if changed == legacy || chatflow.LegacyMessageMatches(stored, msg) {
		t.Fatal("changed captured code reused a receipt")
	}
}
