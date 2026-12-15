import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

const window = vi.hoisted(() => ({ height: 900, fontScale: 1 }));

vi.mock("react-native", () => ({
	Platform: { OS: "ios", select: (choices: { ios?: unknown; default?: unknown }) => choices.ios ?? choices.default },
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 0.5 },
	useWindowDimensions: () => ({ width: 400, height: window.height, fontScale: window.fontScale, scale: 3 }),
}));
vi.mock("./composer-glass", () => ({ composerGlassSupported: false }));

import { COMPOSER_FIELD_MAX_HEIGHT, COMPOSER_MAX_HEIGHT, useComposerFieldSize } from "./composerStyles";

function measure(options?: { followWindow?: boolean }) {
	let size: ReturnType<typeof useComposerFieldSize> | undefined;
	const Probe = () => { size = useComposerFieldSize(options); return null; };
	act(() => { create(createElement(Probe)); });
	return size!;
}

describe("useComposerFieldSize", () => {
	it("keeps the six-line cap for composers that do not follow the window", () => {
		const size = measure();
		expect(size.field.maxHeight).toBe(COMPOSER_FIELD_MAX_HEIGHT);
		expect(size.row.maxHeight).toBe(COMPOSER_MAX_HEIGHT);
	});

	it("lets the chat composer's field grow past it on a tall window", () => {
		const size = measure({ followWindow: true });
		expect(size.field.maxHeight).toBeGreaterThan(COMPOSER_FIELD_MAX_HEIGHT);
		expect(size.row.maxHeight - size.field.maxHeight).toBe(COMPOSER_MAX_HEIGHT - COMPOSER_FIELD_MAX_HEIGHT);
	});
});
