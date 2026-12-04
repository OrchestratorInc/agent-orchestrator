package cli

import (
	"encoding/json"
	"strings"
	"testing"
)

const agentModelsCatalog = `{"agentId":"codex","selectionMode":"catalog","source":"cache","customModelEntry":"none","allowCustom":false,"models":[
	{"id":"gpt-old","label":"GPT Old","unavailableReason":"needs codex 0.200 or later"},
	{"id":"gpt-mini","label":"GPT Mini"},
	{"id":"gpt-main","label":"GPT Main","isDefault":true}]}`

// `ao agent models` lists the agent's models for this account, its default
// first, with the reason a model cannot start a session.
func TestAgentModelsListsUsableModels(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/agents/codex/models", 200, agentModelsCatalog)

	out, _, err := executeCLI(t, fakeClockDeps(), "agent", "models", "codex")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 4 || !strings.HasPrefix(lines[1], "gpt-main") || !strings.Contains(lines[1], "usable (default)") ||
		!strings.HasPrefix(lines[2], "gpt-old") || !strings.Contains(lines[2], "unavailable: needs codex 0.200 or later") {
		t.Fatalf("output (%d lines):\n%q", len(lines), out)
	}

	out, _, err = executeCLI(t, fakeClockDeps(), "agent", "models", "codex", "--json")
	if err != nil {
		t.Fatalf("--json: %v", err)
	}
	var res agentModelsResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("--json output: %v\n%s", err, out)
	}
	if res.Agent != "codex" || len(res.Models) != 3 || !res.Models[0].Default || !res.Models[0].Usable || res.Models[1].Usable || !res.Models[2].Usable {
		t.Fatalf("--json = %+v", res)
	}

	// Only the runnable models can start a session when the agent names them.
	d.set("GET /api/v1/agents/opencode/models", 200, `{"agentId":"opencode","models":[{"id":"a"},{"id":"b"}],"runnableModels":["b"]}`)
	out, _, err = executeCLI(t, fakeClockDeps(), "agent", "models", "opencode", "--json")
	if err != nil {
		t.Fatalf("opencode --json: %v", err)
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.Models[0].Usable || !res.Models[1].Usable {
		t.Fatalf("runnable: %v %+v", err, res)
	}

	if _, _, err := executeCLI(t, fakeClockDeps(), "agent", "models"); ExitCode(err) != 2 {
		t.Fatalf("no agent: exit = %d, want 2", ExitCode(err))
	}
}

// A list the daemon is still loading, as on its first read after a start, is
// waited for instead of reported as empty.
func TestAgentModelsWaitsForAListStillLoading(t *testing.T) {
	d := newTaskDaemon(t)
	reads := 0
	d.setFunc("GET /api/v1/agents/codex/models", func() (int, string) {
		reads++
		if reads < 3 {
			return 200, `{"agentId":"codex","models":[],"refreshState":"refreshing"}`
		}
		return 200, agentModelsCatalog
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "agent", "models", "codex")
	if err != nil || reads != 3 || !strings.Contains(out, "gpt-main") {
		t.Fatalf("reads = %d, err = %v, output:\n%s", reads, err, out)
	}

	// A list still loading when the wait ends says so, instead of "no models".
	d.set("GET /api/v1/agents/opencode/models", 200, `{"agentId":"opencode","models":[],"refreshState":"refreshing"}`)
	out, _, err = executeCLI(t, fakeClockDeps(), "agent", "models", "opencode")
	if err != nil || !strings.Contains(out, "still loading") {
		t.Fatalf("err = %v, output:\n%s", err, out)
	}
	out, _, _ = executeCLI(t, fakeClockDeps(), "agent", "models", "opencode", "--json")
	var res agentModelsResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || !res.Loading {
		t.Fatalf("--json: %v %+v", err, res)
	}
}

// A model refusal names only models the account can start a session on.
func TestUsableModelsLeaveOutUnavailableOnes(t *testing.T) {
	var cat agentModelCatalog
	if err := json.Unmarshal([]byte(agentModelsCatalog), &cat); err != nil {
		t.Fatal(err)
	}
	if got := cat.usable("gpt-mini"); len(got) != 1 || got[0] != "gpt-main" {
		t.Fatalf("usable = %v, want [gpt-main]", got)
	}
}

// A worker the daemon refuses to start for its model has no session to switch,
// so the fix names the project setting and a model the account lists.
func TestTaskStartUnsupportedModelNamesTheProjectSetting(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators/delegate", 409, `{"error":"conflict","code":"UNSUPPORTED_MODEL","message":"model is not supported by the selected harness"}`)
	d.set("GET /api/v1/agents/claude-code/models", 200, `{"agentId":"claude-code","models":[{"id":"sonnet"},{"id":"opus","isDefault":true}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--wait", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	want := "set a model this account can use with `ao project set-config repo --model opus`, then start the task again; `ao agent models claude-code` lists them"
	if res["status"] != "failed" || res["fix"] != want {
		t.Fatalf("result = %v", res)
	}
}
