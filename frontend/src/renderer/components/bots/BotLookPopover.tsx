import { Button } from "../ui/button";
import { Pencil } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { botColorVar, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotCharacterPicker } from "./BotCharacterPicker";
import { BotColorPicker } from "./BotColorPicker";
import { BotMascot, type BotMascotSize } from "./BotMascot";

/**
 * The bot's mascot with a pencil badge; clicking it opens the character
 * carousel and the colours in a popover. Each pick saves at once, as the
 * rest of the bot's details do.
 */
export function BotLookPopover({ name, look, onChange, size = "lg", mascotClassName, shadow, disabled, className }: {
	name: string;
	/** The stored look token ("blue" or "blue.tuner"). */
	look: string;
	onChange: (token: string) => void;
	size?: BotMascotSize;
	/** Sizes the mascot past the preset sizes, such as the panel's 64px. */
	mascotClassName?: string;
	/** The oval shadow under its feet that the character picker draws, sized for the panel's 64px mascot. */
	shadow?: boolean;
	disabled?: boolean;
	className?: string;
}) {
	const { t } = useTranslation();
	const { color, character } = parseBotLook(look);
	const label = t("bots.look.change", { name });
	return (
		<Popover>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<Button
							type="button"
							variant="ghost"
							size="none"
							disabled={disabled}
							aria-label={label}
							// The ghost hover pill is a ::before layer: hide it, so hovering shows the tooltip and nothing behind the character.
							className={cn("relative rounded-xl p-1.5 before:hidden hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring/60", className)}
						>
							{shadow ? (
								<span aria-hidden="true" className="absolute bottom-1.5 left-1/2 h-2.75 w-21.5 -translate-x-1/2 rounded-[50%]" style={{ backgroundColor: `color-mix(in oklch, ${botColorVar(look)} 42%, black)` }} />
							) : null}
							<BotMascot color={look} size={size} className={cn(shadow && "relative", mascotClassName)} />
							<span aria-hidden="true" className="absolute -right-0.5 -bottom-0.5 flex size-5 items-center justify-center rounded-full bg-secondary text-foreground ring-2 ring-background">
								<Pencil className="size-icon-xs" />
							</span>
						</Button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent>{label}</TooltipContent>
			</Tooltip>
			<PopoverContent className="flex w-[19rem] flex-col items-center gap-3 px-2 pt-3 pb-3.5" aria-label={label}>
				<BotCharacterPicker size="md" color={look} value={character} onChange={(next) => onChange(botLookToken(color, next))} disabled={disabled} />
				<BotColorPicker value={look} onChange={(next) => onChange(botLookToken(next, character))} disabled={disabled} />
			</PopoverContent>
		</Popover>
	);
}
