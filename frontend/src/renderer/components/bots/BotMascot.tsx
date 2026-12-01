import { cn } from "../../lib/utils";
import { type BotColor, botColorVar } from "../../lib/bot-palette";

// Ruto's outline and baton on the 1024 grid, from assets/brand/ruto.svg (the
// `ruto-outline` path and the `baton` group). A bot draws Ruto flat in its own
// colour, so the brand gradients and rims are left out.
const RUTO_OUTLINE =
	"M295 352L295.2 348.3L296 344.8L297.1 341.3L298.8 338L300.8 335L303.2 332.2L306 329.8L309 327.8L312.3 326.1L315.8 325L319.3 324.2L323 324L663 324L666.7 324.2L670.2 325L673.7 326.1L677 327.8L680 329.8L682.8 332.2L685.2 335L687.2 338L688.9 341.3L690 344.8L690.8 348.3L691 352L691 476L727 476L745.2 414.4L745.5 413.7L745.8 413L746.3 412.3L746.8 411.7L747.4 411.2L748 410.8L748.8 410.4L749.5 410.2L750.3 410L751.1 410L751.9 410.1L752.7 410.2L805.7 426.2L806.4 426.5L807.2 426.9L807.9 427.4L808.5 428L809 428.6L809.4 429.4L809.7 430.1L809.9 431L810 431.8L810 432.6L809.8 433.5L787 529L745 561L691 561L691 756L690.9 756.9L690.8 757.8L690.5 758.7L690.1 759.5L689.6 760.3L688.9 760.9L688.3 761.6L687.5 762.1L686.7 762.5L685.8 762.8L684.9 762.9L684 763L635 763L634.1 762.9L633.2 762.8L632.3 762.5L631.5 762.1L630.7 761.6L630.1 760.9L629.4 760.3L628.9 759.5L628.5 758.7L628.2 757.8L628.1 756.9L628 756L628 698L591 698L591 756L590.9 756.9L590.8 757.8L590.5 758.7L590.1 759.5L589.6 760.3L588.9 760.9L588.3 761.6L587.5 762.1L586.7 762.5L585.8 762.8L584.9 762.9L584 763L535 763L534.1 762.9L533.2 762.8L532.3 762.5L531.5 762.1L530.7 761.6L530.1 760.9L529.4 760.3L528.9 759.5L528.5 758.7L528.2 757.8L528.1 756.9L528 756L528 698L459 698L459 756L458.9 756.9L458.8 757.8L458.5 758.7L458.1 759.5L457.6 760.3L456.9 760.9L456.3 761.6L455.5 762.1L454.7 762.5L453.8 762.8L452.9 762.9L452 763L401 763L400.1 762.9L399.2 762.8L398.3 762.5L397.5 762.1L396.7 761.6L396.1 760.9L395.4 760.3L394.9 759.5L394.5 758.7L394.2 757.8L394.1 756.9L394 756L394 698L357 698L357 756L356.9 756.9L356.8 757.8L356.5 758.7L356.1 759.5L355.6 760.3L354.9 760.9L354.3 761.6L353.5 762.1L352.7 762.5L351.8 762.8L350.9 762.9L350 763L302 763L301.1 762.9L300.2 762.8L299.3 762.5L298.5 762.1L297.7 761.6L297.1 760.9L296.4 760.3L295.9 759.5L295.5 758.7L295.2 757.8L295.1 756.9L295 756L295 571L272 571L272 598L281 605L281 655L280.9 655.8L280.8 656.6L280.5 657.3L280.2 658L279.8 658.7L279.2 659.2L278.7 659.8L278 660.2L277.3 660.5L276.6 660.8L275.8 660.9L275 661L241 661L207 627L207 490L207.1 488.2L207.5 486.4L208.1 484.6L208.9 483L209.9 481.5L211.1 480.1L212.5 478.9L214 477.9L215.6 477.1L217.4 476.5L219.2 476.1L221 476L295 476ZM381 437L381 485L424 485L424 437ZM568 437L568 485L611 485L611 437Z";

// The eye holes cut out of RUTO_OUTLINE, filled so the eyes read on any background.
const EYES = [
	{ x: 381, y: 437 },
	{ x: 568, y: 437 },
] as const;

export type BotMascotSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASS: Record<BotMascotSize, string> = {
	xs: "size-4",
	sm: "size-5",
	md: "size-8",
	lg: "size-12",
	xl: "size-24",
};

export interface BotMascotProps {
	/** The bot's palette colour. */
	color: BotColor | string;
	/** Draw the baton Ruto conducts with. On by default. */
	baton?: boolean;
	size?: BotMascotSize;
	className?: string;
	/** An accessible name. Without one the mascot is decorative. */
	label?: string;
}

/**
 * A bot's face: Ruto drawn flat in the bot's colour, with or without the baton.
 * Shared by every bot surface (chat header, right panel, onboarding, sidebar,
 * board), so a bot looks the same everywhere.
 */
export function BotMascot({ color, baton = true, size = "md", className, label }: BotMascotProps) {
	return (
		<svg
			viewBox="190 170 660 660"
			className={cn("inline-block shrink-0", SIZE_CLASS[size], className)}
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			data-bot-color={color}
			focusable="false"
		>
			{baton ? (
				<rect
					data-part="baton"
					x="-8.8"
					y="-8.8"
					width="17.5"
					height="226.8"
					rx="8.8"
					className="fill-foreground/70"
					transform="translate(835.5 236) rotate(16.95)"
				/>
			) : null}
			<path data-part="body" fillRule="evenodd" d={RUTO_OUTLINE} fill={botColorVar(color)} />
			{EYES.map((eye) => (
				<rect key={eye.x} x={eye.x} y={eye.y} width="43" height="48" rx="4" fill="#090A0B" />
			))}
		</svg>
	);
}
