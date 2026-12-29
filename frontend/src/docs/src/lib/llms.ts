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
  `On Windows x64 and arm64, use the [desktop app](${COMPANY.DOCS_URL}/installation.md#where-the-ao-command-is). v0.16.3 has no Windows CLI-only ZIP. In PowerShell, replace the leading \`ao\` in each command with \`& "$env:LOCALAPPDATA\\Programs\\agent-orchestrator\\resources\\daemon\\ao.exe"\` for the default per-user install. Adjust the path for other installs. On macOS or Linux, use the bundled CLI or [install the CLI only](${COMPANY.DOCS_URL}/installation.md#install-the-cli-only). Confirm the working directory is the intended Git repository. Run each step separately.`,
  "",
  "1. Run `ao version`, then `ao setup --path . --json`. Keep `--path` even with `--start`, since `AO_PROJECT_ID` otherwise takes precedence over the current directory. On exit 10, inspect `steps` and `next_actions` and have the person complete any login before retrying setup. Continue only when `ready` is true and `project.path` matches.",
  '2. Replace PROJECT_ID with `project.id`. Check that `README.md` exists on the worker’s base branch, usually the remote default. With no remote, check the local default branch. If present, try `ao task start "Quote the first heading in README.md. Do not edit files, commit, push or open a PR." --worker --project PROJECT_ID --wait --json`. Omit `--worker` to delegate through the orchestrator. This confirms startup. Save the full `taskId`.',
  "3. Replace TASK_ID with `taskId`. For Chat, run `ao task wait TASK_ID --until done --json` and check `status` and `reply` against the file. For Terminal UI, check `ao task status TASK_ID --json` and the session terminal.",
  "",
  `On exit 3, check for a question or approval. On exit 4, the wait ended without confirmation. Do not resubmit. Follow the existing task ID. See [exit codes and errors](${COMPANY.DOCS_URL}/agent-setup.md#exit-codes-and-errors).`,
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
 * sidebar section, each linking to its Markdown copy.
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
  return `${out.join("\n")}\n`;
}

/** Every English article's Markdown in one file, in sidebar order. */
export async function llmsFull(): Promise<string> {
  const pages = sections().flatMap((section) => section.pages);
  const texts = await Promise.all(pages.map(pageMarkdown));
  return texts.join("\n---\n\n");
}
