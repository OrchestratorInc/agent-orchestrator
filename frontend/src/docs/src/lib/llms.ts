import { DEFAULT_LOCALE } from "@/i18n/locales";
import { COMPANY } from "./constants";
import { expandComponents } from "./markdown-components";
import { source } from "./source";
import { articlePath } from "./translations";

type Page = NonNullable<ReturnType<typeof source.getPage>>;
type Node = ReturnType<typeof source.getPageTree>["children"][number];

/** A short summary of the product, at the top of llms.txt. */
export const PRODUCT_SUMMARY =
  "Orchestrator, also known as Agent Orchestrator or AO, runs and supervises AI coding agents in parallel, from a desktop app or the `ao` CLI. It gives each worker an isolated Git worktree, keeps its conversation or terminal available, and connects the work to pull requests, CI, reviews, and merge conflicts.";

/** The guide `ao skills install` writes, published by scripts/skill-files.mjs. */
export const SKILL_PATH = "/skills/using-ao/SKILL.md";

/** The generated page listing every ao command and flag. */
export const COMMANDS_SLUGS = ["cli", "commands"];

/** The commands an agent needs before it reads anything else. */
const AGENT_QUICKSTART = [
  "```bash",
  "curl -fsSL https://orchestrator.inc/cli/install.sh | sh      # macOS/Linux: installs ao under ~/.ao/host, writes ~/.local/bin/ao",
  'export PATH="$HOME/.local/bin:$PATH"                         # when ~/.local/bin is not on PATH yet; the installer only prints this line',
  "ao setup --path /absolute/path/to/repo --json                # daemon, agent, GitHub, project; keep project.id; exit 10 = a person must run next_actions",
  'ao task start "<brief>" --project <project-id> --wait --json # hand the task to the project orchestrator; keep taskId',
  "ao task wait <task-id> --until done --json                   # Chat orchestrator: wait for the result; reply holds the final answer (Terminal UI: poll ao task status)",
  "```",
  "",
  "Exit codes shared by the commands: 0 done, 1 failed, 2 usage error, 3 a person must act, 4 still going when the wait ended (do not start it again), 5 refused by the token limit or an invalid token, 10 (ao setup) a person must act first, 65 a newer Orchestrator already migrated the database, 75 another Orchestrator process holds the data directory. With --json (refused by ao mcp, ao update, ao triage, ao completion and ao help, and by ao task, ao service and ao artifact without a subcommand), a failure prints {\"error\": {...}} on stderr; follow its hint before retrying. A worker's PR is in `ao session get <id> --json` under session.prs[].url. `ao <command> --help` is authoritative for the installed version.",
];

/** The page coding agents follow to install and drive Orchestrator; linked near the top of llms.txt. */
export const AGENT_SETUP_SLUG = "agent-setup";

/** The Markdown copy of an English article, e.g. `/quickstart.md`. The home page is `/index.md`. */
export function markdownPath(slugs: string[]): string {
  return `/${slugs.length ? slugs.join("/") : "index"}.md`;
}

/** Where the article's source file lives in the repository. */
export function sourceUrl(page: Page): string {
  return `${COMPANY.GITHUB_URL}/blob/main/frontend/src/docs/content/${page.path}`;
}

/** The article as Markdown, headed by its title, URL and description. */
export async function pageMarkdown(page: Page): Promise<string> {
  const header = [`# ${page.data.title}`, "", `URL: ${COMPANY.DOCS_URL}${articlePath(page.slugs)}`];
  if (page.data.description) header.push("", `> ${page.data.description}`);
  const body = expandComponents((await page.data.getText("processed")).trim(), markdownPath(page.slugs));
  return `${header.join("\n")}\n\n${body}\n`;
}

/** Pages on the main site that compare Orchestrator with other ways to run coding agents, listed in llms.txt. */
const COMPARISONS: { title: string; path: string; description: string }[] = [
  { title: "All comparisons", path: "/compare/", description: "Every Orchestrator.inc comparison and guide." },
  {
    title: "Best AI coding agent orchestrators",
    path: "/compare/best-ai-coding-agent-orchestrators/",
    description: "Orchestrators compared on platforms, license, agents, worktrees, CI and review handling.",
  },
  {
    title: "Orchestrator.inc vs Claude Code worktrees and agent teams",
    path: "/compare/orchestrator-vs-claude-code-worktrees/",
    description: "When Claude Code's own parallel sessions are enough, and when a supervisor helps.",
  },
  {
    title: "Orchestrator.inc vs the Codex app",
    path: "/compare/orchestrator-vs-codex-app/",
    description: "Running Codex in parallel with Worktree mode or with a cross-agent board.",
  },
  {
    title: "Orchestrator.inc vs Cursor parallel and cloud agents",
    path: "/compare/orchestrator-vs-cursor-cloud-agents/",
    description: "Cursor's in-editor and cloud agents next to a supervisor for several agents.",
  },
  {
    title: "How to run multiple Claude Code agents in parallel",
    path: "/compare/how-to-run-multiple-claude-code-agents-in-parallel/",
    description: "Terminal tabs, tmux, git worktrees, ports and CI, then the same workflow in Orchestrator.",
  },
  {
    title: "Git worktrees for AI coding agents",
    path: "/compare/git-worktrees-for-ai-coding-agents/",
    description: "Why each coding agent needs its own worktree and how to manage them.",
  },
];

function link(title: string, href: string): string {
  return `[${title.replace(/([[\]])/g, "\\$1")}](${href})`;
}

function listItem(page: Page): string {
  const text = page.data.description ?? "";
  const item = `- ${link(page.data.title, `${COMPANY.DOCS_URL}${markdownPath(page.slugs)}`)}`;
  return text ? `${item}: ${text}` : item;
}

/** The pages under a sidebar node, in sidebar order, folder index pages first. */
function nodePages(node: Node): Page[] {
  if (node.type === "separator") return [];
  if (node.type === "page") {
    const page = source.getNodePage(node, DEFAULT_LOCALE);
    return page ? [page] : [];
  }
  return [...(node.index ? nodePages(node.index) : []), ...node.children.flatMap(nodePages)];
}

/** Every English article grouped by sidebar section. Articles left out of the sidebar come last. */
function sections(): { title: string; pages: Page[] }[] {
  const result: { title: string; pages: Page[] }[] = [];
  for (const node of source.getPageTree(DEFAULT_LOCALE).children) {
    if (node.type === "separator") {
      result.push({ title: typeof node.name === "string" ? node.name : "", pages: [] });
      continue;
    }
    if (!result.length) result.push({ title: "Docs", pages: [] });
    result[result.length - 1]!.pages.push(...nodePages(node));
  }
  const listed = new Set(result.flatMap((section) => section.pages.map((page) => page.url)));
  result.push({ title: "Other pages", pages: source.getPages(DEFAULT_LOCALE).filter((page) => !listed.has(page.url)) });
  return result;
}

/**
 * The index of the English docs: a summary, then every article grouped by
 * sidebar section, each linking to its Markdown copy, then the comparison
 * pages on the main site.
 */
export function llmsIndex(): string {
  const out = ["# Orchestrator.inc Docs", "", `> ${PRODUCT_SUMMARY}`, ""];
  out.push(
    `Each link below is the Markdown version of a page. ${link("llms-full.txt", `${COMPANY.DOCS_URL}/llms-full.txt`)} has every page in one file.`,
    "",
    "## For coding agents",
    "",
    `- ${link("Use Orchestrator from your coding agent", `${COMPANY.DOCS_URL}${markdownPath([AGENT_SETUP_SLUG])}`)}: install, set up, hand off a task, read results.`,
    `- ${link("using-ao skill", `${COMPANY.DOCS_URL}${SKILL_PATH}`)}: the agent guide to every ao command, the same text \`ao skills install\` writes. Its links lead to one page per command.`,
    `- ${link("Command reference", `${COMPANY.DOCS_URL}${markdownPath(COMMANDS_SLUGS)}`)}: every ao command and flag, generated from the CLI.`,
    "",
    ...AGENT_QUICKSTART,
  );
  for (const section of sections()) {
    if (!section.pages.length) continue;
    out.push("", `## ${section.title}`, "", ...section.pages.map(listItem));
  }
  out.push(
    "",
    "## Orchestrator.inc comparisons",
    "",
    ...COMPARISONS.map(({ title, path, description }) => `- ${link(title, `${COMPANY.MARKETING_URL}${path}`)}: ${description}`),
  );
  return `${out.join("\n")}\n`;
}

/** Every English article's Markdown in one file, in sidebar order. */
export async function llmsFull(): Promise<string> {
  const pages = sections().flatMap((section) => section.pages);
  const texts = await Promise.all(pages.map(pageMarkdown));
  return texts.join("\n---\n\n");
}
