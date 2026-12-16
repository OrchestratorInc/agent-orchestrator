import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { bodyParts, type ChromeRect, type DeviceChrome } from "../lib/device-chrome";
import type { ScreenTurn } from "../lib/device-screen";
import { EASE_IN_OUT, MOTION_MS, cssEase } from "../lib/motion";
import { cn } from "../lib/utils";

export type DeviceFrameKind = "iphone" | "ipad" | "android-phone" | "android-tablet";

/**
 * The hardware drawn around a device's screen: a brushed metal band, the black
 * glass bezel inside it, and the side buttons. Sizes are fractions of the frame's
 * width so the frame scales with the panel; the screen keeps its own aspect
 * ratio.
 */
type FrameSpec = {
	/** The metal band around the bezel. */
	band: number;
	/** Black bezel between the band and the screen. */
	bezel: number;
	/** Screen corner radius, as a fraction of the screen's width. */
	screenRadius: number;
	/** Side buttons: which edge, where along it and how long (fractions of the frame's height or width). */
	buttons: { edge: "left" | "right" | "top"; at: number; length: number }[];
};

const FRAMES: Record<DeviceFrameKind, FrameSpec> = {
	// A recent iPhone: a thin even bezel, deep screen corners, the action
	// button and volume keys on the left, the side button on the right.
	iphone: {
		band: 0.02,
		bezel: 0.022,
		screenRadius: 0.13,
		buttons: [
			{ edge: "left", at: 0.17, length: 0.045 },
			{ edge: "left", at: 0.245, length: 0.075 },
			{ edge: "left", at: 0.335, length: 0.075 },
			{ edge: "right", at: 0.27, length: 0.11 },
		],
	},
	// An iPad: a wider even bezel, gentle corners, the top button and volume keys.
	ipad: {
		band: 0.014,
		bezel: 0.036,
		screenRadius: 0.035,
		buttons: [
			{ edge: "top", at: 0.78, length: 0.09 },
			{ edge: "right", at: 0.08, length: 0.06 },
			{ edge: "right", at: 0.15, length: 0.06 },
		],
	},
	// An Android phone (Pixel-like): thin bezel, rounder corners than a
	// tablet, power and volume on the right.
	"android-phone": {
		band: 0.018,
		bezel: 0.02,
		screenRadius: 0.085,
		buttons: [
			{ edge: "right", at: 0.2, length: 0.065 },
			{ edge: "right", at: 0.3, length: 0.12 },
		],
	},
	"android-tablet": {
		band: 0.014,
		bezel: 0.036,
		screenRadius: 0.03,
		buttons: [
			{ edge: "top", at: 0.12, length: 0.08 },
			{ edge: "top", at: 0.24, length: 0.1 },
		],
	},
};

/** How thick a side button stands out, as a fraction of the frame's width. */
const BUTTON_DEPTH = 0.011;

/**
 * Graphite titanium (like Space Black), the same in both themes like the real hardware. A conic
 * sweep alternates light and dark around the rim the way a curved metal edge
 * reflects a room, so it reads as metal on the dark canvas and the light one.
 */
const METAL_BAND =
	"conic-gradient(from 25deg, #2c2d30, #6f7176 7%, #36383c 15%, #585a5f 24%, #1e1f22 35%, #4b4d52 46%, #84868b 52%, #313337 61%, #606267 71%, #222326 82%, #47494e 92%, #2c2d30)";
/**
 * The rim's profile: a dark machined outer edge, a bright line just inside it
 * where the curve catches the light, and a soft shadow under the device.
 */
const METAL_BAND_SHADOW = [
	"inset 0 0 0 0.75px rgb(0 0 0 / 0.6)",
	"inset 0 0 0 1.75px rgb(255 255 255 / 0.28)",
	"0 1px 2px rgb(0 0 0 / 0.25)",
	"0 20px 44px -18px rgb(0 0 0 / 0.5)",
].join(", ");
/** Where the glass meets the metal: a dark seam that shades the rim's inner edge, and a faint lit edge on the glass. */
const BEZEL_SHADOW = "0 0 0 1px rgb(0 0 0 / 0.75), 0 0 3px 1px rgb(0 0 0 / 0.35), inset 0 0 0 1px rgb(255 255 255 / 0.07)";
/** Side buttons: rounded metal, lit along the middle. */
const METAL_BUTTON = (direction: string) =>
	`linear-gradient(${direction}, #1c1d20 0%, #4c4e53 30%, #85878c 50%, #45474c 70%, #1c1d20 100%)`;

/** Screen width ÷ height to assume until the first frame says otherwise. */
const DEFAULT_SCREEN_ASPECT: Record<DeviceFrameKind, number> = {
	iphone: 1206 / 2622,
	ipad: 1668 / 2420,
	"android-phone": 1080 / 2400,
	"android-tablet": 1600 / 2560,
};

/**
 * Which frame a device gets: from its platform, its name ("iPad Pro…",
 * "Pixel Tablet"), and once frames arrive the screen's shape, since a tablet's
 * portrait screen is much wider than a phone's. A device named an iPhone stays
 * one whatever its shape: iPhone Duo's cover screen is as wide as an iPad's.
 */
export function deviceFrameKind(platform: "ios" | "android", name: string, screenAspect?: number): DeviceFrameKind {
	const portrait = screenAspect === undefined ? undefined : Math.min(screenAspect, 1 / screenAspect);
	const tablet = /\b(ipad|tablet)\b/i.test(name) || (!/\biphone\b/i.test(name) && portrait !== undefined && portrait > 0.6);
	if (platform === "ios") return tablet ? "ipad" : "iphone";
	return tablet ? "android-tablet" : "android-phone";
}

export function DeviceFrame({
	apple,
	children,
	className,
	kind,
	screenAspect,
}: {
	/** Xcode's own frame for a simulator, drawn instead of the kind's; onBroken when its art will not load. */
	apple?: { chrome: DeviceChrome; image: (chromeId: string, image: string) => string; onBroken: () => void; turn?: ScreenTurn };
	/** The screen: fills the frame's screen area, clipped to its corners. */
	children: ReactNode;
	className?: string;
	kind: DeviceFrameKind;
	/** Screen width ÷ height; the kind's usual shape until known. */
	screenAspect?: number;
}) {
	if (apple) {
		return (
			<AppleFrame chrome={apple.chrome} className={className} image={apple.image} onBroken={apple.onBroken} turn={apple.turn ?? 0}>
				{children}
			</AppleFrame>
		);
	}
	const spec = FRAMES[kind];
	const screen = screenAspect ?? DEFAULT_SCREEN_ASPECT[kind];
	const { band, bezel } = spec;
	const edge = band + bezel;
	// Frame width W: the screen is W(1 - 2·edge) wide, so its height is that
	// over the screen's aspect, and the band and bezel add an edge above and below.
	const frameAspect = 1 / ((1 - 2 * edge) / screen + 2 * edge);
	// Corner radii as fractions of W, then as percentages of each box's own
	// sides so they stay circular at any size.
	const screenRadius = spec.screenRadius * (1 - 2 * edge);
	const bezelRadius = screenRadius + bezel;
	const outerRadius = bezelRadius + band;
	// The bezel box is W(1 - 2·band) wide and H - 2·band·W tall.
	const bezelBoxWidth = 1 - 2 * band;
	const bezelBoxHeight = 1 / frameAspect - 2 * band;
	const frameStyle: CSSProperties = {
		aspectRatio: frameAspect,
		// As large as fits the panel, both ways (the panel is a size container).
		width: `min(100cqw, ${100 * frameAspect}cqh)`,
	};
	return (
		<div className={cn("relative", className)} data-device-frame={kind} style={frameStyle}>
			{spec.buttons.map((button, index) => (
				<span
					aria-hidden="true"
					className="absolute rounded-xs"
					key={index}
					style={{
						...buttonStyle(button, frameAspect),
						background: METAL_BUTTON(button.edge === "top" ? "180deg" : "90deg"),
						boxShadow: "inset 0 0 0 0.5px rgb(0 0 0 / 0.45)",
					}}
				/>
			))}
			<div
				className="absolute inset-0"
				style={{
					background: METAL_BAND,
					boxShadow: METAL_BAND_SHADOW,
					borderRadius: `${outerRadius * 100}% / ${outerRadius * frameAspect * 100}%`,
					padding: `${band * 100}%`,
				}}
			>
				<div
					className="size-full bg-[#050506]"
					style={{
						boxShadow: BEZEL_SHADOW,
						borderRadius: `${(bezelRadius / bezelBoxWidth) * 100}% / ${(bezelRadius / bezelBoxHeight) * 100}%`,
						// Padding percentages are of this box's containing block, the band's content box.
						padding: `${(bezel / bezelBoxWidth) * 100}%`,
					}}
				>
					<div
						className="relative size-full overflow-hidden bg-black"
						style={{ borderRadius: `${spec.screenRadius * 100}% / ${spec.screenRadius * screen * 100}%` }}
					>
						{children}
					</div>
				</div>
			</div>
		</div>
	);
}

/** A side button just outside the body, on its edge. */
function buttonStyle(button: FrameSpec["buttons"][number], frameAspect: number): CSSProperties {
	const depth = `${BUTTON_DEPTH * 100}%`;
	if (button.edge === "top") {
		return { top: `-${BUTTON_DEPTH * frameAspect * 100}%`, left: `${button.at * 100}%`, width: `${button.length * 100}%`, height: `${BUTTON_DEPTH * frameAspect * 100 * 2}%` };
	}
	return {
		top: `${button.at * 100}%`,
		height: `${button.length * 100}%`,
		width: `calc(${depth} * 2)`,
		[button.edge]: `-${depth}`,
	};
}

/** A part of Xcode's frame over its rectangle, in percentages of the frame. */
function ChromePart({ at, children, className, frame }: { at: ChromeRect; children: ReactNode; className?: string; frame: DeviceChrome["frame"] }) {
	return (
		<div
			className={cn("absolute top-(--chrome-y) left-(--chrome-x) h-(--chrome-h) w-(--chrome-w)", className)}
			style={
				{
					"--chrome-x": `${(at.x / frame.width) * 100}%`,
					"--chrome-y": `${(at.y / frame.height) * 100}%`,
					"--chrome-w": `${(at.width / frame.width) * 100}%`,
					"--chrome-h": `${(at.height / frame.height) * 100}%`,
				} as CSSProperties
			}
		>
			{children}
		</div>
	);
}

/** A device as drawn: Xcode's frame for a model, and how far it is turned. */
type Look = { chrome: DeviceChrome; turn: ScreenTurn };

/** A Duo folding or opening, about as long as Simulator's own. A hinge keeps its own rhythm, longer than a panel's, as illustrations may. */
const FOLD_MS = MOTION_MS.slow * 2;

/**
 * A simulator in the frame Xcode's Simulator draws for its model, from
 * Xcode's own art: the side buttons, the body, and the screen clipped to the
 * model's corners, which need not match (iPhone Duo's cover screen is square
 * on the hinge side). A device held on its side (iPhone Duo opened) is drawn
 * turned with its screen, as Simulator shows it. The box around the device is
 * always there, turned or not, so turning never replaces the screen inside.
 */
function AppleFrame({
	children,
	chrome,
	className,
	image,
	onBroken,
	turn,
}: {
	children: ReactNode;
	chrome: DeviceChrome;
	className?: string;
	image: (chromeId: string, image: string) => string;
	onBroken: () => void;
	turn: ScreenTurn;
}) {
	const { frame } = chrome;
	const sideways = turn === 90 || turn === -90;
	const { fold, ref } = useShapeChange(chrome, turn);
	// The space the device takes on the page: its own shape, or that shape on its side.
	const box = sideways ? frame.height / frame.width : frame.width / frame.height;
	return (
		<div
			className={cn("relative aspect-(--chrome-box) w-(--chrome-fit)", className)}
			ref={ref}
			data-device-chrome={chrome.identifier}
			data-device-frame="apple"
			data-device-turn={turn}
			// As large as fits the panel, both ways (the panel is a size container).
			style={
				{
					"--chrome-box": sideways ? `${frame.height} / ${frame.width}` : `${frame.width} / ${frame.height}`,
					"--chrome-fit": `min(100cqw, ${box * 100}cqh)`,
				} as CSSProperties
			}
		>
			<AppleDevice className={cn(fold && "invisible")} image={image} look={{ chrome, turn }} onBroken={onBroken}>
				{children}
			</AppleDevice>
			{fold && <FoldOverlay fold={fold} image={image} onBroken={onBroken} onDone={fold.done} />}
		</div>
	);
}

/**
 * Xcode's frame for a model, filling a box of the device's shape (on its side
 * when turned): the device inside is the box's height wide and its width tall
 * when on its side, turned about its centre. The screen's corners are set here
 * for the screen part to take.
 */
function AppleDevice({
	children,
	className,
	image,
	look: { chrome, turn },
	onBroken,
}: {
	children?: ReactNode;
	className?: string;
	image: (chromeId: string, image: string) => string;
	look: Look;
	onBroken: () => void;
}) {
	const { frame, screen, screenCornerRadii: radii } = chrome;
	const sideways = turn === 90 || turn === -90;
	const corner = (radius: number) => `${(radius / screen.width) * 100}% ${(radius / screen.height) * 100}%`;
	const art = (at: ChromeRect, name: string, key?: string) => (
		<ChromePart at={at} frame={frame} key={key}>
			{/* Asked for with the app's origin: the daemon refuses a cross-site request without one. */}
			<img alt="" aria-hidden="true" className="block size-full select-none" crossOrigin="anonymous" draggable={false} onError={onBroken} src={image(chrome.identifier, name)} />
		</ChromePart>
	);
	return (
		<div
			className={cn("absolute inset-0", className)}
			style={
				{
					"--chrome-device-w": sideways ? `${(frame.width / frame.height) * 100}%` : "100%",
					"--chrome-device-h": sideways ? `${(frame.height / frame.width) * 100}%` : "100%",
					"--chrome-turn": `${turn}deg`,
					"--chrome-tl": corner(radii.topLeft),
					"--chrome-tr": corner(radii.topRight),
					"--chrome-br": corner(radii.bottomRight),
					"--chrome-bl": corner(radii.bottomLeft),
				} as CSSProperties
			}
		>
			<div className="absolute top-1/2 left-1/2 h-(--chrome-device-h) w-(--chrome-device-w) -translate-x-1/2 -translate-y-1/2 rotate-(--chrome-turn)">
				{chrome.buttons.map((b, index) => (b.onTop ? null : art(b.frame, b.image, `button-${index}`)))}
				{bodyParts(chrome).map((part, index) => art(part.at, part.image, `body-${index}`))}
				<ChromePart at={screen} className="overflow-hidden rounded-tl-(--chrome-tl) rounded-tr-(--chrome-tr) rounded-br-(--chrome-br) rounded-bl-(--chrome-bl) bg-black" frame={frame}>
					{children}
				</ChromePart>
				{chrome.buttons.map((b, index) => (b.onTop ? art(b.frame, b.image, `button-${index}`) : null))}
			</div>
		</div>
	);
}

type Size = { width: number; height: number };

/** A Duo changing displays: its open and closed looks, each at the size it is drawn on the page. */
type Fold = { closing: boolean; open: Look; openSize: Size; closed: Look; closedSize: Size; done: () => void };

/**
 * A Duo folding, drawn over the frame while the live one waits hidden, as
 * Simulator draws it: the left half of the open device swings over the right
 * about the hinge down its middle, carrying the cover on its back, while the
 * whole device moves to the closed frame's place and size, all in one motion.
 * Opening runs the same way backwards. The screens stay dark: the simulator is
 * changing displays meanwhile.
 */
function FoldOverlay({ fold, image, onBroken, onDone }: { fold: Fold; image: (chromeId: string, image: string) => string; onBroken: () => void; onDone: () => void }) {
	const overlay = useRef<HTMLDivElement>(null);
	const flap = useRef<HTMLDivElement>(null);
	const under = useRef<HTMLDivElement>(null);
	const { closedSize: closed, openSize: open } = fold;
	// The cover as large as fits the right half, and how much it grows or shrinks to land on the closed frame.
	const coverAspect = closed.width / closed.height;
	const coverWidth = Math.min(open.width / 2, open.height * coverAspect);
	const settle = closed.width / coverWidth;
	useLayoutEffect(() => {
		const parts = [overlay.current, flap.current, under.current];
		const [whole, half, rest] = parts;
		if (!whole || !half || !rest) return;
		const landed = `translateX(${(-settle * open.width) / 4}px) scale(${settle})`;
		const timing: KeyframeAnimationOptions = { duration: FOLD_MS, easing: cssEase(EASE_IN_OUT), fill: "both" };
		// The right half goes once the cover is over it, and is back before the left half lifts off.
		const animations = fold.closing
			? [
					half.animate([{ transform: "rotateY(0deg)" }, { transform: "rotateY(180deg)" }], timing),
					whole.animate([{ transform: "none" }, { transform: landed }], timing),
					rest.animate([{ opacity: 1 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }], timing),
				]
			: [
					half.animate([{ transform: "rotateY(180deg)" }, { transform: "rotateY(0deg)" }], timing),
					whole.animate([{ transform: landed }, { transform: "none" }], timing),
					rest.animate([{ opacity: 0 }, { opacity: 1, offset: 0.25 }, { opacity: 1 }], timing),
				];
		let cancelled = false;
		Promise.all(animations.map((animation) => animation.finished)).then(
			() => !cancelled && onDone(),
			() => {},
		);
		return () => {
			cancelled = true;
			for (const animation of animations) animation.cancel();
		};
	}, [fold, onDone, open.width, settle]);
	const openDevice = <AppleDevice image={image} look={fold.open} onBroken={onBroken} />;
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute top-1/2 left-1/2 h-(--fold-h) w-(--fold-w) -translate-x-1/2 -translate-y-1/2 perspective-distant"
			data-device-fold={fold.closing ? "closing" : "opening"}
			ref={overlay}
			style={
				{
					"--fold-w": `${open.width}px`,
					"--fold-h": `${open.height}px`,
					"--fold-cover-w": `${coverWidth}px`,
					"--fold-cover-h": `${coverWidth / coverAspect}px`,
				} as CSSProperties
			}
		>
			<div className="absolute inset-y-0 right-0 w-1/2 overflow-hidden" ref={under}>
				<div className="absolute inset-y-0 right-0 w-(--fold-w)">{openDevice}</div>
			</div>
			<div className="absolute inset-0 transform-3d" data-device-fold-flap="" ref={flap}>
				<div className="absolute inset-y-0 left-0 w-1/2 overflow-hidden backface-hidden">
					<div className="absolute inset-y-0 left-0 w-(--fold-w)">{openDevice}</div>
				</div>
				<div className="absolute inset-0 rotate-y-180 backface-hidden">
					<div className="absolute inset-y-0 right-0 flex w-1/2 items-center justify-center">
						<div className="relative h-(--fold-cover-h) w-(--fold-cover-w)">
							<AppleDevice image={image} look={fold.closed} onBroken={onBroken} />
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

/**
 * When the device changes shape the change is shown, not jumped to. A Duo
 * moving between its displays folds about its hinge (FoldOverlay); any other
 * change starts the new frame at the old one's size and settles it into its
 * own. Only transform and opacity move; reduced motion, or no Web Animations,
 * swaps at once.
 */
function useShapeChange(chrome: DeviceChrome, turn: ScreenTurn) {
	const ref = useRef<HTMLDivElement>(null);
	const last = useRef<{ look: Look; size: Size } | undefined>(undefined);
	const [fold, setFold] = useState<Fold>();
	const shape = `${chrome.identifier} ${turn}`;
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const { width, height } = element.getBoundingClientRect();
		const before = last.current;
		const now = { look: { chrome, turn }, size: { width, height } };
		last.current = now;
		if (!before || `${before.look.chrome.identifier} ${before.look.turn}` === shape) return;
		setFold(undefined);
		if (!before.size.width || !before.size.height || !width || !height || typeof element.animate !== "function") return;
		if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		const from = before.look.chrome.screenId;
		const to = chrome.screenId;
		if (from !== undefined && to !== undefined && from !== to) {
			// The open device is the bigger one in Xcode's own units; on the page a narrow panel may draw the cover larger.
			const area = ({ frame }: DeviceChrome) => frame.width * frame.height;
			const closing = area(chrome) < area(before.look.chrome);
			const [open, closed] = closing ? [before, now] : [now, before];
			const fold: Fold = { closing, open: open.look, openSize: open.size, closed: closed.look, closedSize: closed.size, done: () => setFold((current) => (current === fold ? undefined : current)) };
			setFold(fold);
			return;
		}
		element.animate(
			[
				{ transform: `scale(${before.size.width / width}, ${before.size.height / height})`, opacity: 0.6 },
				{ transform: "none", opacity: 1 },
			],
			{ duration: MOTION_MS.panel, easing: cssEase(EASE_IN_OUT) },
		);
	}, [chrome, shape, turn]);
	// The size to start from is the one the frame last had, after any resize of the panel.
	useEffect(() => {
		const element = ref.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (last.current && entry) last.current = { ...last.current, size: { width: entry.contentRect.width, height: entry.contentRect.height } };
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	return { fold, ref };
}
