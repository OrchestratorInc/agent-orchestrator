import { describe, expect, it } from "vitest";
import { attentionNotifications, cloudTypesShown } from "./useDesktopAttentionReporter";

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

describe("cloudTypesShown", () => {
	it("leaves out muted kinds, and mentions where Cloud does not offer them", () => {
		const types = cloudTypesShown(preferences(true, ["agent_completed"], []), true, false);
		expect(types).toContain("needs_input");
		expect(types).not.toContain("agent_completed");
		expect(types).not.toContain("mentioned");
		expect(cloudTypesShown(preferences(true, ["agent_completed"], []), true, true)).toContain("mentioned");
	});

	it("claims nothing while notifications are off, Cloud is muted, or the settings have not loaded", () => {
		expect(cloudTypesShown(preferences(false, [], []), true, true)).toEqual([]);
		expect(cloudTypesShown(preferences(true, [], ["cloud"]), true, true)).toEqual([]);
		expect(cloudTypesShown(preferences(true, [], [], false), true, true)).toEqual([]);
	});
});
