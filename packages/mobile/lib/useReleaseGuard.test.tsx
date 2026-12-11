import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it } from "vitest";
import { useReleaseGuard, type ReleaseGuard } from "./useReleaseGuard";

// The device screen's shape: the guard in the screen, the device view keyed by
// platform beneath it, so a switch remounts the view.
function DeviceView({ guard, onMount }: { guard: ReleaseGuard; onMount: (guard: ReleaseGuard) => void }) {
	onMount(guard);
	return null;
}

function Screen({ platform, onMount }: { platform: "ios" | "android"; onMount: (guard: ReleaseGuard) => void }) {
	const guard = useReleaseGuard();
	return <DeviceView key={platform} guard={guard} onMount={onMount} />;
}

function mount() {
	let guard!: ReleaseGuard;
	const onMount = (next: ReleaseGuard) => { guard = next; };
	let view!: ReactTestRenderer;
	act(() => { view = create(<Screen platform="ios" onMount={onMount} />); });
	return {
		guard: () => guard,
		show: (platform: "ios" | "android") => act(() => { view.update(<Screen platform={platform} onMount={onMount} />); }),
	};
}

describe("useReleaseGuard", () => {
	it("keeps a start answered after a release, across a switch away and back, from bringing the device back", () => {
		const screen = mount();
		const stillHeld = screen.guard().heldSince("ios");
		screen.show("android");
		screen.show("ios");
		screen.guard().released("ios");
		expect(stillHeld()).toBe(false);
	});

	it("lets a start through when its own platform's device was not released", () => {
		const screen = mount();
		const stillHeld = screen.guard().heldSince("ios");
		screen.show("android");
		screen.guard().released("android");
		screen.show("ios");
		expect(stillHeld()).toBe(true);
		expect(screen.guard().heldSince("android")()).toBe(true);
	});
});
