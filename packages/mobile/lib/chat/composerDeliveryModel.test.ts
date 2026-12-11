import { describe, expect, it } from "vitest";

import { composerDeliveryPresentation, composerDeliveryRoute, composerPrimaryAction, hardwareReturnIntent } from "./composerDeliveryModel";

describe("mobile chat delivery", () => {
	it("queues ordinary sends while a turn is active", () => {
		expect(composerDeliveryRoute("send", true)).toBe("queue");
		expect(composerDeliveryPresentation({ active: true })).toEqual({ placeholder: "Send after this…" });
	});

	it("steers only an explicit eligible text-only draft", () => {
		expect(composerDeliveryRoute("steer", true)).toBe("steer");
		expect(composerDeliveryRoute("steer", false)).toBe("queue");
	});

	it("asks for a message while idle", () => {
		expect(composerDeliveryPresentation({ active: false })).toEqual({ placeholder: "Message this worker…" });
	});

	it("takes an orchestrator's idle placeholder, but still says a send waits during a turn", () => {
		const orchestrator = { idlePlaceholder: "Message the orchestrator…" };
		expect(composerDeliveryPresentation({ ...orchestrator, active: false }).placeholder).toBe("Message the orchestrator…");
		expect(composerDeliveryPresentation({ ...orchestrator, active: true }).placeholder).toBe("Send after this…");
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
