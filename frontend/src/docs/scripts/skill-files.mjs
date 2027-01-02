// Publishes the using-ao skill, the agent guide `ao skills install` writes,
// at /skills/using-ao/ so agents outside Orchestrator can fetch the same text.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = fileURLToPath(new URL("../../../../backend/internal/skillassets/using-ao/", import.meta.url));
export const skillOutput = fileURLToPath(new URL("../public/skills/using-ao/", import.meta.url));

const TEST_SUITE_GUIDE = "verify.md";

// The published guide covers what every install has, so not the Test suite preview. skillassets.go reads the same marks.
export function withoutTestSuite(guide) {
  return guide
    .replace(/^<!-- test suite: on -->\n[\s\S]*?(?=^<!-- test suite: (?:off|end) -->\n)/gm, "")
    .replace(/^<!-- test suite: (?:off|end) -->\n/gm, "");
}

export function publishSkill(from = source, to = skillOutput) {
  if (!existsSync(`${from}/SKILL.md`)) throw new Error(`No using-ao skill at ${from}`);
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true, filter: (path) => !path.endsWith(".go") && !path.endsWith(TEST_SUITE_GUIDE) });
  for (const entry of readdirSync(to, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    writeFileSync(file, withoutTestSuite(readFileSync(file, "utf8")));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) publishSkill();
