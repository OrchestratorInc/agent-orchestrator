import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudClient } from "./client";
import { setCreditOverflow, useCreditOverflow, useWakeOnCredits } from "./credits";
import { invalidateCloudPlan, setCloudPlanCreditOverflow } from "./planStore";

vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("./planStore", () => ({ invalidateCloudPlan: vi.fn(), loadCloudPlan: vi.fn(async () => {}), setCloudPlanCreditOverflow: vi.fn() }));

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
});

function renderWake(onCredits: boolean, limitRefused: boolean) {
	const retry = vi.fn();
	function Probe(props: { onCredits: boolean; limitRefused: boolean }) {
		useWakeOnCredits(props.onCredits, props.limitRefused, retry);
		return null;
	}
	act(() => { renderer = create(createElement(Probe, { onCredits, limitRefused })); });
	return { retry, update: (next: { onCredits: boolean; limitRefused: boolean }) => act(() => renderer?.update(createElement(Probe, next))) };
}

describe("useWakeOnCredits", () => {
	it("wakes a session the usage limit refused once credits turn on", () => {
		const { retry, update } = renderWake(false, true);
		expect(retry).not.toHaveBeenCalled();
		update({ onCredits: true, limitRefused: true });
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("doesn't retry again while credits stay on and the refusal stands", () => {
		const { retry, update } = renderWake(false, true);
		update({ onCredits: true, limitRefused: true });
		update({ onCredits: true, limitRefused: false });
		update({ onCredits: true, limitRefused: true });
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("leaves a session alone that wasn't refused for the limit", () => {
		const { retry, update } = renderWake(false, false);
		update({ onCredits: true, limitRefused: false });
		expect(retry).not.toHaveBeenCalled();
	});

	it("doesn't retry on mount when credits were already on", () => {
		const { retry } = renderWake(true, true);
		expect(retry).not.toHaveBeenCalled();
	});
});

function deferred() {
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function renderOverflow(orgId: string, answer?: () => Promise<unknown>) {
	const request = deferred();
	const client = { setCreditOverflow: vi.fn(answer ?? (() => request.promise)) } as unknown as CloudClient;
	let latest!: ReturnType<typeof useCreditOverflow>;
	function Probe(props: { orgId: string }) {
		latest = useCreditOverflow(client, props.orgId);
		return null;
	}
	act(() => { renderer = create(createElement(Probe, { orgId })); });
	return { request, latest: () => latest, switchOrg: (next: string) => act(() => renderer?.update(createElement(Probe, { orgId: next }))) };
}

describe("useCreditOverflow", () => {
	it("reports false for a request that ends after the screen closed, so a sheet isn't closed twice", async () => {
		const { request, latest } = renderOverflow("a");
		let done: Promise<boolean> | undefined;
		act(() => { done = latest().set(true); });
		act(() => renderer?.unmount());
		renderer = undefined;
		request.resolve();
		await expect(done).resolves.toBe(false);
	});

	it("drops a failure from the organization the screen moved away from", async () => {
		const { request, latest, switchOrg } = renderOverflow("a");
		let done: Promise<boolean> | undefined;
		act(() => { done = latest().set(true); });
		switchOrg("b");
		await act(async () => {
			request.reject(new Error("forbidden"));
			await done;
		});
		expect(latest().error).toBeNull();
		expect(latest().pending).toBe(false);
	});

	it("ignores a request from before an A, B, A switch while the newer one runs", async () => {
		const first = deferred();
		const second = deferred();
		const answers = [first, second];
		const { latest, switchOrg } = renderOverflow("a", () => answers.shift()!.promise);
		let done: Promise<boolean> | undefined;
		act(() => { done = latest().set(true); });
		switchOrg("b");
		switchOrg("a");
		act(() => { void latest().set(true); });
		await act(async () => {
			first.reject(new Error("offline"));
			await done;
		});
		expect(latest().error).toBeNull();
		expect(latest().pending).toBe(true);
		await act(async () => { second.resolve(); });
		expect(latest().pending).toBe(false);
	});

	it("reports false, and says so, when Cloud kept the other setting", async () => {
		const { latest } = renderOverflow("a", async () => ({ enabled: false }));
		let done = true;
		await act(async () => { done = await latest().set(true); });
		expect(done).toBe(false);
		expect(latest().error).toBe("Credits are still off. Try again.");
	});

	it("doesn't show a request for the organization the screen left as under way", async () => {
		const { request, latest, switchOrg } = renderOverflow("a");
		const stale = latest().set;
		switchOrg("b");
		let done: Promise<boolean> | undefined;
		act(() => { done = stale(false); });
		expect(latest().pending).toBe(false);
		await act(async () => {
			request.resolve();
			await done;
		});
		expect(latest().pending).toBe(false);
	});
});

describe("setCreditOverflow", () => {
	it("shows the setting the control plane stored, not just the one asked for", async () => {
		const client = { setCreditOverflow: vi.fn(async () => ({ enabled: false })) } as unknown as CloudClient;
		await setCreditOverflow(client, "o", true);
		expect(setCloudPlanCreditOverflow).toHaveBeenLastCalledWith("o", false);
	});

	it("doesn't let an older change's late answer replace a newer one's in the plan", async () => {
		vi.mocked(setCloudPlanCreditOverflow).mockClear();
		vi.mocked(invalidateCloudPlan).mockClear();
		const older = deferred();
		const answers: Promise<unknown>[] = [older.promise.then(() => ({ enabled: false })), Promise.resolve({ enabled: true })];
		const client = { setCreditOverflow: vi.fn(() => answers.shift()!) } as unknown as CloudClient;
		const first = setCreditOverflow(client, "race", false);
		await setCreditOverflow(client, "race", true);
		older.resolve();
		await first;
		expect(setCloudPlanCreditOverflow).toHaveBeenCalledTimes(1);
		expect(setCloudPlanCreditOverflow).toHaveBeenLastCalledWith("race", true);
		expect(invalidateCloudPlan).toHaveBeenCalledTimes(1);
	});

	it("falls back to the asked-for setting when the answer has none", async () => {
		const client = { setCreditOverflow: vi.fn(async () => ({})) } as unknown as CloudClient;
		await setCreditOverflow(client, "o", true);
		expect(setCloudPlanCreditOverflow).toHaveBeenLastCalledWith("o", true);
	});
});
