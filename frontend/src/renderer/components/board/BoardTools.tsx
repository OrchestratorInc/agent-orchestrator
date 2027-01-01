import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Circle, Copy, Database, Diamond, Frame, Hand, Image, Minus, MousePointer2, Pencil, Redo2, Square, StickyNote, Trash2, Type, Undo2 } from "@/components/app-icons";
import { BOARD_COLORS, type BoardColor, type BoardFields, type BoardItem, type BoardShape } from "../../lib/board-file";
import { cn } from "../../lib/utils";
import { EditorTool, EditorToolDivider } from "../editor/EditorTool";
import { IconChoice, type IconOption } from "../editor/IconChoice";

export type DrawTool = BoardShape | "note" | "text" | "frame" | "arrow" | "pen";
export type BoardTool = "select" | "hand" | DrawTool;

const icon = "size-icon-sm";

function useShapes(): IconOption<BoardShape>[] {
	const { t } = useTranslation();
	return [
		{ value: "box", icon: <Square aria-hidden="true" className={icon} />, label: t("artifacts.board.box") },
		{ value: "ellipse", icon: <Circle aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.ellipse") },
		{ value: "diamond", icon: <Diamond aria-hidden="true" className={icon} />, label: t("artifacts.board.diamond") },
		{ value: "database", icon: <Database aria-hidden="true" className={icon} />, label: t("artifacts.board.database") },
	];
}

/** What can be put on the board. */
export function BoardTools({ onHistory, onPicture, onTool, shape, tool }: {
	onHistory: (redo: boolean) => void;
	onPicture: (file: File) => void;
	onTool: (tool: BoardTool) => void;
	/** The shape the shape tool draws. */
	shape: BoardShape;
	tool: BoardTool;
}) {
	const { t } = useTranslation();
	const fileRef = useRef<HTMLInputElement>(null);
	const shapes = useShapes();
	const pick = (value: BoardTool, label: string, keys: string, mark: React.ReactNode) => (
		<EditorTool aria-keyshortcuts={keys} label={label} onClick={() => onTool(value)} pressed={tool === value} side="top">{mark}</EditorTool>
	);
	return (
		<div
			aria-label={t("artifacts.board.tools")}
			className="board-tools editor-surface absolute bottom-3 left-1/2 z-20 flex w-max max-w-[calc(100%-var(--space-6))] -translate-x-1/2 flex-wrap items-center justify-center gap-0.5 rounded-(--radius-overlay) border p-1 shadow-(--shadow-popover)"
			data-board-tools=""
			role="toolbar"
		>
			{pick("select", t("artifacts.board.select"), "V", <MousePointer2 aria-hidden="true" className={icon} />)}
			{pick("hand", t("artifacts.board.hand"), "H", <Hand aria-hidden="true" className={icon} />)}
			<EditorToolDivider />
			{pick("note", t("artifacts.board.note"), "N", <StickyNote aria-hidden="true" className={icon} />)}
			<IconChoice<BoardShape>
				label={t("artifacts.slides.tools.shapes")}
				onPick={onTool}
				options={shapes}
				pressed={shapes.some(({ value }) => value === tool)}
				value={shape}
			/>
			{pick("text", t("artifacts.slides.tools.text"), "T", <Type aria-hidden="true" className={icon} />)}
			{pick("arrow", t("artifacts.board.arrow"), "A", <ArrowUpRight aria-hidden="true" className={icon} />)}
			{pick("pen", t("artifacts.board.pen"), "P", <Pencil aria-hidden="true" className={icon} />)}
			{pick("frame", t("artifacts.board.section"), "S", <Frame aria-hidden="true" className={icon} />)}
			<EditorTool label={t("artifacts.board.picture")} onClick={() => fileRef.current?.click()}><Image aria-hidden="true" className={icon} /></EditorTool>
			<input
				accept="image/png,image/jpeg,image/webp,image/gif"
				aria-hidden="true"
				className="hidden"
				onChange={(event) => {
					const file = event.target.files?.[0];
					event.target.value = "";
					if (file) onPicture(file);
				}}
				ref={fileRef}
				tabIndex={-1}
				type="file"
			/>
			<EditorToolDivider />
			<EditorTool label={t("artifacts.sheets.undo")} onClick={() => onHistory(false)}><Undo2 aria-hidden="true" className={icon} /></EditorTool>
			<EditorTool label={t("artifacts.sheets.redo")} onClick={() => onHistory(true)}><Redo2 aria-hidden="true" className={icon} /></EditorTool>
		</div>
	);
}

const dot = (color: BoardColor) => <span aria-hidden="true" className={cn("board-dot size-icon-sm rounded-full", `board-color-${color}`)} />;
const common = <T,>(values: readonly T[]): T | null => values.length > 0 && values.every((each) => each === values[0]) ? values[0]! : null;

/** What can be changed about the items picked. */
export function SelectionTools({ items, onDelete, onDuplicate, onSet }: {
	items: readonly BoardItem[];
	onDelete: () => void;
	onDuplicate: () => void;
	onSet: (fields: BoardFields) => void;
}) {
	const { t } = useTranslation();
	const shapes = useShapes();
	const allShapes = items.every(({ kind }) => shapes.some(({ value }) => value === kind));
	const allArrows = items.every(({ kind }) => kind === "arrow");
	const colors = items.every(({ kind }) => kind !== "image");
	return (
		<div aria-label={t("artifacts.board.itemTools")} className="editor-surface nodrag nopan flex items-center gap-0.5 rounded-(--radius-overlay) border p-1 shadow-(--shadow-popover)" role="toolbar">
			{colors ? (
				<IconChoice<BoardColor>
					label={t("artifacts.board.color")}
					onPick={(color) => onSet({ color })}
					options={BOARD_COLORS.map((color) => ({ value: color, icon: dot(color), label: t(`artifacts.board.colors.${color}`) }))}
					value={common(items.map(({ color, kind }) => color ?? (kind === "note" ? "yellow" : "gray")))}
				/>
			) : null}
			{allShapes ? <IconChoice<BoardShape> label={t("artifacts.slides.tools.shapes")} onPick={(type) => onSet({ type })} options={shapes} value={common(items.map(({ kind }) => kind as BoardShape))} /> : null}
			{allArrows ? (
				<>
					<IconChoice<"none" | "one" | "both">
						label={t("artifacts.board.heads")}
						onPick={(heads) => onSet({ heads: heads === "one" ? null : heads })}
						options={[
							{ value: "one", icon: <HeadsMark heads="one" />, label: t("artifacts.board.headsOne") },
							{ value: "both", icon: <HeadsMark heads="both" />, label: t("artifacts.board.headsBoth") },
							{ value: "none", icon: <Minus aria-hidden="true" className={icon} />, label: t("artifacts.board.headsNone") },
						]}
						value={common(items.map(({ heads }) => heads ?? "one"))}
					/>
					<EditorTool label={t("artifacts.board.dashed")} onClick={() => onSet({ line: items.every(({ dashed }) => dashed) ? null : "dashed" })} pressed={items.every(({ dashed }) => dashed)}>
						<svg aria-hidden="true" className={icon} fill="none" viewBox="0 0 14 14"><path d="M1 7H13" stroke="currentColor" strokeDasharray="3 2" strokeWidth="1.5" /></svg>
					</EditorTool>
				</>
			) : null}
			{colors ? <EditorToolDivider /> : null}
			{allArrows ? null : <EditorTool label={t("artifacts.slides.duplicate")} onClick={onDuplicate}><Copy aria-hidden="true" className={icon} /></EditorTool>}
			<EditorTool label={t("artifacts.slides.delete")} onClick={onDelete}><Trash2 aria-hidden="true" className={icon} /></EditorTool>
		</div>
	);
}

function HeadsMark({ heads }: { heads: "one" | "both" }) {
	return <svg aria-hidden="true" className={icon} fill="none" viewBox="0 0 14 14"><path d={`M1 7H13M10 4L13 7L10 10${heads === "both" ? "M4 4L1 7L4 10" : ""}`} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" /></svg>;
}
