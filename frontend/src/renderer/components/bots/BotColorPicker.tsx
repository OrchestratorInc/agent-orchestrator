import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { useTranslation } from "react-i18next";
import { BOT_COLOR_LABEL_KEYS, BOT_COLORS, botColorVar, parseBotLook, type BotColor } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";

/**
 * The palette as one radio group: arrow keys move, Space picks, each swatch named. `value` may be a look token ("blue.tuner").
 * `onPreview` hears the swatch under the pointer, and undefined once the pointer leaves the palette.
 */
export function BotColorPicker({ value, onChange, onPreview, disabled, label, size = "md", className }: {
	value: string;
	onChange: (color: BotColor) => void;
	onPreview?: (color: BotColor | undefined) => void;
	disabled?: boolean;
	label?: string;
	size?: "md" | "lg";
	className?: string;
}) {
	const { t } = useTranslation();
	const picked = parseBotLook(value).color;
	return (
		<RadioGroupPrimitive.Root
			value={picked}
			onValueChange={(next) => onChange(next as BotColor)}
			disabled={disabled}
			aria-label={label ?? t("bots.color")}
			orientation="horizontal"
			onPointerLeave={onPreview ? () => onPreview(undefined) : undefined}
			className={cn("flex flex-wrap items-center gap-2", className)}
		>
			{BOT_COLORS.map((color) => (
				<RadioGroupPrimitive.Item
					key={color}
					value={color}
					aria-label={t(BOT_COLOR_LABEL_KEYS[color])}
					title={t(BOT_COLOR_LABEL_KEYS[color])}
					// The dot fills only the content box; picked, the border shows as a ring of the same colour
					// around a clear gap. It sits inside the swatch, so no scroll edge can clip it.
					style={{ backgroundColor: botColorVar(color), borderColor: color === picked ? botColorVar(color) : "transparent" }}
					onPointerEnter={onPreview ? () => onPreview(color) : undefined}
					className={cn(
						size === "lg" ? "size-9" : "size-7",
						"rounded-full border-2 bg-clip-content p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50",
					)}
				/>
			))}
		</RadioGroupPrimitive.Root>
	);
}
