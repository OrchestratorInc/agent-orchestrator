import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactGroup, ArtifactRow } from "../../lib/artifacts";
import { SHARED_WITH_ME_GROUP_ID } from "../../lib/artifacts";
import { recordArtifactOpened } from "../../lib/opened-artifacts";
import { artifactKey } from "../../lib/artifacts";
import { OptionMenu, OptionMenuContent, OptionMenuTrigger } from "../ui/option-menu";
import { ArtifactBrowseDialog, ArtifactMenuPanel } from "./ComposerArtifactPicker";
import { ArtifactMenuLoading } from "./ComposerArtifactEntry";

const mocks = vi.hoisted(() => {
	// A local midday, so "an hour ago" is always today, whatever time the suite runs.
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
	return { groups: [] as ArtifactGroup[], pending: false };
});

vi.mock("../../hooks/useAllArtifacts", () => ({
	useAllArtifacts: () => ({ groups: mocks.groups, pending: mocks.pending }),
}));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: {}, ready: false, baseUrl: "", userId: "" }),
}));

const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
function row(name: string, sessionId: string, hours: number, extra: Partial<ArtifactRow> = {}): ArtifactRow {
	return { path: name, name, kind: "file", updatedAt: ago(hours), sessionId, sessionTitle: `Session ${sessionId}`, projectId: "p1", ...extra };
}

const pricing = row("pricing-analysis.html", "s1", 1);
const churn = row("churn-q3.csv", "s2", 2);
const deck = row("board-deck.pdf", "s3", 24 * 20, { projectId: "p2" });
const roadmap = row("q4-roadmap.html", "shared:l1", 30, { projectId: undefined, sessionTitle: "Design team", shared: { linkId: "l1", access: "restricted" } });

beforeEach(() => {
	window.localStorage.clear();
	mocks.groups = [
		{ id: "p1", name: "acme-web", isScratchpad: false, cloud: false, rows: [pricing, churn] },
		{ id: "p2", name: "billing", isScratchpad: false, cloud: false, rows: [deck] },
		{ id: SHARED_WITH_ME_GROUP_ID, name: "Shared with you", isScratchpad: false, cloud: true, rows: [roadmap] },
	];
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		const height = this.id === "artifact-browse-list" ? 600 : 44;
		return { top: 0, left: 0, right: 500, bottom: height, width: 500, height, x: 0, y: 0, toJSON() { return this; } } as DOMRect;
	});
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(500);
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.useRealTimers());

describe("ArtifactMenuPanel", () => {
	function renderMenu(onAdd = vi.fn(), onBrowse = vi.fn(), onBack = vi.fn()) {
		render(
			<OptionMenu defaultOpen>
				<OptionMenuTrigger>Add</OptionMenuTrigger>
				<OptionMenuContent>
					<ArtifactMenuPanel sessionId="s2" onAdd={onAdd} onBrowse={onBrowse} onClose={vi.fn()} onBack={onBack} />
				</OptionMenuContent>
			</OptionMenu>,
		);
		return { onAdd, onBrowse, onBack };
	}

	it("lists the most recently opened or changed first", async () => {
		recordArtifactOpened(artifactKey(deck));
		renderMenu();
		const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
		const names = items.filter((text) => /\.(html|csv|pdf)/.test(text));
		// Just opened leads; then by newest change.
		expect(names[0]).toContain("board-deck.pdf");
		expect(names[1]).toContain("pricing-analysis.html");
		expect(names[2]).toContain("churn-q3.csv");
		expect(screen.getByText("Recent")).toBeInTheDocument();
	});

	it("searches by name and adds the picked artifact", async () => {
		const { onAdd } = renderMenu();
		const search = await screen.findByRole("searchbox", { name: "Search artifacts" });
		fireEvent.change(search, { target: { value: "roadmap" } });
		const match = await screen.findByRole("menuitem", { name: /q4-roadmap\.html/ });
		await userEvent.click(match);
		expect(onAdd).toHaveBeenCalledWith([roadmap], expect.any(Function));
	});

	it("goes back to the + menu from its header or Backspace in an empty search", async () => {
		const { onBack } = renderMenu();
		await userEvent.click(screen.getByRole("menuitem", { name: "Artifacts" }));
		expect(onBack).toHaveBeenCalledTimes(1);
		fireEvent.keyDown(await screen.findByRole("searchbox"), { key: "Backspace" });
		expect(onBack).toHaveBeenCalledTimes(2);
	});

	it("keeps the rows already in while other sources still load", async () => {
		mocks.pending = true;
		renderMenu();
		expect(await screen.findByRole("menuitem", { name: /churn-q3\.csv/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Loading…" })).toHaveAttribute("data-disabled");
		fireEvent.change(screen.getByRole("searchbox", { name: "Search artifacts" }), { target: { value: "zzz-nothing" } });
		// No match yet, but more may come: still loading, not "no matches".
		expect(await screen.findByRole("menuitem", { name: "Loading…" })).toBeInTheDocument();
		expect(screen.queryByText("No matching artifacts")).toBeNull();
		mocks.pending = false;
	});

	it("adds nothing when Enter is pressed on a search with no matches", async () => {
		const { onAdd } = renderMenu();
		const search = await screen.findByRole("searchbox", { name: "Search artifacts" });
		fireEvent.change(search, { target: { value: "zzz-nothing" } });
		await screen.findByText("No matching artifacts");
		fireEvent.keyDown(search, { key: "Enter" });
		expect(onAdd).not.toHaveBeenCalled();
	});

	it("opens Browse all", async () => {
		const { onBrowse } = renderMenu();
		await userEvent.click(await screen.findByRole("menuitem", { name: "Browse all artifacts…" }));
		expect(onBrowse).toHaveBeenCalled();
	});
});

describe("ArtifactMenuLoading", () => {
	it("keeps Back and says the list is loading", async () => {
		const onBack = vi.fn();
		render(
			<OptionMenu defaultOpen>
				<OptionMenuTrigger>Add</OptionMenuTrigger>
				<OptionMenuContent>
					<ArtifactMenuLoading onBack={onBack} />
				</OptionMenuContent>
			</OptionMenu>,
		);
		expect(await screen.findByRole("menuitem", { name: "Loading…" })).toHaveAttribute("data-disabled");
		await userEvent.click(screen.getByRole("menuitem", { name: "Artifacts" }));
		expect(onBack).toHaveBeenCalled();
	});
});

describe("ArtifactBrowseDialog", () => {
	it("groups by date, filters, and adds the ticked artifacts", async () => {
		const onAdd = vi.fn();
		const onOpenChange = vi.fn();
		render(<ArtifactBrowseDialog open onOpenChange={onOpenChange} sessionId="s1" room={8} onAdd={onAdd} />);
		const list = await screen.findByRole("listbox");
		expect(within(list).getByText("Today")).toBeInTheDocument();
		expect(within(list).getByText("Earlier")).toBeInTheDocument();
		await userEvent.click(within(list).getByText("pricing-analysis.html"));
		await userEvent.click(within(list).getByText("q4-roadmap.html"));
		await userEvent.click(screen.getByRole("button", { name: "Add 2" }));
		expect(onAdd).toHaveBeenCalledWith([pricing, roadmap], expect.any(Function));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("narrows to shared links and to a search", async () => {
		render(<ArtifactBrowseDialog open onOpenChange={vi.fn()} sessionId="s1" room={8} onAdd={vi.fn()} />);
		await userEvent.click(screen.getByRole("radio", { name: "Shared with me" }));
		const list = screen.getByRole("listbox");
		expect(within(list).getAllByRole("option")).toHaveLength(1);
		await userEvent.click(screen.getByRole("radio", { name: "All" }));
		fireEvent.change(screen.getByRole("searchbox"), { target: { value: "deck" } });
		expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual([expect.stringContaining("board-deck.pdf")]);
		expect(within(list).queryByText("Today")).not.toBeInTheDocument();
	});

	it("adds the ticked artifacts with a double-clicked one", async () => {
		const onAdd = vi.fn();
		render(<ArtifactBrowseDialog open onOpenChange={vi.fn()} sessionId="s1" room={8} onAdd={onAdd} />);
		const list = await screen.findByRole("listbox");
		await userEvent.click(within(list).getByText("pricing-analysis.html"));
		await userEvent.dblClick(within(list).getByText("churn-q3.csv"));
		expect(onAdd).toHaveBeenCalledTimes(1);
		expect(onAdd.mock.calls[0]?.[0]).toEqual([pricing, churn]);
	});

		it("keeps a loading row under the rows already in while other sources load", async () => {
		mocks.pending = true;
		render(<ArtifactBrowseDialog open onOpenChange={vi.fn()} sessionId="s1" room={8} onAdd={vi.fn()} />);
		const list = await screen.findByRole("listbox");
		expect(within(list).getByText("pricing-analysis.html")).toBeInTheDocument();
		expect(within(list).getByRole("status")).toHaveTextContent("Loading…");
		mocks.pending = false;
	});

		it("says why a double-click past the message's room adds nothing", async () => {
		const onAdd = vi.fn();
		render(<ArtifactBrowseDialog open onOpenChange={vi.fn()} sessionId="s1" room={1} onAdd={onAdd} />);
		const list = await screen.findByRole("listbox");
		await userEvent.click(within(list).getByText("pricing-analysis.html"));
		await userEvent.dblClick(within(list).getByText("churn-q3.csv"));
		expect(onAdd).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent("1");
		expect(screen.getByRole("button", { name: "Add 2" })).toBeDisabled();
	});

	it("leaves Enter to a focused button", async () => {
		const onOpenChange = vi.fn();
		const onAdd = vi.fn();
		render(<ArtifactBrowseDialog open onOpenChange={onOpenChange} sessionId="s1" room={8} onAdd={onAdd} />);
		const cancel = await screen.findByRole("button", { name: "Cancel" });
		cancel.focus();
		const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		cancel.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(within(screen.getByRole("listbox")).getAllByRole("option").some((option) => option.getAttribute("aria-selected") === "true")).toBe(false);
	});

	it("offers This project from the session's project even when the session has no artifacts", async () => {
		render(<ArtifactBrowseDialog open onOpenChange={vi.fn()} sessionId="no-artifacts" projectId="p2" room={8} onAdd={vi.fn()} />);
		await userEvent.click(await screen.findByRole("radio", { name: "This project" }));
		expect(within(screen.getByRole("listbox")).getAllByRole("option").map((option) => option.textContent)).toEqual([expect.stringContaining("board-deck.pdf")]);
	});

	it("refuses more artifacts than the message has room for", async () => {
		render(<ArtifactBrowseDialog open onOpenChange={vi.fn()} sessionId="s1" room={1} onAdd={vi.fn()} />);
		const list = await screen.findByRole("listbox");
		await userEvent.click(within(list).getByText("pricing-analysis.html"));
		await userEvent.click(within(list).getByText("churn-q3.csv"));
		expect(screen.getByRole("button", { name: "Add 2" })).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveTextContent("1");
	});
});
