import { COMPANY } from "./constants";
import { DESKTOP_DOWNLOADS, downloadUrl } from "./downloads";
import { harnessSupport } from "./harness-support";
import { STATUS_LABEL, type PlatformStatus } from "./platform-status";

/*
 * The `.md` copies and llms.txt files are built from each article's processed
 * Markdown, where MDX components stay as JSX tags. Readers of those files
 * (often coding agents) never run the components, so a tag such as
 * `<InstallDownloads />` shows nothing. This turns the components whose
 * content would otherwise be lost into plain Markdown.
 */

const PLATFORM_NAMES: [attribute: string, name: string][] = [
  ["macos", "macOS"],
  ["linux", "Linux"],
  ["windows", "Windows"],
];

/** `name="value"` attributes of one JSX tag. */
function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of tag.matchAll(/([A-Za-z]+)="((?:[^"\\]|\\.)*)"/g)) result[match[1]!] = match[2]!;
  return result;
}

/** The `<InstallDownloads />` table as a Markdown list of direct download links. */
export function installDownloadsMarkdown(): string {
  const lines = ["Download the latest Orchestrator desktop release:", ""];
  for (const { platform, assets } of DESKTOP_DOWNLOADS) {
    lines.push(`- ${platform}: ${assets.map(([label, asset]) => `[${label}](${downloadUrl(asset)})`).join(" · ")}`);
  }
  return lines.join("\n");
}

function platformSupportMarkdown(tag: string): string {
  const attrs = attributes(tag);
  const status = (name: string) => STATUS_LABEL[(attrs[name] as PlatformStatus | undefined) ?? "full"] ?? STATUS_LABEL.full;
  const lines = PLATFORM_NAMES.map(([attribute, name]) => `- ${name}: ${status(attribute)}`);
  // A JSX `note` is stringified as "<>text</>".
  const note = attrs.note?.replace(/^<>/, "").replace(/<\/>$/, "").trim();
  return ["Platform support:", "", ...lines, ...(note ? ["", note] : [])].join("\n");
}

const HTML_ALIAS_TO_HEADING = new Map([
  ["/configuration/lifecycle-automation.md#what-ao-handles", "#what-orchestrator-handles"],
  ["/guides/review-loop.md#ao-reviewer-agents", "#orchestrator-reviewer-agents"],
  ["/installation.md#where-ao-is", "#where-the-ao-command-is"],
  ["/installation.md#where-ao-stores-data", "#where-orchestrator-stores-data"],
]);

function docsHref(href: string, currentPage = ""): string {
  if (!href.startsWith("/") && !href.startsWith("#")) return href;
  const path = href.split("#", 1)[0]!;
  if (/\.[a-z0-9]+$/i.test(path)) return `${COMPANY.DOCS_URL}${href}`;
  const target = path ? `${path.replace(/\/+$/, "") || "/index"}.md` : currentPage;
  const fragment = href.slice(path.length);
  const heading = HTML_ALIAS_TO_HEADING.get(target + fragment) ?? fragment;
  return target ? `${COMPANY.DOCS_URL}${target}${heading}` : heading;
}

function cardMarkdown(tag: string): string {
  const { title = "", href, description } = attributes(tag);
  const label = href ? `[${title}](${docsHref(href)})` : title;
  return `- ${label}${description ? `: ${description}` : ""}`;
}

/** The overview's agent columns as a support table, from the same harness data. */
function agentColumnsMarkdown(tag: string): string | null {
  const agents = [...decodeEntities(tag).matchAll(/\{\s*id:\s*"([^"]+)",\s*name:\s*"([^"]+)",\s*href:\s*"([^"]+)"\s*\}/g)];
  if (agents.length === 0) return null;
  const support = (value: boolean | undefined) => (value ? "Supported" : "Not supported");
  return [
    "| Agent | Terminal UI | Chat | Reviewer |",
    "| --- | --- | --- | --- |",
    ...agents.map(([, id, name, href]) => {
      const row = harnessSupport(id!);
      return `| [${name}](${docsHref(href!)}) (\`${id}\`) | ${support(row?.terminal)} | ${support(row?.chat)} | ${support(row?.reviewer)} |`;
    }),
  ].join("\n");
}

/** A terminal illustration inside a card, kept as its commands. */
function terminalArtMarkdown(tag: string): string | null {
  const list = /lines=\{(\[[^]*\])\}/.exec(tag)?.[1];
  if (!list) return null;
  try {
    const lines = (JSON.parse(list) as string[]).map((line) => line.replace(/^\$ /, ""));
    return ["", "  ```sh", ...lines.map((line) => `  ${line}`), "  ```"].join("\n");
  } catch {
    return null;
  }
}

/** List-item and block-quote markers that can come before a code fence, e.g. "* ```mdx". */
const CONTAINER_PREFIX = /^(?:(?:[*+-]|\d+[.)])\s+|>\s?)*/;

type Fence = { marker: string; quoteDepth: number };

/** The fence that opens a fenced code block on this line, if any, with how many block quotes it sits in. */
function openingFence(line: string): Fence | undefined {
  const trimmed = line.trim();
  const prefix = CONTAINER_PREFIX.exec(trimmed)?.[0] ?? "";
  const marker = /^(`{3,}|~{3,})/.exec(trimmed.slice(prefix.length))?.[1];
  return marker ? { marker, quoteDepth: (prefix.match(/>/g) ?? []).length } : undefined;
}

/**
 * Whether this line closes the open fence. Inside a fence every line is literal
 * content: only the block quotes the fence opened in are removed, so "- ```"
 * does not close a top-level fence but "> ```" closes one opened in a quote.
 */
function closesFence(line: string, fence: Fence): boolean {
  let rest = line.trim();
  for (let depth = 0; depth < fence.quoteDepth; depth++) rest = rest.replace(/^>\s?/, "").trimStart();
  const marker = /^(`{3,}|~{3,})\s*$/.exec(rest)?.[1];
  return !!marker && marker[0] === fence.marker[0] && marker.length >= fence.marker.length;
}

/** Whether a JSX tag is complete: it ends with "/>" outside any quoted attribute value. */
function tagComplete(tag: string): boolean {
  let quote: string | undefined;
  for (let i = 0; i < tag.length; i++) {
    const char = tag[i]!;
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "/" && tag[i + 1] === ">") return i + 2 === tag.length;
  }
  return false;
}

/** Whether an opening tag is complete: it ends with ">" outside any quoted attribute value. */
function openingComplete(tag: string): boolean {
  let quote: string | undefined;
  let depth = 0;
  for (let i = 0; i < tag.length; i++) {
    const char = tag[i]!;
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === ">" && depth === 0) return i + 1 === tag.length;
  }
  return false;
}

function decodeEntities(text: string): string {
  return text.replace(/&#x22;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
}

/** Reads a tag that may span several lines, starting at lines[index]; returns it and its last line's index. */
function readTag(lines: string[], index: number): { tag: string; end: number } {
  let tag = lines[index]!.trim();
  let end = index;
  while (!tagComplete(tag) && !openingComplete(tag) && end + 1 < lines.length) tag += `\n${lines[++end]!.trim()}`;
  return { tag, end };
}

function imageMarkdown(attrs: Record<string, string>): string {
  const src = attrs.src ?? "";
  return `![${decodeEntities(attrs.alt ?? "")}](${src.startsWith("/") ? `${COMPANY.DOCS_URL}${src}` : src})`;
}

/** An annotated screenshot: the image, then its numbered points as a numbered list. */
function annotatedMarkdown(lines: string[], index: number): { markdown: string; end: number } {
  const opening = readTag(lines, index);
  const image = imageMarkdown(attributes(opening.tag));
  if (tagComplete(opening.tag)) return { markdown: image, end: opening.end };
  const items: string[] = [];
  let end = opening.end + 1;
  for (; end < lines.length && lines[end]!.trim() !== "</Annotated>"; end++) {
    if (!/^<Mark\b/.test(lines[end]!.trim())) continue;
    const contentIndent = (/^\s*/.exec(lines[end]!)?.[0].length ?? 0) + 2;
    const mark = readTag(lines, end);
    end = mark.end;
    const parts: string[] = [];
    if (!tagComplete(mark.tag)) {
      while (end + 1 < lines.length && lines[end + 1]!.trim() !== "</Mark>") {
        const line = lines[++end]!;
        if (line.trim()) parts.push(line.slice(Math.min(contentIndent, /^\s*/.exec(line)?.[0].length ?? 0)));
      }
      end++;
    }
    const text = parts.join("").replace(/\s+/g, " ").trim();
    const title = decodeEntities(attributes(mark.tag).title ?? "");
    items.push(`${items.length + 1}. **${title}**${text ? `: ${text}` : ""}`);
  }
  return { markdown: [image, ...(items.length > 0 ? ["", ...items] : [])].join("\n"), end };
}

/** A diagram: its label, one list item per column naming its boxes, then its caption. */
function diagramMarkdown(lines: string[], index: number): { markdown: string; end: number } {
  const opening = readTag(lines, index);
  const { label, caption } = attributes(opening.tag);
  const columns: { title: string; nodes: string[] }[] = [];
  let end = opening.end + 1;
  for (; end < lines.length && lines[end]!.trim() !== "</Diagram>"; end++) {
    const trimmed = lines[end]!.trim();
    if (/^<DiagramColumn\b/.test(trimmed)) columns.push({ title: decodeEntities(attributes(trimmed).title ?? ""), nodes: [] });
    else if (/^<DiagramNode\b/.test(trimmed)) {
      const node = readTag(lines, end);
      end = node.end;
      const decoded = decodeEntities(node.tag);
      const attrs = attributes(node.tag);
      const parts = [...(/parts=["{]?\[([^\]]*)\]/.exec(decoded)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
      const details = [attrs.detail ? decodeEntities(attrs.detail) : "", ...parts].filter(Boolean);
      columns.at(-1)?.nodes.push(`${decodeEntities(attrs.title ?? "")}${details.length > 0 ? ` (${details.join(", ")})` : ""}`);
    }
  }
  const markdown = [
    ...(label ? [`${decodeEntities(label)}:`, ""] : []),
    ...columns.map((column, i) => `${i + 1}. **${column.title}**: ${column.nodes.join("; ")}`),
    ...(caption ? ["", decodeEntities(caption)] : []),
  ].join("\n");
  return { markdown, end };
}

/** Components whose whole tag is converted. A tag may span several lines. */
const TAG_START = /^<(PlatformSupport|Card|FeatureCard|Screenshot|SectionHeader|AgentColumns|InDepth|Flow)\b/;

/** Layout wrappers: the tags go and their content stays, dedented. */
const WRAPPER = /^<\/?(Hero|Actions|Showcase|ShowcaseItem|FeatureGrid)\b[^]*>$/;

function convertTag(name: string, tag: string): string | null {
  const attrs = attributes(tag);
  switch (name) {
    case "Card":
    case "FeatureCard":
      return cardMarkdown(tag);
    case "PlatformSupport":
      return platformSupportMarkdown(tag);
    case "Screenshot":
      return imageMarkdown(attrs);
    case "SectionHeader":
      return attrs.title ? `## ${attrs.title}` : null;
    case "AgentColumns":
      return agentColumnsMarkdown(tag);
    case "Flow": {
      const list = /steps=["{]?\[([^]*)\][}"]?/.exec(decodeEntities(tag))?.[1] ?? "";
      const steps = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      return steps.length > 0 ? steps.join(" → ") : null;
    }
    case "InDepth": {
      const links = [...decodeEntities(tag).matchAll(/\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\]/g)];
      return links.length > 0 ? ["In depth:", "", ...links.map(([, text, href]) => `- [${text}](${docsHref(href!)})`)].join("\n") : null;
    }
    default:
      return null;
  }
}

/** Turns MDX components into Markdown, leaving fenced code blocks untouched. */
export function expandComponents(markdown: string, currentPage = ""): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  const paragraphs = new Set<number>();
  let fence: Fence | undefined;
  let inCards = false;
  let wrapperDepth = 0;
  let skipUntil: string | undefined;
  let sectionLevel = 2;
  const containers: (number | null)[] = [];
  for (let index = 0; index < lines.length; index++) {
    const indent = " ".repeat(wrapperDepth * 2);
    const raw = lines[index]!;
    const line = dedent(raw.startsWith(indent) ? raw.slice(indent.length) : raw.trimStart(), containers);
    const trimmed = line.trim();
    if (!fence && CONTAINER_OPEN.test(trimmed)) containers.push(null);
    else if (!fence && CONTAINER_CLOSE.test(trimmed)) containers.pop();
    if (skipUntil) {
      if (trimmed === skipUntil) skipUntil = undefined;
      else if (trimmed.startsWith("<TerminalArt")) {
        const commands = terminalArtMarkdown(trimmed);
        if (commands) out.push(commands);
      }
      continue;
    }
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
      out.push(line);
      continue;
    }
    const opening = openingFence(line);
    if (opening) {
      fence = opening;
      out.push(line);
      continue;
    }

    if (WRAPPER.test(trimmed)) {
      const closing = trimmed.startsWith("</");
      wrapperDepth = Math.max(0, wrapperDepth + (closing ? -1 : 1));
      if (/^<\/?(FeatureGrid|Actions)\b/.test(trimmed)) inCards = !closing;
      continue;
    }

    if (trimmed.startsWith("<Pill")) {
      let tag = trimmed;
      let end = index;
      while (!tag.includes("</Pill>") && end + 1 < lines.length) tag += ` ${lines[++end]!.trim()}`;
      const text = tag.replace(/^<Pill\b[^>]*>/, "").replace(/<\/Pill>$/, "").trim();
      const href = attributes(tag).href;
      out.push(href ? `- [${text}](${docsHref(href)})` : text);
      index = end;
      continue;
    }

    const block = /^<Annotated\b/.test(trimmed) ? annotatedMarkdown : /^<Diagram\b/.test(trimmed) ? diagramMarkdown : undefined;
    if (block) {
      const converted = block(lines, index);
      out.push(markdownLinks(converted.markdown, currentPage));
      index = converted.end;
      continue;
    }

    const tagName = TAG_START.exec(trimmed)?.[1];
    if (tagName) {
      // Collect the rest of a tag the serializer split across lines, e.g. a note with a line break.
      let tag = trimmed;
      let end = index;
      while (!tagComplete(tag) && !openingComplete(tag) && end + 1 < lines.length) tag += `\n${lines[++end]!.trim()}`;
      if (tagComplete(tag) || openingComplete(tag)) {
        const converted = convertTag(tagName, tag);
        if (converted !== null) out.push(converted);
        // A card with an illustration inside: only a terminal's commands are kept.
        if (!tagComplete(tag)) skipUntil = `</${tagName}>`;
        index = end;
        continue;
      }
    }

    const heading = /^(#{1,6})\s/.exec(trimmed);
    if (heading) sectionLevel = heading[1]!.length;

    if (/^<summary\b/.test(trimmed)) {
      let tag = trimmed;
      let end = index;
      while (!tag.includes("</summary>") && end + 1 < lines.length) tag += ` ${lines[++end]!.trim()}`;
      out.push(`**${inlineText(tag)}**`);
      index = end;
      continue;
    }
    const accordion = /^<Accordion\b[^>]*>$/.test(trimmed) ? attributes(trimmed).title : undefined;
    if (accordion) {
      out.push(`${"#".repeat(Math.min(sectionLevel + 1, 6))} ${decodeEntities(accordion)}`, "");
      continue;
    }
    if (/^<Callout\b[^>]*>$/.test(trimmed)) {
      const { title, type } = attributes(trimmed);
      const label = title ? decodeEntities(title) : type === "warn" ? "Warning" : undefined;
      if (label) out.push(`**${label}**`, "");
      continue;
    }
    if (STRUCTURAL_TAG.test(trimmed)) continue;

    if (/^<InstallDownloads\s*\/>$/.test(trimmed)) out.push(installDownloadsMarkdown());
    else if (trimmed === "<Cards>") inCards = true;
    else if (trimmed === "</Cards>") inCards = false;
    // Blank lines between cards would split the list into separate paragraphs.
    else if (inCards && trimmed === "") continue;
    // A code span can wrap, so the lines of a paragraph are kept together.
    else if (trimmed && paragraphs.has(out.length - 1)) out[out.length - 1] += `\n${line}`;
    else {
      paragraphs.add(out.length);
      out.push(line);
    }
  }
  return out.map((text, index) => (paragraphs.has(index) ? markdownLinks(text, currentPage) : text)).join("\n");
}

/**
 * Makes site links absolute, `#section` links included, and undoes the
 * serializer's `&#x2A;` escapes, which break bold text. Code spans stay as written.
 */
function markdownLinks(text: string, currentPage: string): string {
  return text.replace(/\\.|(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)|\]\(([/#][^)\s]*)\)|&#x2A;/g, (match, _ticks, href?: string) => {
    if (match === "&#x2A;") return "*";
    return href ? `](${docsHref(href, currentPage)})` : match;
  });
}

/** Components and HTML blocks whose content the serializer indents; it is dedented so it doesn't read as code. */
const CONTAINER_OPEN = /^<(?:Accordions|Accordion|Steps|Step|Tabs|Tab|Callout|details|div)\b[^>]*[^/]>$|^<(?:Accordions|Steps|Step|Tabs|details)>$/;
const CONTAINER_CLOSE = /^<\/(?:Accordions|Accordion|Steps|Step|Tabs|Tab|Callout|details|div)>$/;

/** Strips each open container's content indent, outermost first, measured on its first content line. */
function dedent(line: string, containers: (number | null)[]): string {
  let result = line;
  for (let depth = 0; depth < containers.length; depth++) {
    const leading = /^[ \t]*/.exec(result)![0].length;
    if (containers[depth] === null) {
      if (!result.trim()) continue;
      containers[depth] = leading;
    }
    result = result.slice(Math.min(leading, containers[depth]!));
  }
  return result;
}

/** Tags with no text of their own: the tag goes, its content stays. */
const STRUCTURAL_TAG =
  /^(?:<\/?(?:Accordions|Steps|Step|Tabs|Tab|details|div)\b[^>]*>|<\/(?:Accordion|Callout|span|summary)>|<span\b[^>]*\/>)$/;

/** The text of an HTML fragment, with `<code>` as backticks. */
function inlineText(html: string): string {
  return decodeEntities(
    html
      .replace(/<code>\s*([^<]*?)\s*<\/code>/g, "`$1`")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,;:?!])/g, "$1")
      .trim(),
  );
}
