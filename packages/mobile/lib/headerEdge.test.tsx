import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ os: "android" as "android" | "ios", version: 35, linked: true }));

vi.mock("react-native", () => ({
	Platform: { get OS() { return fixtures.os; }, get Version() { return fixtures.version; } },
	StyleSheet: { create: (styles: object) => styles },
	View: "View",
	processColor: (color: string) => `int(${color})`,
}));
vi.mock("expo", () => ({
	requireOptionalNativeModule: () => (fixtures.linked ? {} : null),
	requireNativeView: () => "EdgeBlur",
}));
vi.mock("./frost", () => ({ BLUR_TAIL: 32, FROST_TAIL: 56, Frost: "Frost", blurFrostStops: (bar: number, tail: number) => ["blur", bar, tail], frostStops: (bar: number, tail: number) => ["solid", bar, tail] }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({ bgBase: "#page" }) }));

let renderer: ReactTestRenderer | undefined;

async function render(tail?: number) {
	const { HeaderEdge } = await import("./headerEdge");
	act(() => { renderer = create(<HeaderEdge barHeight={88} tail={tail}>page</HeaderEdge>); });
	return renderer!.root;
}

beforeEach(() => {
	vi.resetModules();
	Object.assign(fixtures, { os: "android", version: 35, linked: true });
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
});

describe("HeaderEdge", () => {
	it("blurs the page under the bar, over the page's own colour", async () => {
		const root = await render();
		const blur = root.findByType("EdgeBlur" as never);
		expect(blur.props).toMatchObject({ barHeight: 88, tail: 32, pageColor: "int(#page)", children: "page" });
		expect(root.findByType("Frost" as never).props.stops).toEqual(["blur", 88, 32]);
	});

	it("runs only as far past the bar as the page has room for", async () => {
		const root = await render(16);
		expect(root.findByType("EdgeBlur" as never).props.tail).toBe(16);
		expect(Object.assign({}, ...root.findByType("Frost" as never).props.style)).toMatchObject({ height: 104 });
	});

	// Nothing takes the shapes out of the text behind the title there, so the wash has to.
	it.each([
		["Android 11 and older", { version: 30 }],
		["an app built before the view was added", { linked: false }],
	])("carries the title on the dense frost alone on %s", async (_, state) => {
		Object.assign(fixtures, state);
		const root = await render();
		expect(root.findAllByType("EdgeBlur" as never)).toHaveLength(0);
		expect(root.findByType("Frost" as never).props.stops).toEqual(["solid", 88, 56]);
		expect(JSON.stringify(renderer!.toJSON())).toContain("page");
	});

	it("leaves iOS to the system's own edge", async () => {
		fixtures.os = "ios";
		await render();
		expect(renderer!.toJSON()).toBe("page");
	});
});
