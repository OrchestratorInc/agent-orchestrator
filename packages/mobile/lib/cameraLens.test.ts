import { describe, expect, it } from "vitest";
import { NORMAL_LENS, pickNormalLens, type Lens } from "./cameraLens";

const lens = (type: string, localizedName: string): Lens => ({ deviceType: `AVCaptureDeviceType${type}`, localizedName });
const WIDE = lens("BuiltInWideAngleCamera", "Back Camera");
const ULTRA = lens("BuiltInUltraWideCamera", "Back Ultra Wide Camera");
const TELE = lens("BuiltInTelephotoCamera", "Back Telephoto Camera");
const DUAL_WIDE = lens("BuiltInDualWideCamera", "Back Dual Wide Camera");
const TRIPLE = lens("BuiltInTripleCamera", "Back Triple Camera");

describe("pickNormalLens", () => {
	it("picks the plain 1x lens over the ultra-wide and the virtual devices", () => {
		expect(pickNormalLens([WIDE, DUAL_WIDE, TELE, TRIPLE, ULTRA])).toBe(NORMAL_LENS);
	});

	it("picks it on a single-camera phone", () => {
		expect(pickNormalLens([WIDE])).toBe(NORMAL_LENS);
	});

	// The device type does not depend on the locale, unlike the name.
	it("picks it on a non-English device", () => {
		expect(pickNormalLens([lens("BuiltInUltraWideCamera", "Ultraweitwinkel-Rückkamera"), lens("BuiltInWideAngleCamera", "Rückkamera")])).toBe(NORMAL_LENS);
	});

	it("returns undefined for an empty list", () => {
		expect(pickNormalLens([])).toBeUndefined();
	});

	it("returns undefined when the camera reports no plain lens", () => {
		expect(pickNormalLens([ULTRA, TRIPLE])).toBeUndefined();
	});
});
