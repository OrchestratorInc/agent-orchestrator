import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAccount, AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { nearLimitWindow, UsageLimitApproaching } from "./UsageLimitApproaching";

type Agent = { id: string; installation: { state: string }; authentication: { state: string } };
const readiness = vi.hoisted(() => ({ agents: undefined as Agent[] | undefined }));
const hostSettings = vi.hoisted(() => ({ value: undefined as { limitAgentFallbacks?: string[] } | undefined }));
vi.mock("../../hooks/useAgentReadinessQuery", () => ({
	useAgentReadinessQuery: () => ({ data: readiness.agents ? { agents: readiness.agents } : undefined }),
}));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: hostSettings.value }) }));

const now = new Date("2026-12-17T12:00:00Z");
const later = new Date(now.getTime() + 2 * 3_600_000).toISOString();
const agent = (id: string): Agent => ({ id, installation: { state: "installed" }, authentication: { state: "authorized" } });
const limitWindow = (id: string, usedPercent: number, resetsAt: string | null = later): AgentAccountLimitWindow =>
	({ id, label: id, usedPercent, resetsAt });
const account = (...windows: AgentAccountLimitWindow[]) =>
	({ id: "acct-1", limits: { fetchedAt: now.toISOString(), windows } }) as unknown as AgentAccount;
const band = () => screen.queryByTestId("nudge-composer-band");

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	readiness.agents = [agent("claude-code"), agent("codex"), agent("cursor")];
	hostSettings.value = { limitAgentFallbacks: [] };
});

afterEach(() => vi.useRealTimers());

describe("nearLimitWindow", () => {
	it("picks the fullest window near its limit, not one at it or past its reset", () => {
		const past = new Date(now.getTime() - 60_000).toISOString();
		expect(nearLimitWindow(account(limitWindow("five-hour", 91), limitWindow("weekly", 96)), now)?.id).toBe("weekly");
		expect(nearLimitWindow(account(limitWindow("five-hour", 89)), now)).toBeUndefined();
		expect(nearLimitWindow(account(limitWindow("five-hour", 100)), now)).toBeUndefined();
		expect(nearLimitWindow(account(limitWindow("five-hour", 95, past)), now)).toBeUndefined();
		expect(nearLimitWindow(account(limitWindow("five-hour", 95, null)), now)?.id).toBe("five-hour");
		expect(nearLimitWindow(undefined, now)).toBeUndefined();
	});
});

describe("UsageLimitApproaching", () => {
	it("says nothing while the account has room", () => {
		render(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("five-hour", 40))} onPick={vi.fn()} />);
		expect(band()).not.toBeInTheDocument();
	});

	it("offers another agent now when no fallback agent is set", () => {
		const onPick = vi.fn();
		render(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("five-hour", 92))} onPick={onPick} />);

		expect(band()).toHaveTextContent("Claude Code has used 92% of its usage limit, which resets");
		expect(band()).toHaveTextContent("No fallback agent is set, so this chat will stop at the limit.");
		fireEvent.click(screen.getByRole("button", { name: "Use Codex" }));
		expect(onPick).toHaveBeenCalledWith("codex");
		expect(screen.getByRole("button", { name: "Switch automatically next time" })).toBeInTheDocument();
	});

	it("lists the fallback agents in order without promising one that may be passed over", () => {
		readiness.agents = [agent("claude-code"), agent("codex"), { ...agent("cursor"), authentication: { state: "unauthorized" } }];
		hostSettings.value = { limitAgentFallbacks: ["claude-code", "cursor", "codex"] };
		render(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("five-hour", 92))} onPick={vi.fn()} />);

		expect(band()).toHaveTextContent("If it runs out, AO tries your fallback agents in order: Cursor, Codex.");
		expect(screen.queryByRole("button", { name: /^Use / })).not.toBeInTheDocument();
	});

	it("stays dismissed for the window it warned about", () => {
		const view = render(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("five-hour", 92))} onPick={vi.fn()} />);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(band()).not.toBeInTheDocument();

		view.rerender(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("five-hour", 97))} onPick={vi.fn()} />);
		expect(band()).not.toBeInTheDocument();

		view.rerender(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("weekly", 93))} onPick={vi.fn()} />);
		expect(band()).toBeInTheDocument();
	});
});
