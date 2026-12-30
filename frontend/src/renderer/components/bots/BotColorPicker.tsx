import type { CSSProperties } from "react";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { useTranslation } from "react-i18next";
import { BOT_COLOR_LABEL_KEYS, BOT_COLORS, BOT_DUOS, BOT_JELLIES, botAccentVar, botColorVar, botTones, parseBotLook, type BotPaint } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";

/**
 * The palette as one radio group, the solid colours over the two-tone and jelly looks: arrow keys move, Space picks, each swatch named. `value` may be a look token ("blue.tuner").
 * `onPreview` hears the swatch under the pointer, and undefined once the pointer leaves the palette.
 */
export function BotColorPicker({ value, onChange, onPreview, disabled, label, size = "md", className }: {
	value: string;
	onChange: (color: BotPaint) => void;
	onPreview?: (color: BotPaint | undefined) => void;
	disabled?: boolean;
	label?: string;
	size?: "md" | "lg";
	className?: string;
}) {
	const { t } = useTranslation();
	const picked = parseBotLook(value).color;
	const name = (color: BotPaint) => {
		const tones = botTones(color);
		if (!tones) return color;
		const body = t(BOT_COLOR_LABEL_KEYS[tones.body]);
		if (tones.jelly) return t("bots.color.jelly", { color: body });
		return tones.body === tones.accent ? body : t("bots.color.twoTone", { body, accent: t(BOT_COLOR_LABEL_KEYS[tones.accent]) });
	};
	return (
		<RadioGroupPrimitive.Root
			value={picked}
			onValueChange={(next) => onChange(next as BotPaint)}
			disabled={disabled}
			aria-label={label ?? t("bots.color")}
			orientation="horizontal"
			onPointerLeave={onPreview ? () => onPreview(undefined) : undefined}
			className={cn("grid w-fit grid-cols-8 items-center gap-2", className)}
		>
			{[...BOT_COLORS, ...BOT_DUOS, ...BOT_JELLIES].map((color) => (
				<RadioGroupPrimitive.Item
					key={color}
					value={color}
					aria-label={name(color)}
					title={name(color)}
					// The dot fills only the content box; picked, the border shows as a ring of the same colour
					// around a clear gap. It sits inside the swatch, so no scroll edge can clip it.
					style={{ "--bot-swatch": botColorVar(color), "--bot-swatch-accent": botAccentVar(color) } as CSSProperties}
					data-bot-swatch-finish={color.startsWith("jelly-") ? "jelly" : color.includes("-") ? "two-tone" : undefined}
					onPointerEnter={onPreview ? () => onPreview(color) : undefined}
					className={cn(
						size === "lg" ? "size-9" : "size-7",
						color === picked ? "border-(--bot-swatch)" : "border-transparent",
						"rounded-full border-2 bg-(--bot-swatch) bg-clip-content p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50",
					)}
				/>
			))}
		</RadioGroupPrimitive.Root>
	);
}
