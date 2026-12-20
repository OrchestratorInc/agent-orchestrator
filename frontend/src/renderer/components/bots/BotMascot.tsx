import { BOT_PIXEL_FILLS, botPixelRuns } from "../../lib/bot-characters";
import { type BotCharacter, botColorVar, parseBotLook } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";

export type BotMascotSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASS: Record<BotMascotSize, string> = {
	xs: "size-4",
	sm: "size-5",
	md: "size-8",
	lg: "size-12",
	xl: "size-24",
};

export interface BotMascotProps {
	/** The bot's look token ("blue" or "blue.tuner"), or a bare palette colour. */
	color: string;
	/** Overrides the character in the token, for pickers that preview other characters. */
	character?: BotCharacter;
	/** Draw the character's instrument. On by default; off draws Ruto's plain body. */
	baton?: boolean;
	size?: BotMascotSize;
	className?: string;
	/** An accessible name. Without one the mascot is decorative. */
	label?: string;
}

/**
 * A bot's face: one of the band, pixel art in the bot's colour. The body's light
 * and dark edges are mixed from that colour, so every palette entry shades alike.
 * Shared by every bot surface (chat header, panel, onboarding, sidebar, board),
 * so a bot looks the same everywhere.
 */
export function BotMascot({ color, character, baton = true, size = "md", className, label }: BotMascotProps) {
	const look = parseBotLook(color);
	const who = character ?? look.character;
	const base = botColorVar(color);
	const fills: Record<string, string> = {
		...BOT_PIXEL_FILLS,
		B: base,
		H: `color-mix(in oklch, ${base} 65%, white)`,
		D: `color-mix(in oklch, ${base} 68%, black)`,
	};
	const runs = botPixelRuns(who, baton);
	const lid = Math.min(...runs.filter((pixel) => pixel.fill === "E").map((pixel) => pixel.y));
	return (
		<svg
			viewBox="0 1 20 17"
			shapeRendering="crispEdges"
			className={cn("inline-block shrink-0", SIZE_CLASS[size], className)}
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			data-bot-color={look.color}
			data-bot-character={who}
			focusable="false"
		>
			{/* One group, so a working face (styles.css, .bot-working-face) hops by whole
			    art pixels; the top row of the eyes is the lid it blinks with, over the
			    body's colour, so a closed eye shows the face and not a hole. */}
			<g data-part="figure">
				{runs.filter((pixel) => pixel.fill === "E" && pixel.y === lid).map((pixel) => (
					<rect key={`lid-${pixel.x}`} x={pixel.x} y={pixel.y} width={pixel.width + 0.02} height={1.02} style={{ fill: base }} />
				))}
				{runs.map((pixel) => (
					<rect
						key={`${pixel.x}-${pixel.y}`}
						x={pixel.x}
						y={pixel.y}
						width={pixel.width + 0.02}
						height={1.02}
						style={{ fill: fills[pixel.fill] }}
						data-part={pixel.fill === "B" ? "body" : pixel.fill === "E" && pixel.y === lid ? "lid" : undefined}
					/>
				))}
			</g>
		</svg>
	);
}
