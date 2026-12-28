// Publishes the using-ao skill, the agent guide `ao skills install` writes,
// at /skills/using-ao/ so agents outside Orchestrator can fetch the same text.
import { cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = fileURLToPath(new URL("../../../../backend/internal/skillassets/using-ao/", import.meta.url));
export const skillOutput = fileURLToPath(new URL("../public/skills/using-ao/", import.meta.url));

export function publishSkill(from = source, to = skillOutput) {
  if (!existsSync(`${from}/SKILL.md`)) throw new Error(`No using-ao skill at ${from}`);
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true, filter: (path) => !path.endsWith(".go") });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) publishSkill();
