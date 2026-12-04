import { describe, expect, it } from "vitest";

import { applyCloudClientHeaders, cloudClientHeaders, setCloudClientVersion } from "./cloud-client-headers";

describe("cloud client headers", () => {
	it("names the desktop app and its version, ignoring a blank version", () => {
		setCloudClientVersion("0.16.0");
		setCloudClientVersion("  ");
		expect(cloudClientHeaders()).toEqual({ "X-AO-Client": "desktop", "X-AO-Client-Version": "0.16.0" });
		const headers = applyCloudClientHeaders(new Headers({ "X-AO-Client": "web" }));
		expect(headers.get("x-ao-client")).toBe("desktop");
	});
});
