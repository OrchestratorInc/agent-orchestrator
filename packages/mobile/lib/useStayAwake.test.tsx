import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const mocks = vi.hoisted(() => {
	class ApiError extends Error {
		constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
	}
	return { ApiError, apiRequest: vi.fn(), foreground: true };
});
vi.mock("./api", () => ({ ApiError: mocks.ApiError, apiRequest: mocks.apiRequest }));
vi.mock("./connectionError", () => ({ userFacingError: () => "Something went wrong." }));
vi.mock("./haptics", () => ({ haptics: { select: vi.fn(), error: vi.fn() } }));
vi.mock("./useForeground", () => ({ useForeground: () => mocks.foreground }));
vi.mock("expo-router", async () => {
	const { useEffect } = await import("react");
	return { useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]) };
});

import type { ServerConfig } from "./config";
import { useStayAwake } from "./useStayAwake";

type Hook = ReturnType<typeof useStayAwake>;
const answer = (body: object) => ({ json: async () => ({ supported: true, on: false, active: false, needsLidOpen: false, ...body }) });
const config = (hostId = "mac") => ({ hostId }) as unknown as ServerConfig;

let renderer: ReactTestRenderer | undefined;
let hook: Hook;
const notify = vi.fn();
function Probe({ cfg }: { cfg: ServerConfig | null }) {
	hook = useStayAwake(cfg, notify);
	return null;
}
async function render(cfg: ServerConfig | null) {
	await act(async () => {
		if (renderer) renderer.update(<Probe cfg={cfg} />);
		else renderer = create(<Probe cfg={cfg} />);
	});
}
const puts = () => mocks.apiRequest.mock.calls.filter(([, , init]) => init?.method === "PUT").map(([, , init]) => JSON.parse(init.body).on);

beforeEach(() => { mocks.apiRequest.mockReset(); notify.mockReset(); mocks.foreground = true; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; });

describe("useStayAwake", () => {
	it("has no switch on an older desktop or a machine that is not a Mac", async () => {
		mocks.apiRequest.mockRejectedValueOnce(new mocks.ApiError(404, "404"));
		await render(config());
		expect(hook.state).toBeNull();
		mocks.apiRequest.mockResolvedValueOnce(answer({ supported: false }));
		await render(config("linux"));
		expect(hook.state).toBeNull();
	});

	it("sends only the last of several quick taps after the one in flight", async () => {
		mocks.apiRequest.mockResolvedValueOnce(answer({}));
		await render(config());
		let settle!: (value: unknown) => void;
		mocks.apiRequest.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
		mocks.apiRequest.mockImplementation(async (_cfg, _path, init) => answer({ on: JSON.parse(init.body).on }));
		await act(async () => hook.toggle(true));
		await act(async () => { hook.toggle(false); hook.toggle(true); hook.toggle(false); });
		await act(async () => settle(answer({ on: true, active: true })));
		expect(puts()).toEqual([true, false]);
		expect(hook.state?.on).toBe(false);
	});

	it("does not let a refresh started during a save undo it", async () => {
		let on = false;
		let settle!: () => void;
		mocks.apiRequest.mockImplementation(async (_cfg, _path, init) => {
			const read = on;
			if (init?.method !== "PUT") return answer({ on: read });
			await new Promise<void>((resolve) => { settle = resolve; });
			on = JSON.parse(init.body).on;
			return answer({ on, active: on });
		});
		await render(config());
		await act(async () => hook.toggle(true));
		mocks.foreground = false;
		await render(config());
		mocks.foreground = true;
		await render(config());
		expect(mocks.apiRequest).toHaveBeenCalledTimes(2);
		await act(async () => settle());
		expect(mocks.apiRequest).toHaveBeenCalledTimes(3);
		expect(hook.state?.on).toBe(true);
	});

	it("keeps the last tap when the screen is reopened during a slow save", async () => {
		let on = false;
		let settle!: () => void;
		let slow: Promise<void> | undefined = new Promise((resolve) => { settle = resolve; });
		mocks.apiRequest.mockImplementation(async (_cfg, _path, init) => {
			if (init?.method === "PUT") {
				const wait = slow;
				slow = undefined;
				await wait;
				on = JSON.parse(init.body).on;
			}
			return answer({ on, active: on });
		});
		await render(config());
		await act(async () => hook.toggle(true));
		await act(async () => hook.toggle(false));
		act(() => renderer?.unmount());
		renderer = undefined;
		await render(config());
		await act(async () => hook.toggle(false));
		await act(async () => hook.toggle(true));
		await act(async () => settle());
		expect(puts()).toEqual([true, true]);
		expect(on).toBe(true);
		expect(hook.state?.on).toBe(true);
	});

	it("puts the switch back and says why when the machine refuses", async () => {
		mocks.apiRequest.mockResolvedValueOnce(answer({}));
		await render(config());
		mocks.apiRequest.mockRejectedValueOnce(new mocks.ApiError(403, "403", "VIEW_ONLY"));
		await act(async () => hook.toggle(true));
		expect(hook.state?.on).toBe(false);
		expect(notify).toHaveBeenCalledWith("This machine gives your devices view only access.");
	});
});
