// An orchestrator's face: its band character in its colour, held still. The
// shapes and shading are the desktop's (packages/shared/orchestrator), so an
// orchestrator looks the same on the phone as on the computer.
import { memo, useMemo } from "react";
import Svg, { Circle, Ellipse, G, Path, Rect } from "react-native-svg";
import { stillFigureFrame } from "../../../shared/orchestrator/bot-face";
import { FIGURE_PAINTS, figureParts, type Figure, type FigureFrame, type Paint, type Shape } from "../../../shared/orchestrator/bot-figure";
import { type BotCharacter, botShades, parseBotLook } from "../../../shared/orchestrator/bot-look";
import { useTheme, useThemeState } from "../ThemeProvider";

export type OrchestratorFaceProps = {
	/** The look token ("blue" or "blue.tuner"). */
	look: string;
	/** Overrides the token's character, for a picker previewing the others. */
	character?: BotCharacter;
	/** Side of the square it is drawn in, in points. */
	size: number;
	/** Draws the character's instrument; off draws the plain body. */
	instrument?: boolean;
	/** An accessible name. Without one the face is decorative. */
	label?: string;
};

/** Below this the eyes would vanish at the desktop's stroke, so they are drawn bolder (its xs and sm). */
const SMALL_FACE = 24;

/** The viewBox the desktop draws a face in, and how far past each edge a moving one may reach (its limbs, turned). */
const VIEW = { from: 4, side: 92 };
const BLEED = 14;

export const OrchestratorFace = memo(function OrchestratorFace({ look, character, size, instrument = true, label }: OrchestratorFaceProps) {
	const who = character ?? parseBotLook(look).character;
	const { figure, frame } = useMemo(() => stillFigureFrame(who, { instrument }), [who, instrument]);
	return <FigureDrawing look={look} figure={figure} frame={frame} size={size} label={label} />;
});

/** One frame of a figure. `bleed` leaves room round it for a moving one, outside the square it is laid out in. */
export function FigureDrawing({ look, figure, frame, size, label, bleed = false }: { look: string; figure: Figure; frame: FigureFrame; size: number; label?: string; bleed?: boolean }) {
	const theme = useTheme();
	const { scheme } = useThemeState();
	const parts = useMemo(() => figureParts(figure), [figure]);
	const shades = botShades(look, scheme) ?? { base: theme.textPrimary, side: theme.textSecondary, foot: theme.textSecondary, top: theme.textPrimary };
	const fills: Record<Paint, string> = { ...FIGURE_PAINTS, C: shades.side, D: shades.foot };
	const small = size < SMALL_FACE;
	const room = bleed ? BLEED : 0;
	const side = VIEW.side + room * 2;
	const drawn = (size * side) / VIEW.side;
	return (
		<Svg
			width={drawn}
			height={drawn}
			viewBox={`${VIEW.from - room} ${VIEW.from - room} ${side} ${side}`}
			style={bleed ? { margin: (size - drawn) / 2 } : undefined}
			accessible={Boolean(label)}
			accessibilityRole={label ? "image" : undefined}
			accessibilityLabel={label}
			importantForAccessibility={label ? "yes" : "no-hide-descendants"}
		>
			<G transform={frame.float}>
				{frame.feet.map((foot, i) => (
					<Rect key={i} x={foot.x} y={foot.y} width={foot.width} height={12} rx={5} fill={fills.D} />
				))}
				<G transform={frame.body}>
					{parts.map((part, i) => frame.pieces[i].back ? (
						<G key={`b${i}`} transform={frame.pieces[i].transform}>
							<Part part={part} fills={fills} hold={frame.pieces[i].hold} ring={frame.ring} />
						</G>
					) : null)}
					<Path d={frame.side} strokeWidth={1} strokeLinejoin="round" fill={shades.side} stroke={shades.side} />
					<Path d={frame.top} strokeWidth={1} strokeLinejoin="round" fill={shades.top} stroke={shades.top} />
					<Path d={frame.cap} strokeWidth={1} strokeLinejoin="round" fill={shades.base} stroke={shades.base} />
					{frame.eyes.map((eye, i) => eye.kind === "open" ? (
						<Rect key={i} x={eye.x} y={eye.y} width={eye.width} height={eye.height} rx={eye.radius} fill={FIGURE_PAINTS.E} />
					) : eye.kind === "line" ? (
						<Path key={i} d={eye.d} transform={eye.transform} strokeWidth={small ? 6 : 3.6} strokeLinecap="round" strokeLinejoin="round" fill="none" stroke={FIGURE_PAINTS.E} />
					) : null)}
					{frame.mouth ? <Ellipse cx={frame.mouth.cx} cy={frame.mouth.cy} rx={frame.mouth.rx} ry={frame.mouth.ry} fill={FIGURE_PAINTS.E} /> : null}
					{figure.band && frame.band ? <Path d={frame.band} strokeWidth={4.5} strokeLinecap="round" fill="none" stroke={FIGURE_PAINTS.K} /> : null}
					{parts.map((part, i) => frame.pieces[i].back ? null : (
						<G key={`f${i}`} transform={frame.pieces[i].transform}>
							<Part part={part} fills={fills} hold={frame.pieces[i].hold} ring={frame.ring} />
						</G>
					))}
				</G>
			</G>
		</Svg>
	);
}

type FigurePart = ReturnType<typeof figureParts>[number];

/** One piece of the figure: an instrument part, or a hand and what it holds. */
function Part({ part, fills, hold, ring }: { part: FigurePart; fills: Record<Paint, string>; hold: string | null; ring: number }) {
	const shapes = "piece" in part ? part.piece.shapes : part.shapes;
	const hand = "hand" in part;
	return (
		<>
			{shapes.length ? (
				<G transform={hand ? (hold ?? undefined) : undefined}>
					{shapes.map((shape, i) => <ShapeView key={i} shape={shape} fills={fills} ring={ring} />)}
				</G>
			) : null}
			{hand ? <Rect x={-6.5} y={-6.5} width={13} height={13} rx={5} fill={fills.C} /> : null}
		</>
	);
}

function ShapeView({ shape, fills, ring }: { shape: Shape; fills: Record<Paint, string>; ring: number }) {
	const fill = shape.fill ? fills[shape.fill] : "none";
	if ("rect" in shape) {
		const [x, y, width, height, radius] = shape.rect;
		return <Rect x={x} y={y} width={width} height={height} rx={radius} transform={shape.rotate ? `rotate(${shape.rotate.join(" ")})` : undefined} fill={fill} />;
	}
	if ("ellipse" in shape) {
		const [cx, cy, rx, ry] = shape.ellipse;
		return <Ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill={fill} />;
	}
	if ("circle" in shape) {
		const [cx, cy, r] = shape.circle;
		return <Circle cx={cx} cy={cy} r={r} fill={fill} />;
	}
	// A ring (a struck cymbal's shimmer) shows only mid-beat; a still face never draws it.
	if (shape.ring && ring <= 0) return null;
	return (
		<Path
			d={shape.path}
			strokeWidth={shape.width}
			strokeLinecap={shape.cap ?? "round"}
			strokeLinejoin="round"
			opacity={shape.ring ? ring : undefined}
			fill={fill}
			stroke={shape.stroke ? fills[shape.stroke] : undefined}
		/>
	);
}
