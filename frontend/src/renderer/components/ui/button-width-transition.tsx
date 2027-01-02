import { Component, type RefObject } from "react";
import { EASE_OUT, MOTION_MS, cssEase } from "../../lib/motion";

type Props = { button: RefObject<HTMLButtonElement | null>; loading: boolean };

// Not getBoundingClientRect: a dialog scaling in would skew it.
function layoutWidth(button: HTMLButtonElement): number {
	return Number.parseFloat(getComputedStyle(button).width);
}

// A class because only getSnapshotBeforeUpdate can measure before React changes the DOM.
export class ButtonWidthTransition extends Component<Props> {
	private animation: Animation | undefined;

	override getSnapshotBeforeUpdate(previous: Readonly<Props>): number | null {
		const button = this.props.button.current;
		if (!button || previous.loading === this.props.loading) return null;
		if (typeof button.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
		return layoutWidth(button);
	}

	override componentDidUpdate(_previous: Readonly<Props>, _state: unknown, from: number | null) {
		const button = this.props.button.current;
		if (from === null || !button) return;
		this.animation?.cancel();
		const to = layoutWidth(button);
		if (Number.isNaN(from) || Number.isNaN(to) || Math.abs(to - from) < 1) return;
		this.animation = button.animate(
			[
				{ width: `${from}px`, overflow: "clip" },
				{ width: `${to}px`, overflow: "clip" },
			],
			{ duration: MOTION_MS.normal, easing: cssEase(EASE_OUT) },
		);
	}

	override render() {
		return null;
	}
}
