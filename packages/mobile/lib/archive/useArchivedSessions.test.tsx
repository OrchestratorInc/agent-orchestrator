import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ArchivePage } from "../api";

// A page of the archive asked for while its machine's connection is away waits
// for that machine's connection. It must never take another machine's: the
// store's lookup answers "the selected machine" with whichever connection is
// verified now, so a lookup kept from before the selection changed would.
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) } }));
const fixture = vi.hoisted(() => ({
	page: vi.fn<(host: string, cursor: string | null) => ArchivePage>(),
	app: null as unknown,
	listeners: new Set<() => void>(),
}));
vi.mock("../api", () => ({
	getArchivedSessions: async (config: Config, { cursor }: { cursor: string | null }) => fixture.page(config.host, cursor),
}));
vi.mock("../store", async () => {
	const React = await import("react");
	const subscribe = (listener: () => void) => { fixture.listeners.add(listener); return () => { fixture.listeners.delete(listener); }; };
	return { useApp: () => React.useSyncExternalStore(subscribe, () => fixture.app) };
});
import { useArchivedSessions, type ArchiveSource } from "./useArchivedSessions";

type Config = { host: string; hostId: string };
const machineA: Config = { host: "a.lan", hostId: "a" };
const machineB: Config = { host: "b.lan", hostId: "b" };
// As the store builds it: a lookup made for the selected machine, which reads
// the verified connection from a ref (cfgRef) and the other machines' own.
const verified = { current: null as Config | null };
function app(selected: string, primary: Config | null, others: Record<string, Config | null>) {
	verified.current = primary;
	return {
		hostStates: [], phoneNetwork: undefined, getPrimaryLastSyncAt: () => undefined,
		configForHost: (hostId: string) => hostId === selected ? verified.current : others[hostId] ?? null,
	};
}
const setApp = (next: unknown) => act(() => { fixture.app = next; for (const listener of fixture.listeners) listener(); });
const source: ArchiveSource = { hostId: "a", summary: { total: 3, byProject: {} } };
let renderer: ReactTestRenderer | undefined;
let archive: ReturnType<typeof useArchivedSessions>;
function Harness({ sources = [source], exhaustive = false, refreshToken = 0 } = {}) {
	archive = useArchivedSessions(sources, { active: true, exhaustive, inline: [], refreshToken });
	return null;
}
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.page.mockReset().mockReturnValue({ sessions: [], nextCursor: null });
});
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

it("waits for its own machine's connection, never the one selected meanwhile", async () => {
	// Machine A is selected, its connection away after an app switch: the first page waits.
	fixture.app = app("a", null, {});
	act(() => { renderer = create(<Harness />); });
	expect(fixture.page).not.toHaveBeenCalled();
	// Machine B is selected and verified before A comes back.
	setApp(app("b", machineB, { a: null }));
	await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
	expect(fixture.page).not.toHaveBeenCalled();
	// A's own connection is verified: the page goes there.
	setApp(app("b", machineB, { a: machineA }));
	await act(async () => { await vi.advanceTimersByTimeAsync(500); });
	expect(fixture.page.mock.calls).toEqual([["a.lan", null]]);
});

function page(ids: string[], nextCursor: string | null): ArchivePage {
	return { sessions: ids.map((id) => ({ id, isTerminated: true } as ArchivePage["sessions"][number])), nextCursor };
}

it("keeps a partial search retryable when a cursor repeats and continues other machines", async () => {
	fixture.app = app("a", machineA, { b: machineB });
	const sources = [source, { ...source, hostId: "b" }];
	const a = [page(["a1"], "A"), page(["a1", "a2", "a2"], "A")];
	const b = [page(["b1"], "A"), page(["b1", "b2"], "B"), page(["b3"], null)];
	fixture.page.mockImplementation((host) => (host === "a.lan" ? a : b).shift() ?? page([], null));
	await act(async () => { renderer = create(<Harness sources={sources} exhaustive />); });
	expect(archive.error).toBeTruthy();
	expect(archive.loading).toBe(false);
	expect(archive.rows.map((row) => row.id).sort()).toEqual(["a1", "a2", "b1", "b2", "b3"]);
	expect(fixture.page.mock.calls.filter(([host]) => host === "a.lan")).toEqual([["a.lan", null], ["a.lan", "A"]]);
	fixture.page.mockReturnValue(page(["a2", "a3"], null));
	await act(async () => archive.retry());
	expect(fixture.page).toHaveBeenLastCalledWith("a.lan", "A");
	expect(archive.error).toBeNull();
	expect(archive.rows.map((row) => row.id).sort()).toEqual(["a1", "a2", "a3", "b1", "b2", "b3"]);
});

it("stops a cursor cycle but accepts those cursors again after refresh", async () => {
	fixture.app = app("a", machineA, {});
	fixture.page.mockReturnValueOnce(page(["one"], "A"))
		.mockReturnValueOnce(page(["one", "two"], "B"))
		.mockReturnValueOnce(page(["two"], "A"));
	await act(async () => { renderer = create(<Harness exhaustive />); });
	expect(fixture.page.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "A", "B"]);
	expect(archive.error).toBeTruthy();
	expect(archive.rows).toHaveLength(2);
	fixture.page.mockReturnValueOnce(page(["one"], "A"))
		.mockReturnValueOnce(page(["one"], "B"))
		.mockReturnValueOnce(page(["two", "three"], null));
	await act(async () => renderer!.update(<Harness exhaustive refreshToken={1} />));
	expect(archive.error).toBeNull();
	expect(archive.rows.map((row) => row.id).sort()).toEqual(["one", "three", "two"]);
});

it("waits for Retry on a count change, then forgets old cursors when the archive shrinks", async () => {
	fixture.app = app("a", machineA, {});
	const board = (total: number) => <Harness exhaustive sources={[{ ...source, summary: { total, byProject: {} } }]} />;
	fixture.page.mockReturnValueOnce(page(["4"], "A")).mockReturnValueOnce(page(["4"], "A"));
	await act(async () => { renderer = create(board(4)); });
	await act(async () => renderer!.update(board(3)));
	expect(fixture.page.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "A"]);
	expect(archive.error).toBeTruthy();
	expect(archive.rows.map((row) => row.id)).toEqual(["4"]);

	fixture.page.mockReturnValueOnce(page(["3"], "C"))
		.mockReturnValueOnce(page(["3", "3"], "B"))
		.mockReturnValueOnce(page(["2"], "A"))
		.mockReturnValueOnce(page(["1"], null));
	await act(async () => archive.retry());
	expect(fixture.page.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "A", "A", null, "B", "A"]);
	expect(archive.error).toBeNull();
	expect(archive.hasMore).toBe(false);
	expect(archive.rows.map((row) => row.id)).toEqual(["3", "2", "1"]);
});
