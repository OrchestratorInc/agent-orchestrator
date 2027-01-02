import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InlineBannerProps } from "../InlineBanner";
import type { CloudClient } from "./client";
import type { CloudSessionSignIn } from "./types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({ openURL: vi.fn(async (_url: string) => undefined), banner: undefined as unknown }));
vi.mock("react-native", () => ({ Linking: { openURL: fixtures.openURL } }));
vi.mock("../InlineBanner", () => ({ InlineBanner: (props: unknown) => { fixtures.banner = props; return null; } }));

import { SignInNeededBanner } from "./SignInNeededBanner";

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	act(() => renderer?.unmount());
	fixtures.banner = undefined;
	fixtures.openURL.mockClear();
});

async function show(signIn: Partial<CloudSessionSignIn>, url: string, inBrowser = true) {
	const client = {
		baseUrl: "https://cloud.test",
		listSessionSignIns: async () => ({ signIns: [{ id: "in-1", kind: "website", name: "acme.test", state: "asked", updatedAt: "2026-01-01T00:00:00Z", ...signIn }] }),
		createSignInLink: async () => ({ url, expiresAt: "" }),
	} as unknown as CloudClient;
	await act(async () => {
		renderer = create(<SignInNeededBanner client={client} inBrowser={inBrowser} orgId="org-1" sessionId="s-1" version="1" />);
	});
}
const banner = () => fixtures.banner as InlineBannerProps;

describe("SignInNeededBanner", () => {
	it.each(["asked", "open"])("opens the person's browser for a sign-in that is %s", async (state) => {
		await show({ state }, "https://cloud.test/sign-in/link-1");
		expect(banner().action).toBe("Authorize acme.test");
		await act(async () => banner().onPress?.());
		expect(fixtures.openURL).toHaveBeenCalledWith("https://cloud.test/sign-in/link-1");
		expect(banner().body).toContain("Go on in your browser");
	});

	it("says that a window is open when the app comes back from the browser", async () => {
		await show({ state: "open" }, "");
		expect(banner().body).toContain("The sign-in window is open");
	});

	it("opens no link of another address", async () => {
		await show({}, "https://cloud.test.evil.example/sign-in/link-1");
		await act(async () => banner().onPress?.());
		expect(fixtures.openURL).not.toHaveBeenCalled();
		expect(banner().body).toContain("not on this Orchestrator Cloud");
	});

	it("says that the sign-in in the browser failed", async () => {
		await show({}, "https://cloud.test/sign-in/link-1");
		await act(async () => banner().onPress?.());
		const client = { baseUrl: "https://cloud.test", listSessionSignIns: async () => ({ signIns: [{ id: "in-1", kind: "website", name: "acme.test", state: "asked", problem: "timed_out", updatedAt: "2026-01-01T00:10:00Z" }] }) } as unknown as CloudClient;
		await act(async () => renderer!.update(<SignInNeededBanner client={client} inBrowser orgId="org-1" sessionId="s-1" version="2" />));
		expect(banner().body).toBe("The window closed because nobody used it.");
	});

	it("offers nothing where the control plane makes no links", async () => {
		await show({}, "", false);
		expect(banner().action).toBeUndefined();
	});
});
