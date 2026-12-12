import { classRule } from "../classes.mjs";

// The duration scale in src/styles/tokens.css (mirrored in lib/motion.ts).
const DURATION_STEPS = { 80: "quick", 120: "fast", 150: "normal", 200: "moderate", 250: "slow", 280: "panel" };
const LITERAL_DURATION = /^duration-(?:(\d+)|\[[^\]]*\])$/u;

/** DESIGN.md §10: UI motion takes its duration and easing from the tokens. */
export function motionTokenMessage({ token, utility }) {
	const duration = LITERAL_DURATION.exec(utility);
	if (duration) {
		// duration-0 is "no transition", not a timing.
		if (duration[1] === "0") return null;
		const step = duration[1] ? DURATION_STEPS[duration[1]] : undefined;
		const fix = step ? `duration-${step} (the same ${duration[1]}ms, on the scale)` : "a step from the duration scale: duration-quick, -fast, -normal, -moderate, -slow or -panel";
		return `"${token}" is a literal duration. Use ${fix} (DESIGN.md §10).`;
	}
	if (/^ease-\[/u.test(utility)) {
		return `"${token}" is a literal curve. Use ease-out, ease-in-out or ease-drawer from the motion tokens (DESIGN.md §10).`;
	}
	if (utility === "ease-in") {
		return `"${token}" starts slow and reads as lag. Use ease-out for entries and exits, ease-in-out for on-screen moves (DESIGN.md §10).`;
	}
	return null;
}

export default classRule("Require motion duration and easing tokens.", motionTokenMessage);
