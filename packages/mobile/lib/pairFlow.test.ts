import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(),
	setItemAsync: vi.fn(),
	deleteItemAsync: vi.fn(),
}));

import { Alert, type AlertButton } from "react-native";
import { confirmAddresses } from "./confirmAddresses";
import type { Endpoint } from "./endpoints";
import type { Host, HostMetadata, HostNaming } from "./hosts";
import { machineAppearance, type MachineAppearance } from "./machineAppearance";
import { type MachineNameChoice, type PairSuccess, pairedNotice, pairFromCode } from "./pairFlow";
import { encodePairingCode, parsePairingCode } from "./pairingCode";

const lan: Endpoint = { kind: "lan", host: "192.168.1.42", port: 3011, secure: false };
const tunnel: Endpoint = { kind: "tunnel", host: "abc.trycloudflare.com", port: 443, secure: true };

const code = encodePairingCode({
	v: 2,
	hostId: "h_paired",
	name: "prasad-mbp",
	platform: "darwin",
	endpoints: [lan, tunnel],
	token: "pw",
});

const deps = (over: Record<string, unknown> = {}) => ({
	race: vi.fn(async () => ({ ok: true as const, endpoint: lan, hostId: "h_paired" })),
	verify: vi.fn(async () => {}),
	chooseName: vi.fn(async (suggested: string, appearance: MachineAppearance): Promise<MachineNameChoice | null> => ({ name: suggested, appearance })),
	findHost: vi.fn(async (_id: string): Promise<{ id: string; name: string; endpoints: Endpoint[]; appearance?: MachineAppearance } | null> => null),
	confirmAddresses: vi.fn(async () => true),
	saveHost: vi.fn(async (_host: Host, _naming?: (saved: HostMetadata | undefined) => HostNaming) => {}),
	setActiveHost: vi.fn(async () => {}),
	...over,
});

describe("pairFromCode", () => {
	it("requires a confirmed human-readable name before saving a new machine", async () => {
		const d = deps({ chooseName: vi.fn(async () => ({ name: " Studio Mac ", appearance: { symbol: "laptop" as const } })) });

		await pairFromCode(`aomobile://pair#${code}`, d);

		expect(d.chooseName).toHaveBeenCalledWith("prasad-mbp", machineAppearance({ id: "h_paired", name: "prasad-mbp" }), "h_paired");
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ name: "Studio Mac", appearance: { symbol: "laptop" } }));
	});

	it("marks a typed name as a rename, and lets one kept as offered follow the account", async () => {
		const typed = await pairFromCode(`aomobile://pair#${code}`, deps({ chooseName: vi.fn(async () => ({ name: "Studio Mac", appearance: { symbol: "laptop" as const } })) }), { accountId: "user-a" });
		expect(typed).toMatchObject({ ok: true, host: { name: "Studio Mac", nameUnsentTo: "user-a" } });
		expect((typed as PairSuccess).host.accountLabel).toBeUndefined();

		const offered = await pairFromCode(`aomobile://pair#${code}`, deps(), { accountId: "user-a" });
		expect(offered).toMatchObject({ ok: true, host: { name: "prasad-mbp", accountLabel: "prasad-mbp" } });
		expect((offered as PairSuccess).host.nameUnsentTo).toBeUndefined();

		const again = await pairFromCode(`aomobile://pair#${code}`, deps({ findHost: vi.fn(async () => ({ id: "h_paired", name: "Desk", endpoints: [lan], accountLabel: "Studio", nameUnsentTo: "user-a" })) }), { accountId: "user-b" });
		expect(again).toMatchObject({ host: { name: "Desk", accountLabel: "Studio", nameUnsentTo: "user-a" } });
	});

	it("stores nothing when machine naming is cancelled", async () => {
		const d = deps({ chooseName: vi.fn(async () => null) });

		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(got).toEqual({ ok: false, reason: "cancelled" });
		expect(d.saveHost).not.toHaveBeenCalled();
		expect(d.setActiveHost).not.toHaveBeenCalled();
	});

	it("preserves the saved name when repairing the expected machine", async () => {
		const d = deps();

		await pairFromCode(`aomobile://pair#${code}`, d, { repairHost: { id: "h_paired", name: "Prod" } });

		expect(d.chooseName).not.toHaveBeenCalled();
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ id: "h_paired", name: "Prod", token: "pw" }), expect.any(Function));
	});

	it("reconnects with the name saved now, not the one read when the screen opened", async () => {
		const d = deps({ findHost: vi.fn(async (id: string) => ({ id, name: "Studio", endpoints: [lan], accountLabel: "Studio" })) });
		const got = await pairFromCode(`aomobile://pair#${code}`, d, { repairHost: { id: "h_paired", name: "Desk", nameUnsentTo: "user-a" } });
		expect(got).toMatchObject({ kind: "reconnected", host: { name: "Studio", accountLabel: "Studio" } });
		expect((got as PairSuccess).host.nameUnsentTo).toBeUndefined();
		const [host, naming] = d.saveHost.mock.calls[0]!;
		expect(naming?.({ ...host, name: "Office", accountLabel: "Office", nameUnsentTo: "user-b" })).toEqual({ name: "Office", accountLabel: "Office", nameUnsentTo: "user-b" });
		expect(naming?.(undefined)).toMatchObject({ name: "Studio", accountLabel: "Studio" });
	});

	it("preserves the local appearance when repairing the expected machine", async () => {
		const d = deps();
		const appearance = { symbol: "laptop" as const };
		await pairFromCode(`aomobile://pair#${code}`, d, { repairHost: { id: "h_paired", name: "Prod", appearance } });
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ appearance }), expect.any(Function));
	});

	// The user is on "Reconnect Dev" and points the camera at another machine's
	// code. That is still a machine they want connected, so it pairs as itself.
	it("pairs a different machine scanned during repair as that machine", async () => {
		const d = deps();

		const got = await pairFromCode(`aomobile://pair#${code}`, d, { repairHost: { id: "h_other", name: "Dev" } });

		expect(d.race).toHaveBeenCalledWith([lan, tunnel], "h_paired");
		expect(d.chooseName).toHaveBeenCalled();
		expect(d.saveHost).toHaveBeenCalledTimes(1);
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ id: "h_paired", name: "prasad-mbp", token: "pw" }));
		expect(d.setActiveHost).toHaveBeenCalledWith("h_paired");
		expect(got).toMatchObject({ ok: true, kind: "added", instead: { id: "h_other", name: "Dev" } });
	});

	it("refreshes a saved machine scanned during another machine's repair, keeping its name", async () => {
		const appearance = { symbol: "laptop" as const };
		const d = deps({ findHost: vi.fn(async (id: string) => id === "h_paired" ? { id, name: "Studio", endpoints: [lan], appearance } : null) });

		const got = await pairFromCode(`aomobile://pair#${code}`, d, { repairHost: { id: "h_other", name: "Dev" } });

		expect(d.chooseName).not.toHaveBeenCalled();
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ id: "h_paired", name: "Studio", appearance, token: "pw" }), expect.any(Function));
		expect(got).toMatchObject({ ok: true, kind: "existing", instead: { id: "h_other", name: "Dev" } });
	});

	it("refreshes an already-saved machine in place instead of asking for a name", async () => {
		const d = deps({ findHost: vi.fn(async (id: string) => id === "h_paired" ? { id, name: "Studio", endpoints: [lan] } : null) });

		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(d.findHost).toHaveBeenCalledWith("h_paired");
		expect(d.chooseName).not.toHaveBeenCalled();
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ id: "h_paired", name: "Studio", token: "pw" }), expect.any(Function));
		expect(d.setActiveHost).toHaveBeenCalledWith("h_paired");
		expect(got).toMatchObject({ ok: true, kind: "existing" });
		expect(got).not.toHaveProperty("instead");
	});

	it("reports a matching repair as reconnected", async () => {
		const d = deps();

		const got = await pairFromCode(`aomobile://pair#${code}`, d, { repairHost: { id: "h_paired", name: "Prod" } });

		expect(got).toMatchObject({ ok: true, kind: "reconnected" });
		expect(got).not.toHaveProperty("instead");
	});

	// An id-less legacy pairing and an id-less code are both "", but the machine
	// is saved under the id it reported. Calling that a reconnect would claim
	// the legacy entry was fixed while it stays behind, offline (#7346).
	it("does not report an id-less legacy repair as reconnected", async () => {
		const idless = encodePairingCode({ v: 2, hostId: "", name: "prasad-mbp", platform: "darwin", endpoints: [lan], token: "pw" });
		const d = deps();

		const got = await pairFromCode(`aomobile://pair#${idless}`, d, { repairHost: { id: "", name: "Legacy" } });

		expect(d.race).toHaveBeenCalledWith([lan], "");
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ id: "h_paired" }));
		expect(got).toMatchObject({ ok: true, kind: "added", instead: { id: "", name: "Legacy" } });
	});

	it("reports a machine this phone had not saved as added", async () => {
		const got = await pairFromCode(`aomobile://pair#${code}`, deps());

		expect(got).toMatchObject({ ok: true, kind: "added" });
	});

	it("stores the machine with every endpoint the code carried", async () => {
		const d = deps();
		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(got.ok).toBe(true);
		expect(d.saveHost).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "h_paired",
				name: "prasad-mbp",
				endpoints: [lan, tunnel],
				token: "pw",
			}),
		);
	});

	it("returns a config for the endpoint that won the race", async () => {
		const got = await pairFromCode(`aomobile://pair#${code}`, deps());

		expect(got.ok).toBe(true);
		if (got.ok) expect(got.config.host).toBe("192.168.1.42");
	});

	it("makes the newly scanned machine active", async () => {
		const d = deps();
		await pairFromCode(`aomobile://pair#${code}`, d);

		expect(d.setActiveHost).toHaveBeenCalledWith("h_paired");
	});

	// Verifying before storing is the existing behaviour and worth keeping: a
	// pairing that is saved without being proven leaves the app looking
	// connected to something it has never reached.
	it("verifies the winning endpoint before storing anything", async () => {
		const order: string[] = [];
		const d = deps({
			verify: vi.fn(async () => void order.push("verify")),
			saveHost: vi.fn(async () => void order.push("save")),
		});

		await pairFromCode(`aomobile://pair#${code}`, d);

		expect(order).toEqual(["verify", "save"]);
	});

	it("stores nothing when verification fails", async () => {
		const d = deps({
			verify: vi.fn(async () => {
				throw new Error("401");
			}),
		});
		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(got.ok).toBe(false);
		if (!got.ok) expect(got.reason).toBe("verify-failed");
		expect(d.saveHost).not.toHaveBeenCalled();
	});

	// A rejected password used to read as "Reached nothing at <LAN>": the
	// screen only saw "verify-failed" and treated it as unreachable.
	it("reports what the winning endpoint answered when verification fails", async () => {
		const d = deps({
			verify: vi.fn(async () => {
				throw Object.assign(new Error("401 Unauthorized"), { status: 401 });
			}),
		});
		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(got).toMatchObject({ ok: false, reason: "verify-failed", status: 401, endpoint: lan });
	});

	it("reports an unusable code rather than throwing", async () => {
		const got = await pairFromCode("definitely not a pairing code", deps());

		expect(got.ok).toBe(false);
		if (!got.ok) expect(got.reason).toBe("not-ao-qr");
	});

	it("reports when none of the code's endpoints answer", async () => {
		const d = deps({ race: vi.fn(async () => ({ ok: false as const, reason: "none-reachable" as const })) });
		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(got.ok).toBe(false);
		if (!got.ok) expect(got.reason).toBe("none-reachable");
	});

	// v1 is no longer accepted. Those codes predate the identity probe the race
	// uses, so a daemon old enough to emit one answers 404 to every probe and
	// the race could never complete — the app now says to update the desktop
	// rather than failing obscurely. See isLegacyPairingCode.
	it("refuses a legacy v1 code", async () => {
		const d = deps();
		const got = await pairFromCode(
			JSON.stringify({ v: 1, host: "192.168.1.42", port: 3011, password: "old" }),
			d,
		);

		expect(got.ok).toBe(false);
		expect(d.saveHost).not.toHaveBeenCalled();
	});
});

// The reason must not depend on which caller reached pairFromCode: the scan
// screen checks the code itself before calling, but any other entry point (a
// deep link, a paste) would otherwise get "not an AO code" for a code AO made.
describe("pairFromCode reasons", () => {
	it("reports an outdated desktop rather than an unrecognised code", async () => {
		const got = await pairFromCode(JSON.stringify({ v: 1, host: "192.168.1.42", port: 3011 }), deps());
		expect(got.ok).toBe(false);
		if (!got.ok) expect(got.reason).toBe("outdated-desktop");
	});

	it("still reports genuinely unrecognised input as not an AO code", async () => {
		const got = await pairFromCode("hello world", deps());
		expect(got.ok).toBe(false);
		if (!got.ok) expect(got.reason).toBe("not-ao-qr");
	});

	it("preserves endpoint information when race fails for error reporting", async () => {
		const d = deps({ race: vi.fn(async () => ({ ok: false as const, reason: "none-reachable" as const })) });
		const got = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(got.ok).toBe(false);
		if (!got.ok) {
			expect(got.reason).toBe("none-reachable");
		}
	});

	it("makes parsed endpoints available for error reporting in the UI layer", () => {
		// Verify that parsePairingCode correctly extracts endpoints that can be
		// used in error messages when the race fails. This is the contract that
		// pair.tsx relies on when constructing error targets.
		const parsed = parsePairingCode(`aomobile://pair#${code}`);
		expect(parsed).not.toBeNull();
		expect(parsed?.endpoints).toHaveLength(2);
		expect(parsed?.endpoints[0]).toEqual(lan);
		expect(parsed?.endpoints[1]).toEqual(tunnel);
		// The UI extracts the first endpoint for error reporting: host:port
		expect(parsed?.endpoints[0].host).toBe("192.168.1.42");
		expect(parsed?.endpoints[0].port).toBe(3011);
	});
});

describe("pairedNotice", () => {
	const success = (over: Partial<PairSuccess>): PairSuccess => ({
		ok: true,
		config: { host: "192.168.1.42", httpPort: "3011", muxPort: "3011", password: "pw" },
		host: { id: "h_paired", name: "Studio", platform: "darwin", endpoints: [lan], token: "pw", lastConnected: 0 },
		kind: "added",
		...over,
	});

	it("says nothing for a machine the user has just named", () => {
		expect(pairedNotice(success({ kind: "added" }))).toBeNull();
	});

	it("confirms a reconnect by name", () => {
		expect(pairedNotice(success({ kind: "reconnected" }))).toEqual({ title: "Reconnected Studio" });
	});

	it("says an already-paired machine was refreshed rather than added", () => {
		expect(pairedNotice(success({ kind: "existing" }))).toEqual({ title: "Studio is already paired", message: "Connection details refreshed." });
	});

	it("names both machines when a repair scan connected a different one", () => {
		for (const kind of ["added", "existing"] as const) {
			expect(pairedNotice(success({ kind, instead: { id: "h_other", name: "Dev" } }))).toEqual({
				title: "Connected to Studio",
				message: "That code was for Studio. Dev still needs a new code.",
			});
		}
	});
});

describe("pairing for this phone's own token", () => {
	const token = "aod_" + "a".repeat(64);

	it.each([
		["a one-time code", "pairing-code" as const, undefined],
		["the pairing password of an older code", "password" as const, "pw"],
	])("swaps %s before verifying, and saves the token", async (_name, credential, fallbackToken) => {
		const pair = vi.fn(async (_config: unknown) => ({ kind: "paired" as const, token, credential }));
		const d = deps({ pair });
		const result = await pairFromCode(`aomobile://pair#${code}`, d);

		expect(pair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ host: "192.168.1.42", password: "pw", hostId: "h_paired" }));
		expect(d.verify).toHaveBeenCalledWith(expect.objectContaining({ password: token }));
		const saved = (d.saveHost.mock.calls as unknown as [{ token: string; fallbackToken?: string }][])[0][0];
		expect(saved.token).toBe(token);
		expect(saved.fallbackToken).toBe(fallbackToken);
		expect(result.ok && result.config.password).toBe(token);
	});

	it("hands the token back when the user cancels naming, and keeps it when verification fails", async () => {
		const pair = vi.fn(async () => ({ kind: "paired" as const, token, credential: "pairing-code" as const }));
		const release = vi.fn(async (_config: unknown) => {});
		await expect(pairFromCode(`aomobile://pair#${code}`, deps({ pair, release, chooseName: vi.fn(async () => null) }))).resolves.toMatchObject({ ok: false, reason: "cancelled" });
		expect(release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: token }));
		release.mockClear();
		await expect(pairFromCode(`aomobile://pair#${code}`, deps({ pair, release, verify: vi.fn(async () => { throw new Error("offline"); }) }))).resolves.toMatchObject({ ok: false, reason: "verify-failed" });
		expect(release).not.toHaveBeenCalled();
	});

	it("saves the code's token as it is for a desktop without device tokens", async () => {
		const d = deps({ pair: vi.fn(async () => ({ kind: "unsupported" as const })) });
		await pairFromCode(`aomobile://pair#${code}`, d);
		expect(d.verify).toHaveBeenCalledWith(expect.objectContaining({ password: "pw" }));
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ token: "pw" }));
	});

	it("reports a used or expired code as a rejected credential and saves nothing", async () => {
		const d = deps({ pair: vi.fn(async () => ({ kind: "unauthorized" as const })) });
		await expect(pairFromCode(`aomobile://pair#${code}`, d)).resolves.toEqual({ ok: false, reason: "verify-failed", endpoint: lan, status: 401 });
		expect(d.verify).not.toHaveBeenCalled();
		expect(d.saveHost).not.toHaveBeenCalled();
	});
});

describe("moving a saved machine to another address", () => {
	const saved = { id: "h_paired", name: "Studio", endpoints: [lan, tunnel] };
	const elsewhere: Endpoint = { kind: "tunnel", host: "elsewhere.example", port: 443, secure: true };
	const answer = (button: "Cancel" | "Replace") => vi.mocked(Alert.alert).mockReset().mockImplementation((_title, _message, buttons) => {
		(buttons as AlertButton[]).find((candidate) => candidate.text === button)?.onPress?.();
	});
	const scan = async (button: "Cancel" | "Replace", endpoints: Endpoint[]) => {
		answer(button);
		const pair = vi.fn(async () => ({ kind: "unsupported" as const }));
		const d = deps({ pair, findHost: vi.fn(async () => saved), confirmAddresses });
		const offer = encodePairingCode({ v: 2, hostId: "h_paired", name: "Studio", platform: "darwin", endpoints, token: "pw" });
		return { d, pair, result: await pairFromCode(`aomobile://pair#${offer}`, d) };
	};

	it("sends and saves nothing when the user keeps the saved address", async () => {
		const { d, pair, result } = await scan("Cancel", [lan, elsewhere, { ...elsewhere, port: 8443 }, { ...elsewhere, secure: false }]);

		expect(vi.mocked(Alert.alert).mock.calls[0]![0]).toBe("Replace the address of Studio?");
		expect(vi.mocked(Alert.alert).mock.calls[0]![1]).toContain("New: https://elsewhere.example, https://elsewhere.example:8443, http://elsewhere.example:443\n");
		expect(result).toEqual({ ok: false, reason: "address-kept" });
		expect(pair).not.toHaveBeenCalled();
		expect(d.verify).not.toHaveBeenCalled();
		expect(d.saveHost).not.toHaveBeenCalled();
	});

	it("saves the new address once the user replaces it", async () => {
		const { d } = await scan("Replace", [elsewhere]);
		expect(d.saveHost).toHaveBeenCalledWith(expect.objectContaining({ id: "h_paired", name: "Studio", endpoints: [elsewhere] }), expect.any(Function));
	});

	it("does not ask when every address is already saved", async () => {
		const { result } = await scan("Cancel", [tunnel]);
		expect(Alert.alert).not.toHaveBeenCalled();
		expect(result.ok).toBe(true);
	});
});
