// @vitest-environment node
import { evaluate } from "@mdx-js/mdx";
import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import { createElement } from "react";
import * as runtime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import remarkGfm from "remark-gfm";
import { expect, it } from "vitest";
import { remarkCLIReference, validateReference } from "./cli-reference.mjs";

const reference = {
  globalFlags: [{ name: "json", type: "", usage: "Print JSON" }],
  commands: [{
    path: "ao task", use: "ao task [flags]", short: "Hand off a task to `ao`", runnable: false,
    long: "Hands a task over.\n\nFollow it with:\n  ao task wait <id>",
    subcommands: [{
      path: "ao task start", use: "ao task start <brief> [flags]", short: "Start a task", runnable: true, aliases: ["run"],
      flags: [
        { name: "wait", type: "", usage: "Wait until it started" },
        { name: "timeout", type: "duration", default: "2m0s", usage: "How long to wait" },
        { name: "project", shorthand: "p", type: "string", usage: "Project id" },
      ],
    }],
  }],
};

async function render(source: string, data = reference) {
  const compiled = await evaluate({ value: source, path: "commands.mdx" }, {
    ...runtime,
    remarkPlugins: [remarkGfm, [remarkCLIReference, { reference: data }], [remarkLLMs, { headingIds: false }]],
  });
  return { html: renderToStaticMarkup(createElement(compiled.default)), markdown: compiled._markdown as string };
}

it("expands the overview and every command into HTML and Markdown", async () => {
  const { html, markdown } = await render("{/* cliref:overview */}\n\n{/* cliref:commands */}\n");
  expect(html).toContain("<h2><code>ao task</code></h2>");
  expect(html).toContain("<h3><code>ao task start</code></h3>");
  expect(markdown).toContain("## `ao task`");
  expect(markdown).toContain("### `ao task start`");
  expect(markdown).toContain("ao task start <brief>");
  expect(markdown).toMatch(/\| `-p, --project <string>`\s*\| Project id\s*\|/);
  expect(markdown).toMatch(/\| `--timeout <duration>`\s*\| How long to wait\. Default: `2m0s`\.\s*\|/);
  expect(markdown).toContain("Aliases: `run`.");
  expect(markdown).toContain("Subcommands: `start`.");
  expect(markdown).toMatch(/```text\nao task wait <id>\n```/);
  expect(markdown).toMatch(/\| `ao task`\s*\| Hand off a task to `ao`\s*\|/);
  expect(html + markdown).not.toContain("cliref:");
});

it("fails on an unknown marker", async () => {
  await expect(render("{/* cliref:typo */}\n")).rejects.toThrow(/marker/i);
});

it.each([
  { globalFlags: [], commands: [] },
  { globalFlags: [], commands: [{ path: "task", use: "", short: "", runnable: true }] },
  { globalFlags: [], commands: [{ ...reference.commands[0], subcommands: [{ path: "ao other start", use: "", short: "", runnable: true }] }] },
  { globalFlags: [{ name: "Not a flag", type: "", usage: "" }], commands: reference.commands },
])("rejects a malformed export %#", (data) => {
  expect(() => validateReference(data as typeof reference)).toThrow(/CLI reference:/);
});
