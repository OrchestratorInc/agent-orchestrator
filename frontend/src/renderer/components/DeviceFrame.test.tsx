import { describe, expect, it } from "vitest";
import { deviceFrameKind } from "./DeviceFrame";

describe("deviceFrameKind", () => {
	it("tells tablets from phones by name, then by the screen's shape", () => {
		expect(deviceFrameKind("ios", "iPad Pro 13-inch (M5)")).toBe("ipad");
		expect(deviceFrameKind("ios", "My sim", 1668 / 2420)).toBe("ipad");
		expect(deviceFrameKind("ios", "iPhone 17 Pro", 1206 / 2622)).toBe("iphone");
		expect(deviceFrameKind("android", "Pixel Tablet")).toBe("android-tablet");
		expect(deviceFrameKind("android", "Pixel 9", 1080 / 2400)).toBe("android-phone");
	});

	it("keeps a device named an iPhone a phone however wide its screen", () => {
		expect(deviceFrameKind("ios", "iPhone Duo", 1398 / 2034)).toBe("iphone");
	});
});
