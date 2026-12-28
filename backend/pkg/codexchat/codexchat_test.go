package codexchat

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestReaderFilesASubagentUnderItsLaunch(t *testing.T) {
	reader := NewReader("root")
	read := func(method, params string) []Event { return reader.Read(method, json.RawMessage(params)) }

	read("item/started", `{"threadId":"root","turnId":"t1","item":{"id":"spawn-1","type":"collabAgentToolCall","tool":"spawnAgent","prompt":"Check the build"}}`)
	if early := read("item/started", `{"threadId":"child","turnId":"t2","item":{"id":"cmd-1","type":"commandExecution","command":"make"}}`); len(early) != 0 {
		t.Fatalf("a step went out before its launch was known: %+v", early)
	}
	named := read("item/completed", `{"threadId":"root","turnId":"t1","item":{"id":"spawn-1","type":"collabAgentToolCall","tool":"spawnAgent","receiverThreadIds":["child"]}}`)
	if len(named) != 2 || named[0].ProviderItemID != "spawn-1" || named[1].ProviderItemID != "cmd-1" ||
		!strings.Contains(string(named[1].Detail), `"parentProviderItemId":"spawn-1"`) {
		t.Fatalf("named = %+v", named)
	}
	delta := read("item/commandExecution/outputDelta", `{"threadId":"child","turnId":"t2","itemId":"cmd-1","delta":"ok"}`)
	if len(delta) != 1 || delta[0].Kind != CommandOutputDelta || delta[0].ProviderConversationID != "child" || reader.Launch("child") != "spawn-1" {
		t.Fatalf("delta = %+v, launch = %q", delta, reader.Launch("child"))
	}
}
