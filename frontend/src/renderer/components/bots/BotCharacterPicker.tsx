import { ChevronLeft, ChevronRight } from "@/components/app-icons";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { BOT_CHARACTERS, BOT_CHARACTER_LABEL_KEYS, type BotCharacter, botColorVar } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { BotMascot } from "./BotMascot";

const SIZES = {
	// The pop-up that makes a bot: a stage with the character large over its shadow.
	lg: { current: "h-[8.1rem] w-[9.5rem]", side: "size-12", tile: "h-[10rem] w-[11rem]", sideTile: "size-16" },
	// The look popover on a bot's page and in its details.
	md: { current: "size-16", side: "size-9", tile: "size-[5.75rem]", sideTile: "size-[3.25rem]" },
} as const;

/**
 * The band as a carousel: the chosen character large, its neighbours dimmed at
 * the sides, arrows (and the arrow keys) to move, and the character's name and
 * what it is good at underneath.
 */
export function BotCharacterPicker({ color, value, onChange, size = "lg", disabled }: {
	/** The look token the characters are drawn in. */
	color: string;
	value: BotCharacter;
	onChange: (character: BotCharacter) => void;
	size?: keyof typeof SIZES;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const count = BOT_CHARACTERS.length;
	const index = BOT_CHARACTERS.indexOf(value);
	const previous = BOT_CHARACTERS[(index + count - 1) % count];
	const next = BOT_CHARACTERS[(index + 1) % count];
	const dims = SIZES[size];
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (disabled) return;
		if (event.key === "ArrowLeft") {
			event.preventDefault();
			onChange(previous);
		} else if (event.key === "ArrowRight") {
			event.preventDefault();
			onChange(next);
		}
	};
	const side = (character: BotCharacter) => (
		<Button
			type="button"
			variant="ghost"
			size="none"
			disabled={disabled}
			aria-label={t(BOT_CHARACTER_LABEL_KEYS[character].name)}
			onClick={() => onChange(character)}
			className={cn("rounded-xl opacity-50 transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/60", dims.sideTile)}
		>
			<BotMascot color={color} character={character} className={dims.side} />
		</Button>
	);
	if (size === "lg") {
		return (
			<div className="flex w-full flex-col items-center gap-5">
				<div role="group" aria-label={t("bots.character")} className="flex w-full items-center justify-between gap-1" onKeyDown={onKeyDown}>
					<Button type="button" variant="quiet" size="icon-sm" shape="pill" className="size-9 shrink-0 border border-border" disabled={disabled} aria-label={t("bots.character.previous")} onClick={() => onChange(previous)}>
						<ChevronLeft aria-hidden="true" />
					</Button>
					{side(previous)}
					<div className={cn("relative flex shrink-0 items-end justify-center pb-3", dims.tile)}>
						<span aria-hidden="true" className="absolute bottom-1 h-5 w-[10rem] rounded-[50%]" style={{ backgroundColor: `color-mix(in oklch, ${botColorVar(color)} 42%, black)` }} />
						<BotMascot color={color} character={value} className={cn("relative", dims.current)} />
					</div>
					{side(next)}
					<Button type="button" variant="quiet" size="icon-sm" shape="pill" className="size-9 shrink-0 border border-border" disabled={disabled} aria-label={t("bots.character.next")} onClick={() => onChange(next)}>
						<ChevronRight aria-hidden="true" />
					</Button>
				</div>
				<span aria-live="polite" className="text-sm font-semibold text-foreground">{t(BOT_CHARACTER_LABEL_KEYS[value].name)}</span>
			</div>
		);
	}
	return (
		<div className="flex flex-col items-center gap-1.5">
			<div role="group" aria-label={t("bots.character")} className="flex items-center justify-center gap-2" onKeyDown={onKeyDown}>
				<Button type="button" variant="quiet" size="icon-sm" shape="pill" disabled={disabled} aria-label={t("bots.character.previous")} onClick={() => onChange(previous)}>
					<ChevronLeft aria-hidden="true" />
				</Button>
				{side(previous)}
				<div className={cn("relative flex shrink-0 items-end justify-center pb-2", dims.tile)}>
					{/* The same oval shadow as the large picker, scaled to this size. */}
					<span aria-hidden="true" className="absolute bottom-1.5 h-2.5 w-[4.25rem] rounded-[50%]" style={{ backgroundColor: `color-mix(in oklch, ${botColorVar(color)} 42%, black)` }} />
					<BotMascot color={color} character={value} className={cn("relative", dims.current)} />
				</div>
				{side(next)}
				<Button type="button" variant="quiet" size="icon-sm" shape="pill" disabled={disabled} aria-label={t("bots.character.next")} onClick={() => onChange(next)}>
					<ChevronRight aria-hidden="true" />
				</Button>
			</div>
			<div className="flex flex-col items-center gap-0.5 text-center" aria-live="polite">
				<span className="text-sm font-semibold text-foreground">{t(BOT_CHARACTER_LABEL_KEYS[value].name)}</span>
			</div>
		</div>
	);
}
