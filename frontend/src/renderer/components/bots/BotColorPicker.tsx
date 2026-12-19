import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { useTranslation } from "react-i18next";
import { BOT_COLOR_LABEL_KEYS, BOT_COLORS, botColorVar, parseBotLook, type BotColor } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";

/**
 * The palette as one radio group: arrow keys move, Space picks, each swatch named. `value` may be a look token ("blue.tuner").
 * `onPreview` hears the swatch under the pointer, and undefined once the pointer leaves the palette.
 */
export function BotColorPicker({ value, onChange, onPreview, disabled, label }: {
	value: string;
	onChange: (color: BotColor) => void;
	onPreview?: (color: BotColor | undefined) => void;
	disabled?: boolean;
	label?: string;
}) {
	const { t } = useTranslation();
	return (
		<RadioGroupPrimitive.Root
			value={parseBotLook(value).color}
			onValueChange={(next) => onChange(next as BotColor)}
			disabled={disabled}
			aria-label={label ?? t("bots.color")}
			orientation="horizontal"
			onPointerLeave={onPreview ? () => onPreview(undefined) : undefined}
			className="flex flex-wrap items-center gap-1.5"
		>
			{BOT_COLORS.map((color) => (
				<RadioGroupPrimitive.Item
					key={color}
					value={color}
					aria-label={t(BOT_COLOR_LABEL_KEYS[color])}
					title={t(BOT_COLOR_LABEL_KEYS[color])}
					style={{ backgroundColor: botColorVar(color) }}
					onPointerEnter={onPreview ? () => onPreview(color) : undefined}
					className={cn(
						"size-5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50",
						"data-[state=checked]:ring-2 data-[state=checked]:ring-foreground data-[state=checked]:ring-offset-2 data-[state=checked]:ring-offset-background",
					)}
				/>
			))}
		</RadioGroupPrimitive.Root>
	);
}
