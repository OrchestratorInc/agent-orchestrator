import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpSessionSignIn } from "../lib/cloud-cp/types";

const cloud = vi.hoisted(() => ({ listSessionSignIns: vi.fn(), stepSessionSignIn: vi.fn(), createSignInLink: vi.fn() }));
const openExternal = vi.hoisted(() => vi.fn());
vi.mock("../lib/bridge", () => ({ aoBridge: { app: { openExternal } } }));
const account = vi.hoisted(() => ({ userId: "user-1" }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: cloud, baseUrl: "https://cloud.test", ready: true, userId: account.userId }) }));
vi.mock("./SignInScreen", () => ({ SignInScreen: ({ onShown }: { onShown: (shown: boolean) => void }) => <button data-testid="sign-in-screen" onClick={() => onShown(true)} /> }));

import { DesktopKeys } from "../lib/desktop-stream";
import { SessionSignIns } from "./SessionSignIns";

let server: CloudCpSessionSignIn;

/** What the control plane moves to after each step of the person's. */
function renderSignIns(first: Partial<CloudCpSessionSignIn>, after: Partial<Record<string, Partial<CloudCpSessionSignIn>>> = {}, inBrowser = false) {
	server = {
		id: "in-1", kind: "website", name: "acme.test", reason: "I need to read the invoices", state: "asked", windowId: "window-1",
		warnings: [], saved: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...first,
	};
	cloud.listSessionSignIns.mockImplementation(async () => ({ signIns: [server] }));
	cloud.stepSessionSignIn.mockImplementation(async (_org: string, _session: string, _id: string, step: { action: string }) => {
		server = { ...server, ...after[step.action] };
		return server;
	});
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const ui = (version: string) => (
		<QueryClientProvider client={client}>
			<SessionSignIns inBrowser={inBrowser} orgId="org-1" sessionId="s-1" version={version} />
		</QueryClientProvider>
	);
	const { rerender } = render(ui("1"));
	return (version = "1") => rerender(ui(version));
}

const steps = () => cloud.stepSessionSignIn.mock.calls.map((call) => call[3]);

describe("SessionSignIns", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		account.userId = "user-1";
	});

	it("shows nothing of the last account's after a switch", async () => {
		const again = renderSignIns({ state: "open" });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		cloud.listSessionSignIns.mockReturnValue(new Promise(() => {}));
		account.userId = "user-2";
		again();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByTestId("sign-in-card")).toBeNull();
	});

	it("does not offer to cancel what is already on its way to the agent", async () => {
		renderSignIns({ state: "open" }, { close: { state: "loading" } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByRole("button", { name: "Cancel" })).toBeNull();
		await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
		expect(steps()).toEqual([{ action: "close" }]);
	});

	it("says so when Cancel came too late", async () => {
		renderSignIns({ state: "saving" }, { close: { state: "signed_in", saved: true } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		const dialog = await screen.findByRole("dialog", { name: "The agent already has this sign-in" });
		expect(dialog).toHaveTextContent("It is also saved for your next sessions.");
		await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("shows on the card that Cancel failed, and still says so once the agent has the sign-in", async () => {
		renderSignIns({ state: "saving" });
		cloud.stepSessionSignIn.mockRejectedValue(new Error("offline"));
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(await within(await screen.findByTestId("sign-in-card")).findByRole("alert")).toBeVisible();
		expect(screen.queryByRole("dialog")).toBeNull();
		server = { ...server, state: "signed_in" };
		expect(await screen.findByRole("dialog", { name: "The agent already has this sign-in" }, { timeout: 4_500 })).toBeVisible();
	});

	it.each(["asked", "saving"] as const)("says so when Not now came too late, on a card that was %s", async (state) => {
		renderSignIns({ state });
		cloud.stepSessionSignIn.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			server = { ...server, state: "loading" };
			throw new Error("conflict");
		});
		await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
		expect(await screen.findByRole("dialog", { name: "The agent already has this sign-in" })).toBeVisible();
		expect(steps()).toEqual([{ action: "decline" }]);
	});

	it("keeps the window and the Save tick when Done fails", async () => {
		renderSignIns({ state: "open" });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("checkbox", { name: "Save for next time" }));
		cloud.stepSessionSignIn.mockRejectedValueOnce(new Error("offline"));
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(screen.getByTestId("sign-in-screen")).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(steps()).toEqual([1, 2].map(() => ({ action: "finish", windowId: "window-1", save: true }))));
	});

	it("keeps the open window when reading the list again fails", async () => {
		const again = renderSignIns({ state: "open" });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		cloud.listSessionSignIns.mockClear();
		cloud.listSessionSignIns.mockRejectedValue(new Error("offline"));
		again("2");
		await waitFor(() => expect(cloud.listSessionSignIns).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.getByTestId("sign-in-screen")).toBeVisible();
	});

	it("stops sending the person to their browser once the sign-in there failed", async () => {
		const again = renderSignIns({}, {}, true);
		cloud.createSignInLink.mockResolvedValue({ url: "https://cloud.test/sign-in/link-1", expiresAt: "" });
		await userEvent.click(await screen.findByRole("button", { name: "Authorize acme.test" }));
		expect(await screen.findByText(/Go on in your browser/)).toBeVisible();
		server = { ...server, problem: "timed_out", updatedAt: "2026-01-01T00:10:00Z" };
		again("2");
		expect(await screen.findByText("The window closed because nobody used it.")).toBeVisible();
		expect(screen.queryByText(/Go on in your browser/)).toBeNull();
	});

	it("asks for nothing without a version, as for anyone but the session's starter", async () => {
		render(<QueryClientProvider client={new QueryClient()}><SessionSignIns orgId="org-1" sessionId="s-1" /></QueryClientProvider>);
		await Promise.resolve();
		expect(cloud.listSessionSignIns).not.toHaveBeenCalled();
	});

	it("saves only when the person ticks it", async () => {
		renderSignIns({}, { open: { state: "open" }, finish: { state: "loading" } });
		const card = await screen.findByTestId("sign-in-card");
		expect(card).toHaveTextContent("The agent says: “I need to read the invoices”");
		await userEvent.click(within(card).getByRole("button", { name: "Sign in" }));
		await screen.findByTestId("sign-in-screen");
		expect(screen.getByRole("dialog")).toHaveTextContent("the agent can use acme.test as you");
		expect(screen.getByRole("checkbox", { name: "Save for next time" })).not.toBeChecked();
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(steps()).toEqual([{ action: "open" }, { action: "finish", windowId: "window-1", save: false }]));
	});

	it("opens a fresh link in the person's browser, and keeps the window here as another way", async () => {
		renderSignIns({ kind: "command", name: "gh auth login" }, { open: { state: "open" } }, true);
		cloud.createSignInLink.mockImplementation(async () => ({ url: `https://cloud.test/sign-in/link-${cloud.createSignInLink.mock.calls.length}`, expiresAt: "" }));
		const authorize = await screen.findByRole("button", { name: "Authorize gh" });
		await userEvent.click(authorize);
		await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://cloud.test/sign-in/link-1"));
		expect(await screen.findByText(/Go on in your browser/)).toBeVisible();
		await userEvent.click(authorize);
		await waitFor(() => expect(openExternal).toHaveBeenLastCalledWith("https://cloud.test/sign-in/link-2"));
		expect(steps()).toEqual([]);
		await userEvent.click(screen.getByRole("button", { name: "Sign in here" }));
		await screen.findByTestId("sign-in-screen");
	});

	it.each(["https://cloud.test.evil.example/sign-in/a", "https://cloud.test/sign-in/a/../../app", "javascript:alert(1)"])("never opens a link that is not the control plane's own: %s", async (url) => {
		renderSignIns({}, {}, true);
		cloud.createSignInLink.mockResolvedValue({ url, expiresAt: "" });
		await userEvent.click(await screen.findByRole("button", { name: "Authorize acme.test" }));
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(openExternal).not.toHaveBeenCalled();
	});

	it("says why the window is still open after Done", async () => {
		renderSignIns({ state: "open" }, { finish: { state: "open", problem: "nothing_found" } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "Done" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was signed in when you pressed Done.");
	});

	it.each([
		["Escape", () => userEvent.keyboard("{Escape}"), "close"],
		["the yes", () => userEvent.click(screen.getByRole("button", { name: "Give it for this session" })), "allow"],
	])("gives a sign-in that keeps the password only on an explicit yes: %s", async (_name, answer, action) => {
		renderSignIns({ state: "checking", notSaved: "keeps_password" }, { close: { state: "asked" }, allow: { state: "loading" } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		expect(await screen.findByRole("dialog")).toHaveTextContent("where the agent could read it");
		expect(screen.queryByTestId("sign-in-screen")).toBeNull();
		await answer();
		await waitFor(() => expect(steps()).toEqual([expect.objectContaining({ action })]));
	});

	it("drops the question about a kept password once another window has taken its place", async () => {
		renderSignIns({ state: "checking", notSaved: "keeps_password" });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		expect(await screen.findByRole("dialog")).toHaveTextContent("where the agent could read it");
		server = { ...server, windowId: "window-2" };
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4_500 });
		expect(steps()).toEqual([]);
	});

	it("takes no yes to the saved copy while the window shows nothing", async () => {
		renderSignIns({ state: "checking" }, { check: { state: "loading" } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		const yes = await screen.findByRole("button", { name: "Yes, save it" });
		expect(yes).toBeDisabled();
		await userEvent.click(screen.getByTestId("sign-in-screen"));
		await userEvent.click(yes);
		await waitFor(() => expect(steps()).toEqual([{ action: "check", windowId: "window-1", signedIn: true }]));
	});

	it("lets the person keep nothing at the check", async () => {
		renderSignIns({ state: "checking" }, { close: { state: "asked" } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(steps()).toEqual([{ action: "close" }]);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("never calls the window of a program the agent could change private, and shows it only after a yes", async () => {
		renderSignIns({ state: "asked", kind: "app", warnings: ["untrusted_program"] }, { open: { state: "open" } });
		expect(await screen.findByTestId("sign-in-card")).not.toHaveTextContent(/private/i);
		await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveTextContent("it can read what you type into it");
		expect(screen.queryByTestId("sign-in-screen")).toBeNull();
		await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
		expect(await screen.findByTestId("sign-in-screen")).toBeVisible();
		expect(dialog).toHaveTextContent("it can read what you type into it");
		expect(dialog).not.toHaveTextContent(/private|Type a password only here/i);
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
	});

	it("says at once that a sign-in can't be saved", async () => {
		renderSignIns({ state: "checking" }, { check: { state: "signed_in", notSaved: "signed_out" } });
		await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "I'm signed out" }));
		expect(await screen.findByRole("dialog", { name: "This one can't be saved" })).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "OK" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(steps()).toEqual([{ action: "check", windowId: "window-1", signedIn: false }]);
	});
});

describe("DesktopKeys.type", () => {
	const press = (key: string, code: string, held: Partial<Record<"ctrlKey" | "altKey" | "metaKey", boolean>> = {}, altGraph = false) =>
		({ key, code, repeat: false, ctrlKey: false, altKey: false, metaKey: false, ...held, getModifierState: () => altGraph });

	it("types what the person's own keyboard says, whatever is held to get it", () => {
		const keys = new DesktopKeys();
		const sent: unknown[] = [];
		const send = (message: Record<string, unknown>) => void sent.push(message);
		keys.down(press("Shift", "ShiftLeft"), send);
		expect(keys.type(press("/", "Digit7"), send)).toBe(true);
		expect(sent).toEqual([
			{ type: "key", key: "Shift", down: true },
			{ type: "key", key: "Shift", down: false },
			{ type: "paste", text: "/" },
			{ type: "key", key: "Shift", down: true },
		]);
		expect(keys.type(press("@", "KeyQ", { ctrlKey: true, altKey: true }, true), send)).toBe(true);
		expect(keys.type(press("a", "KeyA", { ctrlKey: true }), send)).toBe(false);
		expect(keys.type(press("Tab", "Tab"), send)).toBe(false);
	});
});
