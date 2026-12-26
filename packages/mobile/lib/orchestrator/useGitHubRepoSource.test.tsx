import { act, createElement } from "react";
import TestRenderer from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ status: "ready", org: { id: "org" }, client: {} as Record<string, unknown> }));
vi.mock("../cloud/CloudProvider", () => ({ useCloud: () => cloud }));
vi.mock("../cloud/githubInstall", () => ({ installGitHubApp: vi.fn() }));

import { useGitHubRepoSource, type GitHubRepoSource } from "./useGitHubRepoSource";

const later = <T,>() => { let done!: (value: T) => void; const promise = new Promise<T>((resolve) => { done = resolve; }); return { promise, done }; };
const repo = (name: string) => ({ id: name, fullName: `acme/${name}`, name });

describe("the GitHub repos an orchestrator can work in", () => {
	it("shows each page as it lands, without waiting for GitHub to answer for the accounts", async () => {
		const accounts = later<unknown>();
		const second = later<unknown>();
		cloud.client = {
			listGitHubInstallations: () => accounts.promise,
			listGitHubRepositories: (_org: string, { cursor }: { cursor?: string }) => (cursor ? second.promise : Promise.resolve({ items: [repo("one")], page: { hasMore: true, nextCursor: "2" } })),
		};
		let source!: GitHubRepoSource;
		const Probe = () => { source = useGitHubRepoSource(true); return null; };
		let tree!: TestRenderer.ReactTestRenderer;
		await act(async () => { tree = TestRenderer.create(createElement(Probe)); });
		expect(source.repos.map((item) => item.name)).toEqual(["one"]);
		expect([source.loading, source.pending]).toEqual([false, true]);
		await act(async () => { second.done({ items: [repo("two")], page: { hasMore: false } }); });
		expect(source.repos.map((item) => item.name)).toEqual(["one", "two"]);
		expect(source.pending).toBe(true);
		await act(async () => { accounts.done({ installations: [{ id: "i", status: "suspended", accountLogin: "acme" }] }); });
		expect([source.repos.length, source.connected, source.pending]).toEqual([0, false, false]);
		act(() => tree.unmount());
	});
});
