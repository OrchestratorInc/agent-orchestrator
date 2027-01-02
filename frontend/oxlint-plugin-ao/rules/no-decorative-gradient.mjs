import { classRule } from "../classes.mjs";

const GRADIENT = /^bg-(?:gradient-|linear-|radial(?:-|$)|conic(?:-|$)|\[(?:image:)?(?:repeating-)?(?:linear|radial|conic)-gradient\()/u;

/** DESIGN.md §2 and §13: no decorative gradients in the working UI. */
export function gradientMessage({ token, utility }) {
	if (!GRADIENT.test(utility)) return null;
	return `"${token}" paints a gradient. The working UI has no decorative gradients; separate surfaces with the surface stack and hairlines (DESIGN.md §2). A fade that clips content belongs in a mask-* utility.`;
}

export default classRule("Disallow gradient backgrounds.", gradientMessage);
