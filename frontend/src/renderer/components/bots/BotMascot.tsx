import { useId, useLayoutEffect, useMemo, useRef } from "react";
import {
	aimSprings,
	createSprings,
	FACET_TONES,
	FIGURE_PAINTS,
	FIGURES,
	figureFrame,
	figureParts,
	figureTargets,
	type Figure,
	type FigureFrame,
	type Kick,
	type Paint,
	PLAIN_FIGURES,
	type Pose,
	type Shape,
	type Springs,
	stepSprings,
} from "../../lib/bot-figure";
import { type BotCharacter, botBodyColor, parseBotLook } from "../../lib/bot-palette";
import { type MascotAnimation, useMascotPose } from "./useMascotPose";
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
	/** Draw the character's tool. On by default; off draws its body alone. */
	baton?: boolean;
	size?: BotMascotSize;
	sidebar?: boolean;
	working?: boolean;
	animation?: MascotAnimation;
	className?: string;
	/** An accessible name. Without one the mascot is decorative. */
	label?: string;
}

/**
 * Every moving mascot steps on one animation frame. A mascot joins when it is
 * asked somewhere new and leaves once its springs come to rest, so a page of
 * still faces costs nothing; a thinking face stays on until its turn ends or it
 * scrolls out of view.
 */
const moving = new Set<(seconds: number) => boolean>();
let frame: number | undefined;
let last = 0;
function tick(time: number) {
	const seconds = last ? Math.min(0.05, (time - last) / 1000) : 1 / 60;
	last = time;
	for (const step of moving) if (step(seconds)) moving.delete(step);
	frame = moving.size ? requestAnimationFrame(tick) : undefined;
	if (frame === undefined) last = 0;
}
function wake(step: (seconds: number) => boolean) {
	moving.add(step);
	if (frame === undefined && typeof requestAnimationFrame !== "undefined") frame = requestAnimationFrame(tick);
}

let reducedQuery: MediaQueryList | undefined;
const reducedMotion = () => {
	if (!reducedQuery && typeof window !== "undefined" && window.matchMedia) reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
	return Boolean(reducedQuery?.matches);
};

type Nodes = {
	float: SVGGElement;
	body: SVGGElement;
	side: SVGPathElement;
	facets: SVGPathElement[];
	cap: SVGPathElement;
	feet: SVGRectElement[];
	eyes: SVGRectElement[];
	lids: SVGPathElement[];
	band: SVGPathElement | null;
	back: SVGGElement[];
	front: SVGGElement[];
	/** What each hand holds, in the back and front copies (null for fixed pieces and empty hands). */
	holdBack: (SVGGElement | null)[];
	holdFront: (SVGGElement | null)[];
	rings: SVGPathElement[];
};

function nodesOf(svg: SVGSVGElement): Nodes {
	const all = <T extends Element>(part: string) => [...svg.querySelectorAll<T>(`[data-figure="${part}"]`)];
	const one = <T extends Element>(part: string) => svg.querySelector<T>(`[data-figure="${part}"]`);
	const back = all<SVGGElement>("back");
	const front = all<SVGGElement>("front");
	const hold = (g: SVGGElement) => g.querySelector<SVGGElement>('[data-figure="hold"]');
	return {
		float: one<SVGGElement>("float")!,
		body: one<SVGGElement>("body")!,
		side: one<SVGPathElement>("side")!,
		facets: all<SVGPathElement>("facet"),
		cap: one<SVGPathElement>("cap")!,
		feet: all<SVGRectElement>("foot"),
		eyes: all<SVGRectElement>("eye"),
		lids: all<SVGPathElement>("lid"),
		band: one<SVGPathElement>("band"),
		back,
		front,
		holdBack: back.map(hold),
		holdFront: front.map(hold),
		rings: all<SVGPathElement>("ring"),
	};
}

const show = (el: SVGElement, on: boolean) => {
	const hidden = el.getAttribute("display") === "none";
	if (on && hidden) el.removeAttribute("display");
	else if (!on && !hidden) el.setAttribute("display", "none");
};

/** The bot's colour with `tone` percent of white (above 0) or black (below) mixed in. */
const tint = (base: string, tone: number) => (tone === 0 ? base : `color-mix(in oklch, ${base}, ${tone > 0 ? "white" : "black"} ${Math.abs(tone)}%)`);

const colour = (el: SVGElement, value: string) => {
	if (el.getAttribute("fill") === value) return;
	el.setAttribute("fill", value);
	el.setAttribute("stroke", value);
};

function paint(nodes: Nodes, at: FigureFrame, base: string) {
	nodes.float.setAttribute("transform", at.float);
	nodes.body.setAttribute("transform", at.body);
	nodes.side.setAttribute("d", at.side);
	colour(nodes.side, tint(base, at.sideTone));
	nodes.facets.forEach((el, i) => {
		const facet = at.facets[i];
		if (facet) {
			colour(el, tint(base, facet.tone));
			el.setAttribute("d", facet.d);
		} else if (el.getAttribute("d")) el.setAttribute("d", "");
	});
	nodes.cap.setAttribute("d", at.cap);
	colour(nodes.cap, tint(base, at.capTone));
	at.feet.forEach((foot, i) => {
		nodes.feet[i].setAttribute("x", String(foot.x));
		nodes.feet[i].setAttribute("y", String(foot.y));
		nodes.feet[i].setAttribute("width", String(foot.width));
	});
	at.eyes.forEach((eye, i) => {
		const rect = nodes.eyes[i];
		const lid = nodes.lids[i];
		show(rect, eye.kind === "open");
		show(lid, eye.kind === "line");
		if (eye.kind === "open") {
			rect.setAttribute("x", String(eye.x));
			rect.setAttribute("y", String(eye.y));
			rect.setAttribute("width", String(eye.width));
			rect.setAttribute("height", String(eye.height));
			rect.setAttribute("rx", String(eye.radius));
		} else if (eye.kind === "line") {
			lid.setAttribute("d", eye.d);
			lid.setAttribute("transform", eye.transform);
		}
	});
	// Each piece is drawn twice, behind the body and in front of it, and shown on
	// whichever side it is on: React owns these nodes, so they are never moved.
	at.pieces.forEach((piece, i) => {
		show(nodes.back[i], piece.back);
		show(nodes.front[i], !piece.back);
		(piece.back ? nodes.back[i] : nodes.front[i]).setAttribute("transform", piece.transform);
		if (piece.hold) (piece.back ? nodes.holdBack[i] : nodes.holdFront[i])?.setAttribute("transform", piece.hold);
	});
	if (nodes.band && at.band) nodes.band.setAttribute("d", at.band);
	for (const ring of nodes.rings) ring.setAttribute("opacity", String(at.ring));
}

function ShapeView({ shape, fills }: { shape: Shape; fills: Record<Paint, string> }) {
	const paints = {
		fill: shape.fill ? fills[shape.fill] : "none",
		fillOpacity: shape.opacity,
		stroke: shape.stroke ? fills[shape.stroke] : undefined,
		strokeWidth: shape.width,
	};
	if ("rect" in shape) {
		const [x, y, width, height, radius] = shape.rect;
		return <rect x={x} y={y} width={width} height={height} rx={radius} {...paints} />;
	}
	if ("ellipse" in shape) {
		const [cx, cy, rx, ry] = shape.ellipse;
		return <ellipse cx={cx} cy={cy} rx={rx} ry={ry} {...paints} />;
	}
	if ("circle" in shape) {
		const [cx, cy, r] = shape.circle;
		return <circle cx={cx} cy={cy} r={r} {...paints} />;
	}
	return (
		<path
			d={shape.path}
			strokeLinecap={shape.cap ?? "round"}
			strokeLinejoin="round"
			opacity={shape.ring ? 0 : undefined}
			data-figure={shape.ring ? "ring" : undefined}
			{...paints}
		/>
	);
}

/** One piece of the figure: a part of its tool, or a hand and what it holds. */
function PartView({ figure, index, fills, hold }: { figure: Figure; index: number; fills: Record<Paint, string>; hold: string | null }) {
	const part = figureParts(figure)[index];
	const shapes = "piece" in part ? part.piece.shapes : part.shapes;
	return (
		<>
			{shapes.length ? (
				<g data-part="instrument" data-figure={"hand" in part ? "hold" : undefined} transform={"hand" in part ? (hold ?? undefined) : undefined}>
					{shapes.map((shape, i) => (
						<ShapeView key={i} shape={shape} fills={fills} />
					))}
				</g>
			) : null}
			{"hand" in part ? <rect x={-6.5} y={-6.5} width={13} height={13} rx={5} fill={fills.C} /> : null}
		</>
	);
}

type Motion = {
	figure: Figure;
	/** The body's colour, and whether the face is big enough to draw its rounded faces in fine strips. */
	base: string;
	fine: boolean;
	springs: Springs;
	pose: Pose;
	beat: number;
	played: boolean;
	buzz: { value: number };
	/** Until its first frame is painted, a face is put straight where it should be. */
	fresh: boolean;
	nodes: Nodes | null;
	step: (seconds: number) => boolean;
};

/** Aims a face's springs at its pose; each new beat of its work kicks the body. */
function aim(m: Motion, snap: boolean) {
	m.played = false;
	const kick: Kick = (beat, push) => {
		m.played = true;
		if (m.beat === beat) return;
		m.beat = beat;
		push(m.springs);
	};
	const targets = figureTargets(m.figure, m.pose, kick, m.buzz, Date.now());
	if (!m.played) m.beat = -1;
	aimSprings(m.springs, targets, snap);
}

function createMotion(figure: Figure, pose: Pose, base: string, fine: boolean): Motion {
	const m: Motion = {
		figure,
		base,
		fine,
		springs: createSprings(),
		pose,
		beat: -1,
		played: false,
		buzz: { value: 0 },
		fresh: true,
		nodes: null,
		step: (seconds) => {
			if (m.pose.think) aim(m, false);
			const still = stepSprings(m.springs, seconds);
			if (m.nodes) paint(m.nodes, figureFrame(m.figure, m.springs, m.buzz.value, Date.now(), m.fine), m.base);
			return still && !m.pose.think;
		},
	};
	aim(m, true);
	return m;
}

/**
 * A bot's face: one of the coding team, a body of its character's own shape in
 * the bot's colour seen a little from above, with rounded front and back faces
 * lit softly (every shade mixed from that colour, so each palette entry shades
 * alike) and blurred inside its outline so no band or rim shows. It moves on
 * springs, so each move overshoots a little and settles. Shared by every bot surface (chat header, panel, onboarding, sidebar,
 * board), so a bot looks the same everywhere.
 */
export function BotMascot({
	color,
	character,
	baton = true,
	sidebar = false,
	working = false,
	animation,
	size = "md",
	className,
	label,
}: BotMascotProps) {
	const look = parseBotLook(color);
	const who = character ?? look.character;
	const figure = baton ? FIGURES[who] : PLAIN_FIGURES[who];
	const base = botBodyColor(color);
	const fills = useMemo<Record<Paint, string>>(
		() => ({ ...FIGURE_PAINTS, C: `color-mix(in oklch, ${base} 78%, black)`, D: `color-mix(in oklch, ${base} 62%, black)` }),
		[base],
	);
	const small = size === "xs" || size === "sm";
	const { ref, pose } = useMascotPose(sidebar, !small, working, animation);
	const motion = useRef<Motion | null>(null);
	if (motion.current?.figure !== figure) motion.current = createMotion(figure, pose, base, !small);
	// Each face's own smoothing, so no face depends on another's staying in the page.
	const smooth = `bot-smooth-${useId().replace(/[^\w-]/g, "")}`;
	// Drawn once where the face starts. From then on frames are painted straight
	// onto these nodes, and React, rendering the same values again, leaves them be.
	const first = useMemo(() => figureFrame(figure, motion.current!.springs, 0, 0, !small), [figure, small]);
	useLayoutEffect(() => {
		const m = motion.current!;
		m.nodes = ref.current ? nodesOf(ref.current) : null;
		m.fresh = true;
		const painted = typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame(() => (m.fresh = false)) : undefined;
		return () => {
			if (painted !== undefined) cancelAnimationFrame(painted);
			moving.delete(m.step);
			m.nodes = null;
		};
	}, [figure, ref]);
	// Before paint, so a face that mounts mid-thought is drawn there on its first frame.
	useLayoutEffect(() => {
		const m = motion.current!;
		m.pose = pose;
		const snap = m.fresh || reducedMotion();
		aim(m, snap);
		if (snap && m.nodes) paint(m.nodes, figureFrame(m.figure, m.springs, m.buzz.value, Date.now(), m.fine), m.base);
		if (!snap || (pose.think && !reducedMotion())) wake(m.step);
	}, [pose, figure]);
	// A new colour or size repaints where the face is now: React's attributes are its first frame's.
	useLayoutEffect(() => {
		const m = motion.current!;
		if (m.base === base && m.fine === !small) return;
		m.base = base;
		m.fine = !small;
		if (m.nodes) paint(m.nodes, figureFrame(m.figure, m.springs, m.buzz.value, Date.now(), m.fine), m.base);
	}, [base, small]);
	const parts = figureParts(figure);
	return (
		<svg
			ref={ref}
			viewBox="4 4 92 92"
			className={cn("inline-block shrink-0 overflow-visible", SIZE_CLASS[size], className)}
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			data-bot-color={look.color}
			data-bot-character={who}
			focusable="false"
		>
			<defs>
				<filter id={smooth} x="-5%" y="-5%" width="110%" height="110%" colorInterpolationFilters="sRGB">
					<feGaussianBlur stdDeviation={2} />
					<feComponentTransfer>
						<feFuncA type="linear" slope={40} />
					</feComponentTransfer>
					<feComposite in2="SourceAlpha" operator="in" />
				</filter>
			</defs>
			<g data-figure="float" transform={first.float}>
				<g>
					{first.feet.map((foot, i) => (
						<rect key={i} data-figure="foot" x={foot.x} y={foot.y} width={foot.width} height={12} rx={5} fill={fills.D} />
					))}
				</g>
				<g data-figure="body" transform={first.body}>
					{parts.map((_, i) => (
						<g key={i} data-figure="back" transform={first.pieces[i].transform} display={first.pieces[i].back ? undefined : "none"}>
							<PartView figure={figure} index={i} fills={fills} hold={first.pieces[i].hold} />
						</g>
					))}
					{/* The body's shading, blurred inside its own outline so the strips melt into one gradient. */}
					<g filter={`url(#${smooth})`}>
						<path data-figure="side" d={first.side} strokeWidth={1} strokeLinejoin="round" fill={tint(base, first.sideTone)} stroke={tint(base, first.sideTone)} />
						{Array.from({ length: FACET_TONES }, (_, i) => {
							const facet = first.facets[i];
							const shade = facet ? tint(base, facet.tone) : undefined;
							return <path key={i} data-figure="facet" d={facet?.d ?? ""} strokeWidth={0.9} vectorEffect="non-scaling-stroke" fill={shade} stroke={shade} />;
						})}
						<path data-figure="cap" data-part="body" d={first.cap} strokeWidth={1} strokeLinejoin="round" fill={tint(base, first.capTone)} stroke={tint(base, first.capTone)} />
					</g>
					{first.eyes.map((eye, i) => (
						<g key={i}>
							<rect
								data-figure="eye"
								{...(eye.kind === "open" ? { x: eye.x, y: eye.y, width: eye.width, height: eye.height, rx: eye.radius } : {})}
								fill={FIGURE_PAINTS.E}
								display={eye.kind === "open" ? undefined : "none"}
							/>
							<path
								data-figure="lid"
								{...(eye.kind === "line" ? { d: eye.d, transform: eye.transform } : {})}
								strokeWidth={small ? 6 : 3.6}
								strokeLinecap="round"
								strokeLinejoin="round"
								fill="none"
								stroke={FIGURE_PAINTS.E}
								display={eye.kind === "line" ? undefined : "none"}
							/>
						</g>
					))}
					{figure.band ? (
						<path data-figure="band" d={first.band ?? undefined} strokeWidth={4.5} strokeLinecap="round" fill="none" stroke={FIGURE_PAINTS.K} />
					) : null}
					{parts.map((_, i) => (
						<g key={i} data-figure="front" transform={first.pieces[i].transform} display={first.pieces[i].back ? "none" : undefined}>
							<PartView figure={figure} index={i} fills={fills} hold={first.pieces[i].hold} />
						</g>
					))}
				</g>
			</g>
		</svg>
	);
}
