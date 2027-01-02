import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
	Text: "Text",
	View: "View",
	Pressable: "Pressable",
	StyleSheet: { create: (styles: object) => styles },
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("expo-router", () => ({ useRouter: () => router }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../haptics", () => ({ haptics: { tap: () => {} } }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
// The sessions the store holds, set per test.
const app = vi.hoisted(() => ({ sessions: undefined as undefined | Array<{ id: string; artifacts?: Array<{ path: string; previousPaths?: string[] }> }>, lastSyncAt: 0 }));
vi.mock("../store", () => {
	const snapshot = () => ({ currentHostId: "lab-host", sessions: app.sessions, getLastSyncAt: () => app.lastSyncAt });
	return {
		useApp: snapshot,
		useAppSelector: <T,>(selector: (state: ReturnType<typeof snapshot>) => T) => selector(snapshot()),
	};
});
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#000" });
	return { useTheme: () => theme, useThemedStyles: (factory: (t: unknown) => unknown) => factory(theme) };
});

import { ARTIFACT_UNAVAILABLE, listedArtifactPath, ReportedArtifactRow } from "./ReportedArtifactRow";

let renderer: ReactTestRenderer | undefined;

// The report time, and a sync after it: a list read once the file was reported.
const REPORTED_AT = "2026-11-29T10:00:00Z";
const SYNCED_AFTER = Date.parse(REPORTED_AT) + 5_000;

function mount(reportedAt: string | undefined = REPORTED_AT) {
	act(() => {
		renderer = create(<ReportedArtifactRow sessionId="ao-1" artifact={{ path: "q3/report.html", name: "report.html" }} reportedAt={reportedAt} />);
	});
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	router.push.mockClear();
	app.sessions = undefined;
	app.lastSyncAt = SYNCED_AFTER;
});

afterEach(() => {
	act(() => renderer?.unmount());
	vi.unstubAllGlobals();
});

const pressables = () => renderer!.root.findAllByType("Pressable" as never);
const row = () => pressables()[0]!;
const texts = () => renderer!.root.findAllByType("Text" as never).map((node) => node.props.children);
const pushedPath = () => (router.push.mock.calls[0]?.[0] as { params: { path: string } }).params.path;

it("names the artifact in one row, with no page in it, and is named by its visible text", () => {
	mount();
	expect(texts()).toEqual(["Artifact", "report.html"]);
	expect(row().props.accessibilityRole).toBe("button");
	expect(row().props.accessibilityLabel).toBe("Artifact report.html");
});

it("opens the artifact viewer for that path on the session's host before the list has loaded", () => {
	mount();
	act(() => row().props.onPress());
	expect(router.push).toHaveBeenCalledExactlyOnceWith({
		pathname: "/artifact/[sessionId]",
		params: { sessionId: "ao-1", path: "q3/report.html", hostId: "lab-host" },
	});
});

it("opens a file renamed since it was reported where it is now", () => {
	app.sessions = [{ id: "ao-1", artifacts: [{ path: "other.html" }, { path: "q3/final/report.html", previousPaths: ["q3/report.html"] }] }];
	mount();
	act(() => row().props.onPress());
	expect(pushedPath()).toBe("q3/final/report.html");
});

it.each([
	["lists other files", [{ path: "other.html" }]],
	["lists nothing", []],
])("mutes the row and says why when a list read after the report %s", (_case, artifacts) => {
	app.sessions = [{ id: "ao-1", artifacts }];
	mount();
	expect(pressables()).toHaveLength(0);
	expect(texts()).toEqual(["Artifact", "report.html", ARTIFACT_UNAVAILABLE]);
	expect(router.push).not.toHaveBeenCalled();
});

it("keeps opening a file reported since the last list read, so a fresh report is never called gone", () => {
	// The poll (or the launch snapshot) read the list before the agent reported the file.
	app.sessions = [{ id: "ao-1", artifacts: [{ path: "other.html" }] }];
	app.lastSyncAt = Date.parse(REPORTED_AT) - 1_000;
	mount();
	expect(texts()).toEqual(["Artifact", "report.html"]);
	act(() => row().props.onPress());
	expect(pushedPath()).toBe("q3/report.html");
});

it("keeps opening when the report has no time to compare", () => {
	app.sessions = [{ id: "ao-1", artifacts: [] }];
	mount("");
	expect(pressables()).toHaveLength(1);
});

describe("listedArtifactPath", () => {
	it("prefers the file listed at the reported path over one renamed away from it", () => {
		expect(listedArtifactPath([{ path: "old/report.html", previousPaths: ["q3/report.html"] }, { path: "q3/report.html" }], "q3/report.html")).toBe("q3/report.html");
	});

	it("finds nothing when the list does not hold the file or is not loaded", () => {
		expect(listedArtifactPath([{ path: "other.html" }], "q3/report.html")).toBeUndefined();
		expect(listedArtifactPath(undefined, "q3/report.html")).toBeUndefined();
	});
});
