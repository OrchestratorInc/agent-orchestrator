import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { defaultFilter } from "cmdk";
import type { Editor } from "@prosekit/core";
import { AutocompleteItem, AutocompletePopup, AutocompletePositioner, AutocompleteRoot } from "@prosekit/react/autocomplete";
import { BlockHandleDraggable, BlockHandlePopup, BlockHandlePositioner, BlockHandleRoot } from "@prosekit/react/block-handle";
import { DropIndicator } from "@prosekit/react/drop-indicator";
import { InlinePopoverPopup, InlinePopoverPositioner, InlinePopoverRoot } from "@prosekit/react/inline-popover";
import { MenuItem, MenuPopup, MenuPositioner } from "@prosekit/react/menu";
import { TableHandleColumnMenuRoot, TableHandleColumnMenuTrigger, TableHandleColumnPopup, TableHandleColumnPositioner, TableHandleDragPreview, TableHandleDropIndicator, TableHandleRoot, TableHandleRowMenuRoot, TableHandleRowMenuTrigger, TableHandleRowPopup, TableHandleRowPositioner } from "@prosekit/react/table-handle";
import type { Node } from "prosemirror-model";
import type { Command, EditorState } from "prosemirror-state";
import { addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, deleteTable, isInTable } from "prosemirror-tables";
import { AlertCircle, AlertTriangle, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Ban, Copy, GripVertical, Image, Info, Lightbulb, Minus, MoreHorizontal, Pencil, Plus, Repeat, Sigma, Table2, TextAlignCenter, TextAlignEnd, TextAlignStart, Trash2, Workflow, type AppIcon } from "@/components/app-icons";
import { canonicalLanguage } from "../lib/code-highlight";
import { addBelow, alignColumn, calloutCommand, deleteBlock, duplicateBlock, inOrder, insertBlock, insertImage, listCommand, moveCommand, newRule, newTable, selectBlock, styleCommand, writePart } from "../lib/doc-commands";
import type { DocPart } from "../lib/doc-node-views";
import { CALLOUTS, calloutOf, docSchema, type Callout } from "../lib/doc-schema";
import { askSource, type SourceKind } from "../lib/doc-typing";
import { cn } from "../lib/utils";
import { CopyButton } from "./chat/CopyButton";
import { backToText, LinkTool, LISTS, MarkTools, STYLES, StyleTool, styleName } from "./DocTools";
import { useArtifactOverlay } from "./artifact-comments/artifact-overlay";
import { EditorToolDivider } from "./editor/EditorTool";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { actionMenuContentClass, actionMenuDestructiveItemClass, actionMenuItemClass, actionMenuLabelClass, actionMenuSeparatorClass } from "./ui/menu-styles";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover";
import { Textarea } from "./ui/textarea";

type Run = (command: Command) => void;
type MenuProps = { editor: Editor; onRun: Run; state: EditorState };
const icon = "size-icon-sm";

/** The app's menu row for the library's menus, which mark the chosen row instead of focusing it. */
const rowClass = cn(actionMenuItemClass, "cursor-default data-highlighted:bg-interactive-hover data-highlighted:text-foreground data-highlighted:[&_svg]:text-foreground");
const popupClass = cn(actionMenuContentClass, "data-[state=closed]:hidden");

export const calloutName = (t: TFunction, kind: Callout) => t(`artifacts.docs.callouts.${kind}`);
const CALLOUT_ICONS: Record<Callout, AppIcon> = { note: Info, tip: Lightbulb, important: AlertCircle, warning: AlertTriangle, caution: Ban };

type Block = { id: string; icon: AppIcon; label: string; words: string[]; command: Command };

/** `words`: other names people type for it, the same in every language. */
function blockGroups(t: TFunction): { label: string; blocks: Block[] }[] {
	const styled = (style: (typeof STYLES)[number]["value"], ...words: string[]): Block => ({ id: style, icon: STYLES.find(({ value }) => value === style)!.icon, label: styleName(t, style), words, command: styleCommand(style) });
	const listed = (index: number, ...words: string[]): Block => ({ id: LISTS[index]!.value, icon: LISTS[index]!.icon, label: t(LISTS[index]!.label), words, command: listCommand(LISTS[index]!.value) });
	const drawn = (kind: SourceKind, label: string, blockIcon: AppIcon, ...words: string[]): Block => ({ id: kind, icon: blockIcon, label, words, command: (state, dispatch) => { dispatch?.(askSource(state.tr, kind)); return true; } });
	return [
		{ label: t("artifacts.docs.text"), blocks: [styled("text", "paragraph", "p"), styled("heading1", "h1", "title", "#"), styled("heading2", "h2", "##"), styled("heading3", "h3", "###"), styled("quote", "blockquote", ">"), styled("callout", "note", "tip", "alert", "warning")] },
		{ label: t("artifacts.docs.lists"), blocks: [listed(0, "ul", "unordered", "-"), listed(1, "ol", "ordered", "1."), listed(2, "todo", "task", "checkbox", "[]")] },
		{
			label: t("artifacts.docs.insert"),
			blocks: [
				styled("code", "pre", "snippet", "```"),
				{ id: "table", icon: Table2, label: t("artifacts.slides.tools.table"), words: ["grid", "|"], command: insertBlock(newTable()) },
				{ id: "rule", icon: Minus, label: t("artifacts.docs.divider"), words: ["hr", "line", "rule", "---"], command: insertBlock(newRule()) },
				drawn("image", t("artifacts.docs.image"), Image, "img", "picture", "photo", "!["),
				drawn("diagram", t("artifacts.docs.diagram"), Workflow, "mermaid", "chart", "flow"),
				drawn("formula", t("artifacts.docs.formula"), Sigma, "math", "latex", "equation", "$$"),
			],
		},
	];
}

/** Nearest first; everything, in its groups, when nothing is typed yet. */
function matching(groups: ReturnType<typeof blockGroups>, query: string): { label: string | null; blocks: Block[] }[] {
	if (!query) return groups;
	const ranked = groups.flatMap(({ blocks }) => blocks)
		.map((block) => ({ block, score: Math.max(defaultFilter(block.label, query), ...block.words.map((word) => (word.startsWith(query) ? 0.95 : 0))) }))
		.filter(({ score }) => score > 0.1)
		.sort((a, b) => b.score - a.score)
		.map(({ block }) => block);
	return ranked.length ? [{ label: null, blocks: ranked }] : [];
}

const SLASH = /(?<!\S)\/(\S.{0,30})?$/u;

/** The blocks to put in, at a typed `/`. */
function SlashMenu({ editor, onRun, state }: MenuProps) {
	const { t } = useTranslation();
	const { container } = useArtifactOverlay();
	const [query, setQuery] = useState("");
	const groups = useMemo(() => blockGroups(t), [t]);
	const shown = matching(groups, query);
	// Over the viewer's bottom bar, which lies above the page the document is in.
	return createPortal(
		<AutocompleteRoot
			editor={editor}
			filter={null}
			onQueryChange={(event) => setQuery(event.detail)}
			queryBuilder={(match) => (match[1] ?? "").trim().toLowerCase()}
			regex={isInTable(state) ? null : SLASH}
		>
			<AutocompletePositioner className="z-overlay block">
				<AutocompletePopup aria-label={t("artifacts.docs.blocks")} className={cn(popupClass, "board-scrollbar max-h-80 w-56 overflow-y-auto", shown.length === 0 && "hidden")} data-browser-native-overlay="true">
					{shown.map(({ blocks, label }) => (
						<div className="flex flex-col gap-px" key={label ?? ""} role="group">
							{label ? <div className={actionMenuLabelClass}>{label}</div> : null}
							{blocks.map(({ command, icon: Icon, id, label: name }) => (
								<AutocompleteItem className={rowClass} key={id} onSelect={() => queueMicrotask(() => onRun(command))} value={id}>
									<Icon aria-hidden="true" className={icon} />
									{name}
								</AutocompleteItem>
							))}
						</div>
					))}
				</AutocompletePopup>
			</AutocompletePositioner>
		</AutocompleteRoot>,
		container,
	);
}

/** Pencil target of a block: itself, or the only picture in it. */
function editable(node: Node): Node | null {
	if (node.type === docSchema.nodes.kept) return node;
	const only = node.childCount === 1 ? node.child(0) : null;
	return only?.type === docSchema.nodes.image ? only : null;
}

/** Beside the block under the pointer: add one below, move it by dragging, and its menu. */
function BlockHandle({ editor, onEdit, onRun }: MenuProps & { onEdit: (node: Node) => void }) {
	const { t } = useTranslation();
	const [hovered, setHovered] = useState<{ node: Node; pos: number } | null>(null);
	const [menu, setMenu] = useState<{ node: Node; pos: number; rect: DOMRect } | null>(null);
	// Opened once the menu has closed, which would otherwise take the focus from it.
	const toEdit = useRef<Node | null>(null);
	/** The block may have moved since, when the agent wrote above it. */
	const on = (block: { node: Node; pos: number }, command: (at: number) => Command) => {
		const { doc } = editor.view.state;
		let at = doc.nodeAt(block.pos)?.eq(block.node) ? block.pos : -1;
		if (at < 0) doc.descendants((node, pos) => { if (at < 0 && node === block.node) at = pos; });
		if (at >= 0) onRun(command(at));
	};
	const node = menu?.node;
	const textual = node && node.type !== docSchema.nodes.kept && node.type !== docSchema.nodes.table && node.type !== docSchema.nodes.horizontal_rule;
	const source = node ? editable(node) : null;
	const callout = node?.type === docSchema.nodes.blockquote ? calloutOf(node) : null;
	return (
		<BlockHandleRoot editor={editor} onStateChange={(event) => setHovered(event.detail)}>
			<BlockHandlePositioner className="block" offset={4}>
				<BlockHandlePopup className="flex items-center data-[state=closed]:hidden" data-artifact-comment-ui="">
					<Button
						aria-label={t("artifacts.docs.addBelow")}
						onClick={() => { if (hovered) on(hovered, addBelow); }}
						onMouseDown={(event) => event.preventDefault()}
						size="icon-xs"
						title={t("artifacts.docs.addBelow")}
						type="button"
						variant="ghost"
					>
						<Plus aria-hidden="true" className={icon} />
					</Button>
					<BlockHandleDraggable
						className="block cursor-grab active:cursor-grabbing"
						editor={editor}
						onClick={(event) => {
							const rect = event.currentTarget.getBoundingClientRect();
							// The library puts the focus back in the text a frame after the press, which would close the menu.
							if (hovered) requestAnimationFrame(() => setMenu({ ...hovered, rect }));
						}}
					>
						<Button asChild size="icon-xs" title={t("artifacts.docs.blockActions")} variant="ghost">
							<span aria-label={t("artifacts.docs.blockActions")} role="button"><GripVertical aria-hidden="true" className={icon} /></span>
						</Button>
					</BlockHandleDraggable>
				</BlockHandlePopup>
			</BlockHandlePositioner>
			<DropdownMenu onOpenChange={(open) => { if (!open) setMenu(null); }} open={menu !== null}>
				<DropdownMenuTrigger asChild>
					{/* oxlint-disable-next-line shadcn/no-inline-styles -- the menu opens at the block's measured place */}
					<span aria-hidden="true" className="pointer-events-none fixed" style={menu ? { left: menu.rect.left, top: menu.rect.top, width: menu.rect.width, height: menu.rect.height } : undefined} />
				</DropdownMenuTrigger>
				{menu ? (
					<DropdownMenuContent align="start" className="w-52" data-browser-native-overlay="true" onCloseAutoFocus={(event) => {
						const part = toEdit.current;
						toEdit.current = null;
						if (!part) return backToText(onRun)(event);
						event.preventDefault();
						onEdit(part);
					}}>
						{source ? <DropdownMenuItem onSelect={() => { toEdit.current = source; }}><Pencil aria-hidden="true" />{t("artifacts.docs.edit")}</DropdownMenuItem> : null}
						{textual ? (
							<DropdownMenuSub>
								<DropdownMenuSubTrigger><Repeat aria-hidden="true" />{t("artifacts.docs.turnInto")}</DropdownMenuSubTrigger>
								<DropdownMenuSubContent data-browser-native-overlay="true">
									{STYLES.map(({ icon: Icon, value }) => <DropdownMenuItem key={value} onSelect={() => on(menu, (at) => inOrder(selectBlock(at), styleCommand(value)))}><Icon aria-hidden="true" />{styleName(t, value)}</DropdownMenuItem>)}
									<DropdownMenuSeparator />
									{LISTS.map(({ icon: Icon, label, value }) => <DropdownMenuItem key={value} onSelect={() => on(menu, (at) => inOrder(selectBlock(at), listCommand(value)))}><Icon aria-hidden="true" />{t(label)}</DropdownMenuItem>)}
								</DropdownMenuSubContent>
							</DropdownMenuSub>
						) : null}
						{callout ? (
							<DropdownMenuSub>
								<DropdownMenuSubTrigger><Info aria-hidden="true" />{t("artifacts.docs.calloutKind")}</DropdownMenuSubTrigger>
								<DropdownMenuSubContent data-browser-native-overlay="true">
									<DropdownMenuRadioGroup onValueChange={(kind) => on(menu, (at) => inOrder(selectBlock(at), calloutCommand(kind as Callout)))} value={callout}>
										{CALLOUTS.map((kind) => {
											const Icon = CALLOUT_ICONS[kind];
											return <DropdownMenuRadioItem key={kind} value={kind}><Icon aria-hidden="true" />{calloutName(t, kind)}</DropdownMenuRadioItem>;
										})}
									</DropdownMenuRadioGroup>
								</DropdownMenuSubContent>
							</DropdownMenuSub>
						) : null}
						<DropdownMenuItem onSelect={() => on(menu, duplicateBlock)}><Copy aria-hidden="true" />{t("artifacts.slides.duplicate")}</DropdownMenuItem>
						<DropdownMenuItem onSelect={() => on(menu, () => moveCommand(-1))}><ArrowUp aria-hidden="true" />{t("artifacts.slides.moveUp")}</DropdownMenuItem>
						<DropdownMenuItem onSelect={() => on(menu, () => moveCommand(1))}><ArrowDown aria-hidden="true" />{t("artifacts.slides.moveDown")}</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={() => on(menu, deleteBlock)} variant="destructive"><Trash2 aria-hidden="true" />{t("artifacts.slides.delete")}</DropdownMenuItem>
					</DropdownMenuContent>
				) : null}
			</DropdownMenu>
		</BlockHandleRoot>
	);
}

/** The tools for the selected words, above them. */
function SelectionTools({ editor, onRun, state }: MenuProps) {
	const { t } = useTranslation();
	const { container } = useArtifactOverlay();
	return createPortal(
		<InlinePopoverRoot editor={editor}>
			<InlinePopoverPositioner className="z-overlay block">
				<InlinePopoverPopup className="block data-[state=closed]:hidden" data-artifact-comment-ui="" data-browser-native-overlay="true">
					<div
						aria-label={t("artifacts.docs.selectionTools")}
						className="flex items-center gap-0.5 rounded-(--radius-overlay) border border-(--color-border-overlay) bg-overlay p-1 shadow-(--shadow-popover)"
						onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}
						role="toolbar"
					>
						<StyleTool onRun={onRun} state={state} />
						<EditorToolDivider />
						<MarkTools marks={["strong", "em", "strike", "code"]} onRun={onRun} state={state} />
						<EditorToolDivider />
						<LinkTool onRun={onRun} state={state} />
					</div>
				</InlinePopoverPopup>
			</InlinePopoverPositioner>
		</InlinePopoverRoot>,
		container,
	);
}

type TableChange = { icon: AppIcon; label: string; command: Command; removes?: boolean };

function TableMenu({ changes, onRun }: { changes: (TableChange | null)[]; onRun: Run }) {
	return (
		<MenuPositioner className="z-overlay block">
			<MenuPopup className={cn(popupClass, "w-52")} data-browser-native-overlay="true">
				{changes.map((change, i) => (change ? (
					<MenuItem className={cn(rowClass, change.removes && actionMenuDestructiveItemClass)} key={change.label} onSelect={() => queueMicrotask(() => onRun(change.command))}>
						<change.icon aria-hidden="true" className={icon} />
						{change.label}
					</MenuItem>
				) : <div className={actionMenuSeparatorClass} key={i} />))}
			</MenuPopup>
		</MenuPositioner>
	);
}

/** At the edges of the table under the pointer: drag a row or column, or open its menu. */
function TableHandles({ editor, onRun }: MenuProps) {
	const { t } = useTranslation();
	// Its own type asks for the library's table commands, which these handles never call.
	const tables = editor as never;
	const deletion: TableChange = { icon: Trash2, label: t("artifacts.docs.deleteTable"), command: deleteTable, removes: true };
	const grip = "flex cursor-grab items-center justify-center rounded-sm border border-(--color-border-overlay) bg-overlay text-muted-foreground hover:text-foreground active:cursor-grabbing";
	return (
		<TableHandleRoot editor={editor}>
			<TableHandleDragPreview editor={editor} />
			<TableHandleDropIndicator className="bg-ring" editor={tables} />
			<TableHandleColumnPositioner className="block" editor={editor}>
				<TableHandleColumnPopup className="block data-[state=closed]:hidden" data-artifact-comment-ui="">
					<TableHandleColumnMenuRoot>
						<TableHandleColumnMenuTrigger aria-label={t("artifacts.docs.columnActions")} className={cn(grip, "h-4 w-6")} editor={tables} title={t("artifacts.docs.columnActions")}>
							<MoreHorizontal aria-hidden="true" className="size-icon-xs" />
						</TableHandleColumnMenuTrigger>
						<TableMenu
							changes={[
								{ icon: ArrowLeft, label: t("artifacts.docs.columnBefore"), command: addColumnBefore },
								{ icon: ArrowRight, label: t("artifacts.docs.columnAfter"), command: addColumnAfter },
								null,
								{ icon: TextAlignStart, label: t("artifacts.slides.tools.alignLeft"), command: alignColumn("left") },
								{ icon: TextAlignCenter, label: t("artifacts.slides.tools.alignCenter"), command: alignColumn("center") },
								{ icon: TextAlignEnd, label: t("artifacts.slides.tools.alignRight"), command: alignColumn("right") },
								null,
								{ icon: Trash2, label: t("artifacts.docs.deleteColumn"), command: deleteColumn, removes: true },
								deletion,
							]}
							onRun={onRun}
						/>
					</TableHandleColumnMenuRoot>
				</TableHandleColumnPopup>
			</TableHandleColumnPositioner>
			<TableHandleRowPositioner className="block" editor={editor} offset={-8}>
				<TableHandleRowPopup className="block data-[state=closed]:hidden" data-artifact-comment-ui="">
					<TableHandleRowMenuRoot>
						<TableHandleRowMenuTrigger aria-label={t("artifacts.docs.rowActions")} className={cn(grip, "h-6 w-4")} editor={tables} title={t("artifacts.docs.rowActions")}>
							<GripVertical aria-hidden="true" className="size-icon-xs" />
						</TableHandleRowMenuTrigger>
						<TableMenu
							changes={[
								{ icon: ArrowUp, label: t("artifacts.docs.rowAbove"), command: addRowBefore },
								{ icon: ArrowDown, label: t("artifacts.docs.rowBelow"), command: addRowAfter },
								null,
								{ icon: Trash2, label: t("artifacts.docs.deleteRow"), command: deleteRow, removes: true },
								deletion,
							]}
							onRun={onRun}
						/>
					</TableHandleRowMenuRoot>
				</TableHandleRowPopup>
			</TableHandleRowPositioner>
		</TableHandleRoot>
	);
}

/** `asking`: comment mode, where a selection or a click is for a comment. */
export function DocMenus({ asking, onEdit, ...menus }: MenuProps & { asking: boolean; onEdit: (node: Node) => void }) {
	return (
		<>
			<SlashMenu {...menus} />
			<DropIndicator className="z-overlay rounded-full bg-ring" editor={menus.editor} />
			{asking ? null : (
				<>
					<BlockHandle {...menus} onEdit={onEdit} />
					<SelectionTools {...menus} />
					<TableHandles {...menus} />
				</>
			)}
		</>
	);
}

const LANGUAGES = ["bash", "c", "cpp", "csharp", "css", "diff", "go", "html", "java", "javascript", "json", "kotlin", "markdown", "php", "python", "ruby", "rust", "sql", "swift", "toml", "tsx", "typescript", "yaml"];

/** The language of a code block, and a button that copies its code. */
export function CodeTools({ onRun, part: { at, markdown: info, node } }: { onRun: Run; part: DocPart }) {
	const { t } = useTranslation();
	const [language = "", ...rest] = info.split(/\s+/);
	const known = useMemo(() => LANGUAGES.filter((each) => canonicalLanguage(each)), []);
	const pick = (next: string) => onRun((state, dispatch) => {
		const pos = at();
		if (pos === undefined) return false;
		dispatch?.(state.tr.setNodeAttribute(pos, "info", [next, ...(next ? rest : [])].join(" ")));
		return true;
	});
	return (
		<div className="absolute top-1.5 right-1.5 z-1 flex items-center gap-0.5 rounded-(--radius-control) bg-muted opacity-0 transition-opacity group-hover/code:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button aria-label={t("artifacts.docs.language")} size="xs" type="button" variant="ghost">{language || t("artifacts.docs.plainText")}</Button>
				</DropdownMenuTrigger>
				{/* oxlint-disable-next-line shadcn/no-restyle -- the app's thin scrollbar on a long list of languages */}
				<DropdownMenuContent align="end" className="board-scrollbar max-h-72 overflow-y-auto" data-browser-native-overlay="true" onCloseAutoFocus={backToText(onRun)}>
					<DropdownMenuRadioGroup onValueChange={pick} value={language}>
						<DropdownMenuRadioItem value="">{t("artifacts.docs.plainText")}</DropdownMenuRadioItem>
						{[...new Set([...(language ? [language] : []), ...known])].map((each) => <DropdownMenuRadioItem key={each} value={each}>{each}</DropdownMenuRadioItem>)}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<CopyButton compact label={t("files.copyCode")} text={node.textContent} />
		</div>
	);
}

/** What a callout is, which opens the choice of the others. */
export function CalloutTitle({ onRun, part: { at, node } }: { onRun: Run; part: DocPart }) {
	const { t } = useTranslation();
	const kind = calloutOf(node) ?? "note";
	const Icon = CALLOUT_ICONS[kind];
	const pick = (next: string) => onRun((state, dispatch) => {
		const pos = at();
		return pos === undefined ? false : inOrder(selectBlock(pos), calloutCommand(next as Callout))(state, dispatch);
	});
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				{/* oxlint-disable-next-line shadcn/no-restyle -- the callout's own title, which is pressed to change its kind */}
				<Button aria-label={`${t("artifacts.docs.calloutKind")}: ${calloutName(t, kind)}`} className="markdown-alert-title -ml-2" size="sm" type="button" variant="ghost">
					<Icon aria-hidden="true" className="size-icon-md" />
					{calloutName(t, kind)}
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" data-browser-native-overlay="true" onCloseAutoFocus={backToText(onRun)}>
				<DropdownMenuRadioGroup onValueChange={pick} value={kind}>
					{CALLOUTS.map((each) => {
						const EachIcon = CALLOUT_ICONS[each];
						return <DropdownMenuRadioItem key={each} value={each}><EachIcon aria-hidden="true" />{calloutName(t, each)}</DropdownMenuRadioItem>;
					})}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** What the source box is open for: a part of the document, or a new one of this kind. */
export type SourceEdit = { kind: SourceKind | "part"; node: Node | null; anchor: { getBoundingClientRect: () => DOMRect } };

/** The words inside a fence or `$$`, and what goes back around them. */
function sourceOf({ kind, node }: SourceEdit): { kind: SourceEdit["kind"]; text: string; written: (text: string) => string } {
	const markdown = (node?.attrs.markdown as string | null | undefined) ?? "";
	const fence = /^(`{3,}|~{3,})[ \t]*(mermaid|math)\b[^\n]*\n([\s\S]*?)\n?[ \t]*\1[`~]*\s*$/i.exec(markdown);
	const dollars = /^\$\$\r?\n?([\s\S]*?)\r?\n?\$\$\s*$/.exec(markdown);
	const inline = node?.isInline ? /^(\$+)([\s\S]+?)\1$/.exec(markdown) : null;
	if (inline) return { kind: "formula", text: inline[2]!, written: (text) => `${inline[1]}${text}${inline[1]}` };
	if (kind === "formula" || dollars) return { kind: "formula", text: dollars?.[1] ?? "", written: (text) => `$$\n${text}\n$$` };
	if (kind === "diagram" || fence) {
		const language = fence?.[2] ?? "mermaid";
		return { kind: /math/i.test(language) ? "formula" : "diagram", text: fence?.[3] ?? "", written: (text) => {
			const mark = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
			return `${mark}${language}\n${text}\n${mark}`;
		} };
	}
	return { kind, text: markdown, written: (text) => text };
}

const SAMPLES: Partial<Record<SourceEdit["kind"], string>> = { diagram: "graph LR\n  A --> B", formula: "E = mc^2" };

/** Writes the source of what the document only draws: a diagram, a formula, a picture, a piece of HTML. */
export function SourceEditor({ draw, edit, onClose, onRun }: { draw: (markdown: string) => ReactNode; edit: SourceEdit; onClose: () => void; onRun: Run }) {
	const { t } = useTranslation();
	const { node } = edit;
	const picture = edit.kind === "image" || node?.type === docSchema.nodes.image;
	const source = useMemo(() => sourceOf(edit), [edit]);
	const [text, setText] = useState((picture ? node?.attrs.src as string | undefined : source.text) ?? "");
	const [alt, setAlt] = useState((node?.attrs.alt as string | undefined) ?? "");
	const anchor = useMemo(() => ({ current: edit.anchor }), [edit]);
	const label = picture ? t("artifacts.docs.image") : source.kind === "diagram" ? t("artifacts.docs.diagram") : source.kind === "formula" ? t("artifacts.docs.formula") : t("artifacts.docs.source");
	const address = text.trim();
	const usable = address !== "" && (!picture || !/^(data|blob|javascript):/i.test(address));
	const submit = (event?: FormEvent) => {
		event?.preventDefault();
		if (!usable) return;
		onClose();
		onRun(picture ? insertImage({ src: address, alt: alt.trim(), title: (node?.attrs.title as string | null | undefined) ?? null }, node) : writePart(node, source.written(text)));
	};
	return (
		<Popover onOpenChange={(open) => { if (!open) onClose(); }} open>
			<PopoverAnchor virtualRef={anchor} />
			{/* oxlint-disable-next-line shadcn/no-restyle -- a compact editor form, its fields 8px from the popover's edge */}
			<PopoverContent align="start" aria-label={label} className="w-96 p-2" data-artifact-comment-ui="" data-browser-native-overlay="true" onCloseAutoFocus={backToText(onRun)} side="bottom">
				<form className="flex flex-col gap-2" onSubmit={submit}>
					{picture ? (
						<>
							<Input aria-label={t("artifacts.docs.imageAddress")} onChange={(event) => setText(event.target.value)} placeholder={t("artifacts.docs.imageAddress")} value={text} />
							<Input aria-label={t("artifacts.docs.imageAlt")} onChange={(event) => setAlt(event.target.value)} placeholder={t("artifacts.docs.imageAlt")} value={alt} />
						</>
					) : (
						<>
							<Textarea
								aria-label={label}
								// oxlint-disable-next-line shadcn/no-restyle -- source is written in the code face and size
								className="font-mono text-xs"
								onChange={(event) => setText(event.target.value)}
								onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit(); }}
								placeholder={SAMPLES[source.kind]}
								rows={6}
								spellCheck={false}
								value={text}
							/>
							{usable && source.kind !== "part" ? <div className="markdown-body ao-markdown ao-document doc-source-preview board-scrollbar max-h-48 overflow-auto">{draw(source.written(text))}</div> : null}
						</>
					)}
					<div className="flex justify-end gap-2">
						<Button onClick={onClose} size="sm" type="button" variant="secondary">{t("confirm.cancel")}</Button>
						<Button disabled={!usable} size="sm" type="submit">{t(node ? "artifacts.docs.linkApply" : "artifacts.docs.insert")}</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}
