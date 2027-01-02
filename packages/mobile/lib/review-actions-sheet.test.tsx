import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const announce = vi.hoisted(() => vi.fn());
const theme = vi.hoisted(() => new Proxy({} as Record<string, string>, { get: (_target, key) => `#${String(key)}` }));

vi.mock("react-native", () => ({
	AccessibilityInfo: { announceForAccessibility: announce },
	ScrollView: "ScrollView",
	StyleSheet: { create: (styles: object) => styles },
	Text: "Text",
	View: "View",
}));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => theme,
	useThemedStyles: (make: (t: typeof theme) => object) => make(theme),
	useThemeState: () => ({ scheme: "dark" }),
}));
vi.mock("./ui", () => ({ SheetHeader: "SheetHeader", SHEET_SCROLL_CONTENT: { padding: 20 } }));
vi.mock("./divider", () => ({ rowDividerWidth: 1 }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./item-actions-menu", () => ({ ItemActionsMenu: "ItemActionsMenu" }));
vi.mock("./item-actions-menu.ios", () => ({ ItemActionsPullDown: "ItemActionsPullDown" }));
vi.mock("./reviewer-picker", () => ({ ReviewerPicker: "ReviewerPicker" }));
vi.mock("./reviewer-picker.ios", () => ({ ReviewerPicker: "ReviewerPicker" }));
vi.mock("./toolbarIcon.android", () => ({ materialDrawable: (name: string) => `drawable:${name}` }));
vi.mock("@expo/ui", async () => {
	const React = await import("react");
	return { Host: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("Host", props, children) };
});
vi.mock("@expo/ui/jetpack-compose", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		CircularProgressIndicator: host("CircularProgressIndicator"),
		Column: host("Column"),
		Host: host("ComposeHost"),
		Icon: host("Icon"),
		ListItem: Object.assign(host("ListItem"), {
			HeadlineContent: host("Headline"),
			SupportingContent: host("Supporting"),
			LeadingContent: host("Leading"),
			TrailingContent: host("Trailing"),
		}),
		Switch: host("ComposeSwitch"),
		Text: host("ComposeText"),
	};
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
	alpha: (value: number) => ({ alpha: value }),
	clickable: (handler: () => void) => ({ clickable: handler }),
	size: (width: number, height: number) => ({ size: [width, height] }),
	testID: (tag: string) => ({ testID: tag }),
	toggleable: (value: boolean, handler: () => void, options: object) => ({ toggleable: { value, handler, ...options } }),
}));
vi.mock("@expo/ui/swift-ui", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Button: host("SwiftButton"),
		Form: host("Form"),
		HStack: host("HStack"),
		Image: host("Image"),
		Label: host("Label"),
		ProgressView: host("ProgressView"),
		Section: host("Section"),
		Spacer: host("Spacer"),
		Text: host("SwiftText"),
		Toggle: host("Toggle"),
		VStack: host("VStack"),
	};
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
	const record = (name: string) => (...args: unknown[]) => ({ modifier: name, args });
	return {
		accessibilityHint: record("accessibilityHint"),
		disabled: record("disabled"),
		font: record("font"),
		foregroundStyle: record("foregroundStyle"),
		italic: record("italic"),
		lineLimit: record("lineLimit"),
		listRowBackground: record("listRowBackground"),
		scrollContentBackground: record("scrollContentBackground"),
		scrollIndicators: record("scrollIndicators"),
		textSelection: record("textSelection"),
		tint: record("tint"),
	};
});

import { ReviewActionsSheet } from "./review-actions-sheet";
import { ReviewActionsSheet as IOSReviewActionsSheet } from "./review-actions-sheet.ios";
import type { ReviewActionsSheetProps } from "./review-actions-sheet.types";
import { stateOpacity } from "./tokens";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	announce.mockClear();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function render(element: React.ReactElement) {
	await act(async () => { renderer = create(element); });
	return renderer!.root;
}

function sheet(overrides: Partial<ReviewActionsSheetProps> = {}): ReviewActionsSheetProps {
	return {
		subtitle: "PR #12 · Fix login",
		alerts: [],
		policies: [
			{ key: "autoReviewEnabled", title: "Auto review", description: "Reviews every push.", value: false, busy: false },
			{ key: "autoInjectReview", title: "Automatically fix review comments", description: "Sends review comments to the worker.", value: true, busy: true },
		],
		locked: false,
		onPolicyChange: vi.fn(),
		externalReviewers: [{ id: "octocat", detail: "2 comments", busy: false }, { id: "hubot", detail: "1 comment", busy: true }],
		onRerequest: vi.fn(),
		...overrides,
	};
}

describe("review actions sheet on Android", () => {
	it("toggles an automation setting from the whole row, and takes no toggle while it saves", async () => {
		const onPolicyChange = vi.fn();
		const root = await render(<ReviewActionsSheet {...sheet({ onPolicyChange })} />);
		const [autoReview, saving] = root.findAllByType("ListItem" as never).slice(0, 2);
		const toggle = autoReview.props.modifiers.find((entry: { toggleable?: object }) => entry.toggleable).toggleable;
		expect(toggle).toMatchObject({ value: false, role: "switch" });
		toggle.handler();
		expect(onPolicyChange).toHaveBeenCalledWith("autoReviewEnabled", true);
		expect(saving.findAllByType("CircularProgressIndicator" as never)).toHaveLength(1);
		expect(saving.props.modifiers.some((entry: { toggleable?: object }) => entry.toggleable)).toBe(false);
	});

	it("asks a reviewer again from its row, and dims the rows that wait while another action runs", async () => {
		const onRerequest = vi.fn();
		let root = await render(<ReviewActionsSheet {...sheet({ onRerequest })} />);
		const rows = root.findAllByType("ListItem" as never).slice(2);
		rows[0].props.modifiers.find((entry: { clickable?: () => void }) => entry.clickable).clickable();
		expect(onRerequest).toHaveBeenCalledWith("octocat");
		await act(async () => renderer?.unmount());
		root = await render(<ReviewActionsSheet {...sheet({ locked: true })} />);
		const [waiting, running] = root.findAllByType("ListItem" as never).slice(2);
		expect(waiting.props.modifiers).toEqual([{ alpha: stateOpacity.disabled }]);
		// The running row keeps full strength so its spinner reads, and takes no second press.
		expect(running.props.modifiers).toEqual([]);
	});

	it("marks section titles as headers", async () => {
		const root = await render(<ReviewActionsSheet {...sheet()} />);
		const headers = root.findAll((node) => node.type === ("Text" as never) && node.props.accessibilityRole === "header");
		expect(headers.map((node) => node.props.children)).toEqual(["Automation", "Orchestrator reviewer", "External reviewers"]);
	});

	it("announces failures", async () => {
		const root = await render(<ReviewActionsSheet {...sheet({ alerts: ["Could not resolve this comment."] })} />);
		const alert = root.findAll((node) => node.type === ("Text" as never) && node.props.accessibilityRole === "alert");
		expect(alert.map((node) => [node.props.children, node.props.accessibilityLiveRegion])).toEqual([["Could not resolve this comment.", "polite"]]);
	});
});

describe("review actions sheet on iOS", () => {
	it("toggles an automation setting, with a spinner in place of the one that saves", async () => {
		const onPolicyChange = vi.fn();
		const root = await render(<IOSReviewActionsSheet {...sheet({ onPolicyChange })} />);
		const toggles = root.findAllByType("Toggle" as never);
		expect(toggles).toHaveLength(1);
		toggles[0].props.onIsOnChange(true);
		expect(onPolicyChange).toHaveBeenCalledWith("autoReviewEnabled", true);
		expect(root.findAllByType("ProgressView" as never).length).toBeGreaterThanOrEqual(1);
	});

	it("disables the controls while another action runs", async () => {
		const root = await render(<IOSReviewActionsSheet {...sheet({ locked: true })} />);
		expect(root.findByType("Toggle" as never).props.modifiers).toContainEqual({ modifier: "disabled", args: [true] });
		for (const button of root.findAllByType("SwiftButton" as never)) expect(button.props.modifiers).toContainEqual({ modifier: "disabled", args: [true] });
	});

	it("asks a reviewer again from its button row", async () => {
		const onRerequest = vi.fn();
		const root = await render(<IOSReviewActionsSheet {...sheet({ onRerequest })} />);
		const [idle, busy] = root.findAllByType("SwiftButton" as never);
		expect(busy.findAllByType("ProgressView" as never)).toHaveLength(1);
		idle.props.onPress();
		expect(onRerequest).toHaveBeenCalledWith("octocat");
	});

	// The PR's comments are on its page now; the sheet is the reviewer's settings.
	it("lists no review comments", async () => {
		const root = await render(<IOSReviewActionsSheet {...sheet()} />);
		expect(root.findAll((node) => node.type === ("ItemActionsPullDown" as never))).toHaveLength(0);
	});

	it("reads each new failure aloud once", async () => {
		await render(<IOSReviewActionsSheet {...sheet({ alerts: ["Could not load review actions."] })} />);
		expect(announce).toHaveBeenCalledWith("Could not load review actions.");
		await act(async () => renderer!.update(<IOSReviewActionsSheet {...sheet({ alerts: ["Could not load review actions.", "Pull request not found."] })} />));
		expect(announce.mock.calls.map((call) => call[0])).toEqual(["Could not load review actions.", "Pull request not found."]);
	});
});

// Before the session's settings are read (or while the machine reconnects), the
// reviewer row waits; "no reviewer agents" is only for a machine that has none.
describe("the reviewer row before the settings are read", () => {
	const none = "No reviewer agents are available. Install or sign in to an agent on desktop.";
	const says = (root: Awaited<ReturnType<typeof render>>, text: string) => root.findAll((node) => node.props.children === text).length > 0;

	it("shows a spinner on Android", async () => {
		const root = await render(<ReviewActionsSheet {...sheet({ externalReviewers: [], policies: [], reviewersLoading: true })} />);
		expect(says(root, none)).toBe(false);
		expect(root.findAllByType("CircularProgressIndicator" as never)).toHaveLength(1);
		await act(async () => renderer!.update(<ReviewActionsSheet {...sheet({ externalReviewers: [], policies: [] })} />));
		expect(says(renderer!.root, none)).toBe(true);
	});

	it("shows a spinner on iOS", async () => {
		const root = await render(<IOSReviewActionsSheet {...sheet({ externalReviewers: [], policies: [], reviewersLoading: true })} />);
		expect(says(root, none)).toBe(false);
		expect(root.findAllByType("ProgressView" as never)).toHaveLength(1);
		await act(async () => renderer!.update(<IOSReviewActionsSheet {...sheet({ externalReviewers: [], policies: [] })} />));
		expect(says(renderer!.root, none)).toBe(true);
	});
});
