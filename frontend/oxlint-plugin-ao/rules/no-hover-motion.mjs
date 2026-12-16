import { classRule } from "../classes.mjs";

const PRESS_OR_HOVER = /^(?:group-|peer-)?(?:hover|active)(?:\/[\w-]+)?$/u;
const MOTION = /^-?(?:scale|translate)(?:-[xyz])?-/u;

/** DESIGN.md §9 and §13: controls never scale or move on hover or press. */
export function hoverMotionMessage({ token, variants, utility }) {
	if (!variants.some((variant) => PRESS_OR_HOVER.test(variant)) || !MOTION.test(utility)) return null;
	return `"${token}" moves or scales on hover or press. Controls keep still: show hover and press with the surface (the ghost pill or the pressed fill), never with scale or translate (DESIGN.md §9).`;
}

export default classRule("Disallow scale and translate on hover and press.", hoverMotionMessage);
