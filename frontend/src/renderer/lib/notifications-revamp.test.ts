import { expect, it } from "vitest";
import { notificationsRevampEnabled } from "./notifications-revamp";

it("is on only with Developer mode and its own switch", () => {
	expect(notificationsRevampEnabled({ developerMode: true, notificationsRevamp: true })).toBe(true);
	expect(notificationsRevampEnabled({ developerMode: false, notificationsRevamp: true })).toBe(false);
	expect(notificationsRevampEnabled({ developerMode: true, notificationsRevamp: false })).toBe(false);
});
