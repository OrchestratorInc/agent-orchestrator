import { expect, it } from "vitest";
import type { AgentAccount } from "../../hooks/useAgentAccounts";
import { subscriptions } from "./SidebarUsageSummary";

it("shows remote subscriptions, keeps distinct organizations and picks the latest matching reading", () => {
	const account: AgentAccount = {
		provider: "codex", email: "team@example.com", id: "device", device: true, default: true,
		signedIn: true, loggedIn: true, orgId: "one",
		limits: { fetchedAt: "2026-01-01T00:00:00Z", windows: [{ id: "five_hour", label: "5h", usedPercent: 12 }] },
	};
	const newer = { ...account, limits: { ...account.limits!, fetchedAt: "2026-01-01T00:02:00Z" } };
	const other = { ...account, id: "saved", orgId: "two" };
	const claude = { ...account, provider: "claude" as const };
	const rows = subscriptions([
		{ label: "PC", accounts: [account, other, { ...claude, signedIn: false, limits: undefined }] },
		{ label: "Linux", accounts: [newer, claude] },
	]);
	expect(rows).toEqual([
		{ label: "Linux", account: newer },
		{ label: "PC", account: other },
		{ label: "Linux", account: claude },
	]);
});
