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
const config = { host: "a.test", port: 3011 };
vi.mock("../store", () => ({ useApp: () => ({ config }) }));
vi.mock("./localApprovals", () => ({ subscribeApprovals: vi.fn(), decideApproval: vi.fn() }));
let focused = true;
vi.mock("expo-router/react-navigation", () => ({ useIsFocused: () => focused }));

import { LocalSessionApprovals } from "./LocalSessionApprovals";
import { decideApproval, subscribeApprovals } from "./localApprovals";
import type { ApprovalCard } from "./types";

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	if (renderer) act(() => renderer!.unmount());
	renderer = undefined;
	focused = true;
	vi.mocked(subscribeApprovals).mockReset();
});

const waiting: ApprovalCard = {
	id: "apr_1", sessionId: "s1", summary: `Click "Place order" on shop.example`, site: "shop.example", reason: "",
	expiresAt: "2026-11-23T10:01:30Z", canDecide: true, canAllowSite: true,
};

it("a local session's screen shows the approval its agent waits on, and decides it on that machine", async () => {
	vi.mocked(subscribeApprovals).mockImplementation((_config, _session, onChange) => { onChange([waiting]); return () => {}; });
	vi.mocked(decideApproval).mockResolvedValue("decided");
	act(() => { renderer = create(createElement(LocalSessionApprovals, { sessionId: "s1" })); });

	expect(vi.mocked(subscribeApprovals).mock.calls[0].slice(0, 2)).toEqual([config, "s1"]);
	const card = renderer!.root.findByType("Card" as never);
	expect((card.props.card as ApprovalCard).id).toBe("apr_1");
	await act(async () => { await card.props.onDecide("deny"); });
	expect(decideApproval).toHaveBeenCalledWith(config, "apr_1", "deny");
});

// Preview, Files or an artifact pushed over the chat leaves it mounted; it
// must not keep polling the same session underneath.
it("reads approvals only while its screen is focused", () => {
	const stop = vi.fn();
	vi.mocked(subscribeApprovals).mockImplementation(() => stop);
	act(() => { renderer = create(createElement(LocalSessionApprovals, { sessionId: "s1" })); });
	expect(subscribeApprovals).toHaveBeenCalledTimes(1);

	focused = false;
	act(() => renderer!.update(createElement(LocalSessionApprovals, { sessionId: "s1" })));
	expect(stop).toHaveBeenCalledTimes(1);
	expect(subscribeApprovals).toHaveBeenCalledTimes(1);

	focused = true;
	act(() => renderer!.update(createElement(LocalSessionApprovals, { sessionId: "s1" })));
	expect(subscribeApprovals).toHaveBeenCalledTimes(2);
});
