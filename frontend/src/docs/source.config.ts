import remarkGfm from "remark-gfm";
import { defineDocs, defineConfig } from "fumadocs-mdx/config";
import cliReference from "./.generated/cli-commands.json";
import harnessRows from "./.generated/agent-harnesses.json";
import { remarkCLIReference } from "./scripts/cli-reference.mjs";
import { rehypeCodeTitles, rehypePromptWrap } from "./scripts/code-titles.mjs";
import { remarkReferenceBlocks } from "./scripts/reference-blocks.mjs";

export const docs = defineDocs({
  dir: "content",
  docs: {
    // Keeps each article's Markdown for llms.txt and the `.md` copies.
    postprocess: { includeProcessedMarkdown: { headingIds: false } },
  },
});

export default defineConfig({
  mdxOptions: {
    // Generated blocks go in before the preset's heading plugin, so their headings get ids and reach the table of contents.
    remarkPlugins: (preset) => [
      remarkGfm,
      [remarkReferenceBlocks, { rows: harnessRows }],
      [remarkCLIReference, { reference: cliReference }],
      ...preset,
    ],
    rehypePlugins: (preset) => [rehypeCodeTitles, ...preset, rehypePromptWrap],
    rehypeCodeOptions: {
      themes: { light: "github-light", dark: "github-dark" },
      colorReplacements: {
        "github-light": { "#6a737d": "#616a74", "#d73a49": "#c43140" },
        "github-dark": { "#6a737d": "#8a929d" },
      },
    },
    remarkStructureOptions: {
      stringify: {
        stringify(node) {
          if (node.type !== "mdxJsxFlowElement" || node.name !== "Card") return;

          const text: string[] = [];
          for (const attribute of node.attributes) {
            if (attribute.type !== "mdxJsxAttribute") continue;
            if (attribute.name !== "title" && attribute.name !== "description") continue;
            if (typeof attribute.value === "string") text.push(attribute.value);
          }
          return text.length > 0 ? text.join(" ") : undefined;
        },
      },
    },
  },
});
