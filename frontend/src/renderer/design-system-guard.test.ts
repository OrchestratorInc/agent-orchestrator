// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * DESIGN.md's hard rules for text, icons and corners, pinned at the source.
 * jsdom applies no stylesheet and a reviewer cannot see a 13px icon among
 * 14px ones, so the only place these hold is here: a class that breaks a rule
 * fails this test and names what to write instead.
 *
 * There is no allowlist and no per-file baseline. If this fails, change the
 * class. If the design really needs something the scales do not have, that is
 * a DESIGN.md change (and a change to this file) made on purpose, in its own
 * pull request, not a one-off literal.
 *
 * The samples at the bottom are assembled from pieces so that Tailwind, which
 * scans this file too, does not read them as classes.
 */

const ROOTS = [path.resolve(process.cwd(), "src/renderer"), path.resolve(process.cwd(), "../packages/product-ui/src")];

/** Miniature drawings of the app, not interface: DESIGN.md "Type rules" names them as the one exception. */
const ILLUSTRATIONS = /[\\/]onboarding[\\/]Onboarding(?:Schematic|Previews|Phone)\.tsx$/;
const SKIPPED = /\.test\.tsx?$|design-system-guard\.test\.ts$/;

interface Rule {
	name: string;
	pattern: RegExp;
	fix: string;
	/** Files the rule does not apply to. */
	skip?: RegExp;
}

/** Hash-picked identity palettes: a project's tile, a commenter's dot, a build channel's dot. Their hues are the data, not a state. */
const CATEGORICAL_PALETTES = /[\\/](?:ProjectIcon|ArtifactCommentsPanel|BuildInfoTooltip)\.tsx$/;

const RULES: Rule[] = [
	{
		name: "retired size name",
		pattern: /(?<![\w-])(?:text-(?:micro|2xs|sm-md|md-sm)|size-icon-(?:2xs|base|xl))(?![\w-])/g,
		fix: "Text is text-caption (11), text-xs/text-label (12), text-control (13) or text-sm/text-body (14). Icons are size-icon-xs (12), -sm (14), -md (16) or -lg (18).",
	},
	{
		name: "font size literal",
		pattern: /(?<![\w-])text-\[(?:length:)?[\d.]+(?:px|rem)\]/g,
		fix: "Use a type scale class: text-caption, text-xs, text-control, text-sm, text-subtitle, text-heading-sm, text-heading. An em size inside prose (text-[0.9em]) is fine.",
	},
	{
		name: "text or icon dimmed with an opacity step",
		pattern: /(?<![\w-])(?:text|fill|stroke)-(?:foreground|muted-foreground|passive|sidebar-foreground|popover-foreground|card-foreground|secondary-foreground)\/\d+/g,
		fix: "Pick a strength: text-foreground, text-muted-foreground or text-passive. Passive is the floor.",
	},
	{
		name: "radius literal",
		pattern: /(?<![\w-])rounded(?:-[a-z]{1,2})?-\[[\d.]+(?:px|rem)\]/g,
		fix: "Use rounded-xs (4), rounded-sm (6), rounded-md (8), rounded-lg (10), rounded-full, or a named token such as rounded-(--radius-control).",
	},
	{
		name: "icon size literal",
		pattern: /\[&[_>]svg\]:size-(?:\d[\d.]*|\[[\d.]+(?:px|rem)\])/g,
		fix: "Use size-icon-xs (12), size-icon-sm (14), size-icon-md (16) or size-icon-lg (18).",
	},
	{
		name: "web cursor on control",
		pattern: /(?<![\w-])cursor-(?:pointer|not-allowed)(?![\w-])/g,
		fix: "Desktop controls keep the default arrow cursor (including disabled controls). Real a[href] links get pointer from styles.css.",
	},
	{
		name: "raw palette colour",
		pattern: /(?<![\w-])(?:text|bg|border(?:-[xytblrse])?|ring|fill|stroke|from|via|to|outline|decoration|shadow|divide|placeholder|caret|accent)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}(?![\w-])/g,
		fix: "Colour is semantic: text-success, text-warning, text-caution, text-destructive, a text-status-* tone, or another declared theme colour. A hash-picked identity palette is listed in CATEGORICAL_PALETTES.",
		skip: CATEGORICAL_PALETTES,
	},
];

/** Modules whose named exports are icons. */
const ICON_MODULE = /^(?:@\/components\/app-icons|lucide-react|@mynaui\/icons-react)$|(?:^|\/)icons$/;
const NAMED_IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
/** A numeric or bracketed size on an icon, with or without a variant prefix: size-4, w-3, h-[13px], md:size-4. */
const ICON_BOX = /(?<![\w.[-])!?(?:size|w|h)-(?:\d[\d.]*|\[[^\]]+\])!?(?![\w-])/g;
const ICON_SIZE_PROP = /\bsize=\{\s*\d+\s*\}/g;
/** An icon handed its classes by name: className={iconClass}. */
const CLASS_BINDING = /\bclassName=\{\s*([A-Za-z_$][\w$]*)\s*\}/g;
const EM_SIZE = /^!?(?:size|w|h)-\[[\d.]+em\]!?$/;
const ICON_FIX =
	"An icon takes size-icon-xs (12), -sm (14), -md (16) or -lg (18), chosen by the text beside it. size-icon-glyph (10) is for a mark inside a control or badge and size-icon-display (24) for the one icon heading an empty state or choice tile. An em size inside prose is fine.";

function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const absolute = path.join(directory, entry.name);
		if (entry.isDirectory()) return sourceFiles(absolute);
		if (!/\.tsx?$/.test(entry.name) || SKIPPED.test(absolute) || ILLUSTRATIONS.test(absolute)) return [];
		return [absolute];
	});
}

function lineOf(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
	return line;
}

function classViolations(source: string, file = ""): { rule: Rule; match: string; index: number }[] {
	return RULES.filter((rule) => !rule.skip?.test(file)).flatMap((rule) => [...source.matchAll(rule.pattern)].map((match) => ({ rule, match: match[0], index: match.index ?? 0 })));
}

/** The names this file imports from an icon module. */
function iconNames(source: string): string[] {
	const names = new Set<string>();
	for (const match of source.matchAll(NAMED_IMPORT)) {
		if (!ICON_MODULE.test(match[2]!)) continue;
		for (const part of match[1]!.split(",")) {
			const name = part.trim();
			if (!name || name.startsWith("type ")) continue;
			names.add(name.split(/\s+as\s+/).at(-1)!.trim());
		}
	}
	return [...names];
}

/** The end of the opening tag that starts at `start`: its first `>` outside braces, quoted strings and comments that is not part of `=>`. */
function tagEnd(source: string, start: number): number {
	let depth = 0;
	let quote = "";
	for (let i = start; i < source.length; i += 1) {
		const char = source[i]!;
		if (quote) {
			// Only a JavaScript string, inside braces, has escapes; a JSX attribute literal does not.
			if (char === "\\" && depth > 0) i += 1;
			else if (char === quote) quote = "";
		} else if (char === "/" && source[i + 1] === "/") {
			// A comment between props ("the field's own handler") is not a string.
			const lineEnd = source.indexOf("\n", i);
			i = lineEnd < 0 ? source.length : lineEnd;
		} else if (char === "/" && source[i + 1] === "*") {
			const commentEnd = source.indexOf("*/", i + 2);
			i = commentEnd < 0 ? source.length : commentEnd + 1;
		} else if (char === '"' || char === "'" || char === "`") quote = char;
		else if (char === "{") depth += 1;
		else if (char === "}") depth -= 1;
		else if (char === ">" && depth === 0 && source[i - 1] !== "=") return i;
	}
	return source.length;
}

/**
 * The string constant called `name` that an icon at `before` can see: the
 * nearest one above it in the same top-level block, else a module-level one
 * wherever it is declared. A prop, a computed value, or another function's
 * constant resolves to nothing.
 */
function boundClasses(source: string, name: string, before: number): string[] {
	const declaration = new RegExp(`\\bconst\\s+${name.replace(/\$/g, "\\$")}\\s*=\\s*(["'\`])([^"'\`]*)\\1`, "g");
	const all = [...source.matchAll(declaration)].map((match) => ({ at: match.index ?? 0, classes: match[2]! }));
	const moduleLevel = ({ at }: { at: number }) => !/\s/.test(source[source.lastIndexOf("\n", at) + 1]!);
	// A closing brace or paren in column 0 ends the top-level block a local constant lives in.
	const local = all.filter((found) => !moduleLevel(found) && found.at < before && !/\n[})]/.test(source.slice(found.at, before)));
	const visible = local.length > 0 ? local.slice(-1) : all.filter(moduleLevel);
	return visible.map(({ classes }) => classes);
}

function iconViolations(source: string): { match: string; index: number }[] {
	const found: { match: string; index: number }[] = [];
	for (const name of iconNames(source)) {
		const opening = new RegExp(`<${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\s/>])`, "g");
		for (const tag of source.matchAll(opening)) {
			const start = tag.index ?? 0;
			const tagText = source.slice(start, tagEnd(source, start + tag[0].length));
			// Classes kept in a constant count as written on the tag.
			const bound = [...tagText.matchAll(CLASS_BINDING)].flatMap((match) => boundClasses(source, match[1]!, start));
			const text = [tagText, ...bound].join(" ");
			const sizes = [...text.matchAll(ICON_BOX)].map((match) => match[0]).filter((size) => !EM_SIZE.test(size));
			const props = [...text.matchAll(ICON_SIZE_PROP)].map((match) => match[0]);
			for (const match of [...sizes, ...props]) found.push({ match: `<${name}> ${match}`, index: start });
		}
	}
	return found;
}

/**
 * DESIGN.md "Modal composition", pinned at the source. Every modal is the
 * shared DialogContent (components/ui/dialog.tsx), which owns the one frame:
 * background, edge, corner, shadow and text colour. A raw Radix dialog, or a
 * frame class handed to DialogContent, is a second system, and nobody sees it
 * until they open that dialog.
 */
const DIALOG_OPEN = /<((?:Alert)?DialogContent)(?=[\s/>])/g;
/** Anything from the dialog packages themselves, or the Dialog / AlertDialog namespaces of radix-ui. */
const RAW_DIALOG_IMPORT = /import\s+[^;]*?\bfrom\s+["']@radix-ui\/react-(?:alert-)?dialog["']|import\s+\{[^}]*\b(?:Alert)?Dialog\b[^}]*\}\s+from\s+["']radix-ui["']/g;
/** Border width, side and style (border, border-b, border-x-2, border-dashed) are layout; any other border- is an edge colour. */
const BORDER_LAYOUT = String.raw`(?:[xytblrse](?:-\d+)?|\d+|solid|dashed|dotted|double|none|hidden|collapse|separate|spacing(?:-[^\s"'\x60]+)?)(?![\w-])`;
/** A class that draws a frame: background, corner, shadow, edge colour, the glass or the popover text colour. */
const FRAME_CLASS = new RegExp(String.raw`(?<![\w-])(?:[\w-]+:)*(?:bg-(?!clip-)[^\s"'\x60]+|rounded(?:-[^\s"'\x60]+)?|shadow(?:-[^\s"'\x60]+)?|border-(?!${BORDER_LAYOUT})[^\s"'\x60]+|text-popover-foreground|overlay-glass)(?![\w-])`, "g");
const CANCEL_LABEL = /\bt\(\s*["'][\w.]*[cC]ancel\w*["']|>\s*Cancel\s*</g;
/** The shared components themselves, matched below the scan root so the checkout's own path never counts. */
const SHARED_UI = /^components[\\/]ui[\\/]/;

interface ModalViolation {
	name: string;
	match: string;
	index: number;
	fix: string;
}

/** How many braces are open at the end of `text`, skipping quoted strings. */
function braceDepth(text: string): number {
	let depth = 0;
	let quote = "";
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i]!;
		if (quote) {
			if (char === "\\") i += 1;
			else if (char === quote) quote = "";
		} else if (char === '"' || char === "'" || char === "`") quote = char;
		else if (char === "{") depth += 1;
		else if (char === "}") depth -= 1;
	}
	return depth;
}

/** Each Button in `source[from, to)` whose label is a Cancel, as the Button's opening tag. */
function cancelButtons(source: string, from: number, to: number): { index: number; tag: string }[] {
	const found = new Map<number, string>();
	for (const label of source.slice(from, to).matchAll(CANCEL_LABEL)) {
		const at = from + (label.index ?? 0);
		const open = [...source.slice(from, at).matchAll(/<Button(?=[\s>])/g)].at(-1);
		if (!open) continue;
		const start = from + (open.index ?? 0);
		const end = tagEnd(source, start + 7);
		// The label must sit inside that Button, not after it closed.
		if (end > at || source.slice(end, at).includes("</Button>")) continue;
		found.set(start, source.slice(start, end + 1));
	}
	return [...found].map(([index, tag]) => ({ index, tag }));
}

function modalViolations(source: string, fileName = ""): ModalViolation[] {
	const found: ModalViolation[] = [];
	for (const raw of source.matchAll(RAW_DIALOG_IMPORT)) {
		found.push({ name: "raw dialog", match: raw[0].replace(/\s+/g, " "), index: raw.index ?? 0, fix: "Build the modal from components/ui/dialog (Dialog, DialogContent, DialogTitle, DialogDescription, DialogClose). DialogContent draws the one frame; a different look is a surface prop (glass, bare), not a second dialog." });
	}
	for (const opening of source.matchAll(DIALOG_OPEN)) {
		const kind = opening[1]!;
		const start = opening.index ?? 0;
		const tagClose = tagEnd(source, start + opening[0].length);
		const tag = source.slice(start, tagClose + 1);
		const closing = source.indexOf(`</${kind}>`, tagClose);
		const end = closing < 0 ? source.length : closing;
		for (const frame of new Set([...(tag.match(/\bclassName=[\s\S]*/)?.[0] ?? "").matchAll(FRAME_CLASS)].map((match) => match[0]))) {
			found.push({ name: "frame class on a dialog", match: frame, index: start, fix: "DialogContent owns the background, corner, edge and shadow. Pass only size and layout (width, height, padding, gap); pick glass or bare with the surface prop." });
		}
		if (/Confirm/.test(path.basename(fileName)) && !/\bdata-dialog-layout=/.test(tag)) {
			found.push({ name: "confirmation without the confirm layout", match: `<${kind}>`, index: start, fix: 'Use ConfirmDialog, or give DialogContent data-dialog-layout="confirm" with header, body and footer slots.' });
		}
		const cancels = cancelButtons(source, tagClose, end);
		for (const cancel of cancels) {
			if (!/\bvariant="secondary"/.test(cancel.tag)) found.push({ name: "cancel that is not secondary", match: cancel.tag.split(/\s/)[0]!, index: cancel.index, fix: 'A dialog\'s Cancel is <Button variant="secondary">, the flat tint beside the primary action.' });
		}
		// The shared ✕ shows unless the tag turns it off; showCloseButton or ={true} keeps it.
		const defaultX = !/\bshowCloseButton=/.test(tag) || /\bshowCloseButton(?:=\{\s*true\s*\})?(?=[\s/>])/.test(tag);
		// A ✕ inside a {…} expression is conditional, shown at a step that has no Cancel.
		const alwaysX = [...source.slice(tagClose, end).matchAll(/<CloseButton(?=[\s/>])/g)].some((close) => {
			const at = tagClose + (close.index ?? 0);
			return /\bfloating\b/.test(source.slice(at, tagEnd(source, at + 12) + 1)) && braceDepth(source.slice(tagClose + 1, at)) === 0;
		});
		if (cancels.length > 0 && (defaultX || alwaysX)) {
			found.push({ name: "close ✕ beside a Cancel", match: `<${kind}>`, index: start, fix: "A dialog with a Cancel button has no ✕: pass showCloseButton={false} or drop the CloseButton. A ✕ alone is for dialogs with nothing else to dismiss them." });
		}
		for (const button of source.slice(tagClose, end).matchAll(/<button(?=[\s>])/g)) {
			found.push({ name: "raw button in a dialog", match: "<button>", index: tagClose + (button.index ?? 0), fix: "Use Button (actions, icon buttons) or Pressable (a whole tile or row) so the dialog's controls share one recipe." });
		}
	}
	return found;
}

function scan(): string[] {
	const root = path.resolve(process.cwd(), "..");
	return ROOTS.flatMap(sourceFiles).flatMap((file) => {
		const source = readFileSync(file, "utf8");
		const where = (index: number) => `${path.relative(root, file)}:${lineOf(source, index)}`;
		return [
			...classViolations(source, file).map(({ rule, match, index }) => `${where(index)}  ${match}  (${rule.name}) ${rule.fix}`),
			...iconViolations(source).map(({ match, index }) => `${where(index)}  ${match}  (icon size) ${ICON_FIX}`),
			...(ROOTS.some((scanRoot) => SHARED_UI.test(path.relative(scanRoot, file))) ? [] : modalViolations(source, file)).map(({ name, match, index, fix }) => `${where(index)}  ${match}  (${name}) ${fix}`),
		];
	});
}

describe("design system guard", () => {
	it("finds the source it guards", () => {
		expect(ROOTS.flatMap(sourceFiles).length).toBeGreaterThan(300);
	});

	it("holds dialogs to DESIGN.md's modal composition", () => {
		const flagged = (source: string, file = "Example.tsx") => modalViolations(source, file).map(({ name }) => name);
		// One system: modals are the shared DialogContent, which owns the frame.
		expect(flagged(`import * as Dialog from "@radix-ui/react-dialog";`)).toEqual(["raw dialog"]);
		expect(flagged(`import { Dialog as DialogPrimitive } from "radix-ui";`)).toEqual(["raw dialog"]);
		expect(flagged(`import { Root, Content } from "@radix-ui/react-dialog";`)).toEqual(["raw dialog"]);
		expect(flagged(`import { Slot } from "radix-ui";\nimport { Dialog, DialogContent } from "./ui/dialog";`)).toEqual([]);
		expect(flagged(`<DialogContent showCloseButton={false} className="w-dialog-md bg-popover rounded-panel">x</DialogContent>`)).toEqual(["frame class on a dialog", "frame class on a dialog"]);
		expect(flagged(`<DialogContent showCloseButton={false} className={cn(settingsDialogContentClass, "shadow-none border-(--x)")}>x</DialogContent>`)).toEqual(["frame class on a dialog", "frame class on a dialog"]);
		expect(flagged(`<DialogContent showCloseButton={false} surface="glass" className="w-dialog-xl max-w-none gap-0 overflow-hidden p-0 border-b">x</DialogContent>`)).toEqual([]);
		expect(flagged(`<DialogContent showCloseButton={false} className="border-destructive">x</DialogContent>`)).toEqual(["frame class on a dialog"]);
		expect(flagged(`<DialogContent showCloseButton={false} className="border border-x-2 border-t border-dashed">x</DialogContent>`)).toEqual([]);
		// A comment between props, apostrophe and all, ends no earlier than the tag; the children's classes are theirs.
		expect(flagged(`<DialogContent showCloseButton={false} className="w-dialog-md"\n\t// the field's own handler\n\tonEscapeKeyDown={() => {\n\t\t/* the input method's text */\n\t}}\n><aside className="rounded-lg bg-card">x</aside></DialogContent>`)).toEqual([]);
		// Cancel is secondary, and never sits beside a ✕.
		const cancel = (variant: string) => `<Button ${variant} onClick={() => close()}>{t("common.cancel")}</Button>`;
		expect(flagged(`<DialogContent showCloseButton={false}>${cancel('variant="ghost"')}</DialogContent>`)).toEqual(["cancel that is not secondary"]);
		expect(flagged(`<DialogContent showCloseButton={false}>${cancel("")}</DialogContent>`)).toEqual(["cancel that is not secondary"]);
		expect(flagged(`<DialogContent showCloseButton={false}>${cancel('variant="secondary"')}</DialogContent>`)).toEqual([]);
		expect(flagged(`<DialogContent>${cancel('variant="secondary"')}</DialogContent>`)).toEqual(["close ✕ beside a Cancel"]);
		expect(flagged(`<DialogContent showCloseButton={true}>${cancel('variant="secondary"')}</DialogContent>`)).toEqual(["close ✕ beside a Cancel"]);
		expect(flagged(`<DialogContent showCloseButton={false}><DialogClose asChild><CloseButton floating /></DialogClose>${cancel('variant="secondary"')}</DialogContent>`)).toEqual(["close ✕ beside a Cancel"]);
		expect(flagged(`<DialogContent showCloseButton={false}>{running ? (<CloseButton floating />) : null}${cancel('variant="secondary"')}</DialogContent>`)).toEqual([]);
		expect(flagged(`<DialogContent><Button variant="outline">{t("common.cancel")}</Button></DialogContent>`)).toEqual(["cancel that is not secondary", "close ✕ beside a Cancel"]);
		// A ✕ alone, and a Cancel outside any dialog, are fine.
		expect(flagged(`<DialogContent><p>{t("a.body")}</p></DialogContent>`)).toEqual([]);
		expect(flagged(`<form>${cancel('variant="ghost"')}</form>`)).toEqual([]);
		// Confirmations use the confirm layout; dialogs use Button and Pressable.
		expect(flagged(`<DialogContent showCloseButton={false}>x</DialogContent>`, "/a/QuitConfirmDialog.tsx")).toEqual(["confirmation without the confirm layout"]);
		expect(flagged(`<DialogContent data-dialog-layout="confirm" showCloseButton={false}>x</DialogContent>`, "/a/QuitConfirmDialog.tsx")).toEqual([]);
		expect(flagged(`<DialogContent showCloseButton={false}><button type="button">x</button></DialogContent>`)).toEqual(["raw button in a dialog"]);
	});

	it("keeps text, icons and corners on DESIGN.md's scales", () => {
		// On failure, each line is a file and line, the class, and what to write instead.
		expect(scan()).toEqual([]);
	});

	it("catches the forms it is meant to catch", () => {
		const flagged = (value: string) => classViolations(value).map(({ rule }) => rule.name);
		expect(flagged(`text-${"micro"} text-muted-foreground`)).toEqual(["retired size name"]);
		expect(flagged(`size-icon-${"base"}`)).toEqual(["retired size name"]);
		expect(flagged(`text-${"[12.5px]"}`)).toEqual(["font size literal"]);
		expect(flagged(`text-${"[length:11px]"}`)).toEqual(["font size literal"]);
		expect(flagged(`text-muted-foreground${"/60"}`)).toEqual(["text or icon dimmed with an opacity step"]);
		expect(flagged(`group-hover:text-foreground${"/80"}`)).toEqual(["text or icon dimmed with an opacity step"]);
		expect(flagged(`rounded-${"[7px]"}`)).toEqual(["radius literal"]);
		expect(flagged(`rounded-t-${"[0.5rem]"}`)).toEqual(["radius literal"]);
		expect(flagged(`[&_svg]:size-${"4"}`)).toEqual(["icon size literal"]);
		expect(flagged(`[&>svg]:size-${"[13px]"}`)).toEqual(["icon size literal"]);
		expect(flagged(`cursor-${"pointer"} disabled:cursor-${"not-allowed"}`)).toEqual(["web cursor on control", "web cursor on control"]);
		// Raw palette colours are caught in a class string or in a constant that holds one.
		expect(flagged(`text-orange-${"300"} hover:bg-emerald-${"500"}/25`)).toEqual(["raw palette colour", "raw palette colour"]);
		expect(flagged(`const DOT = { done: "bg-zinc-${"800"}" };`)).toEqual(["raw palette colour"]);
		expect(flagged(`border-l-amber-${"500"}/60`)).toEqual(["raw palette colour"]);
	});

	it("leaves the allowed forms alone", () => {
		const flagged = (value: string) => classViolations(value).map(({ rule }) => rule.name);
		expect(flagged("text-caption text-control text-passive size-icon-sm rounded-md")).toEqual([]);
		expect(flagged(`text-${"[0.9em]"} text-${"[length:inherit]"} text-${"[color:var(--x)]"}`)).toEqual([]);
		expect(flagged("bg-foreground/12 border-muted-foreground/70")).toEqual([]);
		expect(flagged("rounded-(--radius-control) rounded-full [&_svg]:size-icon-md")).toEqual([]);
		// A plain box (a switch thumb, a dot) may be any size; only icons are held to the scale.
		expect(flagged("size-3.5 size-3 size-4")).toEqual([]);
		expect(flagged("cursor-default cursor-text cursor-grab cursor-grabbing cursor-col-resize cursor-crosshair")).toEqual([]);
		expect(flagged("text-success bg-warning/15 border-caution/60 text-status-ready text-markdown-code")).toEqual([]);
		// A categorical palette file keeps its hues.
		expect(classViolations(`"bg-sky-${"400"}/20"`, "/a/components/ProjectIcon.tsx")).toEqual([]);
	});

	it("checks the size on an icon component, however its tag is written", () => {
		const file = (tag: string) => `import { Check, Plus as Add } from "@/components/app-icons";\nimport { Box } from "./Box";\n${tag}`;
		const flagged = (tag: string) => iconViolations(file(tag)).map(({ match }) => match);
		expect(flagged(`<Check className="size-${"4"} shrink-0" />`)).toEqual([`<Check> size-${"4"}`]);
		expect(flagged(`<Add className={cn("h-${"3"} w-${"3"}", on && "x")} onClick={() => go()} />`)).toEqual([`<Add> h-${"3"}`, `<Add> w-${"3"}`]);
		expect(flagged(`<Check size={${"16"}} />`)).toEqual([`<Check> size={${"16"}}`]);
		expect(flagged(`<Check className="size-icon-sm" />`)).toEqual([]);
		expect(flagged(`<Check className="size-${"[0.85em]"}" />`)).toEqual([]);
		expect(flagged(`<Check className="hover:size-icon-md" />`)).toEqual([]);
		expect(flagged(`<Check className="md:size-${"4"} hover:h-${"3"}" />`)).toEqual([`<Check> size-${"4"}`, `<Check> h-${"3"}`]);
		expect(iconViolations(`import { Check } from '@/components/app-icons';\n<Check className="size-${"4"}" />`).map(({ match }) => match)).toEqual([`<Check> size-${"4"}`]);
		// A `>` or `}` inside a quoted class is not the end of the tag or of an expression.
		expect(flagged(`<Check className="[&>path]:fill-none size-${"4"}" />`)).toEqual([`<Check> size-${"4"}`]);
		expect(flagged(`<Check title="}" className="size-icon-sm" />\n<span className="size-${"6"}" />`)).toEqual([]);
		expect(flagged(`<Check title="C:\\" className="size-icon-sm" />\n<span className="size-${"6"}" />`)).toEqual([]);
		expect(flagged(`<Check className={cn("a\\"b", "size-${"4"}")} />`)).toEqual([`<Check> size-${"4"}`]);
		expect(flagged(`<Check size={ ${"16"} } />`)).toEqual([`<Check> size={ ${"16"} }`]);
		// Classes held in a constant are read through the name; a prop resolves to nothing.
		expect(flagged(`const iconClass = "size-${"4"} shrink-0";\n<Check className={iconClass} />`)).toEqual([`<Check> size-${"4"}`]);
		expect(flagged(`const iconClass = "size-icon-sm";\n<Check className={iconClass} />`)).toEqual([]);
		expect(flagged(`function Row({ className }) { return <Check className={className} />; }`)).toEqual([]);
		expect(flagged(`function Row() {\n\tconst iconClass = "size-${"4"}";\n\treturn <Check className={iconClass} />;\n}`)).toEqual([`<Check> size-${"4"}`]);
		// A module constant is visible wherever it is declared.
		expect(flagged(`function Mark() {\n\treturn <Check className={iconClass} />;\n}\nconst iconClass = "size-${"4"}";`)).toEqual([`<Check> size-${"4"}`]);
		// Another function's constant of the same name is not the icon's.
		expect(flagged(`function Tile() {\n\tconst className = "size-${"6"}";\n\treturn <div className={className} />;\n}\nfunction Mark({ className }) {\n\treturn <Check className={className} />;\n}`)).toEqual([]);
		// Not an icon: a box may be any size.
		expect(flagged(`<Box className="size-${"6"}" />`)).toEqual([]);
		expect(flagged(`<Checkbox className="size-${"4"}" />`)).toEqual([]);
	});
});
