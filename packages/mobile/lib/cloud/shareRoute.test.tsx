import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CODE = "Ab3dEf6hIj9kLm2nOp5qRs";

const fixtures = vi.hoisted(() => ({
	params: {} as Record<string, string | undefined>,
	router: { replace: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => true) },
	cloud: {
		status: "ready" as string,
		client: { redeemShareLink: vi.fn() },
		refreshShared: vi.fn(async () => undefined),
	},
	alert: vi.fn(),
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Alert: { alert: fixtures.alert },
		ScrollView: host("ScrollView"),
		Text: host("Text"),
		TextInput: host("TextInput"),
		View: host("View"),
		StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
	};
});
vi.mock("expo-router", async () => {
	const React = await import("react");
	return {
		Stack: { Screen: (props: object) => React.createElement("StackScreen", props) },
		useLocalSearchParams: () => fixtures.params,
		useRouter: () => fixtures.router,
	};
});
vi.mock("./CloudProvider", () => ({ useCloud: () => fixtures.cloud }));
vi.mock("./components", async () => {
	const React = await import("react");
	return { CloudSignIn: () => React.createElement("CloudSignIn") };
});
vi.mock("../haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../Spinner", async () => {
	const React = await import("react");
	return { Spinner: (props: object) => React.createElement("Spinner", props) };
});
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemedStyles: () => new Proxy({}, { get: () => ({}) }) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../ui", async () => {
	const React = await import("react");
	return { Button: (props: object) => React.createElement("Button", props) };
});
vi.mock("../RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));

import OpenShareLinkRoute from "../../app/cloud/share";
import { CloudError } from "./errors";
import { SHARE_LINK_COPY } from "./shareLinks";

let renderer: ReactTestRenderer | undefined;

const shared = (sessionId?: string) => ({ shared: { project: { id: "p1", orgId: "org-b" }, sessionId } });
const render = async () => {
	await act(async () => { renderer = create(<OpenShareLinkRoute />); });
};
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	fixtures.params = {};
	fixtures.cloud.status = "ready";
	fixtures.cloud.client.redeemShareLink.mockReset();
	fixtures.router.replace.mockClear();
	fixtures.router.back.mockClear();
	fixtures.alert.mockClear();
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("a share link opened from outside the app", () => {
	beforeEach(() => { fixtures.params = { link: `ao-app://share/${CODE}` }; });

	// Nothing of the page shows: no field, no link, no header; the session replaces it.
	it("opens the session without showing the paste page", async () => {
		fixtures.cloud.client.redeemShareLink.mockResolvedValue(shared("s1"));
		await render();
		expect(fixtures.cloud.client.redeemShareLink).toHaveBeenCalledWith({ code: CODE });
		expect(renderer!.root.findAllByType("TextInput" as never)).toHaveLength(0);
		expect(textOf(renderer!)).not.toContain(CODE);
		expect(fixtures.router.replace).toHaveBeenCalledWith({
			pathname: "/session/[id]",
			params: { id: "s1", projectId: "p1", hostId: expect.any(String), orgId: "org-b" },
		});
	});

	it("shows a spinner only once opening is slow", async () => {
		fixtures.cloud.client.redeemShareLink.mockReturnValue(new Promise(() => {}));
		await render();
		expect(renderer!.root.findAllByType("Spinner" as never)).toHaveLength(0);
		await act(async () => { vi.advanceTimersByTime(400); });
		expect(renderer!.root.findAllByType("Spinner" as never)).toHaveLength(1);
	});

	// The person stays where they were, told why.
	it("says why a link can't open, then leaves the screen underneath as it was", async () => {
		fixtures.cloud.client.redeemShareLink.mockRejectedValue(new CloudError("gone", { status: 404 }));
		await render();
		expect(fixtures.router.replace).not.toHaveBeenCalled();
		expect(fixtures.alert).toHaveBeenCalledWith(SHARE_LINK_COPY.cantOpen, SHARE_LINK_COPY.expired, expect.any(Array), expect.any(Object));
		const [, , buttons] = fixtures.alert.mock.calls[0]!;
		buttons[0].onPress();
		expect(fixtures.router.back).toHaveBeenCalled();
	});

	// Signing in needs a page, which then opens the link itself.
	it("hands the link to the paste page when Cloud isn't signed in", async () => {
		fixtures.cloud.status = "signed-out";
		await render();
		expect(fixtures.cloud.client.redeemShareLink).not.toHaveBeenCalled();
		expect(fixtures.router.replace).toHaveBeenCalledWith({ pathname: "/cloud/share", params: { pending: `ao-app://share/${CODE}` } });
	});
});

describe("the paste page with a link to open after sign-in", () => {
	beforeEach(() => { fixtures.params = { pending: `ao-app://share/${CODE}` }; });

	it("opens it behind a spinner, not the filled-in form", async () => {
		fixtures.cloud.client.redeemShareLink.mockReturnValue(new Promise(() => {}));
		await render();
		expect(renderer!.root.findAllByType("TextInput" as never)).toHaveLength(0);
		expect(renderer!.root.findAllByType("Spinner" as never)).toHaveLength(1);
	});

	it("shows the form with the link and the reason when it can't open", async () => {
		fixtures.cloud.client.redeemShareLink.mockRejectedValue(new CloudError("forbidden", { status: 403 }));
		await render();
		const input = renderer!.root.findByType("TextInput" as never);
		expect(input.props.value).toBe(`ao-app://share/${CODE}`);
		expect(textOf(renderer!)).toContain(SHARE_LINK_COPY.notForYou);
	});
});
