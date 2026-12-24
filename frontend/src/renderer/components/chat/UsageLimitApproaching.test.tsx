import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAccount, AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { nearLimitWindow, UsageLimitApproaching } from "./UsageLimitApproaching";

type Agent = { id: string; installation: { state: string }; authentication: { state: string } };
const readiness = vi.hoisted(() => ({ agents: undefined as Agent[] | undefined }));
const hostSettings = vi.hoisted(() => ({ value: undefined as { limitAgentFallbacks?: string[]; accountHandoff?: boolean } | undefined }));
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
		expect(nearLimitWindow(account(limitWindow("five-hour", 91), limitWindow("weekly", 96)), undefined, now)?.id).toBe("weekly");
		expect(nearLimitWindow(account(limitWindow("five-hour", 89)), undefined, now)).toBeUndefined();
		expect(nearLimitWindow(account(limitWindow("five-hour", 100)), undefined, now)).toBeUndefined();
		expect(nearLimitWindow(account(limitWindow("five-hour", 95, past)), undefined, now)).toBeUndefined();
		expect(nearLimitWindow(account(limitWindow("five-hour", 95, null)), undefined, now)?.id).toBe("five-hour");
		expect(nearLimitWindow(undefined, undefined, now)).toBeUndefined();
	});
});

describe("nearLimitWindow for this chat", () => {
	const sonnet = { ...limitWindow("seven_day_sonnet", 92), scope: "sonnet" };

	it("leaves out another model's window", () => {
		expect(nearLimitWindow(account(sonnet), "claude-opus-5", now)).toBeUndefined();
		expect(nearLimitWindow(account(sonnet), undefined, now)).toBeUndefined();
		expect(nearLimitWindow(account(sonnet), "claude-sonnet-5", now)?.id).toBe("seven_day_sonnet");
		expect(nearLimitWindow(account({ ...sonnet, scope: "Gemini 3 Pro & Flash" }), "gemini-3-pro-high", now)?.id).toBe("seven_day_sonnet");
	});

	it("tells a Codex model from a longer-named one, and still matches a short Claude name", () => {
		const spark = { ...limitWindow("spark", 92), scope: "GPT-5.3-Codex-Spark" };
		const codex = { ...account(spark), provider: "codex" } as AgentAccount;
		expect(nearLimitWindow(codex, "gpt-5.3-codex", now)).toBeUndefined();
		expect(nearLimitWindow(codex, "gpt-5.3-codex-spark", now)?.id).toBe("spark");
		const claude = { ...account({ ...sonnet, scope: "Claude Sonnet 5" }), provider: "claude" } as AgentAccount;
		expect(nearLimitWindow(claude, "sonnet", now)?.id).toBe("seven_day_sonnet");
	});

	it("finds nothing while extra usage can carry the chat past its limit", () => {
		const extra = { id: "acct-1", limits: { fetchedAt: now.toISOString(), windows: [limitWindow("five-hour", 95)], extraUsage: { enabled: true } } } as unknown as AgentAccount;
		expect(nearLimitWindow(extra, undefined, now)).toBeUndefined();
	});
});

describe("UsageLimitApproaching", () => {
	it("says another account is tried first when account handoff is on", () => {
		hostSettings.value = { limitAgentFallbacks: ["codex"], accountHandoff: true };
		render(<UsageLimitApproaching harness="claude-code" account={account(limitWindow("five-hour", 92))} onPick={vi.fn()} />);
		expect(band()).toHaveTextContent("Orchestrator first tries your other Claude Code accounts, then your fallback agents in order: Codex.");
	});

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

		expect(band()).toHaveTextContent("If it runs out, Orchestrator tries your fallback agents in order: Cursor, Codex.");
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
