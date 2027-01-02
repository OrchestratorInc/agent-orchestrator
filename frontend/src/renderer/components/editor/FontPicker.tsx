import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Monitor, Search } from "@/components/app-icons";
import { familiesOf, fontFamily, fontStack, localFonts, type FontFamily } from "../../lib/local-fonts";
import { cn } from "../../lib/utils";
import { OPTION_MENU_LABEL, OPTION_MENU_ROW } from "../ui/option-menu";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Pressable } from "../ui/pressable";
import { EditorTool } from "./EditorTool";

const ROW = 28;
const LIST_HEIGHT = 288;

type Entry = { kind: "heading"; label: string } | { kind: "font"; font: FontFamily };

/** This computer's fonts, read when the picker first shows so the list is there before it opens. */
function useLocalFonts(): FontFamily[] | null {
	const [fonts, setFonts] = useState<FontFamily[] | null>(null);
	useEffect(() => {
		let live = true;
		void localFonts().then((found) => { if (live) setFonts(found); });
		return () => { live = false; };
	}, []);
	return fonts;
}

/**
 * A font control for any editor: the fonts the document already uses, then
 * every font on this computer, each drawn in itself, with a search. A font
 * most computers lack is marked, since the file will look different elsewhere.
 * `onPick` gets a CSS font-family with a fallback of the font's kind.
 */
export function FontPicker({ label, onPick, used, value }: {
	label: string;
	onPick: (css: string) => void;
	/** The families the document names, offered first. */
	used: readonly string[];
	/** The current CSS font-family, or "mixed". */
	value: string | "mixed";
}) {
	const { t } = useTranslation();
	const fonts = useLocalFonts();
	const [open, setOpen] = useState(false);
	const current = value === "mixed" ? "" : (familiesOf(value)[0] ?? "");
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<EditorTool label={label} menu text={<span className="max-w-28 truncate">{value === "mixed" ? t("editControls.mixed") : current || t("editControls.font.pageFont")}</span>} />
			</PopoverTrigger>
			{/* oxlint-disable-next-line shadcn/no-restyle -- a compact editor menu: its rows sit 4px in, so their corners stay concentric with the popover's */}
			<PopoverContent align="start" className="w-64 p-1" data-browser-native-overlay="true">
				<FontList
					current={current}
					fonts={fonts ?? []}
					onPick={(font) => {
						setOpen(false);
						onPick(fontStack(font));
					}}
					used={used}
				/>
			</PopoverContent>
		</Popover>
	);
}

function FontList({ current, fonts, onPick, used }: { current: string; fonts: readonly FontFamily[]; onPick: (font: FontFamily) => void; used: readonly string[] }) {
	// @tanstack/react-virtual's useVirtualizer mutates its returned instance in place.
	"use no memo";
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(-1);
	const scrollRef = useRef<HTMLDivElement>(null);
	const entries = useMemo((): Entry[] => {
		const wanted = query.trim().toLocaleLowerCase();
		const matches = (font: FontFamily) => !wanted || font.family.toLocaleLowerCase().includes(wanted);
		const byName = new Map(fonts.map((font) => [font.family.toLocaleLowerCase(), font]));
		const inFile = [...new Set(used)].map((family) => byName.get(family.toLocaleLowerCase()) ?? fontFamily(family)).filter(matches);
		const rest = fonts.filter(matches);
		if (wanted) return [...new Map([...inFile, ...rest].map((font) => [font.family, font])).values()].map((font) => ({ kind: "font", font }));
		return [
			...(inFile.length ? [{ kind: "heading", label: t("editControls.font.inFile") } as const, ...inFile.map((font) => ({ kind: "font", font }) as const)] : []),
			{ kind: "heading", label: t("editControls.font.all") },
			...rest.map((font) => ({ kind: "font", font }) as const),
		];
	}, [fonts, query, t, used]);
	const picks = useMemo(() => entries.flatMap((entry, index) => entry.kind === "font" ? [index] : []), [entries]);
	const virtualizer = useVirtualizer({ count: entries.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW, overscan: 6 });
	useEffect(() => {
		const at = picks.find((index) => entries[index]?.kind === "font" && (entries[index] as { font: FontFamily }).font.family === current);
		setActive(query ? (picks[0] ?? -1) : (at ?? picks[0] ?? -1));
	}, [current, entries, picks, query]);
	useEffect(() => {
		if (active >= 0) virtualizer.scrollToIndex(active, { align: "auto" });
	}, [active, virtualizer]);
	const highlighted = entries[active]?.kind === "font" ? (entries[active] as { font: FontFamily }).font : null;
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing) return;
		const at = picks.indexOf(active);
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const next = picks[Math.max(0, Math.min(picks.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))];
			if (next !== undefined) setActive(next);
		} else if (event.key === "Enter") {
			event.preventDefault();
			const entry = entries[active];
			if (entry?.kind === "font") onPick(entry.font);
		}
	};
	return (
		<div className="flex flex-col gap-1">
			<div className="relative">
				<Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-icon-sm -translate-y-1/2 text-muted-foreground" />
				<input
					aria-activedescendant={active >= 0 ? `font-option-${active}` : undefined}
					aria-controls="font-options"
					aria-label={t("editControls.font.search")}
					autoFocus
					className="menu-search-input pl-7!"
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={onKeyDown}
					placeholder={t("editControls.font.search")}
					role="combobox"
					aria-expanded="true"
					type="search"
					value={query}
				/>
			</div>
			{/* oxlint-disable-next-line shadcn/no-inline-styles -- the list is as tall as its rows, up to LIST_HEIGHT, for the virtualizer */}
			<div className="overflow-y-auto overscroll-contain" ref={scrollRef} style={{ height: Math.min(LIST_HEIGHT, Math.max(ROW, entries.length * ROW)) }}>
				{picks.length === 0 ? (
					<p className={OPTION_MENU_LABEL}>{fonts.length ? t("editControls.font.noMatches") : t("common.loading")}</p>
				) : (
					// oxlint-disable-next-line shadcn/no-inline-styles -- the virtualizer's total height
					<div id="font-options" role="listbox" aria-label={t("editControls.font.search")} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
						{virtualizer.getVirtualItems().map((item) => {
							const entry = entries[item.index]!;
							// oxlint-disable-next-line shadcn/no-inline-styles -- each row at the place the virtualizer gives it
							const style = { height: ROW, transform: `translateY(${item.start}px)` };
							if (entry.kind === "heading") return <div className={cn(OPTION_MENU_LABEL, "absolute inset-x-0 top-0 flex items-center")} key={item.key} style={style}>{entry.label}</div>;
							const { font } = entry;
							return (
								<Pressable
									aria-selected={font.family === current}
									className={cn(OPTION_MENU_ROW, "absolute inset-x-0 top-0 text-foreground hover:before:bg-interactive-hover")}
									data-active={item.index === active || undefined}
									id={`font-option-${item.index}`}
									key={item.key}
									onClick={() => onPick(font)}
									onPointerMove={() => setActive(item.index)}
									role="option"
									style={style}
									tabIndex={-1}
								>
									{/* oxlint-disable-next-line shadcn/no-inline-styles -- each font's name is shown in that font */}
									<span className="min-w-0 flex-1 truncate" style={{ fontFamily: fontStack(font) }}>{font.family}</span>
								</Pressable>
							);
						})}
					</div>
				)}
			</div>
			{highlighted && !highlighted.common ? (
				<p className="flex items-center gap-1.5 border-t border-border px-2 pt-1.5 pb-1 text-caption text-muted-foreground">
					<Monitor aria-hidden="true" className="size-icon-xs shrink-0" />
					{t("editControls.font.thisComputer")}
				</p>
			) : null}
		</div>
	);
}
