import { describe, expect, it } from "vitest";
import { describeDesktopStatus } from "./desktopStatus";

describe("describeDesktopStatus", () => {
	it("offers setup when nothing is paired, whatever the poll says", () => {
		expect(describeDesktopStatus({ configured: false, phase: "offline", failure: "unreachable" })).toEqual({
			label: "Set up",
			tone: "neutral",
		});
	});

	it("reports a live connection", () => {
		expect(describeDesktopStatus({ configured: true, phase: "connected", failure: null })).toEqual({
			label: "Connected",
			tone: "ok",
		});
	});

	it("reports the first attempt in progress", () => {
		expect(describeDesktopStatus({ configured: true, phase: "unknown", failure: null }).label).toBe("Connecting…");
		expect(describeDesktopStatus({ configured: true, phase: "connecting", failure: null }).label).toBe("Connecting…");
	});

	// The reported bug: a desktop that stopped answering still read "Paired".
	it("never calls an unreachable desktop paired", () => {
		expect(describeDesktopStatus({ configured: true, phase: "offline", failure: "unreachable" })).toEqual({
			label: "Unreachable",
			tone: "error",
		});
	});

	// A machine whose race found nothing has no poll failure to classify. It
	// used to read "Connecting…" for as long as it stayed down.
	it("calls a machine that never answered unreachable, not connecting", () => {
		expect(describeDesktopStatus({ configured: true, phase: "offline", failure: null })).toEqual({
			label: "Unreachable",
			tone: "error",
		});
	});

	it("names the cause when the machine answered with a rejection", () => {
		const label = (failure: Parameters<typeof describeDesktopStatus>[0]["failure"]) =>
			describeDesktopStatus({ configured: true, phase: "offline", failure }).label;
		expect(label("auth")).toBe("Password rejected");
		expect(label("rate-limited")).toBe("Locked out");
		expect(label("server-error")).toBe("Machine error");
		expect(label("tunnel-rotated")).toBe("Address changed");
	});

	// The phone's own network is not the machine's fault.
	it("says the phone is offline instead of blaming the machine", () => {
		expect(describeDesktopStatus({ configured: true, phase: "offline", failure: "unreachable", link: "phone-offline" })).toEqual({
			label: "Phone offline",
			tone: "neutral",
		});
	});

	it("reads one unanswered poll as reconnecting, not unreachable", () => {
		expect(describeDesktopStatus({ configured: true, phase: "offline", failure: "unreachable", link: "reconnecting" })).toEqual({
			label: "Reconnecting…",
			tone: "neutral",
		});
		expect(describeDesktopStatus({ configured: true, phase: "offline", failure: null, link: "reconnecting" }).label).toBe("Reconnecting…");
		// A rejection is still a rejection.
		expect(describeDesktopStatus({ configured: true, phase: "offline", failure: "auth", link: "reconnecting" }).label).toBe("Password rejected");
	});
});
