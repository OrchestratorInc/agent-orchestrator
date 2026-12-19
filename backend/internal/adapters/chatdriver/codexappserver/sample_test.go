package codexappserver

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestSamplePromptAsksTheThreadAboutASettledTurn(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondTo("thread/sample", `{"sourceTurnId":"turn-1","responseId":"resp-1","text":"{\"prompt\":\"Fix both bugs\"}","inputTokens":26864,"cachedInputTokens":22400,"outputTokens":11}`)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()
	text, err := conv.(ports.ChatPromptSampler).SamplePrompt(context.Background(), "turn-1", "Suggest the next message.")
	if err != nil || text != `{"prompt":"Fix both bugs"}` {
		t.Fatalf("sample = %q, %v", text, err)
	}
	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/sample" })
	var params map[string]string
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatal(err)
	}
	if params["threadId"] != "thread-1" || params["expectedTurnId"] != "turn-1" || params["prompt"] != "Suggest the next message." || params["effort"] != "low" {
		t.Fatalf("thread/sample params = %v", params)
	}
}
