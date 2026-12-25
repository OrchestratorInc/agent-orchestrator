import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil } from "@/components/app-icons";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import type { DesignStyle, PickedElement } from "../lib/canvas-comments";
import { colorToHex, DESIGN_FONTS, DESIGN_WEIGHTS, firstFontFamily, pxNumber } from "../lib/canvas-design";
import { cn } from "../lib/utils";

export type DesignChange = { style?: DesignStyle; text?: string };

const PAGE_FONT = "page";
const MIN_SIZE = 4;
const MAX_SIZE = 400;

/**
 * The selected element's look, in the canvas toolbar: text colour, fill, font,
 * size and weight, and its text when it holds text alone. Each change previews
 * in the page at once and is saved into the frame by the canvas.
 */
export function CanvasDesignBar({ element, onChange }: { element: PickedElement; onChange: (change: DesignChange) => void }) {
	const { t } = useTranslation();
	const pageFamily = element.style["font-family"] ?? "";
	const familyValue = DESIGN_FONTS.find((font) => font.value === pageFamily)?.value ?? PAGE_FONT;
	const weight = String(Math.round(Number(element.style["font-weight"] ?? "400") / 100) * 100);
	return (
		<div className="flex min-w-0 items-center gap-1" data-canvas-design="">
			<ColorControl label={t("canvas.design.textColor")} value={element.style.color} onPick={(color) => onChange({ style: { color } })} />
			<ColorControl label={t("canvas.design.fill")} value={element.style["background-color"]} onPick={(color) => onChange({ style: { "background-color": color } })} />
			<Select value={familyValue} onValueChange={(value) => value !== PAGE_FONT && onChange({ style: { "font-family": value } })}>
				<SelectTrigger aria-label={t("canvas.design.font")} className="h-control-md max-w-32 px-2.5" data-field="compact" size="sm">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{/* The page's own font, unless it is one of the presets below. */}
					{familyValue === PAGE_FONT ? <SelectItem value={PAGE_FONT}>{firstFontFamily(pageFamily) || t("canvas.design.pageFont")}</SelectItem> : null}
					{DESIGN_FONTS.map((font) => (
						<SelectItem key={font.value} value={font.value}>
							<span style={{ fontFamily: font.value }}>{font.label}</span>
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<SizeControl label={t("canvas.design.size")} value={pxNumber(element.style["font-size"])} onCommit={(size) => onChange({ style: { "font-size": `${size}px` } })} />
			<Select value={(DESIGN_WEIGHTS as readonly string[]).includes(weight) ? weight : "400"} onValueChange={(value) => onChange({ style: { "font-weight": value } })}>
				<SelectTrigger aria-label={t("canvas.design.weight")} className="h-control-md px-2.5" data-field="compact" size="sm">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{DESIGN_WEIGHTS.map((value) => (
						<SelectItem key={value} value={value}>
							<span style={{ fontWeight: Number(value) }}>{value}</span>
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{element.plainText ? <TextControl text={element.text} onSave={(text) => onChange({ text })} /> : null}
		</div>
	);
}

/** A swatch that opens the system colour picker; a transparent value shows as a hatched swatch. */
function ColorControl({ label, value, onPick }: { label: string; value: string | undefined; onPick: (color: string) => void }) {
	const input = useRef<HTMLInputElement>(null);
	const hex = colorToHex(value);
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button aria-label={label} className="rounded-(--canvas-tool-radius)" onClick={() => input.current?.click()} size="icon-sm" variant="ghost">
					<span
						aria-hidden="true"
						className={cn(
							"size-4 rounded-xs shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--foreground)_18%,transparent)]",
							// oxlint-disable-next-line ao/no-decorative-gradient -- the hatch is the "no colour" swatch, a state, not decoration
							!hex && "bg-[repeating-linear-gradient(135deg,transparent_0_3px,color-mix(in_oklab,var(--foreground)_30%,transparent)_3px_4px)]",
						)}
						style={hex ? { backgroundColor: hex } : undefined}
					/>
					<input
						ref={input}
						aria-hidden="true"
						className="pointer-events-none absolute size-0 opacity-0"
						onChange={(event) => onPick(event.target.value)}
						tabIndex={-1}
						type="color"
						value={hex ?? "#ffffff"}
					/>
				</Button>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

/** The font size in px: typed and committed on Enter or blur, or stepped with the arrows. */
function SizeControl({ label, value, onCommit }: { label: string; value: number | null; onCommit: (size: number) => void }) {
	const [draft, setDraft] = useState(value === null ? "" : String(value));
	useEffect(() => setDraft(value === null ? "" : String(value)), [value]);
	const commit = (raw: string) => {
		const size = Math.round(Number(raw));
		if (!Number.isFinite(size) || raw.trim() === "") return;
		const clamped = Math.min(MAX_SIZE, Math.max(MIN_SIZE, size));
		setDraft(String(clamped));
		if (clamped !== value) onCommit(clamped);
	};
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Input
					aria-label={label}
					className="h-control-md w-14 px-2 tabular-nums" data-field="compact"
					inputMode="numeric"
					max={MAX_SIZE}
					min={MIN_SIZE}
					onBlur={(event) => commit(event.target.value)}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter") commit(event.currentTarget.value);
					}}
					// A step (arrow key or spinner) applies at once; typing waits for Enter or blur.
					onKeyUp={(event) => {
						if (event.key === "ArrowUp" || event.key === "ArrowDown") commit(event.currentTarget.value);
					}}
					onMouseUp={(event) => commit(event.currentTarget.value)}
					type="number"
					value={draft}
				/>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

/** The element's text, edited in a small popover and saved on Enter or Save. */
function TextControl({ text, onSave }: { text: string; onSave: (text: string) => void }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState(text);
	useEffect(() => {
		if (open) setDraft(text);
	}, [open, text]);
	const save = () => {
		setOpen(false);
		if (draft !== text) onSave(draft);
	};
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<Button aria-label={t("canvas.design.editText")} className="rounded-(--canvas-tool-radius)" size="icon-sm" variant="ghost">
							<Pencil />
						</Button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent>{t("canvas.design.editText")}</TooltipContent>
			</Tooltip>
			<PopoverContent align="start" className="w-72 p-2">
				<textarea
					aria-label={t("canvas.design.editText")}
					autoFocus
					className="field-sizing-content max-h-40 min-h-16 w-full resize-none rounded-(--radius-control) bg-input/50 px-2 py-1.5 text-sm text-foreground outline-none"
						data-field="textarea"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
							event.preventDefault();
							save();
						}
					}}
					value={draft}
				/>
				<div className="mt-2 flex justify-end gap-1.5">
					<Button onClick={() => setOpen(false)} size="xs" variant="ghost">
						{t("canvas.design.cancel")}
					</Button>
					<Button onClick={save} size="xs" variant="primary">
						{t("canvas.design.save")}
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
}
