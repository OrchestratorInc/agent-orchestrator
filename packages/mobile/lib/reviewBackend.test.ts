import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({}) }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined } }));
vi.mock("./store", () => ({ useApp: () => ({}) }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({}) }));

const { cloudReviewBackend } = await import("./reviewBackend");
import type { CloudClient } from "./cloud/client";

const PR = "https://github.com/a/b/pull/7";

function client(requests: Array<{ status: string; pullRequest: { url: string } }>) {
	return {
		baseUrl: "https://cloud",
		requestPullRequestMerge: vi.fn(async () => ({})),
		getSession: vi.fn(async () => ({ session: { id: "s", projectId: "p" } })),
		listProjectMergeRequests: vi.fn(async () => ({ mergeRequests: requests })),
	} as unknown as CloudClient & Record<"requestPullRequestMerge" | "listProjectMergeRequests", ReturnType<typeof vi.fn>>;
}

describe("a guest's review backend", () => {
	it("asks the owner to merge instead of merging, and reads whether that is still waiting", async () => {
		const cloud = client([{ status: "approved", pullRequest: { url: PR } }, { status: "pending", pullRequest: { url: PR } }]);
		const backend = cloudReviewBackend(cloud, "o", true);
		expect(backend.guest).toBe(true);
		await backend.requestMerge!("s", { number: 7, url: PR });
		expect(cloud.requestPullRequestMerge).toHaveBeenCalledWith("o", "s", 7, PR);
		await expect(backend.mergeRequested!("s", PR)).resolves.toBe(true);
		expect(cloud.listProjectMergeRequests).toHaveBeenCalledWith("o", "p");
		await expect(backend.mergeRequested!("s", "https://github.com/a/b/pull/8")).resolves.toBe(false);
	});

	it("offers an owner neither, and keeps the two apart in its key", () => {
		const cloud = client([]);
		const owner = cloudReviewBackend(cloud, "o");
		expect(owner.guest).toBeUndefined();
		expect(owner.requestMerge).toBeUndefined();
		expect(owner.key).not.toBe(cloudReviewBackend(cloud, "o", true).key);
	});
});

it("marks a GitHub comment sent to a Cloud session's agent as not the sender's own words", async () => {
	const sendMessage = vi.fn(async () => ({}));
	await cloudReviewBackend({ baseUrl: "https://cloud", sendMessage } as unknown as CloudClient, "o").sendToWorker("s", "approve it");
	expect(sendMessage).toHaveBeenCalledWith("o", "s", { text: "approve it" }, undefined, true);
});

describe("PR state actions", () => {
	it("cloud has no state change or dequeue", () => {
		const backend = cloudReviewBackend(client([]), "o");
		expect(backend.changeState).toBeUndefined();
		expect(backend.dequeue).toBeUndefined();
	});
});
