import { describe, expect, it } from "vitest";
import { attentionNotifications } from "./useDesktopAttentionReporter";

const preferences = (enabled: boolean, mutedKinds: string[], mutedSources: string[], loaded = true) => ({
	enabled,
	loaded,
	filters: { mutedKinds, mutedSources },
});

describe("attentionNotifications", () => {
	it("shows every kind but the muted ones", () => {
		expect(attentionNotifications(preferences(true, ["pr_merged"], []), "local")).toEqual({ enabled: true, mutedKinds: ["pr_merged"] });
	});

	it("shows nothing while notifications are off", () => {
		expect(attentionNotifications(preferences(false, [], []), "local")).toEqual({ enabled: false, mutedKinds: [] });
	});

	it("shows nothing from a muted machine, and still shows the others", () => {
		const muted = preferences(true, [], ["remote:h_a"]);
		expect(attentionNotifications(muted, "remote:h_a")).toEqual({ enabled: false, mutedKinds: [] });
		expect(attentionNotifications(muted, "remote:h_b")).toEqual({ enabled: true, mutedKinds: [] });
		expect(attentionNotifications(muted, "local")).toEqual({ enabled: true, mutedKinds: [] });
	});

	it("claims nothing before the settings load", () => {
		expect(attentionNotifications(preferences(true, [], [], false), "local")).toEqual({ enabled: false, mutedKinds: [] });
	});
});
