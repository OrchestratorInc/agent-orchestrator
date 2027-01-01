import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Check, Pipette } from "@/components/app-icons";
import { colorName, cssOf, documentColors, parseColor, sameColor, toHsva, toRgba, type Hsva, type Rgba } from "../../lib/color";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { OPTION_MENU_ROW } from "../ui/option-menu";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { EditorTool } from "./EditorTool";

/** A colour to offer: its CSS, the colour that is, its name, and the CSS variable it is when it is one of the document's tokens. */
export type ColorSwatch = { value: string; color: string; name: string; token?: string };
/** A preview while a slider is held or a key is down; a commit when it is let go, a swatch is chosen or a field is entered. */
export type ColorChange = { commit: boolean };
/** A colour, none (`null`, the property unset) or several different ones (`"mixed"`). */
export type ColorValue = string | null | "mixed";

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const HUE_TRACK = "linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)";
const CHECKER = "repeating-conic-gradient(#d4d4d8 0 25%, #fafafa 0 50%) 0 0 / 8px 8px";
const THUMB_RING = "0 0 0 2px #fff, 0 0 0 3px rgb(0 0 0 / 0.3), 0 1px 3px rgb(0 0 0 / 0.4)";
const KEY_STEP = 0.01;
const KEY_JUMP = 0.1;

/** The document's colours, each named in this language, a repeated name numbered. */
export function useColorSwatches(source: string | null): ColorSwatch[] {
	const { t } = useTranslation();
	return useMemo(() => {
		if (!source) return [];
		const seen = new Map<string, number>();
		return documentColors(source).map(({ value, color, token }) => {
			const base = t(`editControls.color.names.${colorName(color)}`);
			const count = (seen.get(base) ?? 0) + 1;
			seen.set(base, count);
			return { value, color: cssOf(color), token, name: count === 1 ? base : t("editControls.color.numbered", { name: base, number: count }) };
		});
	}, [source, t]);
}

/** A colour's square: the colour over a checker where it is see-through, hatched for none or for several. */
export function ColorMark({ value, className }: { value: ColorValue; className?: string }) {
	const color = value === "mixed" ? null : parseColor(value);
	const css = value && value !== "mixed" && color && color.a > 0 ? value : null;
	return (
		<span
			aria-hidden="true"
			className={cn(
				// oxlint-disable-next-line shadcn/no-arbitrary-values -- the swatch's hairline edge, which shows on any colour, light or dark
				"relative size-4 shrink-0 overflow-hidden rounded-xs shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--foreground)_18%,transparent)]",
				// oxlint-disable-next-line ao/no-decorative-gradient, shadcn/no-arbitrary-values -- the hatch is the "no colour" swatch, a state, not decoration
				!css && "bg-[repeating-linear-gradient(135deg,transparent_0_3px,color-mix(in_oklab,var(--foreground)_30%,transparent)_3px_4px)]",
				className,
			)}
			// oxlint-disable-next-line shadcn/no-inline-styles -- the colour the swatch stands for, over a checkerboard when it is see-through
			style={css ? { background: color && color.a < 1 ? `linear-gradient(${css}, ${css}), ${CHECKER}` : css } : undefined}
		/>
	);
}

/**
 * A colour control for any editor: the document's colours by name, and a
 * custom colour from a saturation and brightness square, hue and opacity
 * sliders, the screen's eyedropper or a hex value. It knows nothing of where
 * the colour goes; `onChange` gets CSS ("" for none) and whether to keep it.
 */
export function ColorPicker({ clearable = false, onChange, swatches, value }: {
	clearable?: boolean;
	onChange: (css: string, change: ColorChange) => void;
	swatches: readonly ColorSwatch[];
	value: ColorValue;
}) {
	const { t } = useTranslation();
	const current = value === "mixed" ? null : parseColor(value);
	const [tab, setTab] = useState(swatches.length > 0 || clearable ? "colors" : "custom");
	const chosen = swatches.find((swatch) => value === swatch.value || sameColor(parseColor(swatch.color), current));
	return (
		// oxlint-disable-next-line shadcn/no-restyle -- the picker's tabs and their panel, 4px apart as in the editor toolbars
		<Tabs className="flex w-60 flex-col gap-1" onValueChange={setTab} value={tab}>
			<TabsList className="w-full" variant="segmented">
				<TabsTrigger className="flex-1" value="colors">{t("editControls.color.colors")}</TabsTrigger>
				<TabsTrigger className="flex-1" value="custom">{t("editControls.color.custom")}</TabsTrigger>
			</TabsList>
			{/* oxlint-disable-next-line shadcn/no-restyle -- swatch rows 1px apart, as in option menus */}
			<TabsContent className="flex max-h-72 flex-col gap-px overflow-y-auto" value="colors">
				{clearable ? (
					<SwatchRow checked={value === null} name={t("editControls.color.none")} onPick={() => onChange("", { commit: true })} value={null} />
				) : null}
				{swatches.map((swatch) => (
					<SwatchRow
						checked={swatch === chosen}
						key={swatch.value}
						name={swatch.name}
						onPick={() => onChange(swatch.value, { commit: true })}
						value={swatch.color}
					/>
				))}
			</TabsContent>
			{/* oxlint-disable-next-line shadcn/no-restyle -- the custom picker sits 4px in, level with the swatch rows */}
			<TabsContent className="px-1 pt-1 pb-1" value="custom">
				<CustomColor color={current ?? WHITE} onChange={onChange} />
			</TabsContent>
		</Tabs>
	);
}

function SwatchRow({ checked, name, onPick, value }: { checked: boolean; name: string; onPick: () => void; value: string | null }) {
	return (
		<Pressable aria-pressed={checked} className={cn(OPTION_MENU_ROW, "text-foreground hover:before:bg-interactive-hover")} onClick={onPick}>
			<ColorMark value={value} />
			<span className="min-w-0 flex-1 truncate">{name}</span>
			{checked ? <Check aria-hidden="true" className="size-icon-sm shrink-0 text-foreground" /> : null}
		</Pressable>
	);
}

type EyeDropperResult = { sRGBHex: string };
type EyeDropperConstructor = new () => { open: () => Promise<EyeDropperResult> };

function CustomColor({ color, onChange }: { color: Rgba; onChange: (css: string, change: ColorChange) => void }) {
	const { t } = useTranslation();
	const [hsva, setHsva] = useState<Hsva>(() => toHsva(color));
	const latest = useRef(hsva);
	const frame = useRef(0);
	// A colour from outside moves the controls, unless it is the one they just sent: a grey keeps the hue it was dragged at.
	useEffect(() => {
		if (sameColor(toRgba(latest.current), color)) return;
		const next = toHsva(color);
		const kept = next.s === 0 || next.v === 0 ? { ...next, h: latest.current.h } : next;
		latest.current = kept;
		setHsva(kept);
	}, [color]);
	useEffect(() => () => cancelAnimationFrame(frame.current), []);

	const emit = (next: Hsva, commit: boolean) => {
		latest.current = next;
		setHsva(next);
		if (commit) {
			cancelAnimationFrame(frame.current);
			frame.current = 0;
			onChange(cssOf(toRgba(next)), { commit: true });
			return;
		}
		// Once a frame at most, however fast the pointer moves.
		if (frame.current) return;
		frame.current = requestAnimationFrame(() => {
			frame.current = 0;
			onChange(cssOf(toRgba(latest.current)), { commit: false });
		});
	};
	const rgba = toRgba(hsva);
	const opaque = cssOf({ ...rgba, a: 1 });
	const EyeDropper = (window as unknown as { EyeDropper?: EyeDropperConstructor }).EyeDropper;

	return (
		<div className="flex flex-col gap-3">
			<Area2D
				label={t("editControls.color.saturation")}
				onMove={(x, y, commit) => emit({ ...latest.current, s: x, v: 1 - y }, commit)}
				// oxlint-disable-next-line shadcn/no-inline-styles -- the saturation area of the hue being picked
				style={{ backgroundColor: `hsl(${hsva.h} 100% 50%)`, backgroundImage: "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)" }}
				thumb={{ x: hsva.s, y: 1 - hsva.v, color: opaque }}
				valueText={`${Math.round(hsva.s * 100)}%, ${Math.round(hsva.v * 100)}%`}
			/>
			<Slider
				label={t("editControls.color.hue")}
				onMove={(x, commit) => emit({ ...latest.current, h: Math.min(359.9, x * 360) }, commit)}
				thumbColor={`hsl(${hsva.h} 100% 50%)`}
				track={HUE_TRACK}
				value={hsva.h / 360}
				valueText={`${Math.round(hsva.h)}°`}
			/>
			<Slider
				label={t("editControls.color.opacity")}
				onMove={(x, commit) => emit({ ...latest.current, a: Math.round(x * 100) / 100 }, commit)}
				thumbColor={cssOf(rgba)}
				track={`linear-gradient(to right, transparent, ${opaque}), ${CHECKER}`}
				value={hsva.a}
				valueText={`${Math.round(hsva.a * 100)}%`}
			/>
			<div className="flex items-center gap-1">
				{EyeDropper ? (
					<Button
						aria-label={t("editControls.color.eyedropper")}
						onClick={() => {
							new EyeDropper().open().then(({ sRGBHex }) => {
								const picked = parseColor(sRGBHex);
								if (picked) emit({ ...toHsva(picked), a: latest.current.a }, true);
							}, () => undefined);
						}}
						size="icon-sm"
						title={t("editControls.color.eyedropper")}
						type="button"
						variant="ghost"
					>
						<Pipette aria-hidden="true" className="size-icon-sm" />
					</Button>
				) : null}
				<ColorFields color={rgba} onCommit={(next) => emit(toHsva(next), true)} />
			</div>
		</div>
	);
}

/** The hex value and the opacity in percent, each kept on Enter or when the field is left. */
function ColorFields({ color, onCommit }: { color: Rgba; onCommit: (color: Rgba) => void }) {
	const { t } = useTranslation();
	const hex = cssOf({ ...color, a: 1 }).toUpperCase();
	const alpha = String(Math.round(color.a * 100));
	const [hexDraft, setHexDraft] = useState(hex);
	const [alphaDraft, setAlphaDraft] = useState(alpha);
	useEffect(() => setHexDraft(hex), [hex]);
	useEffect(() => setAlphaDraft(alpha), [alpha]);
	const keepHex = () => {
		const typed = parseColor(hexDraft.startsWith("#") ? hexDraft : `#${hexDraft}`);
		if (typed && /^#?[0-9a-f]{3,8}$/i.test(hexDraft.trim())) onCommit({ ...typed, a: color.a });
		else setHexDraft(hex);
	};
	const keepAlpha = () => {
		const typed = Number.parseFloat(alphaDraft);
		if (Number.isFinite(typed)) onCommit({ ...color, a: Math.min(100, Math.max(0, Math.round(typed))) / 100 });
		else setAlphaDraft(alpha);
	};
	const enter = (keep: () => void) => (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter") keep();
	};
	return (
		<div className="flex h-control-md min-w-0 flex-1 items-center rounded-(--radius-control) border border-transparent bg-input/50 px-2" data-field="compact">
			<input
				aria-label={t("editControls.color.hex")}
				className="min-w-0 flex-1 bg-transparent font-mono text-control text-foreground outline-none"
				onBlur={keepHex}
				onChange={(event) => setHexDraft(event.target.value)}
				onKeyDown={enter(keepHex)}
				spellCheck={false}
				value={hexDraft}
			/>
			<span aria-hidden="true" className="mx-2 h-4 w-px shrink-0 bg-border" />
			<input
				aria-label={t("editControls.color.opacity")}
				className="w-8 bg-transparent text-right font-mono text-control text-foreground tabular-nums outline-none"
				inputMode="numeric"
				onBlur={keepAlpha}
				onChange={(event) => setAlphaDraft(event.target.value)}
				onKeyDown={enter(keepAlpha)}
				value={alphaDraft}
			/>
			<span aria-hidden="true" className="font-mono text-control text-muted-foreground">%</span>
		</div>
	);
}

/** Pointer drags on a track: a preview on each move, a commit when let go. */
function useTrackDrag(onMove: (x: number, y: number, commit: boolean) => void) {
	const held = useRef(false);
	const at = (event: PointerEvent<HTMLElement>, commit: boolean) => {
		const rect = event.currentTarget.getBoundingClientRect();
		onMove(
			Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
			Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
			commit,
		);
	};
	return {
		onPointerDown: (event: PointerEvent<HTMLElement>) => {
			if (event.button !== 0) return;
			event.preventDefault();
			event.currentTarget.setPointerCapture(event.pointerId);
			event.currentTarget.focus({ preventScroll: true });
			held.current = true;
			at(event, false);
		},
		onPointerMove: (event: PointerEvent<HTMLElement>) => {
			if (held.current) at(event, false);
		},
		onPointerUp: (event: PointerEvent<HTMLElement>) => {
			if (!held.current) return;
			held.current = false;
			at(event, true);
		},
		onLostPointerCapture: () => {
			held.current = false;
		},
	};
}

/** Arrow keys step a track (Shift by ten), previewing while held and kept on release. */
function trackKeys(step: (dx: number, dy: number, commit: boolean) => boolean) {
	const delta = (event: KeyboardEvent) => {
		const by = event.shiftKey ? KEY_JUMP : KEY_STEP;
		return { ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] }[event.key] as [number, number] | undefined;
	};
	return {
		onKeyDown: (event: KeyboardEvent) => {
			const move = delta(event);
			if (move && step(move[0], move[1], false)) event.preventDefault();
		},
		onKeyUp: (event: KeyboardEvent) => {
			if (delta(event)) step(0, 0, true);
		},
	};
}

function Thumb({ color, x, y }: { color: string; x: number; y: number }) {
	return (
		<span
			aria-hidden="true"
			className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
			// oxlint-disable-next-line shadcn/no-inline-styles -- the thumb at the picked place, in the picked colour
			style={{ left: `${x * 100}%`, top: `${y * 100}%`, backgroundColor: color, boxShadow: THUMB_RING }}
		/>
	);
}

function Area2D({ label, onMove, style, thumb, valueText }: {
	label: string;
	onMove: (x: number, y: number, commit: boolean) => void;
	style: CSSProperties;
	thumb: { x: number; y: number; color: string };
	valueText: string;
}) {
	const drag = useTrackDrag(onMove);
	const keys = trackKeys((dx, dy, commit) => {
		onMove(Math.min(1, Math.max(0, thumb.x + dx)), Math.min(1, Math.max(0, thumb.y + dy)), commit);
		return true;
	});
	return (
		<div
			{...drag}
			{...keys}
			aria-label={label}
			aria-valuetext={valueText}
			className="relative h-36 w-full cursor-crosshair touch-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
			role="slider"
			style={style}
			tabIndex={0}
		>
			<Thumb color={thumb.color} x={thumb.x} y={thumb.y} />
		</div>
	);
}

function Slider({ label, onMove, thumbColor, track, value, valueText }: {
	label: string;
	onMove: (x: number, commit: boolean) => void;
	thumbColor: string;
	track: string;
	value: number;
	valueText: string;
}) {
	const drag = useTrackDrag((x, _y, commit) => onMove(x, commit));
	const keys = trackKeys((dx, dy, commit) => {
		if (dy !== 0) return false;
		onMove(Math.min(1, Math.max(0, value + dx)), commit);
		return true;
	});
	return (
		<div
			{...drag}
			{...keys}
			aria-label={label}
			aria-valuemax={100}
			aria-valuemin={0}
			aria-valuenow={Math.round(value * 100)}
			aria-valuetext={valueText}
			className="relative mx-1.5 h-3 touch-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
			role="slider"
			// oxlint-disable-next-line shadcn/no-inline-styles -- the slider's track runs through the colours it picks between
			style={{ background: track }}
			tabIndex={0}
		>
			<Thumb color={thumbColor} x={value} y={0.5} />
		</div>
	);
}

/**
 * A toolbar swatch that opens the colour picker. Escape takes back what this
 * opening changed: an unkept preview goes through `onCancel`, a kept colour
 * is changed back to the one it opened on.
 */
export function ColorButton({ clearable, label, onCancel, onChange, swatches, value }: {
	clearable?: boolean;
	label: string;
	onCancel: () => void;
	onChange: (css: string, change: ColorChange) => void;
	swatches: readonly ColorSwatch[];
	value: ColorValue;
}) {
	const [open, setOpen] = useState(false);
	const opened = useRef<{ value: ColorValue; kept: boolean; previewing: boolean }>({ value, kept: false, previewing: false });
	return (
		<Popover
			onOpenChange={(next) => {
				if (next) opened.current = { value, kept: false, previewing: false };
				// Closed by a press elsewhere with a preview still showing: it is kept.
				else if (opened.current.previewing && value !== "mixed" && value !== null) onChange(value, { commit: true });
				setOpen(next);
			}}
			open={open}
		>
			<PopoverTrigger asChild>
				<EditorTool label={label}>
					<ColorMark value={value} />
				</EditorTool>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				// oxlint-disable-next-line shadcn/no-restyle -- a compact editor menu: its rows sit 4px in, so their corners stay concentric with the popover's
				className="p-1"
				data-browser-native-overlay="true"
				onEscapeKeyDown={() => {
					const { kept, previewing, value: before } = opened.current;
					opened.current.previewing = false;
					if (kept && before !== "mixed") onChange(before ?? "", { commit: true });
					else if (previewing) onCancel();
				}}
			>
				<ColorPicker
					clearable={clearable}
					onChange={(css, change) => {
						opened.current.previewing = !change.commit;
						if (change.commit) opened.current.kept = true;
						onChange(css, change);
					}}
					swatches={swatches}
					value={value}
				/>
			</PopoverContent>
		</Popover>
	);
}
