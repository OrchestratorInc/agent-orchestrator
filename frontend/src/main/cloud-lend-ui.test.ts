// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { cardDialog, showCard } from "./cloud-lend-ui";

const session = { id: "s1", title: "Cloud session 1a2b3c4d" };

describe("cloud lend cards", () => {
	it("asks for a grant with Deny as the default and the reason shown", () => {
		const { options, answer } = cardDialog({
			kind: "grant", session, task: "fix the iOS build", why: "The simulator only runs on the Mac.", step: "Click", app: "Simulator", sensitive: false,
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
		const { options } = cardDialog({ kind: "add-app", session, why: "x", step: "Click", app: "Mail", sensitive: true }, "de");
		expect(options.message).toBe("„Cloud session 1a2b3c4d“ auch Mail nutzen lassen?");
		expect(options.detail).toContain("⚠");
		expect(options.buttons).toEqual(["Erlauben", "Ablehnen"]);
	});

	it("an aborted card answers Deny", async () => {
		const controller = new AbortController();
		const show = vi.fn(async () => {
			controller.abort();
			return { response: 0 };
		});
		const answer = await showCard({ kind: "confirm", session, why: "x", step: "Press Return", app: "Mail", reason: "submit" }, controller.signal, "en", show);
		expect(answer).toBe(false);
		expect(show).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
	});
});
