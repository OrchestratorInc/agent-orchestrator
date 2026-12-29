import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("./WorkingOrchestratorFace", () => ({ WorkingOrchestratorFace: "WorkingOrchestratorFace" }));
vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemeState: () => ({ theme, scheme: "dark" }), useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Platform: { OS: "ios" } }));
vi.mock("../notificationView", () => ({ relativeTime: () => "5m" }));

import type { OrchestratorListRow as Entry } from "./orchestratorList";
import { OrchestratorListRow } from "./OrchestratorListRow";

function render(element: React.ReactElement): ReactTestRenderer {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(element); });
	return renderer;
}

const entry = (extra: Partial<Entry> = {}): Entry => ({
	row: { project: { id: "release", name: "release", hostId: "mac", hostName: "Mac Studio" } } as Entry["row"],
	name: "Release Captain",
	look: "orange.drummer",
	character: "drummer",
	preview: "Ship 2.6 tonight.",
	at: "2026-12-21T12:00:00Z",
	unread: "3",
	state: "needs-you",
	...extra,
});

describe("OrchestratorListRow", () => {
	it("reads as a conversation and opens on tap", () => {
		const onOpen = vi.fn();
		const tree = render(<OrchestratorListRow entry={entry()} showMachine onOpen={onOpen} />);
		const button = tree.root.findByProps({ testID: "orchestrator-row-release" });
		expect(button.props.accessibilityLabel).toBe("Release Captain. on Mac Studio. 3 unread. Needs you. Ship 2.6 tonight. Updated 5 minutes ago");
		expect(tree.root.findAllByProps({ testID: "orchestrator-row-unread" }).length).toBeGreaterThan(0);
		expect(tree.root.findAllByProps({ testID: "orchestrator-row-question" }).length).toBeGreaterThan(0);
		act(() => button.props.onPress());
		expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ name: "Release Captain" }));
	});
	it("says it is working where the time goes", () => {
		const words = (state: Entry["state"]) => JSON.stringify(render(<OrchestratorListRow entry={entry({ state })} showMachine onOpen={() => {}} />).toJSON());
		expect(words("working")).toContain('"Working"');
		expect(words("idle")).not.toContain('"Working"');
	});
	it("shows no dot or unread mark for a quiet one, and no machine on a single machine", () => {
		const tree = render(<OrchestratorListRow entry={entry({ unread: undefined, state: "idle" })} showMachine={false} onOpen={() => {}} />);
		expect(tree.root.findAllByProps({ testID: "orchestrator-row-unread" })).toHaveLength(0);
		expect(tree.root.findAllByProps({ testID: "orchestrator-row-dot" })).toHaveLength(0);
		expect(tree.root.findByProps({ testID: "orchestrator-row-release" }).props.accessibilityLabel).toBe("Release Captain. Ship 2.6 tonight. Updated 5 minutes ago");
	});
});
