import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));

import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { accountUsageAccessibilityLabel, agentAccountInitial, agentAccountLabel, agentAccountOptions, agentAccountPeakUsage, agentAccountProviderFor, agentAccountUsageSeverity, agentAccountUsageSummary, forgetAgentAccountHarnesses, getAgentAccounts, getSessionAgentAccount, moveSessionAgentAccount, oneRowPerLogin, useAgentAccounts } from "./agentAccounts";
import { delegateTask, spawnSession } from "./api";
import type { ServerConfig } from "./config";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cfg: ServerConfig = { host: "ao.test", httpPort: "3011", muxPort: "3011", secure: false, password: "secret12" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("agent account usage", () => {
	const now = Date.parse("2026-11-27T10:00:00Z");
	const limits = { windows: [
		{ id: "five_hour", label: "Session (5h)", usedPercent: 42.4 },
		{ id: "seven_day", label: "Weekly", usedPercent: 18 },
	] };

	it("names the avatar by email, then name, then provider", () => {
		expect(agentAccountInitial({ email: "prasad@x.dev", provider: "claude" })).toBe("P");
		expect(agentAccountInitial({ name: " work key", provider: "claude" })).toBe("W");
		expect(agentAccountInitial({ provider: "codex" })).toBe("C");
		// A leading emoji stays whole rather than half a surrogate pair.
		expect(agentAccountInitial({ name: "🚀 launch key", provider: "claude" })).toBe("🚀");
	});

	it("rings the fullest meter and says each one", () => {
		expect(agentAccountPeakUsage({ limits })).toBe(42.4);
		expect(agentAccountPeakUsage({})).toBeUndefined();
		expect(agentAccountPeakUsage({ limits: { windows: [] } })).toBeUndefined();
		expect(agentAccountUsageSummary({ limits }, now)).toBe("Session (5h) 42% · Weekly 18%");
		expect(agentAccountUsageSeverity(undefined)).toBe("normal");
		expect(agentAccountUsageSeverity(74.9)).toBe("normal");
		expect(agentAccountUsageSeverity(75)).toBe("warn");
		expect(agentAccountUsageSeverity(90)).toBe("critical");
	});

	it("names the account and its use for screen readers, or asks for one", () => {
		expect(accountUsageAccessibilityLabel("a@x.dev", { signedIn: true, limits })).toBe("Account, a@x.dev, 42% of usage limit used");
		expect(accountUsageAccessibilityLabel("a@x.dev", { signedIn: true })).toBe("Account, a@x.dev");
		// Signed out says so, not only through a dimmed letter.
		expect(accountUsageAccessibilityLabel("a@x.dev", { signedIn: false, limits })).toBe("Account, a@x.dev, signed out");
		expect(accountUsageAccessibilityLabel(undefined, undefined)).toBe("Account, choose an account");
	});

	it("says when a full meter frees up", () => {
		const full = { windows: [{ id: "five_hour", label: "Session (5h)", usedPercent: 100, resetsAt: "2026-11-27T12:30:00Z" }] };
		expect(agentAccountUsageSummary({ limits: full }, now)).toBe("Session (5h) full, resets in 3h");
	});

	it("offers logged-in keys and metered accounts without treating a different subscription login as usable", () => {
		const key = { id: "key", kind: "api_key", name: "Team", provider: "claude", signedIn: false, loggedIn: true, default: true };
		const rows = agentAccountOptions([
			key,
			{ ...key, id: "missing", loggedIn: false },
			{ ...key, id: "unknown", loggedIn: undefined },
			{ ...key, id: "metered", kind: "metered", name: "Console" },
			{ ...key, id: "missing-metered", kind: "metered", loggedIn: false },
			{ ...key, id: "subscription", kind: "subscription" },
			{ ...key, id: "token", kind: "setup_token" },
		]);
		expect(rows.filter((row) => !row.disabled).map((row) => row.title)).toEqual(["Team", "Console"]);
		expect(rows[0].detail).toBe("Default");
		expect(accountUsageAccessibilityLabel("Team", { ...key, limits })).toBe("Account, Team");
		expect(agentAccountOptions([{ ...key, kind: "setup_token", signedIn: true, loggedIn: undefined }])[0].disabled).toBe(false);
	});

	it("puts usage on each signed-in row, amber once a meter is nearly spent", () => {
		const options = agentAccountOptions([
			{ id: "c1", provider: "claude", email: "a@x.dev", signedIn: true, default: true, limits },
			{ id: "c2", provider: "claude", email: "b@x.dev", signedIn: true, default: false, limits: { windows: [{ id: "seven_day", label: "Weekly", usedPercent: 91 }] } },
			{ id: "c3", provider: "claude", email: "c@x.dev", signedIn: false, default: false, limits },
		], undefined, undefined, now);
		expect(options).toEqual([
			{ id: "c1", title: "a@x.dev", detail: "Default · Session (5h) 42% · Weekly 18%", disabled: false },
			{ id: "c2", title: "b@x.dev", detail: "Weekly 91%", disabled: false, warn: true },
			{ id: "c3", title: "c@x.dev", detail: "Signed out", disabled: true },
		]);
	});
});

describe("agent accounts on mobile", () => {
	beforeEach(() => { forgetAgentAccountHarnesses(); vi.stubGlobal("fetch", vi.fn()); });
	afterEach(() => vi.unstubAllGlobals());

	it("lists one provider's accounts and the one a session runs on", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(json({ accounts: [
				{ id: "c1", provider: "claude", email: "a@x.dev", signedIn: true, default: true },
				{ id: "x1", provider: "codex", signedIn: true, default: true },
				{ id: "c2", provider: "claude", signedIn: false, default: false },
			] }))
			.mockResolvedValueOnce(json({ claude: "c2", codex: "x1" }));
		const accounts = await getAgentAccounts(cfg, "claude-code");
		expect(agentAccountOptions(accounts)).toEqual([
			{ id: "c1", title: "a@x.dev", detail: "Default", disabled: false },
			{ id: "c2", title: "OAuth token", detail: "Signed out", disabled: true },
		]);
		expect(await getSessionAgentAccount(cfg, "ao 1", "claude")).toBe("c2");
		expect(vi.mocked(fetch).mock.calls[1][0]).toBe("http://ao.test:3011/api/v1/agents/accounts/sessions/ao%201");
	});

	// The daemon names each account's harness, so an agent it adds accounts
	// for needs no change here: agy today, any other one tomorrow.
	it("lists any harness's accounts by the harness the daemon names", async () => {
		const accounts = [
			{ id: "device-agy", provider: "agy", harness: "agy", device: true, signedIn: true, default: true },
			{ id: "device-gemini", provider: "gemini", harness: "gemini-cli", device: true, signedIn: true, default: true },
			{ id: "g2", provider: "gemini", harness: "gemini-cli", email: "g@x.dev", signedIn: true, default: false },
			{ id: "c1", provider: "claude", harness: "claude-code", email: "a@x.dev", signedIn: true, default: true },
		];
		vi.mocked(fetch).mockImplementation(async () => json({ accounts }));
		expect(agentAccountOptions(await getAgentAccounts(cfg, "agy"))).toEqual([{ id: "device-agy", title: "AGY CLI login", detail: "Default", disabled: false }]);
		expect(agentAccountOptions(await getAgentAccounts(cfg, "gemini-cli")).map((option) => option.title)).toEqual(["Gemini CLI login", "g@x.dev"]);
		// What the list said is what the phone goes by for this machine.
		expect(agentAccountProviderFor(cfg, "gemini-cli")).toBe("gemini");
		expect(agentAccountProviderFor(cfg, "opencode")).toBeNull();
		expect(agentAccountProviderFor({ ...cfg, host: "other.test" }, "opencode")).toBeUndefined();
	});

	it("reads an older daemon's accounts by their provider", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(json({ accounts: [
				{ id: "device-agy", provider: "agy", device: true, email: "me@gmail.com", signedIn: true, default: true },
				{ id: "x1", provider: "codex", signedIn: true, default: true },
			] }))
			.mockResolvedValueOnce(json({ codex: "x1", agy: "device-agy" }));
		expect((await getAgentAccounts(cfg, "agy")).map((account) => account.id)).toEqual(["device-agy"]);
		expect(await getSessionAgentAccount(cfg, "ao-1", "agy")).toBe("device-agy");
	});

	it("names a login with no email after its provider", () => {
		expect(agentAccountLabel({ id: "a", provider: "agy" }, [])).toBe("AGY CLI login");
		expect(agentAccountLabel({ id: "x", provider: "codex" }, [])).toBe("Codex CLI login");
		expect(agentAccountLabel({ id: "c", provider: "claude" }, [])).toBe("OAuth token");
		const twins = [
			{ id: "device-agy", provider: "agy", device: true, email: "me@gmail.com" },
			{ id: "a1", provider: "agy", email: "me@gmail.com" },
		];
		expect(agentAccountLabel(twins[0], twins)).toBe("me@gmail.com · AGY CLI login");
	});

	it("lists the CLI's login once when a saved account holds the same login", () => {
		const limits = { windows: [{ id: "five_hour", label: "Session (5h)", usedPercent: 19 }] };
		const accounts = [
			{ id: "device-claude", provider: "claude" as const, device: true, email: "a@x.dev", sameLoginAs: "c1", signedIn: true, default: true, limits },
			{ id: "c1", provider: "claude" as const, email: "a@x.dev", signedIn: true, default: false, limits },
			{ id: "c2", provider: "claude" as const, email: "b@x.dev", signedIn: true, default: false },
		];
		expect(agentAccountOptions(accounts, "device-claude").map((option) => [option.id, option.title])).toEqual([["device-claude", "a@x.dev"], ["c2", "b@x.dev"]]);
		expect(agentAccountOptions(accounts, "c1").map((option) => option.id)).toEqual(["c1", "c2"]);
		expect(agentAccountOptions(accounts).map((option) => option.id)).toEqual(["c1", "c2"]);
		expect(oneRowPerLogin(accounts, "c2").map((account) => account.id)).toEqual(["c1", "c2"]);
	});

	it("tells same-email accounts in different organizations apart", () => {
		const accounts = [
			{ id: "p", provider: "claude" as const, email: "a@x.dev", orgId: "org-personal-1", orgName: "Personal", signedIn: true, default: false },
			{ id: "t", provider: "claude" as const, email: "A@x.dev", orgId: "org-team-22", orgName: "Team", signedIn: true, default: false },
			{ id: "u", provider: "claude" as const, email: "b@x.dev", signedIn: true, default: false },
		];
		expect(agentAccountOptions(accounts).map((option) => option.title)).toEqual(["a@x.dev · Personal", "A@x.dev · Team", "b@x.dev"]);
		const sameName = [
			{ id: "1", provider: "claude" as const, email: "a@x.dev", orgId: "aaaaaaaa-1111", orgName: "Acme" },
			{ id: "2", provider: "claude" as const, email: "a@x.dev", orgId: "bbbbbbbb-2222", orgName: "Acme" },
		];
		expect(sameName.map((account) => agentAccountLabel(account, sameName))).toEqual(["a@x.dev · Acme · aaaaaaaa", "a@x.dev · Acme · bbbbbbbb"]);
	});

	it("moves a session, stopping its turn only when asked", async () => {
		vi.mocked(fetch).mockImplementation(async () => json({ transition: { id: "t1" } }, 202));
		await moveSessionAgentAccount(cfg, "ao-1", "c2", false);
		await moveSessionAgentAccount(cfg, "ao-1", "c2", true);
		const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => [init?.method, JSON.parse(String(init?.body))]);
		expect(bodies).toEqual([["PUT", { accountId: "c2" }], ["PUT", { accountId: "c2", stopTurn: true }]]);
	});

	it("starts a task on the picked account", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce(json({ session: { id: "w-1" } }, 201))
			.mockResolvedValueOnce(json({ workerId: "w-2" }, 202))
			.mockResolvedValueOnce(json({ session: { id: "w-2", projectId: "p-1" } }));
		await spawnSession(cfg, { harness: "codex", accountId: "x1" });
		await delegateTask(cfg, { projectId: "p-1", brief: "Fix it", agent: "codex", mode: "chat", accountId: "x2" });
		expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ accountId: "x1" });
		expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body))).toMatchObject({ accountId: "x2" });
	});
});

describe("useAgentAccounts", () => {
	beforeEach(() => { forgetAgentAccountHarnesses(); vi.useFakeTimers(); vi.stubGlobal("fetch", vi.fn()); });
	afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

	const mount = () => {
		let state!: ReturnType<typeof useAgentAccounts>;
		function Probe() {
			state = useAgentAccounts(cfg, "claude-code", "ao-1");
			return null;
		}
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(Probe)); });
		return { get: () => state, unmount: () => act(() => renderer.unmount()) };
	};

	// The connection drops on every app switch and comes back verified: the
	// accounts read a moment ago stay on screen, with nothing read again. On a
	// slow link the return's reads held up everything the chat needed.
	it("keeps recent account usage across resume and reads changed usage and login after expiry", async () => {
		let usedPercent = 45;
		let signedIn = true;
		vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("/sessions/")
			? json({ claude: "c1" })
			: json({ accounts: [{ id: "c1", provider: "claude", email: "a@x.dev", signedIn, default: true, limits: { windows: [{ label: "Week", usedPercent }] } }] }));
		let live: typeof cfg | null = cfg;
		let state!: ReturnType<typeof useAgentAccounts>;
		function Probe() { state = useAgentAccounts(live, "claude-code", "ao-1"); return null; }
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(Probe)); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(state.current).toBe("c1");
		const reads = vi.mocked(fetch).mock.calls.length;
		live = null;
		act(() => { renderer.update(createElement(Probe)); });
		live = { ...cfg };
		act(() => { renderer.update(createElement(Probe)); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(vi.mocked(fetch).mock.calls.length).toBe(reads);
		expect(state.current).toBe("c1");
		expect(state.accounts.map((account) => account.id)).toEqual(["c1"]);
		expect(agentAccountPeakUsage(state.accounts[0])).toBe(45);
		usedPercent = 67;
		signedIn = false;
		live = null;
		act(() => { renderer.update(createElement(Probe)); });
		await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
		live = { ...cfg };
		act(() => { renderer.update(createElement(Probe)); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(vi.mocked(fetch).mock.calls.length).toBe(reads + 2);
		expect(agentAccountPeakUsage(state.accounts[0])).toBe(67);
		expect(agentAccountOptions(state.accounts)[0]).toMatchObject({ disabled: true, detail: "Signed out" });
		act(() => renderer.unmount());
	});

	it("loads again after a failed first read, with the same config", async () => {
		let down = true;
		vi.mocked(fetch).mockImplementation(async (url) => {
			if (down) throw new TypeError("Network request failed");
			return String(url).includes("/sessions/")
				? json({ claude: "c1" })
				: json({ accounts: [{ id: "c1", provider: "claude", email: "a@x.dev", signedIn: true, default: true }] });
		});
		const probe = mount();
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(probe.get().accounts).toEqual([]);
		down = false;
		await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
		expect(probe.get().accounts.map((account) => account.id)).toEqual(["c1"]);
		expect(probe.get().current).toBe("c1");
		probe.unmount();
	});

	it("reads a move made elsewhere when asked again, while still mounted", async () => {
		let bound = "c1";
		vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("/sessions/")
			? json({ claude: bound })
			: json({ accounts: [
				{ id: "c1", provider: "claude", email: "a@x.dev", signedIn: true, default: true },
				{ id: "c2", provider: "claude", email: "b@x.dev", signedIn: true, default: false },
			] }));
		const probe = mount();
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(probe.get().current).toBe("c1");
		bound = "c2";
		await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
		expect(probe.get().current).toBe("c1");
		let fresh: Awaited<ReturnType<ReturnType<typeof useAgentAccounts>["reload"]>>;
		await act(async () => { fresh = await probe.get().reload(); });
		expect(fresh!.current).toBe("c2");
		expect(probe.get().current).toBe("c2");
		probe.unmount();
	});

	it("keeps the newer binding when an earlier reload lands after it", async () => {
		const bindings: ((id: string) => void)[] = [];
		vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("/sessions/")
			? json({ claude: await new Promise<string>((resolve) => { bindings.push(resolve); }) })
			: json({ accounts: [
				{ id: "c1", provider: "claude", email: "a@x.dev", signedIn: true, default: true },
				{ id: "c2", provider: "claude", email: "b@x.dev", signedIn: true, default: false },
			] }));
		const land = (index: number, id: string) => act(async () => { bindings[index](id); await vi.advanceTimersByTimeAsync(0); });
		const probe = mount();
		await land(0, "c1");
		expect(probe.get().current).toBe("c1");
		const older = probe.get().reload();
		const newer = probe.get().reload();
		// Both land before the next render.
		await act(async () => {
			bindings[2]("c2");
			await vi.advanceTimersByTimeAsync(0);
			bindings[1]("c1");
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(probe.get().current).toBe("c2");
		expect([(await older)?.current, (await newer)?.current]).toEqual(["c2", "c2"]);
		probe.unmount();
	});

	it.each(["codex", "claude-code"])("drops a reload after Claude → Codex and finishing on %s", async (finish) => {
		// The Claude list answers at once; a reload's list waits on `releaseLate`.
		let releaseLate!: () => void;
		let holdNext = false;
		vi.mocked(fetch).mockImplementation(async (url) => {
			if (String(url).includes("/sessions/")) return json({});
			const body = { accounts: [
				{ id: "c1", provider: "claude", email: "a@x.dev", signedIn: true, default: true },
				{ id: "x1", provider: "codex", email: "b@x.dev", signedIn: true, default: true },
			] };
			if (!holdNext) return json(body);
			holdNext = false;
			await new Promise<void>((resolve) => { releaseLate = resolve; });
			return json({ accounts: [{ id: "c-late", provider: "claude", email: "late@x.dev", signedIn: true, default: true }] });
		});
		let state!: ReturnType<typeof useAgentAccounts>;
		const seen: string[][] = [];
		function Probe({ harness }: { harness: string }) {
			state = useAgentAccounts(cfg, harness);
			seen.push(state.accounts.map((account) => account.id));
			return null;
		}
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(Probe, { harness: "claude-code" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(state.accounts.map((account) => account.id)).toEqual(["c1"]);
		// The avatar's tap starts a reload on Claude, which hangs.
		holdNext = true;
		let late: Promise<unknown> | undefined;
		act(() => { late = state.reload(); });
		// Switching to Codex shows no Claude account, not even for one render.
		seen.length = 0;
		act(() => renderer.update(createElement(Probe, { harness: "codex" })));
		expect(seen[0]).toEqual([]);
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(state.accounts.map((account) => account.id)).toEqual(["x1"]);
		if (finish === "claude-code") {
			await act(async () => renderer.update(createElement(Probe, { harness: finish })));
		}
		await act(async () => { releaseLate(); await vi.advanceTimersByTimeAsync(0); });
		await expect(late).resolves.toBeUndefined();
		expect(agentAccountProviderFor(cfg, "codex")).toBe("codex");
		expect(state.accounts.map((account) => account.id)).toEqual([finish === "codex" ? "x1" : "c1"]);
		act(() => renderer.unmount());
	});

	it("keeps a late paired usage refresh out of cloud and another machine with the same account id", async () => {
		const pending = Promise.withResolvers<Response>();
		const usage = (usedPercent: number) => json({ accounts: [{ id: "a", provider: "claude", signedIn: true, limits: { windows: [{ label: "Week", usedPercent }] } }] });
		vi.mocked(fetch).mockResolvedValueOnce(usage(20)).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(usage(80));
		let accounts!: ReturnType<typeof useAgentAccounts>;
		function Probe({ host }: { host?: string }) {
			accounts = useAgentAccounts(host ? { ...cfg, host } : null, host ? "claude-code" : undefined);
			return null;
		}
		let tree!: ReactTestRenderer;
		await act(async () => { tree = create(createElement(Probe, { host: "first.test" })); });
		expect(agentAccountPeakUsage(accounts.accounts[0])).toBe(20);
		const late = accounts.reload();
		await act(async () => tree.update(createElement(Probe, {})));
		expect(accounts.accounts).toEqual([]);
		await expect(accounts.reload()).resolves.toBeUndefined();
		expect(fetch).toHaveBeenCalledTimes(2);
		await act(async () => tree.update(createElement(Probe, { host: "second.test" })));
		await act(async () => { pending.resolve(usage(100)); await late; });
		await expect(late).resolves.toBeUndefined();
		expect(agentAccountPeakUsage(accounts.accounts[0])).toBe(80);
		expect(accountUsageAccessibilityLabel("Work", accounts.accounts[0])).toBe("Account, Work, 80% of usage limit used");
		act(() => tree.unmount());
	});

	it("reads an agy session's account", async () => {
		vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("/sessions/")
			? json({ agy: "a2" })
			: json({ accounts: [
				{ id: "device-agy", provider: "agy", harness: "agy", device: true, signedIn: true, default: true },
				{ id: "a2", provider: "agy", harness: "agy", email: "work@gmail.com", signedIn: true, default: false },
			] }));
		let state!: ReturnType<typeof useAgentAccounts>;
		function Probe() { state = useAgentAccounts(cfg, "agy", "ao-1"); return null; }
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(Probe)); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(state.accounts.map((account) => account.id)).toEqual(["device-agy", "a2"]);
		expect(state.current).toBe("a2");
		act(() => renderer.unmount());
	});

	// An agent with no accounts on the machine costs one read to learn that,
	// then none, until the answer is old enough that the machine may have changed.
	it("stops reading for an agent the machine has no accounts for", async () => {
		vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("/sessions/")
			? json({ claude: "c1" })
			: json({ accounts: [{ id: "c1", provider: "claude", harness: "claude-code", signedIn: true, default: true }] }));
		function Probe({ harness, session }: { harness: string; session: string }) { useAgentAccounts(cfg, harness, session); return null; }
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(createElement(Probe, { harness: "opencode", session: "ao-1" })); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		// Only the list: with no opencode account there is no session account to read.
		expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["http://ao.test:3011/api/v1/agents/accounts"]);
		act(() => renderer.update(createElement(Probe, { harness: "opencode", session: "ao-2" })));
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
		act(() => renderer.update(createElement(Probe, { harness: "opencode", session: "ao-3" })));
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
		act(() => renderer.unmount());
	});

	it("does not retry a machine that refuses the phone", async () => {
		vi.mocked(fetch).mockImplementation(async () => json({ code: "ORIGIN_FORBIDDEN", message: "Origin is not allowed" }, 403));
		const probe = mount();
		await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
		expect(probe.get().accounts).toEqual([]);
		probe.unmount();
	});
});
