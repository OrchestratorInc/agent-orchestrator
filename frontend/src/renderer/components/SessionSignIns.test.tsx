import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpSessionSignIn } from "../lib/cloud-cp/types";

const cloud = vi.hoisted(() => ({ listSessionSignIns: vi.fn(), stepSessionSignIn: vi.fn() }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: cloud, baseUrl: "https://cloud.test", ready: true }) }));
vi.mock("./SignInScreen", () => ({ SignInScreen: ({ onShown }: { onShown: (shown: boolean) => void }) => <button data-testid="sign-in-screen" onClick={() => onShown(true)} /> }));

import { DesktopKeys } from "../lib/desktop-stream";
import { SessionSignIns } from "./SessionSignIns";

let server: CloudCpSessionSignIn;

/** What the control plane moves to after each step of the person's. */
function renderSignIns(first: Partial<CloudCpSessionSignIn>, after: Partial<Record<string, Partial<CloudCpSessionSignIn>>> = {}) {
	server = {
		id: "in-1", kind: "website", name: "acme.test", reason: "I need to read the invoices", state: "asked", windowId: "window-1",
		warnings: [], saved: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...first,
	};
	cloud.listSessionSignIns.mockImplementation(async () => ({ signIns: [server] }));
	cloud.stepSessionSignIn.mockImplementation(async (_org: string, _session: string, _id: string, step: { action: string }) => {
		server = { ...server, ...after[step.action] };
		return server;
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<SessionSignIns orgId="org-1" sessionId="s-1" version="1" />
		</QueryClientProvider>,
	);
}

const steps = () => cloud.stepSessionSignIn.mock.calls.map((call) => call[3]);

describe("SessionSignIns", () => {
	beforeEach(() => vi.clearAllMocks());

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
