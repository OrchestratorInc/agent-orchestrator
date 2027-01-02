import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	saved: new Map<string, string>(),
	failSaves: false,
	pathname: "/",
	push: vi.fn(),
	close: vi.fn(),
	mode: "v2",
	track: vi.fn(),
}));
const router = { push: fixtures.push };

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => fixtures.saved.get(key) ?? null,
		setItem: async (key: string, value: string) => {
			if (fixtures.failSaves) throw new Error("disk full");
			fixtures.saved.set(key, value);
		},
	},
}));
vi.mock("expo-router", () => ({ usePathname: () => fixtures.pathname, useRouter: () => router, useLocalSearchParams: () => ({}) }));
vi.mock("../telemetry/runtime", () => ({ trackOrchestratorV2Intro: fixtures.track }));
vi.mock("react-native", () => {
	const host = (name: string) => ({ children, ...props }: { children?: ReactNode }) => createElement(name, props, children);
	return { View: host("View"), Text: host("Text"), StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 } };
});
vi.mock("../ThemeProvider", () => ({ useThemedStyles: (make: (t: unknown) => unknown) => make({}) }));
vi.mock("../backNavigation", () => ({ backOr: fixtures.close }));
vi.mock("../board-tabs", () => ({ boardTabs: [{ href: "/" }] }));
vi.mock("../RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));
vi.mock("../orchestratorMode", () => ({ useOrchestratorModes: () => () => fixtures.mode }));
vi.mock("../store", () => ({ useAppSelector: (pick: (state: unknown) => unknown) => pick({ hostStates: [{ hostId: "mac", connection: "open" }], cloud: null }) }));
vi.mock("./OrchestratorFace", () => ({ OrchestratorFace: ({ look }: { look: string }) => createElement("Face", { look }) }));
vi.mock("../ui", () => ({
	SheetScreen: ({ children }: { children?: ReactNode }) => createElement("Sheet", null, children),
	Button: (props: { title: string; onPress(): void }) => createElement("Button", props),
}));

import IntroRoute from "../../app/sheets/orchestrator-intro";
import { resetOrchestratorIntroForTests } from "./intro";
import { useOrchestratorIntro } from "./useOrchestratorIntro";
import { resetOrchestratorV2ForTest, setOrchestratorV2, useOrchestratorV2 } from "./v2Setting";

const OPEN = ["/sheets/orchestrator-intro"];
let shown: boolean | undefined;
let trees: ReactTestRenderer[] = [];

function Board() {
	useOrchestratorIntro();
	shown = useOrchestratorV2();
	return null;
}

/** The app started again: only what was saved is left. */
async function launch() {
	for (const tree of trees) act(() => tree.unmount());
	trees = [];
	fixtures.push.mockClear();
	resetOrchestratorIntroForTests();
	resetOrchestratorV2ForTest();
	await act(async () => { trees.push(create(<Board />)); });
	await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
}

async function sheet() {
	let tree!: ReactTestRenderer;
	await act(async () => { tree = create(<IntroRoute />); });
	trees.push(tree);
	const texts = () => tree.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children);
	const press = (title: string) => act(async () => { tree.root.findByProps({ title }).props.onPress(); });
	return { texts, press };
}

describe("the Orchestrator V2 offer", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		fixtures.saved.clear();
		fixtures.failSaves = false;
		fixtures.mode = "v2";
		fixtures.close.mockClear();
		fixtures.track.mockClear();
	});
	afterEach(() => {
		for (const tree of trees) act(() => tree.unmount());
		trees = [];
		vi.useRealTimers();
	});

	it("comes once, Not now leaves V2 off for good, and Turn on V2 still turns it on later", async () => {
		await launch();
		expect(fixtures.push.mock.calls).toEqual([OPEN]);
		const offer = await sheet();
		expect(offer.texts()).toContain("Try Orchestrator V2");
		await offer.press("Not now");
		expect(fixtures.close).toHaveBeenCalledOnce();
		expect(shown).toBe(false);

		await launch();
		expect(fixtures.push).not.toHaveBeenCalled();
		expect(shown).toBe(false);

		await (await sheet()).press("Turn on V2");
		expect(shown).toBe(true);
		await launch();
		expect(shown).toBe(true);
	});

	it("records each answer once, and a swipe away as dismissed", async () => {
		await launch();
		await (await sheet()).press("Not now");
		await (await sheet()).press("Turn on V2");
		await sheet();
		for (const tree of trees) act(() => tree.unmount());
		trees = [];
		expect(fixtures.track.mock.calls.map(([action]) => action)).toEqual(["shown", "not_now", "shown", "turn_on", "shown", "dismissed"]);
	});

	it("stays open and off when the choice can't be saved, and can be tried again", async () => {
		await launch();
		const offer = await sheet();
		fixtures.failSaves = true;
		await offer.press("Turn on V2");
		expect(offer.texts()).toContain("Couldn’t turn on Orchestrator V2. Try again.");
		expect(fixtures.close).not.toHaveBeenCalled();
		expect(shown).toBe(false);
		fixtures.failSaves = false;
		await offer.press("Turn on V2");
		expect(shown).toBe(true);
		expect(fixtures.close).toHaveBeenCalledOnce();
	});

	it("keeps V2 on for someone who had the experiment on, and never offers it to them", async () => {
		fixtures.saved.set("ao.experiments", JSON.stringify({ enabled: true, chosen: { "orchestrator-v2": true } }));
		await launch();
		expect(shown).toBe(true);
		fixtures.saved.delete("ao.experiments");
		await act(async () => { await setOrchestratorV2(false); });
		await launch();
		expect(shown).toBe(false);
		expect(fixtures.push).not.toHaveBeenCalled();
	});

	it("tries again to save the experiment's choice after a failed save", async () => {
		fixtures.saved.set("ao.experiments", JSON.stringify({ enabled: true, chosen: { "orchestrator-v2": true } }));
		fixtures.failSaves = true;
		await launch();
		expect(shown).toBe(true);
		fixtures.failSaves = false;
		await act(async () => { trees.push(create(<Board />)); });
		fixtures.saved.delete("ao.experiments");
		await launch();
		expect(shown).toBe(true);
	});

	it("keeps V2 off when the experiments' master switch was off", async () => {
		fixtures.saved.set("ao.experiments", JSON.stringify({ enabled: false, chosen: { "orchestrator-v2": true } }));
		await launch();
		expect(shown).toBe(false);
	});

	it("waits until a connected machine runs V2", async () => {
		fixtures.mode = "v1";
		await launch();
		expect(fixtures.push).not.toHaveBeenCalled();
		fixtures.mode = "v2";
		await launch();
		expect(fixtures.push.mock.calls).toEqual([OPEN]);
	});
});
