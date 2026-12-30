#!/usr/bin/env node
// Writes every orchestrator look as a PNG for the native code that shows one on
// a notification, where React Native can't draw it. The drawing is
// lib/orchestrator/OrchestratorFace.tsx's, from the same shared shapes.
//
// Run after changing packages/shared/orchestrator/bot-figure.ts or bot-look.ts:
//   node packages/mobile/scripts/generate-notification-faces.mjs

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const mobile = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(mobile, "package.json"));
const { Resvg } = require("@resvg/resvg-js");
const { rolldown } = await import(require.resolve("rolldown"));

const shared = join(mobile, "..", "shared", "orchestrator");
const entry = "\0faces";
const bundle = await rolldown({
	input: entry,
	plugins: [{
		name: "faces",
		resolveId: (id) => (id === entry ? id : null),
		load: (id) => (id === entry ? ["bot-face", "bot-figure", "bot-look"].map((file) => `export * from ${JSON.stringify(join(shared, `${file}.ts`))};`).join("\n") : null),
	}],
});
const { output } = await bundle.generate({ format: "esm" });
const { stillFigureFrame, figureParts, FIGURE_PAINTS, BOT_COLORS, RETIRED_BOT_COLORS, BOT_CHARACTERS, botShades } = await import(`data:text/javascript,${encodeURIComponent(output[0].code)}`);

const SIZE = 192;
// Both systems crop the picture to a circle, so the figure's corners need room.
const VIEW = { from: -2, side: 104 };

const attributes = (values) => Object.entries(values).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => ` ${key}="${value}"`).join("");
const tag = (name, values, children = "") => `<${name}${attributes(values)}>${children}</${name}>`;

function shapeSvg(shape, fills, ring) {
	const fill = shape.fill ? fills[shape.fill] : "none";
	if ("rect" in shape) {
		const [x, y, width, height, rx] = shape.rect;
		return tag("rect", { x, y, width, height, rx, transform: shape.rotate ? `rotate(${shape.rotate.join(" ")})` : undefined, fill });
	}
	if ("ellipse" in shape) {
		const [cx, cy, rx, ry] = shape.ellipse;
		return tag("ellipse", { cx, cy, rx, ry, fill });
	}
	if ("circle" in shape) {
		const [cx, cy, r] = shape.circle;
		return tag("circle", { cx, cy, r, fill });
	}
	if (shape.ring && ring <= 0) return "";
	return tag("path", { d: shape.path, "stroke-width": shape.width, "stroke-linecap": shape.cap ?? "round", "stroke-linejoin": "round", opacity: shape.ring ? ring : undefined, fill, stroke: shape.stroke ? fills[shape.stroke] : undefined });
}

function partSvg(part, fills, hold, ring) {
	const hand = "hand" in part;
	const shapes = (hand ? part.shapes : part.piece.shapes).map((shape) => shapeSvg(shape, fills, ring)).join("");
	return tag("g", { transform: hand ? hold : undefined }, shapes) + (hand ? tag("rect", { x: -6.5, y: -6.5, width: 13, height: 13, rx: 5, fill: fills.C }) : "");
}

function faceSvg(color, character) {
	const { figure, frame } = stillFigureFrame(character, { instrument: true });
	const parts = figureParts(figure);
	const shades = botShades(color, "dark");
	const fills = { ...FIGURE_PAINTS, C: shades.side, D: shades.foot };
	const drawParts = (back) => parts.map((part, i) => Boolean(frame.pieces[i].back) === back ? tag("g", { transform: frame.pieces[i].transform }, partSvg(part, fills, frame.pieces[i].hold, frame.ring)) : "").join("");
	const face = (d, fill) => tag("path", { d, "stroke-width": 1, "stroke-linejoin": "round", fill, stroke: fill });
	const eyes = frame.eyes.map((eye) => eye.kind === "open"
		? tag("rect", { x: eye.x, y: eye.y, width: eye.width, height: eye.height, rx: eye.radius, fill: FIGURE_PAINTS.E })
		: eye.kind === "line" ? tag("path", { d: eye.d, transform: eye.transform, "stroke-width": 3.6, "stroke-linecap": "round", "stroke-linejoin": "round", fill: "none", stroke: FIGURE_PAINTS.E }) : "").join("");
	const mouth = frame.mouth ? tag("ellipse", { cx: frame.mouth.cx, cy: frame.mouth.cy, rx: frame.mouth.rx, ry: frame.mouth.ry, fill: FIGURE_PAINTS.E }) : "";
	const band = figure.band && frame.band ? tag("path", { d: frame.band, "stroke-width": 4.5, "stroke-linecap": "round", fill: "none", stroke: FIGURE_PAINTS.K }) : "";
	const feet = frame.feet.map((foot) => tag("rect", { x: foot.x, y: foot.y, width: foot.width, height: 12, rx: 5, fill: fills.D })).join("");
	const body = tag("g", { transform: frame.body }, drawParts(true) + face(frame.side, shades.side) + face(frame.top, shades.top) + face(frame.cap, shades.base) + eyes + mouth + band + drawParts(false));
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${VIEW.from} ${VIEW.from} ${VIEW.side} ${VIEW.side}">${tag("g", { transform: frame.float }, feet + body)}</svg>`;
}

// An Android resource folder as it stands; the iOS config plugin copies the same files.
const target = join(mobile, "assets", "notification-faces", "drawable-nodpi");
mkdirSync(target, { recursive: true });
for (const color of [...BOT_COLORS, ...RETIRED_BOT_COLORS]) {
	for (const character of BOT_CHARACTERS) {
		const png = new Resvg(faceSvg(color, character), { fitTo: { mode: "width", value: SIZE } }).render().asPng();
		writeFileSync(join(target, `orchestrator_face_${color}_${character}.png`), png);
	}
}
