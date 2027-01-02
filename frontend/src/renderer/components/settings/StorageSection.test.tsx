import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { components } from "../../../api/schema";
import { apiClient } from "../../lib/api-client";
import { StorageSection } from "./StorageSection";

type Item = components["schemas"]["StorageItem"];
type Storage = components["schemas"]["StorageResponse"];

const GB = 1_000_000_000;

const simulator = (name: string, over: Partial<Item> = {}): Item => ({ kind: "simulator", id: name, name, detail: "iOS 27.1", bytes: 2 * GB, state: "free", ...over });
const session = (n: number, over: Partial<Item> = {}): Item => ({ kind: "session", id: `s-${n}`, name: `Session ${n}`, detail: "demo", bytes: GB, state: "free", sessionId: `s-${n}`, sessionTitle: `Session ${n}`, ...over });

const build = (name: string, over: Partial<Item> = {}): Item => ({ kind: "build", id: `b-${name}`, name, detail: "demo", bytes: GB / 4, usedAt: new Date().toISOString(), state: "free", ...over });

/** The daemon: what it lists, and why it refuses to delete an id. */
function serve(items: Item[], { refuse = {}, ...over }: Partial<Storage> & { refuse?: Record<string, string> } = {}) {
	const daemon = { items, deleted: [] as string[] };
	vi.spyOn(apiClient, "GET").mockImplementation((async (path: string) => (path === "/api/v1/storage"
		? { data: { freeBytes: 48 * GB, totalBytes: 500 * GB, measuring: false, errors: null, ...over, items: daemon.items } }
		: { data: { projects: [], sessions: [] } })) as never);
	vi.spyOn(apiClient, "POST").mockImplementation((async (_path: string, { body }: { body: { id: string } }) => {
		if (refuse[body.id]) return { error: { code: "STORAGE_ITEM_IN_USE", message: refuse[body.id] } };
		daemon.deleted.push(body.id);
		daemon.items = daemon.items.filter((item) => item.id !== body.id);
		return {};
	}) as never);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(<QueryClientProvider client={client}><StorageSection /></QueryClientProvider>);
	return { daemon, client };
}

const box = (name: RegExp | string) => screen.getByRole("checkbox", { name });
const deleteTicked = async () => {
	await userEvent.click(screen.getByRole("button", { name: "Delete" }));
	const dialog = await screen.findByRole("dialog");
	return { dialog, confirm: () => userEvent.click(within(dialog).getByRole("button", { name: "Delete" })) };
};

afterEach(() => vi.restoreAllMocks());

it("locks running and in-use rows", async () => {
	serve([
		simulator("Free one"),
		simulator("On", { state: "running" }),
		simulator("Held", { state: "in_use", sessionId: "s-9", sessionTitle: "Header blur" }),
	]);
	expect(await screen.findByRole("checkbox", { name: /Free one/ })).toBeEnabled();
	expect(screen.queryByRole("checkbox", { name: /^On/ })).toBeNull();
	expect(screen.queryByRole("checkbox", { name: /Held/ })).toBeNull();
	expect(screen.getByText("iOS 27.1 · Running")).toBeInTheDocument();
	expect(screen.getByText("iOS 27.1 · In use by Header blur")).toBeInTheDocument();
	await userEvent.click(box("Select all: Simulators"));
	expect(screen.getByText("1 selected · 2 GB")).toBeInTheDocument();
});

it("ticking a group reveals its hidden rows", async () => {
	serve([1, 2, 3, 4, 5, 6, 7].map((n) => session(n)));
	expect(await screen.findByRole("button", { name: "Show 2 more" })).toBeInTheDocument();
	expect(screen.queryByText("Session 7")).toBeNull();
	await userEvent.click(box("Select all: Session packages and builds"));
	expect(box(/Session 7/)).toBeChecked();
	expect(screen.getByText("7 selected · 7 GB")).toBeInTheDocument();
	await userEvent.click(box(/Session 7/));
	expect(box("Select all: Session packages and builds")).toBePartiallyChecked();
});

it("keeps a ticked or failed row in sight when a new measurement moves it down", async () => {
	const { daemon, client } = serve([1, 2, 3, 4, 5, 6, 7].map((n) => session(n, { bytes: undefined })), { refuse: { "s-5": "Session 5 is working." } });
	await userEvent.click(await screen.findByRole("checkbox", { name: /Session 5/ }));
	daemon.items = [session(6), session(7), ...[1, 2, 3, 4, 5].map((n) => session(n, { bytes: undefined }))];
	await client.invalidateQueries();
	expect(await screen.findByRole("checkbox", { name: /Session 7/ })).not.toBeChecked();
	expect(box(/Session 5/)).toBeChecked();
	expect(screen.getByRole("button", { name: "Show 1 more" })).toBeInTheDocument();
	await (await deleteTicked()).confirm();
	expect(await screen.findByText("Not deleted: Session 5 is working.")).toBeInTheDocument();
	expect(box(/Session 5/)).not.toBeChecked();
});

it("asks once and names devices and sessions", async () => {
	const { daemon } = serve([simulator("A"), simulator("B"), session(1), session(2, { bytes: undefined })]);
	for (const name of [/^A/, /^B/, /Session 1/, /Session 2/]) await userEvent.click(await screen.findByRole("checkbox", { name }));
	const { dialog, confirm } = await deleteTicked();
	expect(dialog).toHaveTextContent("Delete at least 5 GB?");
	expect(dialog).toHaveTextContent("2 devices are deleted with the apps and data on them.");
	expect(dialog).toHaveTextContent("Packages and builds of 2 sessions are deleted. Code and chats stay, and the next build takes longer.");
	expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
	expect(daemon.deleted).toEqual([]);
	await confirm();
	await screen.findByText("Nothing to delete");
	expect(daemon.deleted).toEqual(["A", "B", "s-1", "s-2"]);
});

it("lists saved app builds by project and says what deleting one means", async () => {
	const { daemon } = serve([build("iOS"), build("Android", { state: "in_use" }), simulator("A")]);
	const row = await screen.findByRole("checkbox", { name: /^demo ?iOS · Used today/ });
	expect(screen.getByText("Android · In use")).toBeInTheDocument();
	await userEvent.click(row);
	expect(box("Select all: Saved app builds")).toBeChecked();
	const { dialog, confirm } = await deleteTicked();
	expect(dialog).toHaveTextContent("1 saved app build is deleted. The next session that needs it builds the app again.");
	expect(dialog).not.toHaveTextContent("device");
	await confirm();
	await waitFor(() => expect(daemon.deleted).toEqual(["b-iOS"]));
});

it("keeps going when one delete fails and shows why", async () => {
	const { daemon } = serve([simulator("A"), simulator("B"), simulator("C")], { refuse: { B: "This device is running. Turn it off first." } });
	await userEvent.click(await screen.findByRole("checkbox", { name: "Select all: Simulators" }));
	await (await deleteTicked()).confirm();
	expect(await screen.findByText("Not deleted: This device is running. Turn it off first.")).toBeInTheDocument();
	await waitFor(() => expect(daemon.deleted).toEqual(["A", "C"]));
	await waitFor(() => expect(screen.queryByText("C")).toBeNull());
	expect(box(/^B/)).not.toBeChecked();
	expect(screen.queryByText(/selected/)).toBeNull();
});

it("drops the tick of a row that became in use", async () => {
	const { daemon, client } = serve([simulator("A"), simulator("B")]);
	await userEvent.click(await screen.findByRole("checkbox", { name: "Select all: Simulators" }));
	daemon.items = [simulator("A", { state: "in_use" }), simulator("B")];
	await client.invalidateQueries();
	expect(await screen.findByText("1 selected · 2 GB")).toBeInTheDocument();
	daemon.items = [simulator("A"), simulator("B")];
	await client.invalidateQueries();
	expect(await screen.findByRole("checkbox", { name: /^A/ })).not.toBeChecked();
});

it("shows the reason when simulators cannot be read", async () => {
	serve([session(1)], { errors: { simulator: "simctl is missing" } });
	expect(await screen.findByText("Couldn't be read: simctl is missing")).toBeInTheDocument();
	expect(box(/Session 1/)).toBeEnabled();
});
