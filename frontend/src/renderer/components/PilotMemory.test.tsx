import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryTab } from "./PilotMemory";

type Query = Record<string, string | number | undefined>;
const get = vi.hoisted(() => vi.fn());
const clientFor = vi.hoisted(() => vi.fn());
// The fake client has GET only. A call to POST, PUT, PATCH or DELETE would throw.
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: (host?: string) => { clientFor(host); return { GET: get }; } }));

const page = (id: string, title: string, extra = {}) => ({
	id, title, summary: title + " summary", scope: "project/team", kind: "finding", status: "active",
	confidence: "high", review_after: "2027-01-15", tags: [], needs_review: false, ...extra,
});
const pages = [page("mem-one", "Export filters"), page("mem-two", "Old plan", { kind: "decision", status: "archived", confidence: "low", review_after: null })];
const bodies: Record<string, string> = { "mem-one": "Filters survive CSV export", "mem-two": "A" .repeat(3) };
const links: Record<string, unknown[]> = {
	"mem-one": [{ id: "mem-two", relation: "related", direction: "outbound", title: "Old plan" }, { ref: "git:abc", relation: "implements", direction: "external" }],
	"mem-two": [],
};

beforeEach(() => {
	get.mockImplementation(async (_path: string, { params }: { params: { query: Query } }) => {
		const q = params.query;
		if (q.view === "browse") {
			const wanted = String(q.query ?? "").toLowerCase();
			const results = pages.filter(p => (!wanted || p.title.toLowerCase().includes(wanted)) && (!q.status || q.status === "all" || p.status === q.status) &&
				(q.status || p.status === "active"));
			return { data: { result: { bound: true, results, next_offset: null } } };
		}
		if (q.view === "read") {
			const id = String(q.id);
			const chunked = id === "mem-two";
			const start = Number(q.offset ?? 0);
			return { data: { result: { metadata: pages.find(p => p.id === id), body: chunked ? ["one ", "two"][start ? 1 : 0] : bodies[id], next_offset: chunked && !start ? 4 : null, total_chars: 7 } } };
		}
		return { data: { result: { results: links[String(q.id)] ?? [], has_more: false } } };
	});
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const mount = (project = { id: "aoq-notes", hostId: undefined as string | undefined }) => render(
	<QueryClientProvider client={new QueryClient()}><MemoryTab project={project} name="Notes" /></QueryClientProvider>);

it("lists active pages with title, kind, status, confidence and review date", async () => {
	mount();
	const row = (await screen.findByText("Export filters")).closest("button")!;
	expect(row.textContent).toContain("finding · active · confidence high · review 2027-01-15");
	expect(screen.queryByText("Old plan")).toBeNull();
	expect(get).toHaveBeenCalledWith("/api/v1/projects/{projectId}/memory", { params: { path: { projectId: "aoq-notes" }, query: expect.objectContaining({ view: "browse", limit: 25, offset: 0 }) } });
});

it("searches, and filters by status and scope", async () => {
	mount();
	await screen.findByText("Export filters");
	fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
	expect(await screen.findByText("Old plan")).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Search memory"), { target: { value: " plan " } });
	fireEvent.change(screen.getByLabelText("Scope"), { target: { value: "project/team" } });
	fireEvent.click(screen.getByRole("button", { name: "Search" }));
	await waitFor(() => expect(screen.queryByText("Export filters")).toBeNull());
	expect(screen.getByText("Old plan")).toBeTruthy();
	expect(get).toHaveBeenLastCalledWith(expect.anything(), { params: expect.objectContaining({ query: expect.objectContaining({ view: "browse", query: "plan", scope: "project/team", status: "all" }) }) });
	fireEvent.change(screen.getByLabelText("Search memory"), { target: { value: "nothing" } });
	fireEvent.click(screen.getByRole("button", { name: "Search" }));
	expect((await screen.findByRole("status")).textContent).toBe("No pages match.");
});

it("reads a page, opens a related page in the same tab and goes back", async () => {
	mount();
	fireEvent.click((await screen.findByText("Export filters")).closest("button")!);
	expect((await screen.findByLabelText("Page text")).textContent).toBe("Filters survive CSV export");
	const related = within(await screen.findByRole("region", { name: "Related pages" }));
	expect(related.getByText("implements · external")).toBeTruthy();
	fireEvent.click(related.getByText("Old plan").closest("button")!);
	expect((await screen.findByRole("heading", { name: "Old plan" })).textContent).toBe("Old plan");
	expect((await screen.findByLabelText("Page text")).textContent).toBe("one ");
	fireEvent.click(screen.getByRole("button", { name: "Show more" }));
	await waitFor(() => expect(screen.getByLabelText("Page text").textContent).toBe("one two"));
	fireEvent.click(screen.getByRole("button", { name: "← Back" }));
	expect((await screen.findByRole("heading", { name: "Export filters" })).textContent).toBe("Export filters");
	fireEvent.click(screen.getByRole("button", { name: "← Back" }));
	expect(await screen.findByRole("search")).toBeTruthy();
});

it("shows page text as plain text", async () => {
	bodies["mem-one"] = "<img src=x onerror=alert(1)> **not bold**";
	mount();
	fireEvent.click((await screen.findByText("Export filters")).closest("button")!);
	const body = await screen.findByLabelText("Page text");
	expect(body.textContent).toBe("<img src=x onerror=alert(1)> **not bold**");
	expect(body.querySelector("img, strong")).toBeNull();
});

it("says so when the project has no Datashard binding", async () => {
	get.mockResolvedValue({ data: { result: { bound: false, results: [], next_offset: null } } });
	mount();
	expect(await screen.findByText(/no Datashard memory/)).toBeTruthy();
	expect(screen.queryByRole("list", { name: "Memory pages" })).toBeNull();
});

it("shows an error when the machine cannot answer", async () => {
	get.mockResolvedValue({ error: { message: "host offline" } });
	mount({ id: "aoq-notes", hostId: "the-closet" });
	expect((await screen.findByRole("alert")).textContent).toContain("Memory unavailable. host offline");
	expect(clientFor).toHaveBeenCalledWith("the-closet");
});

it("offers no action that changes memory", async () => {
	mount();
	await screen.findByText("Export filters");
	const controls = screen.getAllByRole("button").filter(button => !button.closest("ul"));
	expect(controls.map(button => button.textContent?.trim() || button.getAttribute("aria-label"))).toEqual(["Refresh memory", "Search"]);
	fireEvent.click(screen.getByText("Export filters").closest("button")!);
	await screen.findByLabelText("Page text");
	expect(screen.getAllByRole("button").map(button => button.textContent?.trim())).toEqual(["← Back", "Old plan" + "related · outbound"]);
});
