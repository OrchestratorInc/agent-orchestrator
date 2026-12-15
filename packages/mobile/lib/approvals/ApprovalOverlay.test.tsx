import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("react-native", () => ({
	Text: "Text",
	View: "View",
	StyleSheet: { create: <T,>(styles: T) => styles },
}));
vi.mock("../ThemeProvider", async () => {
	const { darkTheme } = await import("../theme");
	return { useThemedStyles: (factory: (t: typeof darkTheme) => unknown) => factory(darkTheme) };
});
vi.mock("./BrowserApprovalCard", () => ({
	BrowserApprovalCard: (props: { card: ApprovalCard }) => createElement("Card", props),
}));

import { ApprovalOverlay } from "./ApprovalOverlay";
import type { ApprovalCard, ApprovalDecision, DecisionResult } from "./types";

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	if (renderer) act(() => renderer!.unmount());
	renderer = undefined;
});

const card = (id: string, summary: string): ApprovalCard => ({
	id, sessionId: "s1", summary, site: "shop.example", reason: "", expiresAt: "2026-11-23T10:01:30Z", canDecide: true, canAllowSite: true,
});
const older = card("apr_old", `Click "Place order" on shop.example`);
const newer = card("apr_new", `Click "Delete repository" on github.com`);
const shown = () => renderer!.root.findAll((n) => (n.type as unknown) === "Card").map((n) => (n.props.card as ApprovalCard).id);
const render = (openedFor: string | undefined, decide = vi.fn<(id: string, d: ApprovalDecision) => Promise<DecisionResult>>()) => {
	act(() => {
		renderer = create(createElement(ApprovalOverlay, { subscribe: (onChange) => { onChange([older, newer]); return () => {}; }, decide, openedFor }));
	});
	return decide;
};

it("a tapped push opens the approval it was for, not the oldest one waiting", () => {
	render("apr_new");
	expect(shown()).toEqual(["apr_new"]);
});

it("without a push, the oldest waiting approval comes first", () => {
	render(undefined);
	expect(shown()).toEqual(["apr_old"]);
});

it("after the tapped approval is decided, the next one waiting shows", async () => {
	const decide = render("apr_new", vi.fn(async () => "decided" as const));
	await act(async () => { await renderer!.root.findByType("Card" as never).props.onDecide("deny"); });
	expect(decide).toHaveBeenCalledWith("apr_new", "deny");
	expect(shown()).toEqual(["apr_old"]);
});
