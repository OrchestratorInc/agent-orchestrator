import { render, screen } from "@testing-library/react";
import { Suspense, type ComponentType } from "react";
import { describe, expect, it, vi } from "vitest";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";

const h = vi.hoisted(() => ({ search: {} as { project?: string; host?: string; report?: boolean } }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	createFileRoute: () => (options: unknown) => ({ options, useSearch: () => h.search }),
}));
vi.mock("../components/NewChatPage", () => ({
	NewChatPage: ({ home, projectId }: { home?: boolean; projectId: string }) => (
		<div data-testid="new-chat-page" data-home={String(Boolean(home))} data-project={projectId} />
	),
}));

import { Route as HomeRoute } from "../routes/_shell.index";
import { Route as NewRoute, validateNewChatSearch } from "../routes/_shell.new";

// Route components are code-split (lazy), so they render inside Suspense.
async function renderRoute(route: typeof HomeRoute | typeof NewRoute) {
	const Component = route.options.component as ComponentType & { preload?: () => Promise<unknown> };
	await Component.preload?.();
	render(<Suspense fallback={null}><Component /></Suspense>);
	return screen.findByTestId("new-chat-page");
}

describe("shell index route", () => {
	it("opens the app on Home: the New session page, with its recents", async () => {
		h.search = {};
		const page = await renderRoute(HomeRoute);
		expect(page).toHaveAttribute("data-home", "true");
		expect(page).toHaveAttribute("data-project", STANDALONE_WORKSPACE_ID);
	});

	it("keeps the '+' New session page as it is, with no recents", async () => {
		h.search = { project: "proj-1" };
		const page = await renderRoute(NewRoute);
		expect(page).toHaveAttribute("data-home", "false");
		expect(page).toHaveAttribute("data-project", "proj-1");
	});

	it("reads the same search on both pages", () => {
		const search = { project: "proj-1", host: "box", report: true, junk: 1 };
		expect((HomeRoute.options as { validateSearch: unknown }).validateSearch).toBe(validateNewChatSearch);
		expect(validateNewChatSearch(search)).toEqual({ project: "proj-1", host: "box", report: true });
	});
});
