import { describe, expect, it } from "vitest";

import { composerDeliveryPresentation, composerDeliveryRoute, composerPrimaryAction, hardwareReturnIntent } from "./composerDeliveryModel";

describe("mobile chat delivery", () => {
	const drafted = { canSteer: true, canSteerQueued: true, hasDraft: true, hasAttachments: false };

	it("queues ordinary sends while a turn is active", () => {
		expect(composerDeliveryRoute("send", true)).toBe("queue");
		expect(composerDeliveryPresentation({ ...drafted, active: true })).toEqual({ placeholder: "Send after this…", showSteerAction: false });
	});

	it("steers only an explicit eligible text-only draft", () => {
		expect(composerDeliveryRoute("steer", true)).toBe("steer");
		expect(composerDeliveryRoute("steer", false)).toBe("queue");
		const draftOnly = { ...drafted, active: true, canSteerQueued: false };
		expect(composerDeliveryPresentation(draftOnly).showSteerAction).toBe(true);
		expect(composerDeliveryPresentation({ ...draftOnly, hasAttachments: true }).showSteerAction).toBe(false);
		expect(composerDeliveryPresentation({ ...draftOnly, canSteer: false }).showSteerAction).toBe(false);
	});

	it("asks for a message while idle", () => {
		expect(composerDeliveryPresentation({ ...drafted, canSteerQueued: false, active: false })).toEqual({ placeholder: "Message this worker…", showSteerAction: false });
	});

	it("takes an orchestrator's idle placeholder, but still says a send waits during a turn", () => {
		const orchestrator = { canSteer: false, canSteerQueued: true, hasDraft: false, hasAttachments: false, idlePlaceholder: "Message the orchestrator…" };
		expect(composerDeliveryPresentation({ ...orchestrator, active: false }).placeholder).toBe("Message the orchestrator…");
		expect(composerDeliveryPresentation({ ...orchestrator, active: true }).placeholder).toBe("Send after this…");
	});

	it("sends straight in to an orchestrator, queueing only what cannot steer", () => {
		expect(composerDeliveryRoute("send", true, true)).toBe("steer");
		expect(composerDeliveryRoute("send", false, true)).toBe("queue");
		const working = { active: true, canSteerQueued: false, hasDraft: true, hasAttachments: false, idlePlaceholder: "Message the orchestrator…", direct: true };
		expect(composerDeliveryPresentation({ ...working, canSteer: true })).toEqual({ placeholder: "Message the orchestrator…", showSteerAction: false });
		expect(composerDeliveryPresentation({ ...working, canSteer: false }).placeholder).toBe("Send after this…");
	});

	it("uses the primary composer control to stop only when there is a turn to stop and nothing to send", () => {
		expect(composerPrimaryAction({ stoppable: true, hasDraft: false, hasAttachments: false })).toBe("stop");
		expect(composerPrimaryAction({ stoppable: true, hasDraft: true, hasAttachments: false })).toBe("send");
		expect(composerPrimaryAction({ stoppable: true, hasDraft: false, hasAttachments: true })).toBe("send");
		// Work waits (a Cloud message no worker has taken) but nothing runs: no Stop.
		expect(composerPrimaryAction({ stoppable: false, hasDraft: false, hasAttachments: false })).toBe("send");
	});

	it("maps hardware Return to the desktop composer's send and steer keys", () => {
		const none = { command: false, control: false, option: false };
		expect(hardwareReturnIntent(none)).toBe("send");
		expect(hardwareReturnIntent({ ...none, option: true })).toBe("send");
		expect(hardwareReturnIntent({ ...none, command: true })).toBe("steer");
		expect(hardwareReturnIntent({ ...none, control: true })).toBe("steer");
		// Cmd+Return on a draft that cannot steer (attachments, quotes, idle turn) still sends.
		expect(composerDeliveryRoute(hardwareReturnIntent({ ...none, command: true }), false)).toBe("queue");
	});
});
