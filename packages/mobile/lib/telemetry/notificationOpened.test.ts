import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { notificationOpenedProperties } from "./notificationOpened";

const sha256Hex = async (value: string) => createHash("sha256").update(value).digest("hex");

describe("notificationOpenedProperties", () => {
	it("hashes the ID the same way the daemon does and times the open", async () => {
		expect(await notificationOpenedProperties({ type: "pr_merged", notificationId: "ntf_1", deliveredAt: 1_000_000_000_000, nowMs: 1_000_000_004_500 }, sha256Hex)).toEqual({
			channel: "mobile_push",
			type: "pr_merged",
			// sha256("ntf_1"), pinned by the daemon's notifytelemetry test.
			notification_id_hash: "70a8ef0b19bf42bbf38c366410f5effd688c1b7af484a54ea55e1d5bbf2aefad",
			ms_since_sent: 4_500,
		});
	});

	it("scales a delivery time in seconds and never sends the raw ID when hashing fails", async () => {
		const props = await notificationOpenedProperties({ notificationId: "ntf_1", deliveredAt: 1_000_000_000, nowMs: 1_000_000_002_000 }, async () => {
			throw new Error("no crypto");
		});
		expect(props).toEqual({ channel: "mobile_push", ms_since_sent: 2_000 });
	});
});
