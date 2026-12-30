// agent-orchestrator: managed browser_run extension
import { spawn, spawnSync } from "node:child_process";

// The launcher supplies only the executable. The child inherits this
// session's credentials. Use the CLI's schema and content blocks verbatim.
export default function (pi) {
  const command = process.env.AO_BROWSER_RUN_COMMAND;
  if (!command || !process.env.AO_SESSION_ID || !process.env.AO_BROWSER_CAPABILITY) return;

  const schema = spawnSync(command, ["browser", "run", "--schema"], {
    encoding: "utf8", timeout: 5000, windowsHide: true,
  });
  if (schema.status !== 0) return;
  const definition = JSON.parse(schema.stdout);
  pi.registerTool({
    name: definition.name,
    label: definition.title,
    description: definition.description,
    parameters: definition.inputSchema,
    // OMP otherwise exposes the tool through the write tool's device menu.
    loadMode: "essential",
    approval: "exec",
    async execute(_id, args, signal) {
      const child = spawn(command, ["browser", "run"], {
        signal, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      });
      return new Promise((resolve, reject) => {
        let output = "";
        child.once("error", reject);
        child.stdin.on("error", reject);
        child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
        child.once("close", (status) => {
          let result;
          try {
            result = JSON.parse(output);
          } catch {
            reject(new Error("browser_run returned no valid result"));
            return;
          }
          if (status !== 0 || result.isError) {
            reject(new Error(result.content?.find(block => block.type === "text")?.text || "browser_run failed"));
            return;
          }
          resolve({ content: result.content });
        });
        child.stdin.end(JSON.stringify(args));
      });
    },
  });
}
