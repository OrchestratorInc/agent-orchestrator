import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudSignInLinkResult, CloudSignInState } from "../../shared/cloud-sign-in";

const telemetry = vi.hoisted(() => ({
	captureRendererEvent: vi.fn(async (_event: string, _properties?: Record<string, unknown>) => true),
	hashedTelemetryID: vi.fn(async (value: string) => value),
	setCloudTelemetryContext: vi.fn(),
}));
vi.mock("../lib/telemetry", () => telemetry);

import { aoBridge } from "../lib/bridge";
import { CloudSignInLinkPrompt, LINK_PROMPT_DELAY_MS, SIGN_IN_WAIT_LIMIT_MS } from "./CloudSignInLinkPrompt";

const LINK = "ao-app://callback?code=code_123&state=state_123";
let emit: ((state: CloudSignInState) => void) | undefined;
let complete: ReturnType<typeof vi.fn<(text: string) => Promise<CloudSignInLinkResult>>>;

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	telemetry.captureRendererEvent.mockClear();
	vi.spyOn(aoBridge.cloud, "onSignInState").mockImplementation((listener) => {
		emit = listener;
		return () => undefined;
	});
	complete = vi.fn<(text: string) => Promise<CloudSignInLinkResult>>(async () => ({ ok: true }));
	vi.spyOn(aoBridge.cloud, "completeSignInLink").mockImplementation(complete);
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const events = (name: string) => telemetry.captureRendererEvent.mock.calls.filter(([event]) => event === name).map(([, properties]) => properties);

async function waitForBrowser(ms: number) {
	await act(async () => {
		vi.advanceTimersByTime(ms);
	});
}

function startSignIn() {
	render(<CloudSignInLinkPrompt />);
	act(() => emit?.({ phase: "waiting", startedAt: Date.now() }));
}

describe("CloudSignInLinkPrompt", () => {
	it("stays out of the way while the browser has time to hand the sign-in back", async () => {
		startSignIn();
		await waitForBrowser(LINK_PROMPT_DELAY_MS - 1_000);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(events("ao.renderer.cloud_sign_in_started")).toEqual([{}]);
	});

	it("never appears when the hand-off works", async () => {
		startSignIn();
		await waitForBrowser(5_000);
		act(() => emit?.({ phase: "completed" }));
		await waitForBrowser(LINK_PROMPT_DELAY_MS);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("offers to finish with the pasted link once the sign-in has waited, and closes when it signs in", async () => {
		startSignIn();
		await waitForBrowser(LINK_PROMPT_DELAY_MS);
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveAccessibleName("Finish signing in");
		expect(screen.getByText(/Right-click "Return to Agent Orchestrator"/)).toBeInTheDocument();
		expect(events("ao.renderer.cloud_sign_in_link_prompt_shown")).toEqual([{}]);

		const finish = screen.getByRole("button", { name: "Finish sign-in" });
		expect(finish).toBeDisabled();
		fireEvent.change(screen.getByRole("textbox", { name: "Sign-in link" }), { target: { value: ` ${LINK} ` } });
		fireEvent.click(finish);

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(complete).toHaveBeenCalledWith(` ${LINK} `);
		expect(events("ao.renderer.cloud_sign_in_link_submitted")).toEqual([{ result: "completed" }]);
	});

	it.each([
		["invalid_link", /isn't a sign-in link/],
		["expired", /has expired/],
		["unverified", /earlier sign-in/],
		["network", /couldn't reach the sign-in service/],
	] as const)("explains a %s link and keeps the prompt open", async (reason, message) => {
		complete.mockResolvedValue({ ok: false, reason });
		startSignIn();
		await waitForBrowser(LINK_PROMPT_DELAY_MS);
		fireEvent.change(await screen.findByRole("textbox", { name: "Sign-in link" }), { target: { value: "https://orchestrator.inc/app/auth/return/" } });
		fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(message);
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(events("ao.renderer.cloud_sign_in_link_submitted")).toEqual([{ result: reason }]);
		// The failure main reports for the pasted link leaves the explanation on screen.
		act(() => emit?.({ phase: "failed", reason: "unverified" }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("closes on Cancel", async () => {
		startSignIn();
		await waitForBrowser(LINK_PROMPT_DELAY_MS);
		fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("stops offering once any return link would have expired", async () => {
		startSignIn();
		await waitForBrowser(LINK_PROMPT_DELAY_MS);
		await screen.findByRole("dialog");
		await waitForBrowser(SIGN_IN_WAIT_LIMIT_MS);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("reports a failed sign-in by its fixed reason only", async () => {
		render(<CloudSignInLinkPrompt />);
		act(() => emit?.({ phase: "failed", reason: "expired" }));
		expect(events("ao.renderer.cloud_sign_in_failed")).toEqual([{ reason: "expired" }]);
	});
});
