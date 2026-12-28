/** The header label for a code block that names no title, by its language. */
export const CODE_TITLES = {
  bash: "Terminal",
  sh: "Terminal",
  shell: "Terminal",
  zsh: "Terminal",
  console: "Terminal",
  powershell: "PowerShell",
  ps1: "PowerShell",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  ts: "TypeScript",
  typescript: "TypeScript",
  js: "JavaScript",
  javascript: "JavaScript",
  go: "Go",
  python: "Python",
  py: "Python",
  swift: "Swift",
  ini: "INI",
  diff: "Diff",
};

/**
 * Gives every code block a header label: blocks without `title="…"` get one
 * from their language, so commands read as a terminal and files as their
 * format. Runs on the HTML tree only, before highlighting, so the Markdown
 * copies keep their plain fences.
 */
export function rehypeCodeTitles() {
  /** @param {import("hast").Root} tree */
  return (tree) => {
    /** @param {any} node */
    const visit = (node) => {
      if (node.type === "element" && node.tagName === "pre") {
        const code = node.children?.[0];
        if (code?.type === "element" && code.tagName === "code") {
          const className = [code.properties?.className ?? []].flat().find((name) => String(name).startsWith("language-"));
          const lang = className ? String(className).slice("language-".length) : "";
          const meta = code.data?.meta ?? "";
          const title = CODE_TITLES[lang];
          if (title && !/\btitle=/.test(meta)) {
            code.data = { ...code.data, meta: `${meta} title="${title}"`.trim() };
          }
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

/**
 * A block titled "Prompt" is prose to paste into an agent, not code: after
 * highlighting, mark it so its lines wrap instead of scrolling sideways.
 */
export function rehypePromptWrap() {
  /** @param {import("hast").Root} tree */
  return (tree) => {
    /** @param {any} node */
    const visit = (node) => {
      if (node.type === "element" && node.tagName === "pre" && node.properties?.title === "Prompt") {
        node.properties["data-wrap"] = "";
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
