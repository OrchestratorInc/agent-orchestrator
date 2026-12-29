import { describe, expect, it } from "vitest";
import { attentionNotifications } from "./useDesktopAttentionReporter";

const preferences = (enabled: boolean, mutedKinds: string[], mutedSources: string[], loaded = true) => ({
	enabled,
	loaded,
	filters: { mutedKinds, mutedSources },
});

describe("attentionNotifications", () => {
	it("shows every kind but the muted ones", () => {
		expect(attentionNotifications(preferences(true, ["pr_merged"], []), "local", true)).toEqual({ enabled: true, mutedKinds: ["pr_merged"] });
	});

	it("shows nothing while notifications are off", () => {
		expect(attentionNotifications(preferences(false, [], []), "local", true)).toEqual({ enabled: false, mutedKinds: [] });
	});

	it("shows nothing from a muted machine, and still shows the others", () => {
		const muted = preferences(true, [], ["remote:h_a"]);
		expect(attentionNotifications(muted, "remote:h_a", true)).toEqual({ enabled: false, mutedKinds: [] });
		expect(attentionNotifications(muted, "remote:h_b", true)).toEqual({ enabled: true, mutedKinds: [] });
		expect(attentionNotifications(muted, "local", true)).toEqual({ enabled: true, mutedKinds: [] });
	});

	it("shows no replies while the Notifications revamp is off, as the desktop does", () => {
		expect(attentionNotifications(preferences(true, ["pr_merged"], []), "remote:h_a", false)).toEqual({ enabled: true, mutedKinds: ["pr_merged", "turn_finished"] });
		expect(attentionNotifications(preferences(true, ["turn_finished"], []), "local", false)).toEqual({ enabled: true, mutedKinds: ["turn_finished"] });
		expect(attentionNotifications(preferences(true, [], []), "local", true)).toEqual({ enabled: true, mutedKinds: [] });
	});

	it("claims nothing before the settings load", () => {
		expect(attentionNotifications(preferences(true, [], [], false), "local", true)).toEqual({ enabled: false, mutedKinds: [] });
	});
});
