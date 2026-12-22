package piacp

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// fakeAO stands in for `ao mcp`: its browser_run answers with the capability it
// was started with, and never answers the code "slow".
const fakeAO = `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || params.arguments?.code === "slow") return;
  const text = process.env.AO_BROWSER_CAPABILITY;
  const result = method === "tools/list" ? { tools: ["html_render", "browser_run"].map((name) => ({ name, inputSchema: { type: "object" } })) }
    : method === "tools/call" ? { content: [{ type: "text", text }], isError: params.arguments.code === "bad" } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
});
`

const browserHarness = `import { existsSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const file = process.env.AO_PI_BROWSER_FILE;
let loads = 0;
// The extension's connection does not hold its process open; pi-acp's socket does.
const alive = setInterval(() => {}, 1000);
const load = async () => {
  const tools = {};
  const loaded = await import(pathToFileURL(process.argv[2]).href + "?load=" + ++loads);
  await loaded.default({ registerTool(tool) { tools[tool.name] = tool; } });
  return tools;
};
const run = (tools, code, signal) => tools.browser_run.execute("1", { code }, signal).then((r) => r.content[0].text, (e) => "error: " + e.message);
const first = await load();
const r = { tools: Object.keys(first), leftBehind: existsSync(file) || "AO_PI_BROWSER_FILE" in process.env };
r.first = await run(first, "ok");
r.failed = await run(first, "bad");
r.stopped = await run(first, "slow", AbortSignal.timeout(100));
writeFileSync(file, "cap-2");
await load();
r.relaunched = await run(first, "ok");
console.log(JSON.stringify(r));
clearInterval(alive);
`

func TestExtensionGivesPiTheBrowserTools(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake ao is a shebang script")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the extension")
	}
	dir := t.TempDir()
	env := map[string]string{"AO_BROWSER_CAPABILITY": "cap-1"}
	if err := offerBrowserTools(acpdriver.LaunchConfig{DataDir: dir, SessionID: "s1"}, env); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(env[browserFileEnv]); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("browser access file: %v, %v", info, err)
	}
	for name, content := range map[string]string{"ao": fakeAO, "ext.mjs": string(steerExtension), "harness.mjs": browserHarness} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o700); err != nil { //nolint:gosec // the fake ao must be executable
			t.Fatal(err)
		}
	}
	cmd := exec.CommandContext(t.Context(), node, filepath.Join(dir, "harness.mjs"), filepath.Join(dir, "ext.mjs"))
	cmd.Env = append(os.Environ(), "PATH="+dir+string(os.PathListSeparator)+os.Getenv("PATH"),
		steerDirEnv+"=", browserFileEnv+"="+env[browserFileEnv])
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("harness: %v\n%s", err, out)
	}
	var got struct {
		Tools                              []string
		LeftBehind                         bool
		First, Failed, Stopped, Relaunched string
	}
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	if len(got.Tools) != 1 || got.Tools[0] != "browser_run" || got.LeftBehind {
		t.Fatalf("tools %v, access left behind %v", got.Tools, got.LeftBehind)
	}
	if got.First != "cap-1" || got.Failed != "error: cap-1" || got.Stopped != "error: Stopped" || got.Relaunched != "cap-2" {
		t.Fatalf("results = %+v", got)
	}
}
