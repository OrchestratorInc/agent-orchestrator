import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalMode, PendingApproval } from "../../lib/approvals";

const api = vi.hoisted(() => ({
	mode: "risky" as string,
	setApprovalMode: vi.fn(),
	/** When set, policy reads wait for this instead of answering at once. */
	gate: undefined as Promise<void> | undefined,
	reads: 0,
}));

vi.mock("../../lib/approvals", () => ({
	fetchApprovalPolicy: async () => {
		api.reads++;
		const mode = api.mode;
		if (api.gate) await api.gate;
		return { mode, defaultMode: "risky", sites: [] };
	},
	setApprovalMode: api.setApprovalMode,
}));

import { ApprovalAllowButton } from "./ApprovalAllowButton";
import { useSessionApprovalMode } from "./ApprovalModeMenu";

function request(overrides: Partial<PendingApproval> = {}): PendingApproval {
	return {
		id: "a", kind: "browser-action", sessionId: "ao-1", site: "https://shop.example", action: 'Click "Pay"', category: "payment",
		reason: "reads like a payment", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 90_000).toISOString(),
		...overrides,
	} as PendingApproval;
}

async function openMenu() {
	const trigger = await screen.findByRole("button", { name: "More approval options" });
	fireEvent.keyDown(trigger, { key: "ArrowDown" });
	return screen.findByRole("menu");
}

describe("ApprovalAllowButton", () => {
	beforeEach(() => {
		api.mode = "risky";
		api.gate = undefined;
		api.reads = 0;
		api.setApprovalMode.mockReset();
		api.setApprovalMode.mockImplementation(async (_session: string, mode: ApprovalMode) => {
			api.mode = mode;
			return { mode, defaultMode: "risky", sites: [] };
		});
	});

	it("lists the site rule, then this session's mode on one row", async () => {
		render(<ApprovalAllowButton request={request()} onDecide={vi.fn()} busy={false} />);
		await openMenu();
		const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
		expect(items).toEqual(["Always allow on shop.example", expect.stringMatching(/^This session\s*Risky actions$/)]);
		expect(screen.getByRole("separator")).toBeInTheDocument();
	});

	it("offers no session mode for a Cloud request, and never reads the local policy", async () => {
		render(<ApprovalAllowButton request={request({ cloud: { baseUrl: "https://cloud.example", orgId: "org-1" } })} onDecide={vi.fn()} busy={false} />);
		await openMenu();
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Always allow on shop.example"]);
		expect(api.reads).toBe(0);
		expect(api.setApprovalMode).not.toHaveBeenCalled();
	});

	it("opens the session options with one-line hints and checks the current one", async () => {
		api.mode = "every-submit";
		render(<ApprovalAllowButton request={request()} onDecide={vi.fn()} busy={false} />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /This session\s*Every submission/ }));
		const options = screen.getAllByRole("menuitem").slice(1);
		expect(options.map((item) => item.textContent)).toEqual([
			"Ask for risky actionsPayments, messages, posts, deletes, account changes",
			"Ask before every form submissionRisky actions plus every form",
			"Don't ask againAlso approves this action",
		]);
		expect(options.map((item) => Boolean(item.querySelector("svg")))).toEqual([false, true, false]);
	});

	it("re-reads the session's mode before the menu opens, so a change made elsewhere shows", async () => {
		render(<ApprovalAllowButton request={request()} onDecide={vi.fn()} busy={false} />);
		const trigger = await screen.findByRole("button", { name: "More approval options" });
		// Changed from the Browser panel while this prompt waits.
		api.mode = "off";
		fireEvent.pointerEnter(trigger);
		fireEvent.keyDown(trigger, { key: "ArrowDown" });
		expect(await screen.findByRole("menuitem", { name: /This session\s*Don't ask/ })).toBeInTheDocument();
	});

	it("a read that started before a save cannot put back the older mode", async () => {
		const { result } = renderHook(() => useSessionApprovalMode("ao-1"));
		await waitFor(() => expect(result.current.mode).toBe("risky"));
		// A refresh starts reading "risky" but answers only after the save.
		let release = () => {};
		api.gate = new Promise<void>((resolve) => (release = resolve));
		act(() => result.current.refresh());
		await act(async () => {
			await result.current.choose("every-submit");
		});
		expect(result.current.mode).toBe("every-submit");
		api.mode = "risky"; // what the stale read saw
		await act(async () => {
			release();
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(result.current.mode).toBe("every-submit");
	});

	it("a read that starts while a save is pending cannot hide the saved mode", async () => {
		const { result } = renderHook(() => useSessionApprovalMode("ao-1"));
		await waitFor(() => expect(result.current.mode).toBe("risky"));
		let finishSave = () => {};
		api.setApprovalMode.mockImplementationOnce(
			(_session: string, mode: ApprovalMode) =>
				new Promise((resolve) => (finishSave = () => resolve({ mode, defaultMode: "risky", sites: [] }))),
		);
		let saving!: Promise<unknown>;
		act(() => {
			saving = result.current.choose("every-submit");
		});
		// A refresh starts mid-save and answers with the old mode, both before and after the save lands.
		let release = () => {};
		api.gate = new Promise<void>((resolve) => (release = resolve));
		act(() => result.current.refresh());
		await act(async () => {
			finishSave();
			await saving;
		});
		expect(result.current.mode).toBe("every-submit");
		await act(async () => {
			release();
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(result.current.mode).toBe("every-submit");
	});

	it("a later save that fails does not hide an earlier one that succeeded", async () => {
		const { result } = renderHook(() => useSessionApprovalMode("ao-1"));
		await waitFor(() => expect(result.current.mode).toBe("risky"));
		let finishFirst = () => {};
		api.setApprovalMode
			.mockImplementationOnce(
				(_session: string, mode: ApprovalMode) =>
					new Promise((resolve) => (finishFirst = () => resolve({ mode, defaultMode: "risky", sites: [] }))),
			)
			.mockImplementationOnce(async () => {
				throw new Error("offline");
			});
		let first!: Promise<unknown>;
		await act(async () => {
			first = result.current.choose("every-submit");
			await result.current.choose("off");
		});
		await act(async () => {
			finishFirst();
			await first;
		});
		expect(result.current.mode).toBe("every-submit");
	});

	it("'Don't ask again' turns this session's approvals off and approves the waiting action", async () => {
		const onDecide = vi.fn();
		render(<ApprovalAllowButton request={request()} onDecide={onDecide} busy={false} />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /This session/ }));
		fireEvent.click(screen.getByRole("menuitem", { name: /Don't ask again/ }));
		await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-once"));
		expect(api.setApprovalMode).toHaveBeenCalledWith("ao-1", "off", undefined, undefined);
	});

	it("'Don't ask again' with 'Always allow' ticked also saves the site rule", async () => {
		const onDecide = vi.fn();
		render(<ApprovalAllowButton request={request()} onDecide={onDecide} busy={false} siteRuleInMenu={false} always />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /This session/ }));
		fireEvent.click(screen.getByRole("menuitem", { name: /Don't ask again/ }));
		await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-site"));
		expect(onDecide).not.toHaveBeenCalledWith("allow-once");
	});

	it("a stricter mode is saved but leaves the waiting action for the user", async () => {
		const onDecide = vi.fn();
		render(<ApprovalAllowButton request={request()} onDecide={onDecide} busy={false} />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /This session/ }));
		fireEvent.click(screen.getByRole("menuitem", { name: /Ask before every form submission/ }));
		await waitFor(() => expect(api.setApprovalMode).toHaveBeenCalledWith("ao-1", "every-submit", undefined, undefined));
		expect(onDecide).not.toHaveBeenCalled();
	});

	it("names an unreadable-click rule for what it covers", async () => {
		const onDecide = vi.fn();
		render(<ApprovalAllowButton request={request({ category: "unidentified" })} onDecide={onDecide} busy={false} />);
		await openMenu();
		fireEvent.click(screen.getByRole("menuitem", { name: "Always allow unreadable actions on shop.example" }));
		expect(onDecide).toHaveBeenCalledWith("allow-site");
	});

	it("offers no site rule for a page script, only the session row", async () => {
		render(<ApprovalAllowButton request={request({ category: "script" })} onDecide={vi.fn()} busy={false} />);
		await openMenu();
		expect(screen.queryByText(/Always allow/)).not.toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /This session/ })).toBeInTheDocument();
	});

	it("shows no session rows on a saved-login prompt", async () => {
		render(<ApprovalAllowButton request={request({ kind: "credential-use", category: "credential" })} onDecide={vi.fn()} busy={false} />);
		await openMenu();
		expect(screen.queryByText("This session")).not.toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Always allow on shop.example" })).toBeInTheDocument();
	});
});
