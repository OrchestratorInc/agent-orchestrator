import { Component, type RefObject } from "react";
import { EASE_OUT, MOTION_MS, cssEase } from "../../lib/motion";

type Props = { button: RefObject<HTMLButtonElement | null>; loading: boolean };

/** The laid-out width, including one a running animation is passing through. Ignores transforms, so a dialog scaling in does not skew it. */
function layoutWidth(button: HTMLButtonElement): number {
	return Number.parseFloat(getComputedStyle(button).width);
}

/**
 * Eases a button between its resting and working widths. It measures once on
 * each side of the commit that flips `loading`, then plays one short animation,
 * so an idle button costs nothing: no observer, no transition on `width`.
 * Width, not a transform, because the neighbours have to move with it.
 *
 * Function components have no hook that runs before React changes the DOM, so
 * this is a class for getSnapshotBeforeUpdate.
 */
export class ButtonWidthTransition extends Component<Props> {
	private animation: Animation | undefined;

	getSnapshotBeforeUpdate(previous: Readonly<Props>): number | null {
		const button = this.props.button.current;
		if (!button || previous.loading === this.props.loading) return null;
		if (typeof button.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
		return layoutWidth(button);
	}

	componentDidUpdate(_previous: Readonly<Props>, _state: unknown, from: number | null) {
		const button = this.props.button.current;
		if (from === null || !button) return;
		this.animation?.cancel();
		const to = layoutWidth(button);
		// Also false when either is NaN: a button that is not laid out has no width.
		if (!(Math.abs(to - from) >= 1)) return;
		this.animation = button.animate(
			[
				{ width: `${from}px`, overflow: "clip" },
				{ width: `${to}px`, overflow: "clip" },
			],
			{ duration: MOTION_MS.normal, easing: cssEase(EASE_OUT) },
		);
	}

	render() {
		return null;
	}
}
