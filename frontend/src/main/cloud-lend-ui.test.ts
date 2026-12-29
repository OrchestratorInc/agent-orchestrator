// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { cardDialog, showCard } from "./cloud-lend-ui";

const session = { id: "s1", title: "Cloud session 1a2b3c4d" };

describe("cloud lend cards", () => {
	it("asks for a grant with Deny as the default and the reason shown", () => {
		const { options, answer } = cardDialog({
			kind: "grant", session, task: "fix the iOS build", why: "The simulator only runs on the Mac.", step: { key: "cloudLend.stepClick" }, app: "Simulator", sensitive: false,
		}, "en");
		expect(options.message).toBe("Allow “Cloud session 1a2b3c4d” to use this computer?");
		expect(options.detail).toContain("Why: The simulator only runs on the Mac.");
		expect(options.detail).toContain("First step: Click in Simulator");
		expect(options.detail).toContain("up to 30 steps");
		expect(options.buttons).toEqual(["Allow once", "For 15 minutes", "For this task", "Deny"]);
		expect(options.defaultId).toBe(3);
		expect(options.cancelId).toBe(3);
		expect([0, 1, 2, 3, 9].map(answer)).toEqual(["once", "minutes", "task", "deny", "deny"]);
	});

	it("warns about sensitive apps and localizes", () => {
		const { options } = cardDialog({ kind: "add-app", session, why: "x", step: { key: "cloudLend.stepClick" }, app: "Mail", sensitive: true }, "de");
		expect(options.message).toBe("„Cloud session 1a2b3c4d“ auch Mail nutzen lassen?");
		expect(options.detail).toContain("Klicken in Mail");
		expect(options.detail).toContain("⚠");
		expect(options.buttons).toEqual(["Erlauben", "Ablehnen"]);
	});

	it("names the button a confirmed click presses", () => {
		const { options, answer } = cardDialog({ kind: "confirm", session, why: "Send the build log.", step: { key: "cloudLend.stepClickButton", vars: { label: "Send" } }, app: "Mail", reason: "button", label: "Send" }, "en");
		expect(options.detail).toContain("It clicks “Send”, which may send, buy or delete something.");
		expect(options.detail).toContain("Click “Send” in Mail");
		expect(options.defaultId).toBe(1);
		expect(answer(0)).toBe(true);
	});

	it("says when a confirmed click could land on anything", () => {
		const { options } = cardDialog({ kind: "confirm", session, why: "x", step: { key: "cloudLend.stepClick" }, app: "Mail", reason: "point" }, "en");
		expect(options.detail).toContain("can't tell what is there");
	});

	it("an aborted card answers Deny", async () => {
		const controller = new AbortController();
		const show = vi.fn(async () => {
			controller.abort();
			return { response: 0 };
		});
		const answer = await showCard({ kind: "confirm", session, why: "x", step: { key: "cloudLend.stepPress", vars: { key: "Return" } }, app: "Mail", reason: "submit" }, controller.signal, "en", show);
		expect(answer).toBe(false);
		expect(show).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
	});
});
