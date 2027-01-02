// @vitest-environment node
import { describe, expect, it } from "vitest";
import { bodyParts, chromeForScreen, chromeFromCatalog, deviceChromeRoutes } from "./device-chrome";

const cover = {
	identifier: "phone15",
	frame: { width: 532, height: 715 },
	body: { x: 9, y: 9, width: 514, height: 706 },
	screen: { x: 34, y: 23, width: 466, height: 678 },
	screenRadius: 33.5,
	screenCornerRadii: { topLeft: 8, topRight: 59, bottomRight: 59, bottomLeft: 8 },
	screenId: 1,
	compositeImage: "PhoneComposite",
	buttons: [
		{ name: "volume-up", image: "Vol BTN", onTop: false, frame: { x: 325, y: 5, width: 66, height: 16 } },
		{ name: "power", image: "X_Power BTN", onTop: false, frame: { x: 503, y: 211, width: 16, height: 113 } },
	],
};
const inner = {
	identifier: "phone14",
	frame: { width: 680, height: 944 },
	body: { x: 10, y: 10, width: 660, height: 924 },
	screen: { x: 27, y: 27, width: 626, height: 890 },
	screenRadius: 51.5,
	screenId: 3,
	compositeImage: "PhoneComposite",
};
const catalog = {
	devices: [
		{ device: "OTHER", name: "iPhone 17", chrome: { ...cover, identifier: "phone11" } },
		{ device: "DUO", name: "iPhone Duo", chrome: { ...cover, displayVariants: { "1": cover, "3": inner } } },
		{ device: "BARE", name: "Apple Watch", chrome: null },
	],
};

// An iPad's frame, as Xcode keeps it: corners and edges, no single image.
const ipad = {
	identifier: "tablet5",
	frame: { width: 936, height: 1311 },
	body: { x: 0, y: 9, width: 926, height: 1302 },
	screen: { x: 46, y: 55, width: 834, height: 1210 },
	screenRadius: 30,
	compositeImage: null,
	slice: { topLeft: "iPadTL", top: "iPadTop", topRight: "iPadTR", right: "iPadRight", bottomRight: "iPadBR", bottom: "iPadBase", bottomLeft: "iPadBL", left: "iPadLeft" },
	corner: { width: 96, height: 96 },
};

describe("device chrome", () => {
	it("reads a simulator's frames from the hub's catalog, its own display first", () => {
		const chromes = chromeFromCatalog(catalog, "DUO");
		expect(chromes?.map((c) => c.identifier)).toEqual(["phone15", "phone14"]);
		expect(chromes?.[0].screenCornerRadii).toEqual({ topLeft: 8, topRight: 59, bottomRight: 59, bottomLeft: 8 });
		expect(chromes?.[0].buttons.map((b) => b.image)).toEqual(["Vol BTN", "X_Power BTN"]);
		// A display without its own corners takes its one radius; without its own buttons, the device's.
		expect(chromes?.[1].screenCornerRadii.topLeft).toBe(51.5);
		expect(chromes?.[1].buttons).toHaveLength(2);
	});

	it("builds an iPad's body from its corners and stretched edges", () => {
		const [chrome] = chromeFromCatalog({ devices: [{ device: "IPAD", chrome: ipad }] }, "IPAD")!;
		// The edges first, each running 1 point under its corners, then the corners over them.
		expect(bodyParts(chrome)).toEqual([
			{ image: "iPadTop", at: { x: 95, y: 9, width: 736, height: 96 } },
			{ image: "iPadRight", at: { x: 830, y: 104, width: 96, height: 1112 } },
			{ image: "iPadBase", at: { x: 95, y: 1215, width: 736, height: 96 } },
			{ image: "iPadLeft", at: { x: 0, y: 104, width: 96, height: 1112 } },
			{ image: "iPadTL", at: { x: 0, y: 9, width: 96, height: 96 } },
			{ image: "iPadTR", at: { x: 830, y: 9, width: 96, height: 96 } },
			{ image: "iPadBR", at: { x: 830, y: 1215, width: 96, height: 96 } },
			{ image: "iPadBL", at: { x: 0, y: 1215, width: 96, height: 96 } },
		]);
		// A phone's body stays one image.
		expect(bodyParts(chromeFromCatalog(catalog, "DUO")![0])).toEqual([{ at: cover.body, image: "PhoneComposite" }]);
	});

	it("has none for a device the catalog does not frame", () => {
		expect(chromeFromCatalog(catalog, "BARE")).toBeUndefined();
		expect(chromeFromCatalog(catalog, "MISSING")).toBeUndefined();
		expect(chromeFromCatalog({ devices: [{ device: "X", chrome: { ...cover, compositeImage: "../etc/passwd" } }] }, "X")).toBeUndefined();
		expect(chromeFromCatalog("<html>", "X")).toBeUndefined();
		// Corners and edges only count when every one is there and safely named.
		expect(chromeFromCatalog({ devices: [{ device: "X", chrome: { ...ipad, slice: { ...ipad.slice, left: undefined } } }] }, "X")).toBeUndefined();
		expect(chromeFromCatalog({ devices: [{ device: "X", chrome: { ...ipad, slice: { ...ipad.slice, top: "../x" } } }] }, "X")).toBeUndefined();
		expect(chromeFromCatalog({ devices: [{ device: "X", chrome: { ...ipad, corner: null } }] }, "X")).toBeUndefined();
	});

	it("wears the frame of the display the stream shows, and none for a shape no display has", () => {
		const chromes = chromeFromCatalog(catalog, "DUO")!;
		expect(chromeForScreen(chromes)?.identifier).toBe("phone15");
		expect(chromeForScreen(chromes, 1398 / 2034)?.identifier).toBe("phone15");
		expect(chromeForScreen(chromes, 1878 / 2670)?.identifier).toBe("phone14");
		expect(chromeForScreen(chromes, 2034 / 1398)).toBeUndefined();
	});

	it("wears the frame of the display the hub says is lit, and goes by shape for one it does not frame", () => {
		const chromes = chromeFromCatalog(catalog, "DUO")!;
		expect(chromeForScreen(chromes, undefined, 3)?.identifier).toBe("phone14");
		expect(chromeForScreen(chromes, 1126 / 1600, 3)?.identifier).toBe("phone14");
		expect(chromeForScreen(chromes, 1100 / 1600, 1)?.identifier).toBe("phone15");
		expect(chromeForScreen(chromes, undefined, 9)?.identifier).toBe("phone15");
	});

	it("asks the daemon's hub routes for the catalog and the art", () => {
		const routes = deviceChromeRoutes("http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub");
		expect(routes.catalog).toBe("http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/grid/api/catalog?platform=ios");
		expect(routes.image("phone15", "Vol BTN")).toBe(
			"http://127.0.0.1:3001/api/v1/sessions/ao-1/device/hub/vendor/serve-sim/grid/api/devicekit-chrome?chrome=phone15&image=Vol%20BTN&platform=ios",
		);
	});
});
