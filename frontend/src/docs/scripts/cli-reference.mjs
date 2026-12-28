import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const cliReferencePath = fileURLToPath(new URL("../.generated/cli-commands.json", import.meta.url));
const backend = fileURLToPath(new URL("../../../../backend/", import.meta.url));
const marker = "/* cliref:commands */";

class CLIReferenceError extends Error {
  name = "CLIReferenceError";
}

/**
 * @typedef {{ name: string, shorthand?: string, type: string, default?: string, usage: string }} Flag
 * @typedef {{ path: string, use: string, short: string, long?: string, example?: string, aliases?: string[], runnable: boolean, flags?: Flag[], subcommands?: Command[] }} Command
 * @typedef {{ globalFlags: Flag[], commands: Command[] }} Reference
 */

/** @param {Flag[] | undefined} flags @param {string} where */
function validateFlags(flags, where) {
  if (flags === undefined) return;
  if (!Array.isArray(flags)) throw new CLIReferenceError(`CLI reference: flags of ${where} are not a list`);
  for (const flag of flags) {
    if (!flag || typeof flag.name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(flag.name) || typeof flag.usage !== "string") {
      throw new CLIReferenceError(`CLI reference: invalid flag in ${where}`);
    }
  }
}

/** @param {Command[] | undefined} commands @param {string} parent */
function validateCommands(commands, parent) {
  if (commands === undefined) return 0;
  if (!Array.isArray(commands)) throw new CLIReferenceError(`CLI reference: subcommands of ${parent} are not a list`);
  let count = 0;
  for (const command of commands) {
    if (!command || typeof command.path !== "string" || !command.path.startsWith(`${parent} `) ||
        typeof command.use !== "string" || typeof command.short !== "string") {
      throw new CLIReferenceError(`CLI reference: invalid command under ${parent}`);
    }
    validateFlags(command.flags, command.path);
    count += 1 + validateCommands(command.subcommands, command.path);
  }
  return count;
}

/** @param {Reference} reference */
export function validateReference(reference) {
  if (!reference || !Array.isArray(reference.commands) || reference.commands.length === 0) {
    throw new CLIReferenceError("CLI reference: no commands");
  }
  validateFlags(reference.globalFlags, "ao");
  return validateCommands(reference.commands, "ao");
}

export function generateCLIReference(outputPath = cliReferencePath) {
  const temporaryPath = `${outputPath}.${process.pid}.tmp`;
  try {
    const json = execFileSync("go", ["run", "-p", "1", "./cmd/docsref", "cli"], {
      cwd: backend, encoding: "utf8", env: { ...process.env, GOTOOLCHAIN: "auto" },
      maxBuffer: 16 * 1024 * 1024,
    });
    validateReference(JSON.parse(json));
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(temporaryPath, json);
    renameSync(temporaryPath, outputPath);
  } catch (cause) {
    rmSync(outputPath, { force: true });
    const message = cause?.code === "ENOENT"
      ? "The CLI reference could not be generated: Go was not found. Install Go (see backend/go.mod) and rerun npm run build."
      : `The CLI reference could not be generated: ${cause instanceof Error ? cause.message : String(cause)}`;
    throw new CLIReferenceError(message, { cause });
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

const text = (value) => ({ type: "text", value });
const code = (value) => ({ type: "inlineCode", value });
const paragraph = (...children) => ({ type: "paragraph", children });
/** Help text with `code` spans kept as code. */
const inline = (value) => value.split(/(`[^`]+`)/).filter(Boolean).map((part) => (/^`[^`]+`$/.test(part) ? code(part.slice(1, -1)) : text(part)));
const cell = (...children) => ({ type: "tableCell", children });

/** Help text: prose lines become paragraphs, indented or column-aligned lines stay preformatted. */
function helpBlocks(help) {
  const blocks = [];
  let prose = [];
  let pre = [];
  const flushProse = () => {
    if (prose.length) blocks.push(paragraph(...inline(prose.join(" "))));
    prose = [];
  };
  const flushPre = () => {
    if (pre.length) {
      const indent = Math.min(...pre.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)[0].length));
      blocks.push({ type: "code", lang: "text", value: pre.map((line) => line.slice(indent)).join("\n").trimEnd() });
    }
    pre = [];
  };
  for (const line of help.split("\n")) {
    if (!line.trim()) {
      flushProse();
      flushPre();
    } else if (/^\s/.test(line) || /\S {2,}\S/.test(line)) {
      flushProse();
      pre.push(line);
    } else {
      flushPre();
      prose.push(line.trim());
    }
  }
  flushProse();
  flushPre();
  return blocks;
}

/** @param {Flag[]} flags */
function flagTable(flags) {
  const header = { type: "tableRow", children: [cell(text("Flag")), cell(text("Description"))] };
  return {
    type: "table",
    align: [null, null],
    children: [header, ...flags.map((flag) => {
      const name = `--${flag.name}${flag.type ? ` <${flag.type}>` : ""}`;
      const usage = [cell(...inline(flag.usage))];
      if (flag.default) usage[0].children.push(text(`${flag.usage.endsWith(".") ? "" : "."} Default: `), code(flag.default), text("."));
      return {
        type: "tableRow",
        children: [cell(code(flag.shorthand ? `-${flag.shorthand}, ${name}` : name)), ...usage],
      };
    })],
  };
}

/** @param {Command} command @param {number} depth */
function commandNodes(command, depth) {
  const nodes = [{ type: "heading", depth: Math.min(depth, 4), children: [code(command.path)] }];
  if (command.short) nodes.push(paragraph(...inline(command.short.endsWith(".") ? command.short : `${command.short}.`)));
  if (command.long) nodes.push(...helpBlocks(command.long));
  const usage = command.use.replace(/ \[flags\]$/, "");
  if (command.runnable && !(command.subcommands?.length && usage === command.path)) nodes.push({ type: "code", lang: "bash", value: usage });
  if (command.aliases?.length) {
    nodes.push(paragraph(text("Aliases: "), ...command.aliases.flatMap((alias, i) => [...(i ? [text(", ")] : []), code(alias)]), text(".")));
  }
  if (command.example) nodes.push({ type: "code", lang: "bash", value: command.example.replace(/^ {2}/gm, "") });
  if (command.flags?.length) nodes.push(flagTable(command.flags));
  if (command.subcommands?.length) {
    nodes.push(paragraph(text("Subcommands: "), ...command.subcommands.flatMap((sub, i) => [...(i ? [text(", ")] : []), code(sub.path.slice(command.path.length + 1))]), text(".")));
    for (const sub of command.subcommands) nodes.push(...commandNodes(sub, depth + 1));
  }
  return nodes;
}

/** @param {Reference} reference */
function overview(reference) {
  const rows = reference.commands.map((command) => ({
    type: "tableRow",
    children: [cell(code(command.path)), cell(...inline(command.short))],
  }));
  return [
    { type: "table", align: [null, null], children: [{ type: "tableRow", children: [cell(text("Command")), cell(text("What it does"))] }, ...rows] },
    ...(reference.globalFlags.length ? [paragraph(text("Every command also takes these flags:")), flagTable(reference.globalFlags)] : []),
  ];
}

/** @param {{ reference: Reference }} options */
export function remarkCLIReference({ reference }) {
  validateReference(reference);
  /** @type {import("unified").Transformer<import("mdast").Root>} */
  return (tree, file) => {
    for (let i = 0; i < tree.children.length; i++) {
      const node = tree.children[i];
      if (node.type !== "mdxFlowExpression" || !node.value.includes("cliref:")) continue;
      if (node.value.trim() === "/* cliref:overview */") {
        tree.children.splice(i, 1, ...overview(reference));
      } else if (node.value.trim() === marker) {
        tree.children.splice(i, 1, ...reference.commands.flatMap((command) => commandNodes(command, 2)));
      } else {
        file.fail("Unknown CLI reference marker", node);
      }
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) generateCLIReference();
