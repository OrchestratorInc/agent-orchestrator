import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudDefaultInterfaceSync } from "./CloudDefaultInterfaceSync";

const mocks = vi.hoisted(() => ({
	put: vi.fn(),
	ready: true,
	settings: { defaultSessionMode: "chat" } as { defaultSessionMode: string } | undefined,
}));

const { web } = vi.hoisted(() => ({ web: { on: false } }));
vi.mock("../lib/web-app", () => ({ get isWebApp() { return web.on; }, isPhoneWebPage: () => false }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { putDefaultInterface: mocks.put }, ready: mocks.ready, baseUrl: "https://cp.test", userId: "u1" }),
}));
vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: mocks.settings }) }));

describe("CloudDefaultInterfaceSync", () => {
	beforeEach(() => {
		mocks.put.mockReset().mockResolvedValue({ interfaceMode: "chat" });
		mocks.ready = true;
		mocks.settings = { defaultSessionMode: "chat" };
	});

	it("sends the default when connected and again when the setting changes", () => {
		const view = render(<CloudDefaultInterfaceSync />);
		expect(mocks.put).toHaveBeenCalledTimes(1);
		expect(mocks.put.mock.calls[0][0]).toEqual({ interfaceMode: "chat" });
		mocks.settings = { defaultSessionMode: "tui" };
		view.rerender(<CloudDefaultInterfaceSync />);
		expect(mocks.put).toHaveBeenCalledTimes(2);
		expect(mocks.put.mock.calls[1][0]).toEqual({ interfaceMode: "tui" });
	});

	it("keeps the account's saved default when the web app opens", () => {
		web.on = true;
		render(<CloudDefaultInterfaceSync />).unmount();
		web.on = false;
		expect(mocks.put).not.toHaveBeenCalled();
	});

	it("sends nothing before sign-in or before the setting loads, and ignores a refusal", () => {
		mocks.ready = false;
		render(<CloudDefaultInterfaceSync />).unmount();
		mocks.ready = true;
		mocks.settings = undefined;
		render(<CloudDefaultInterfaceSync />).unmount();
		expect(mocks.put).not.toHaveBeenCalled();
		mocks.settings = { defaultSessionMode: "chat" };
		mocks.put.mockRejectedValue(new Error("404"));
		expect(() => render(<CloudDefaultInterfaceSync />)).not.toThrow();
	});
});
