import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ View: "View" }));

import { WindowOverlay, WindowOverlayHost } from "./WindowOverlay";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
});

function render(first: boolean, second: boolean) {
	return (
		<WindowOverlayHost>
			{createElement("page")}
			{first ? <WindowOverlay>{createElement("menu")}</WindowOverlay> : null}
			{second ? <WindowOverlay>{createElement("camera")}</WindowOverlay> : null}
		</WindowOverlayHost>
	);
}

const layer = () => renderer!.root.findAll((node) => node.props.testID === "window-overlay");
const shownIn = () => layer()[0]?.children.map((child) => (typeof child === "string" ? child : child.type)) ?? [];

describe("WindowOverlay", () => {
	it("draws nothing over the pages until a view asks for the layer", () => {
		act(() => { renderer = create(render(false, false)); });
		expect(layer()).toHaveLength(0);
	});

	it("keeps every view that is mounted, the latest on top", () => {
		act(() => { renderer = create(render(true, false)); });
		act(() => renderer!.update(render(true, true)));
		expect(shownIn()).toEqual(["menu", "camera"]);
	});

	it("takes away only the view that left", () => {
		act(() => { renderer = create(render(true, true)); });
		act(() => renderer!.update(render(false, true)));
		expect(shownIn()).toEqual(["camera"]);
		act(() => renderer!.update(render(false, false)));
		expect(layer()).toHaveLength(0);
	});

	it("hides the pages from screen readers while a view shows", () => {
		act(() => { renderer = create(render(true, false)); });
		const pages = renderer!.root.findByType("page" as never).parent!;
		expect(pages.props.importantForAccessibility).toBe("no-hide-descendants");
		expect(pages.props.accessibilityElementsHidden).toBe(true);
	});
});
