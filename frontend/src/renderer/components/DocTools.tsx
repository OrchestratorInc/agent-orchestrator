import { useState, type FormEvent } from "react";
import type { TFunction } from "i18next";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { undo, undoDepth } from "prosemirror-history";
import type { Command, EditorState } from "prosemirror-state";
import { addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, deleteTable, isInTable } from "prosemirror-tables";
import { Bold, Code2, Heading1, Heading2, Heading3, Info, Italic, Link, List, ListChecks, ListOrdered, Quote, Strikethrough, Table2, TerminalSquare, Type, Undo2, type AppIcon } from "@/components/app-icons";
import { currentLink, currentList, currentStyle, hasMark, insertBlock, linkAddress, linkCommand, listCommand, markCommand, newTable, styleCommand, type DocList, type DocMark, type DocStyle } from "../lib/doc-commands";
import { docSchema } from "../lib/doc-schema";
import { useArtifactBar } from "./artifact-comments/artifact-bar";
import { EditorTool, EditorToolDivider } from "./editor/EditorTool";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

type ToolProps = { onRun: (command: Command) => void; state: EditorState };
const icon = "size-icon-sm";

/** Typing goes on in the document once a menu closes. */
export const backToText = (onRun: ToolProps["onRun"]) => (event: Event) => {
	event.preventDefault();
	onRun(() => true);
};

export const STYLES: readonly { value: DocStyle; icon: AppIcon }[] = [
	{ value: "text", icon: Type },
	{ value: "heading1", icon: Heading1 },
	{ value: "heading2", icon: Heading2 },
	{ value: "heading3", icon: Heading3 },
	{ value: "quote", icon: Quote },
	{ value: "callout", icon: Info },
	{ value: "code", icon: TerminalSquare },
];

export function styleName(t: TFunction, style: DocStyle): string {
	if (style === "text") return t("artifacts.docs.text");
	if (style === "quote") return t("artifacts.docs.quote");
	if (style === "callout") return t("artifacts.docs.callout");
	if (style === "code") return t("artifacts.docs.code");
	return t("artifacts.docs.heading", { level: style.slice(-1) });
}

/** What the text is: a heading, a quote, plain text. */
export function StyleTool({ onRun, state }: ToolProps) {
	const { t } = useTranslation();
	const style = currentStyle(state);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<EditorTool label={t("artifacts.docs.style")} menu text={styleName(t, style ?? "text")} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" data-browser-native-overlay="true" onCloseAutoFocus={backToText(onRun)} side="top">
				<DropdownMenuRadioGroup onValueChange={(value) => onRun(styleCommand(value as DocStyle))} value={style ?? ""}>
					{STYLES.map(({ icon: Icon, value }) => (
						<DropdownMenuRadioItem key={value} value={value}>
							<Icon aria-hidden="true" className={icon} />
							{styleName(t, value)}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

const MARKS = {
	strong: { icon: Bold, label: "artifacts.slides.tools.bold" },
	em: { icon: Italic, label: "artifacts.slides.tools.italic" },
	strike: { icon: Strikethrough, label: "markdownEditor.strikethrough" },
	code: { icon: Code2, label: "artifacts.docs.inlineCode" },
} as const;

export function MarkTools({ marks, onRun, state }: ToolProps & { marks: readonly DocMark[] }) {
	const { t } = useTranslation();
	return marks.map((mark) => {
		const { icon: Icon, label } = MARKS[mark];
		return <EditorTool key={mark} label={t(label)} onClick={() => onRun(markCommand(mark))} pressed={hasMark(state, docSchema.marks[mark]!)}><Icon aria-hidden="true" className={icon} /></EditorTool>;
	});
}
export const LISTS = [
	{ value: "bullet_list", icon: List, label: "artifacts.docs.bulletList" },
	{ value: "ordered_list", icon: ListOrdered, label: "artifacts.docs.numberedList" },
	{ value: "check_list", icon: ListChecks, label: "artifacts.docs.checkList" },
] as const;

/** The document's tools, at the start of the viewer's bottom bar. */
export function DocTools({ onRun, state }: ToolProps) {
	const { t } = useTranslation();
	const bar = useArtifactBar();
	if (!bar?.start) return null;
	const list = currentList(state);
	const ListIcon = LISTS.find(({ value }) => value === list)?.icon ?? List;
	const inTable = isInTable(state);
	const tableChanges: readonly (readonly [string, Command])[] = [
		[t("artifacts.docs.rowAbove"), addRowBefore],
		[t("artifacts.docs.rowBelow"), addRowAfter],
		[t("artifacts.docs.columnBefore"), addColumnBefore],
		[t("artifacts.docs.columnAfter"), addColumnAfter],
	];
	const tableRemovals: readonly (readonly [string, Command])[] = [
		[t("artifacts.docs.deleteRow"), deleteRow],
		[t("artifacts.docs.deleteColumn"), deleteColumn],
		[t("artifacts.docs.deleteTable"), deleteTable],
	];
	return createPortal(
		<div
			aria-label={t("artifacts.docs.tools")}
			className="contents"
			// The words stay selected while a tool is used on them.
			onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}
			role="toolbar"
		>
			<EditorTool disabled={!undoDepth(state)} label={t("shortcut.undo")} onClick={() => onRun(undo)}><Undo2 aria-hidden="true" className={icon} /></EditorTool>
			<EditorToolDivider />
			<StyleTool onRun={onRun} state={state} />
			<MarkTools marks={["strong", "em"]} onRun={onRun} state={state} />
			<LinkTool onRun={onRun} state={state} />
			<EditorToolDivider />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<EditorTool label={t("artifacts.docs.lists")} menu><ListIcon aria-hidden="true" className={icon} /></EditorTool>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" onCloseAutoFocus={backToText(onRun)} side="top">
					<DropdownMenuRadioGroup value={list ?? ""}>
						{LISTS.map(({ icon: Icon, label, value }) => (
							// Picking the list it is in takes the list off.
							<DropdownMenuRadioItem key={value} onSelect={() => onRun(listCommand(value satisfies DocList))} value={value}>
								<Icon aria-hidden="true" className={icon} />
								{t(label)}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			{inTable ? (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<EditorTool label={t("artifacts.slides.tools.table")} menu><Table2 aria-hidden="true" className={icon} /></EditorTool>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start" onCloseAutoFocus={backToText(onRun)} side="top">
						{tableChanges.map(([label, command]) => <DropdownMenuItem key={label} onSelect={() => onRun(command)}>{label}</DropdownMenuItem>)}
						<DropdownMenuSeparator />
						{tableRemovals.map(([label, command]) => <DropdownMenuItem key={label} onSelect={() => onRun(command)}>{label}</DropdownMenuItem>)}
					</DropdownMenuContent>
				</DropdownMenu>
			) : (
				<EditorTool label={t("artifacts.slides.tools.table")} onClick={() => onRun(insertBlock(newTable()))}><Table2 aria-hidden="true" className={icon} /></EditorTool>
			)}
		</div>,
		bar.start,
	);
}

/** The link on the selected words: where it goes, to set or take off. */
export function LinkTool({ onRun, state }: ToolProps) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [typed, setTyped] = useState("");
	const link = currentLink(state);
	const address = linkAddress(typed);
	const finish = (command: Command) => {
		setOpen(false);
		onRun(command);
	};
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (address) finish(linkCommand(address));
	};
	return (
		<Popover
			onOpenChange={(next) => {
				if (next) setTyped(link?.href ?? "");
				setOpen(next);
			}}
			open={open}
		>
			<PopoverTrigger asChild>
				<EditorTool label={t("artifacts.docs.link")} pressed={Boolean(link)}><Link aria-hidden="true" className="size-icon-sm" /></EditorTool>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				aria-label={t("artifacts.docs.link")}
				// oxlint-disable-next-line shadcn/no-restyle -- a compact editor form, its fields 8px from the popover's edge
				className="w-80 p-2"
				data-browser-native-overlay="true"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					onRun(() => true);
				}}
				side="top"
			>
				<form className="flex items-center gap-2" onSubmit={submit}>
					<Input aria-label={t("artifacts.docs.linkAddress")} onChange={(event) => setTyped(event.target.value)} placeholder={t("artifacts.docs.linkAddress")} value={typed} />
					{link ? <Button onClick={() => finish(linkCommand(null))} size="sm" type="button" variant="secondary">{t("artifacts.docs.linkRemove")}</Button> : null}
					<Button disabled={!address} size="sm" type="submit">{t("artifacts.docs.linkApply")}</Button>
				</form>
			</PopoverContent>
		</Popover>
	);
}
