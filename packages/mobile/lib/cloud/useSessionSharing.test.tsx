import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudShareAccess, CloudShareEntry, CloudShareLink } from "./types";

const keychain = vi.hoisted(() => new Map<string, string>());
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(async (key: string) => keychain.get(key) ?? null),
	setItemAsync: async (key: string, value: string) => { keychain.set(key, value); },
	deleteItemAsync: vi.fn(async (key: string) => { keychain.delete(key); }),
}));
const { CloudError } = await import("./errors");
const secureStore = await import("expo-secure-store");
const { forgetShareLinksMadeHere, rememberShareLinkUrl, recallShareLinkUrls, forgetShareLinkUrls } = await import("./shareLinkUrls");
const { useSessionSharing } = await import("./useSessionSharing");
const { LINK_CHANGED, LINK_EXPIRED, LINK_OFF } = await import("./shareLinkErrors");
type Sharing = ReturnType<typeof useSessionSharing>;

const CODE = "AbCdEfGhIjKlMnOpQrStUv";
const FUTURE = "2099-01-01T00:00:00Z";
const link = (over: Partial<CloudShareLink> = {}): CloudShareLink => ({
	id: "l1", orgId: "o", projectId: "p", sessionId: "s", role: "viewer", status: "active", accessScope: "anyone", recipients: [],
	interaction: "view", modeCap: "read-only", deniedCommands: [], expiresAt: FUTURE, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z", ...over,
});
const entry = (over: Partial<CloudShareEntry> & Pick<CloudShareEntry, "grantId" | "subject">): CloudShareEntry => ({
	scope: "session", sessionId: "s", projectId: "p", projectName: "Web", role: "viewer", modeCap: "read-only", deniedCommands: [], source: "direct", createdAt: "", ...over,
});

function sharingClient({ access = { entries: [] } as CloudShareAccess | Error, links = [] as CloudShareLink[] } = {}) {
	let listed = links;
	const state = { access };
	return {
		state,
		baseUrl: "https://cp.example",
		getShareAccess: vi.fn(async () => {
			if (state.access instanceof Error) throw state.access;
			return state.access;
		}),
		createShareGrants: vi.fn(async (_o: string, _p: string, body: { subjects: Array<{ email?: string; teamId?: string }> }) => ({
			entries: body.subjects.map((subject, index) => entry({ grantId: `g${index}`, subject: { kind: "user", email: subject.email, name: "Ann" } })),
		})),
		updateShareEntry: vi.fn(async () => ({ entry: entry({ grantId: "g", subject: { kind: "team" } }) })),
		revokeShareGrant: vi.fn(async () => undefined),
		createShareLink: vi.fn(async (_o: string, _p: string, body: { role?: "viewer" | "editor"; modeCap?: string; expiresInHours?: number }) => {
			const made = link({ id: `made${listed.length}`, role: body.role ?? "viewer", modeCap: body.modeCap, code: CODE, createdAt: "2026-12-08T00:00:00Z" });
			listed = [...listed, made];
			return { link: made };
		}),
		listShareLinks: vi.fn(async (_org: string, _project: string, _signal?: AbortSignal) => ({ links: listed })),
		revokeShareLink: vi.fn(async (_o: string, _p: string, linkId: string, removeJoined = false) => {
			listed = listed.filter((other) => other.id !== linkId);
			return removeJoined ? { removedGrants: 2 } : {};
		}),
	};
}

let sharing: Sharing;
let renderer: ReactTestRenderer | undefined;
function Probe({ client, active = true }: { client: ReturnType<typeof sharingClient>; active?: boolean }) {
	sharing = useSessionSharing({ client: client as never, orgId: "o", projectId: "p", sessionId: "s", userId: "me", active });
	return null;
}
const flush = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
async function mount(client: ReturnType<typeof sharingClient>) {
	act(() => { renderer = create(<Probe client={client} />); });
	await flush();
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	keychain.clear();
	forgetShareLinksMadeHere();
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

it("shows people at once while sharing, and their grants once Cloud answers", async () => {
	const client = sharingClient();
	let resolve!: (value: { entries: CloudShareEntry[] }) => void;
	client.createShareGrants.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
	await mount(client);
	let shared!: Promise<void>;
	act(() => { shared = sharing.share([{ kind: "person", email: "ann@x.io" }], "editor", "standard"); });
	expect(sharing.entries.map((row) => row.grantId)).toEqual(["pending:email:ann@x.io"]);
	expect(client.createShareGrants).toHaveBeenCalledWith("o", "p", { sessionId: "s", subjects: [{ email: "ann@x.io" }], role: "editor", modeCap: "standard" });
	const made = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	client.state.access = { entries: [made] };
	await act(async () => {
		resolve({ entries: [made] });
		await shared;
	});
	await flush();
	expect(sharing.entries.map((row) => row.grantId)).toEqual(["g1"]);
});

it("takes the rows back when Cloud refuses a share, and puts a removed one back when it refuses that", async () => {
	const ann = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	const client = sharingClient({ access: { entries: [ann] } });
	client.createShareGrants.mockRejectedValueOnce(new Error("nope"));
	client.revokeShareGrant.mockRejectedValueOnce(new Error("nope"));
	await mount(client);
	await act(async () => { await expect(sharing.share([{ kind: "team", teamId: "t1", name: "Infra", memberCount: 2 }], "viewer", "read-only")).rejects.toThrow("nope"); });
	expect(sharing.entries.map((row) => row.grantId)).toEqual(["g1"]);
	await act(async () => { await expect(sharing.stop(ann)).rejects.toThrow("nope"); });
	expect(sharing.entries.map((row) => row.grantId)).toEqual(["g1"]);
});

it("keeps a later change to a grant when an earlier one fails after it, and puts back only the latest that fails", async () => {
	const ann = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	const client = sharingClient({ access: { entries: [ann] } });
	let refuseFirst!: (error: Error) => void;
	client.updateShareEntry
		.mockImplementationOnce(() => new Promise((_done, fail) => { refuseFirst = fail; }))
		.mockImplementationOnce(async () => ({ entry: entry({ grantId: "g1", subject: ann.subject, role: "editor", modeCap: "trusted" }) }));
	await mount(client);
	let first!: Promise<void>;
	act(() => { first = sharing.update(ann, "editor", "standard"); });
	await act(async () => { await sharing.update(sharing.entries[0]!, "editor", "trusted"); });
	const reads = client.getShareAccess.mock.calls.length;
	await act(async () => {
		refuseFirst(new Error("nope"));
		await expect(first).rejects.toThrow("nope");
	});
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "editor", modeCap: "trusted" });
	expect(client.getShareAccess.mock.calls.length).toBe(reads);

	// The latest change failing puts its row back and reads Cloud's again.
	client.updateShareEntry.mockRejectedValueOnce(new Error("nope"));
	client.state.access = { entries: [{ ...ann, role: "editor", modeCap: "trusted" }] };
	await act(async () => { await expect(sharing.update(sharing.entries[0]!, "viewer", "read-only")).rejects.toThrow("nope"); });
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "editor", modeCap: "trusted" });
	expect(client.getShareAccess.mock.calls.length).toBe(reads + 1);
});

it("shows the access Cloud last confirmed when every change to a grant is refused, even when reading it again fails", async () => {
	const ann = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	const client = sharingClient({ access: { entries: [ann] } });
	let first!: { take: () => void; refuse: (error: Error) => void };
	let second!: (error: Error) => void;
	client.updateShareEntry
		.mockImplementationOnce(() => new Promise((done, fail) => { first = { take: () => done({ entry: ann }), refuse: fail }; }))
		.mockImplementationOnce(() => new Promise((_done, fail) => { second = fail; }));
	await mount(client);
	let a!: Promise<void>;
	let b!: Promise<void>;
	act(() => { a = sharing.update(ann, "editor", "standard"); });
	act(() => { b = sharing.update(sharing.entries[0]!, "editor", "trusted"); });
	client.state.access = new Error("offline");
	await act(async () => {
		second(new Error("nope"));
		await expect(b).rejects.toThrow("nope");
	});
	await flush();
	// The newer change refused: back to what Cloud had, not the older change still on its way.
	expect(sharing.entries[0]).toMatchObject({ role: "viewer", modeCap: "read-only" });
	await act(async () => {
		first.refuse(new Error("nope"));
		await expect(a).rejects.toThrow("nope");
	});
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "viewer", modeCap: "read-only" });

	// An older change Cloud takes after the newer one was refused is what the row shows.
	let c!: Promise<void>;
	let d!: Promise<void>;
	client.updateShareEntry
		.mockImplementationOnce(() => new Promise((done, fail) => { first = { take: () => done({ entry: ann }), refuse: fail }; }))
		.mockImplementationOnce(() => new Promise((_done, fail) => { second = fail; }));
	act(() => { c = sharing.update(sharing.entries[0]!, "editor", "standard"); });
	act(() => { d = sharing.update(sharing.entries[0]!, "editor", "trusted"); });
	await act(async () => {
		second(new Error("nope"));
		await expect(d).rejects.toThrow("nope");
	});
	await act(async () => {
		first.take();
		await c;
	});
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "editor", modeCap: "standard" });
});

it("goes back to the access a read confirmed while a change was on its way", async () => {
	const ann = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	const client = sharingClient({ access: { entries: [ann] } });
	let refuseA!: (error: Error) => void;
	let refuseB!: (error: Error) => void;
	client.updateShareEntry
		.mockImplementationOnce(() => new Promise((_done, fail) => { refuseA = fail; }))
		.mockImplementationOnce(() => new Promise((_done, fail) => { refuseB = fail; }));
	await mount(client);
	let a!: Promise<void>;
	act(() => { a = sharing.update(ann, "editor", "standard"); });
	// Another device makes it Trusted, and a read sees that while the change is on its way.
	client.state.access = { entries: [{ ...ann, role: "editor", modeCap: "trusted" }] };
	act(() => sharing.refresh());
	await flush();
	let b!: Promise<void>;
	act(() => { b = sharing.update(sharing.entries[0]!, "viewer", "read-only"); });
	client.state.access = new Error("offline");
	await act(async () => {
		refuseB(new Error("nope"));
		await expect(b).rejects.toThrow("nope");
	});
	await act(async () => {
		refuseA(new Error("nope"));
		await expect(a).rejects.toThrow("nope");
	});
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "editor", modeCap: "trusted" });
});

it("keeps a change Cloud took over a read that started before it", async () => {
	const ann = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	const client = sharingClient({ access: { entries: [ann] } });
	let takeA!: () => void;
	let refuseB!: (error: Error) => void;
	client.updateShareEntry
		.mockImplementationOnce(() => new Promise((done) => { takeA = () => done({ entry: ann }); }))
		.mockImplementationOnce(() => new Promise((_done, fail) => { refuseB = fail; }));
	await mount(client);
	let a!: Promise<void>;
	let b!: Promise<void>;
	act(() => { a = sharing.update(ann, "editor", "standard"); });
	act(() => { b = sharing.update(sharing.entries[0]!, "editor", "trusted"); });
	// A read starts and sees the access from before A; A lands before the read answers.
	let answer!: (value: CloudShareAccess) => void;
	client.getShareAccess.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
	act(() => sharing.refresh());
	await act(async () => {
		takeA();
		await a;
	});
	await act(async () => { answer({ entries: [ann] }); });
	await flush();
	client.state.access = new Error("offline");
	await act(async () => {
		refuseB(new Error("nope"));
		await expect(b).rejects.toThrow("nope");
	});
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "editor", modeCap: "standard" });
});

it("keeps a change Cloud took over an older read that answers once the next change has started", async () => {
	const ann = entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } });
	const client = sharingClient({ access: { entries: [ann] } });
	let takeA!: () => void;
	let refuseB!: (error: Error) => void;
	client.updateShareEntry
		.mockImplementationOnce(() => new Promise((done) => { takeA = () => done({ entry: ann }); }))
		.mockImplementationOnce(() => new Promise((_done, fail) => { refuseB = fail; }));
	await mount(client);
	let a!: Promise<void>;
	act(() => { a = sharing.update(ann, "editor", "standard"); });
	// A read starts and sees the access from before A; A lands, then B starts, then the read answers.
	let answer!: (value: CloudShareAccess) => void;
	client.getShareAccess.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
	act(() => sharing.refresh());
	await act(async () => {
		takeA();
		await a;
	});
	let b!: Promise<void>;
	act(() => { b = sharing.update(sharing.entries[0]!, "editor", "trusted"); });
	await act(async () => { answer({ entries: [ann] }); });
	await flush();
	client.state.access = new Error("offline");
	await act(async () => {
		refuseB(new Error("nope"));
		await expect(b).rejects.toThrow("nope");
	});
	await flush();
	expect(sharing.entries[0]).toMatchObject({ role: "editor", modeCap: "standard" });
});

it("turns off the links Cloud has now, not only the ones the page showed", async () => {
	const client = sharingClient({ links: [link({ id: "a" })] });
	await mount(client);
	expect(sharing.links.map((item) => item.id)).toEqual(["a"]);
	// Another device makes a second link after the page read the list.
	client.listShareLinks.mockResolvedValueOnce({ links: [link({ id: "a" }), link({ id: "b" })] });
	await act(async () => { await sharing.turnOff(false); });
	expect(client.revokeShareLink.mock.calls.map((call) => call[2]).sort()).toEqual(["a", "b"]);
});

it("makes no new link when changing a link that expired or was turned off while the owner confirmed", async () => {
	const ends = Date.now() + 30 * 60_000;
	const client = sharingClient({ links: [link({ id: "a", expiresAt: new Date(ends).toISOString() })] });
	await mount(client);
	expect(sharing.broadest?.id).toBe("a");
	// It expires: Cloud's list no longer has it live.
	const clock = vi.spyOn(Date, "now").mockReturnValue(ends + 1_000);
	await act(async () => { await expect(sharing.replace("editor", "standard", false)).rejects.toThrow(LINK_EXPIRED); });
	clock.mockRestore();
	expect(client.createShareLink).not.toHaveBeenCalled();

	// Turned off on another device instead, with time left.
	const other = sharingClient({ links: [link({ id: "b" })] });
	act(() => renderer?.unmount());
	await mount(other);
	other.listShareLinks.mockResolvedValueOnce({ links: [] });
	await act(async () => { await expect(sharing.replace("editor", "standard", false)).rejects.toThrow(LINK_OFF); });
	expect(other.createShareLink).not.toHaveBeenCalled();
	expect(other.revokeShareLink).not.toHaveBeenCalled();
	// Sharing a new link for it, too.
	other.listShareLinks.mockResolvedValueOnce({ links: [] });
	await act(async () => { await expect(sharing.copyNew()).rejects.toThrow(LINK_OFF); });
	expect(other.createShareLink).not.toHaveBeenCalled();
});

it("shares a new link only with the access the page showed, never one another device added since", async () => {
	const watch = link({ id: "a" });
	const client = sharingClient({ links: [watch] });
	await mount(client);
	expect(sharing.copyMode).toBe("new");
	// Another device adds a link that can write; the one shown still works.
	const write = link({ id: "b", role: "editor", modeCap: "standard" });
	client.listShareLinks.mockResolvedValueOnce({ links: [watch, write] });
	await act(async () => { await sharing.copyNew(); });
	expect(client.createShareLink).toHaveBeenCalledTimes(1);
	expect(client.createShareLink).toHaveBeenLastCalledWith("o", "p", expect.objectContaining({ role: "viewer", modeCap: "read-only" }));

	// The one shown was replaced by a link that can write: nothing is made.
	act(() => renderer?.unmount());
	const other = sharingClient({ links: [watch] });
	await mount(other);
	other.listShareLinks.mockResolvedValueOnce({ links: [write] });
	await act(async () => { await expect(sharing.copyNew()).rejects.toThrow(LINK_CHANGED); });
	expect(other.createShareLink).not.toHaveBeenCalled();
});

it("makes no new link when Cloud's links can't be read first", async () => {
	const client = sharingClient({ links: [link({ id: "a" })] });
	await mount(client);
	client.listShareLinks.mockRejectedValueOnce(new Error("offline"));
	await act(async () => { await expect(sharing.replace("editor", "standard", false)).rejects.toThrow("offline"); });
	client.listShareLinks.mockRejectedValueOnce(new Error("offline"));
	await act(async () => { await expect(sharing.copyNew()).rejects.toThrow("offline"); });
	expect(client.createShareLink).not.toHaveBeenCalled();
	expect(client.revokeShareLink).not.toHaveBeenCalled();
});

it("drops a revoked link and its URL at once, even when the next list read fails", async () => {
	const client = sharingClient();
	await mount(client);
	await act(async () => { await sharing.turnOn("168"); });
	await flush();
	expect(sharing.copyMode).toBe("ready");
	const made = sharing.links[0]!;
	client.listShareLinks
		.mockResolvedValueOnce({ links: [made] })
		.mockRejectedValueOnce(new Error("offline"));
	await act(async () => { await sharing.turnOff(false); });
	await flush();
	expect(sharing.links).toEqual([]);
	expect(sharing.urls[made.id]).toBeUndefined();
	expect(sharing.copyMode).toBe("off");
});

it("turns link access on with a link that watches, and keeps its URL to share again", async () => {
	const client = sharingClient();
	await mount(client);
	expect(sharing.copyMode).toBe("off");
	let url = "";
	await act(async () => { url = await sharing.turnOn("24"); });
	expect(url).toBe(`https://cp.example/s/${CODE}`);
	expect(client.createShareLink).toHaveBeenCalledWith("o", "p", { sessionId: "s", role: "viewer", accessScope: "anyone", interaction: "view", modeCap: "read-only", expiresInHours: 24 });
	await flush();
	expect(sharing.copyMode).toBe("ready");
	expect(sharing.url).toBe(url);
	// Kept in the keychain, so the page shares the same link after it reopens.
	expect([...keychain.values()].map((value) => JSON.parse(value) as { url: string; userId: string })).toEqual([{ baseUrl: "https://cp.example", userId: "me", url, scope: JSON.stringify(["me", "o", "p", "s"]) }]);
});

it("shares a new link with the same access for one made on another device", async () => {
	const elsewhere = link({ id: "desk", role: "editor", modeCap: "standard", expiresAt: new Date(Date.now() + 5.5 * 3_600_000).toISOString() });
	const client = sharingClient({ links: [elsewhere] });
	await mount(client);
	expect(sharing.copyMode).toBe("new");
	await act(async () => { await sharing.copyNew(); });
	// No longer than the link it stands in for.
	expect(client.createShareLink).toHaveBeenCalledWith("o", "p", expect.objectContaining({ role: "editor", modeCap: "standard", expiresInHours: 5 }));
	expect(client.revokeShareLink).not.toHaveBeenCalled();
	await flush();
	expect(sharing.copyMode).toBe("ready");
});

it("turns every link off, removing who joined only when asked, and forgets their URLs", async () => {
	const client = sharingClient({ links: [link({ id: "a", joinedCount: 1 }), link({ id: "b", joinedCount: 1 }), link({ id: "other", sessionId: "s2" })] });
	await mount(client);
	expect(sharing.joined).toBe(2);
	expect(sharing.canRemoveJoined).toBe(true);
	let removed: number | undefined;
	await act(async () => { removed = await sharing.turnOff(true); });
	expect(removed).toBe(4);
	expect(client.revokeShareLink.mock.calls.map((call) => [call[2], call[3]])).toEqual([["a", true], ["b", true]]);
	await flush();
	expect(sharing.links).toEqual([]);
	expect(sharing.copyMode).toBe("off");
});

it("offers links only on a Cloud from before teams", async () => {
	const client = sharingClient({ access: new CloudError("Not found", { status: 404 }) });
	await mount(client);
	expect(sharing.access).toBeNull();
	expect(sharing.accessError).toBeUndefined();
});

it("cancels the covered page's reads and ignores them even if the transport answers after returning", async () => {
	const client = sharingClient({ links: [link({ id: "new" })] });
	let finish!: (value: { links: CloudShareLink[] }) => void;
	client.listShareLinks.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	await mount(client);
	const signal = client.listShareLinks.mock.calls[0]![2];
	act(() => renderer!.update(<Probe client={client} active={false} />));
	expect(signal?.aborted).toBe(true);
	await act(async () => renderer!.update(<Probe client={client} />));
	await act(async () => finish({ links: [link({ id: "old" })] }));
	expect(sharing.links.map((item) => item.id)).toEqual(["new"]);
});

it("doesn't make a new link after leaving during the check of the old one", async () => {
	const client = sharingClient({ links: [link()] });
	await mount(client);
	let finish!: (value: { links: CloudShareLink[] }) => void;
	client.listShareLinks.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	let copy!: Promise<string>;
	act(() => { copy = sharing.copyNew(); });
	act(() => renderer!.unmount());
	await act(async () => {
		finish({ links: [link()] });
		await expect(copy).rejects.toThrow();
	});
	expect(client.createShareLink).not.toHaveBeenCalled();
});

it("joins a keychain read, discards it on revoke and preserves another owner's replacement", async () => {
	const host = "https://cp.example";
	await rememberShareLinkUrl(host, "a", "l", "first");
	forgetShareLinksMadeHere();
	const get = vi.mocked(secureStore.getItemAsync).mockClear();
	let release!: () => void;
	const wait = new Promise<void>((done) => { release = done; });
	get.mockImplementationOnce(async (key) => {
		const value = keychain.get(key);
		await wait;
		return value ?? null;
	});
	const read = () => recallShareLinkUrls(host, "a", ["l"]);
	const pending = [read(), read()];
	await flush();
	expect(get).toHaveBeenCalledTimes(1);
	const removing = forgetShareLinkUrls(host, "a", ["l"]);
	const replacing = rememberShareLinkUrl(host, "b", "l", "second");
	release();
	await Promise.all([removing, replacing]);
	expect(await Promise.all(pending)).toEqual([{}, {}]);
	await forgetShareLinkUrls(host, "a", ["l"]);
	forgetShareLinksMadeHere();
	expect(await read()).toEqual({});
	expect(await recallShareLinkUrls(host, "b", ["l"])).toEqual({ l: "second" });
});

it("orders a new URL behind a late native delete and checks the session even on the same host and account", async () => {
	const host = "https://cp.example";
	await rememberShareLinkUrl(host, "me", "l", "first", "old");
	let release!: () => void;
	const wait = new Promise<void>((done) => { release = done; });
	let started!: () => void;
	const deleting = new Promise<void>((done) => { started = done; });
	vi.mocked(secureStore.deleteItemAsync).mockImplementationOnce(async (key) => {
		started();
		await wait;
		keychain.delete(key);
	});
	const removing = forgetShareLinkUrls(host, "me", ["l"], "old");
	await deleting;
	const replacing = rememberShareLinkUrl(host, "me", "l", "second", "new");
	release();
	await Promise.all([removing, replacing]);
	forgetShareLinksMadeHere();
	expect(await recallShareLinkUrls(host, "me", ["l"], "old")).toEqual({});
	expect(await recallShareLinkUrls(host, "me", ["l"], "new")).toEqual({ l: "second" });
});

it("doesn't restore a revoked entry when an earlier read returns late", async () => {
	const row = entry({ grantId: "g", subject: { kind: "team", teamId: "t" } });
	const client = sharingClient({ access: { entries: [row] } });
	await mount(client);
	let finish!: (access: CloudShareAccess) => void;
	client.getShareAccess.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	act(() => sharing.refresh());
	await act(async () => sharing.stop(row));
	await act(async () => finish({ entries: [row] }));
	expect(sharing.entries).toEqual([]);
});

it("cancels reads when the client changes without reading again on unrelated renders", async () => {
	const first = sharingClient();
	const next = sharingClient({ links: [link({ id: "next" })] });
	await mount(first);
	await act(async () => renderer!.update(<Probe client={next} />));
	expect(first.listShareLinks.mock.calls[0]![2]?.aborted).toBe(true);
	await act(async () => renderer!.update(<Probe client={next} />));
	expect(next.getShareAccess).toHaveBeenCalledTimes(1);
	expect(next.listShareLinks).toHaveBeenCalledTimes(1);
	expect(sharing.links.map((item) => item.id)).toEqual(["next"]);
});

it("withholds the local URL on return until the new visit checks access and live links", async () => {
	const client = sharingClient({ links: [link()] });
	await rememberShareLinkUrl(client.baseUrl, "me", "l1", "first");
	await mount(client);
	expect(sharing.url).toBe("first");
	act(() => renderer!.update(<Probe client={client} active={false} />));
	let finish!: (value: { links: CloudShareLink[] }) => void;
	client.listShareLinks.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	await act(async () => renderer!.update(<Probe client={client} />));
	expect(sharing.linkBusy).toBe(true);
	expect(sharing.copyMode).toBe("ready");
	expect(sharing.url).toBeUndefined();
	expect(sharing.urls).toEqual({});
	await act(async () => finish({ links: [] }));
	expect(sharing.linkBusy).toBe(false);
	expect(sharing.url).toBeUndefined();
});

it.each(["before", "after"])("keeps a grant when the refocus snapshot resolves %s creation", async (order) => {
	const client = sharingClient();
	await mount(client);
	const grant = entry({ grantId: "new", subject: { kind: "team", teamId: "t" } });
	let create!: (value: { entries: CloudShareEntry[] }) => void;
	client.createShareGrants.mockImplementationOnce(() => new Promise((resolve) => { create = resolve; }));
	let saved!: Promise<void>;
	act(() => { saved = sharing.share([{ kind: "team", teamId: "t", name: "Team", memberCount: 1 }], "viewer", "read-only"); });
	act(() => renderer!.update(<Probe client={client} active={false} />));
	let snapshot!: (value: CloudShareAccess) => void;
	client.getShareAccess.mockImplementationOnce(() => new Promise((resolve) => { snapshot = resolve; }));
	await act(async () => renderer!.update(<Probe client={client} />));
	if (order === "before") await act(async () => snapshot({ entries: [] }));
	client.state.access = { entries: [grant] };
	await act(async () => { create({ entries: [grant] }); await saved; });
	if (order === "after") await act(async () => snapshot({ entries: [] }));
	expect(sharing.entries).toEqual([grant]);
	expect(client.createShareGrants).toHaveBeenCalledTimes(1);
	expect(client.getShareAccess).toHaveBeenCalledTimes(3);
	expect(client.listShareLinks).toHaveBeenCalledTimes(2);
});

it.each(["before", "after"])("keeps a newly made URL when a refocus keychain read finishes %s creation", async (order) => {
	const client = sharingClient();
	await mount(client);
	const made = link({ id: "made" });
	let create!: (value: { link: CloudShareLink }) => void;
	client.createShareLink.mockImplementationOnce(() => new Promise((resolve) => { create = resolve; }));
	let saved!: Promise<string>;
	act(() => { saved = sharing.turnOn("24"); });
	act(() => renderer!.update(<Probe client={client} active={false} />));
	let recall!: (value: null) => void;
	vi.mocked(secureStore.getItemAsync).mockImplementationOnce(() => new Promise((resolve) => { recall = resolve; }));
	client.listShareLinks.mockResolvedValue({ links: [made] });
	await act(async () => renderer!.update(<Probe client={client} />));
	if (order === "before") await act(async () => recall(null));
	await act(async () => { create({ link: { ...made, code: CODE } }); await saved; });
	if (order === "after") await act(async () => recall(null));
	expect(sharing.url).toBe(await saved);
	expect(sharing.copyMode).toBe("ready");
	expect(client.createShareLink).toHaveBeenCalledTimes(1);
	expect(client.listShareLinks).toHaveBeenCalledTimes(3);
});

it("refreshes joined grants and links after a revoke completes on the next visit", async () => {
	const joined = entry({ grantId: "joined", subject: { kind: "team", teamId: "t" } });
	const client = sharingClient({ links: [link({ joinedCount: 1 })], access: { entries: [joined] } });
	await mount(client);
	let revoke!: () => void;
	client.revokeShareLink.mockImplementationOnce(() => new Promise((resolve) => { revoke = () => resolve({ removedGrants: 1 }); }));
	let pending!: Promise<number | undefined>;
	await act(async () => { pending = sharing.turnOff(true); });
	act(() => renderer!.update(<Probe client={client} active={false} />));
	let access!: (value: CloudShareAccess) => void;
	let list!: (value: { links: CloudShareLink[] }) => void;
	client.getShareAccess.mockImplementationOnce(() => new Promise((resolve) => { access = resolve; }));
	client.listShareLinks.mockImplementationOnce(() => new Promise((resolve) => { list = resolve; }));
	await act(async () => renderer!.update(<Probe client={client} />));
	client.state.access = { entries: [] };
	client.listShareLinks.mockResolvedValue({ links: [] });
	await act(async () => { revoke(); await pending; });
	await act(async () => { access({ entries: [joined] }); list({ links: [link()] }); });
	expect(sharing.entries).toEqual([]);
	expect(sharing.links).toEqual([]);
	expect(client.revokeShareLink).toHaveBeenCalledTimes(1);
	expect(client.getShareAccess).toHaveBeenCalledTimes(3);
	expect(client.listShareLinks).toHaveBeenCalledTimes(4);
});
