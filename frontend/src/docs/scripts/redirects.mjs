// Writes a page at each retired URL that sends readers to its replacement,
// and a one-line Markdown copy beside it. GitHub Pages has no redirects.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = "https://docs.orchestrator.inc";
const out = fileURLToPath(new URL("../out", import.meta.url));

const REDIRECTS = {
  "examples": "guides/good-tasks",
  "guides/agent-setup": "agent-setup",
  "guides/ci-recovery": "guides/reactions",
  "plugins/authoring": "architecture",
  "plugins/notifiers/dashboard": "plugins/notifiers",
  "plugins/notifiers/desktop": "plugins/notifiers",
  "plugins/notifiers/webhook": "plugins/webhook",
  "plugins/runtimes": "chat-and-terminal",
  "plugins/scm/github": "plugins/scm",
  "plugins/terminals": "chat-and-terminal",
  "plugins/terminals/iterm2": "chat-and-terminal",
  "plugins/terminals/web": "chat-and-terminal",
  "plugins/trackers/github": "plugins/trackers",
  "plugins/workspaces": "configuration/worktrees",
  "plugins/workspaces/worktree": "configuration/worktrees",
};

for (const [from, to] of Object.entries(REDIRECTS)) {
  const page = join(out, from, "index.html");
  if (existsSync(page)) throw new Error(`/${from}/ is still a page, so it cannot redirect.`);
  if (!existsSync(join(out, to, "index.html"))) throw new Error(`/${from}/ redirects to /${to}/, which does not exist.`);
  mkdirSync(join(out, from), { recursive: true });
  writeFileSync(
    page,
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>This page has moved</title>
<link rel="canonical" href="${SITE}/${to}/">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=/${to}/">
</head>
<body><p>This page has moved to <a href="/${to}/">${SITE}/${to}/</a>.</p></body>
</html>
`,
  );
  writeFileSync(join(out, `${from}.md`), `This page has moved to [${SITE}/${to}.md](${SITE}/${to}.md).\n`);
}
