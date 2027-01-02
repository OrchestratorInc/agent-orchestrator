// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostedProjectRow } from "../hostedRows";

const saved = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async (key: string) => saved.get(key) ?? null, setItem: async (key: string, value: string) => void saved.set(key, value) } }));

import { unreadLabel, unreadReplies } from "./unreadReplies";

const row = (link: Record<string, unknown>, hostId = "mac") => ({ project: { id: "p", hostId }, link: { id: "s1", ...link } }) as unknown as HostedProjectRow;
const latest = (replies: number[], truncated = false) => ({ text: "", at: "", replies, truncated });
const at = (ms: number) => new Date(ms).toISOString();

describe("unread replies", () => {
	beforeEach(() => { saved.clear(); vi.resetModules(); });

	it("counts what was said past the machine's shared read mark, and nothing once any client read it", () => {
		expect(unreadReplies(row({ unread: true, readAt: at(2000) }), latest([1000, 2000, 3000, 4000]), undefined).count).toBe(2);
		expect(unreadReplies(row({ unread: false, readAt: at(2000) }), latest([3000]), undefined).count).toBe(0);
		expect(unreadReplies(row({ unread: true }), undefined, undefined).count).toBe(1);
		expect(unreadLabel(unreadReplies(row({ unread: true }), latest([3000, 4000], true), undefined))).toBe("2+");
	});

	it("joins a Cloud chat's mark on this phone, which never moves back, with the one Cloud keeps", async () => {
		saved.set("ao.orchestrator.cloudReads", JSON.stringify({ baseline: 1000, readAt: {} }));
		const store = await import("./unreadReplies");
		await store.markCloudRepliesRead("s1", 3000);
		await store.markCloudRepliesRead("s1", 2000);
		const marks = JSON.parse(saved.get("ao.orchestrator.cloudReads")!);
		expect(marks.readAt).toEqual({ s1: 3000 });
		const cloud = row({}, "orchestrator-cloud");
		expect(unreadReplies(cloud, latest([2000, 3000, 4000]), marks).count).toBe(1);
		expect(unreadReplies(cloud, latest([4000]), undefined).count).toBe(0);
		expect(unreadReplies(row({ readAt: at(4000) }, "orchestrator-cloud"), latest([2000, 3000, 4000]), marks).count).toBe(0);
	});
});
