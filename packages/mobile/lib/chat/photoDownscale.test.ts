// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-image-manipulator", () => ({ ImageManipulator: {}, SaveFormat: {} }));

import { downscaledSize } from "./photoDownscale";

describe("downscaledSize", () => {
	it("caps a camera photo's long edge at 2048", () => {
		expect(downscaledSize(4032, 3024)).toEqual({ width: 2048 });
		expect(downscaledSize(3024, 4032)).toEqual({ height: 2048 });
	});

	it("keeps a long screenshot at least 1024 wide, so its text stays readable", () => {
		expect(downscaledSize(1080, 10000)).toEqual({ height: 9481 });
		expect(downscaledSize(10000, 1290)).toEqual({ width: 7938 });
	});

	it("leaves images that are already small enough, or too narrow to shrink, as they are", () => {
		expect(downscaledSize(2048, 1536)).toBeUndefined();
		expect(downscaledSize(900, 6000)).toBeUndefined();
		expect(downscaledSize(undefined, 4000)).toBeUndefined();
	});
});
