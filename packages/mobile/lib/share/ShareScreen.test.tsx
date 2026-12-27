import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { IncomingShare } from "../incomingShare";
import ShareScreen from "../../app/share";

const mocks = vi.hoisted(() => ({
	take: vi.fn(), carry: vi.fn(), forget: vi.fn(), push: vi.fn(), back: vi.fn(), waiting: () => {},
}));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: mocks.push, back: mocks.back, canGoBack: () => true }), useNavigation: () => ({}) }));
vi.mock("react-native", () => ({ View: "View", AppState: { addEventListener: () => ({ remove() {} }) } }));
vi.mock("../store", () => ({ useApp: () => ({ paired: true, hostStates: [], allSessions: [], allProjects: [] }) }));
vi.mock("../cloud/CloudProvider", () => ({ useCloud: () => ({ status: "offline" }) }));
vi.mock("../incomingShare", () => ({ takeIncomingShare: mocks.take, takeCarriedShare: () => null, carryShare: mocks.carry, forgetSharedFiles: mocks.forget }));
vi.mock("../shareLink", () => ({ takeSharesHere: () => () => {}, onShareWaiting: (take: () => void) => { mocks.waiting = take; return () => {}; } }));
vi.mock("./ShareSheet", () => ({ ShareSheet: "ShareSheet", shareContextLoader: () => null }));
vi.mock("../orchestrator/useOrchestratorPresentation", () => ({ useOrchestratorNames: () => null }));
vi.mock("../chat/useConversation", () => ({}));
vi.mock("../cloud/attachments", () => ({}));
vi.mock("../cloud/attachmentFiles", () => ({}));
vi.mock("../cloud/mapping", () => ({}));
vi.mock("../hostedRows", () => ({}));
vi.mock("./sendCloudShare", () => ({}));
vi.mock("./sendShare", () => ({}));
vi.mock("./shareTargets", () => ({}));
vi.mock("../RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));

it.each(["during", "after"])("keeps a new Android share arriving %s dismissal of a pending preview", async (when) => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let finish!: (share: IncomingShare) => void;
	const next = { text: "new", files: [] };
	mocks.take.mockImplementationOnce((preview) => {
		preview([{ key: "old", previewUri: "content://photos/old" }]);
		return new Promise((resolve) => { finish = resolve; });
	}).mockResolvedValueOnce(next);
	let screen!: ReturnType<typeof create>;
	try {
		await act(async () => { screen = create(<ShareScreen />); });
		const sheet = screen.root.find((node) => String(node.type) === "ShareSheet");
		act(() => sheet.props.onDismissStart());
		if (when === "after") act(() => sheet.props.onClosed());
		const files = [{ name: "old", mimeType: "image/png", readData: async () => "AA==" }];
		await act(async () => { mocks.waiting(); finish({ text: "", files }); });
		if (when === "during") act(() => sheet.props.onClosed());
		expect(mocks.back).toHaveBeenCalledOnce();
		expect(mocks.forget).toHaveBeenCalledWith(files);
		expect(mocks.carry.mock.calls).toEqual([[next]]);
		await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledOnce());
	} finally {
		act(() => screen?.unmount());
		vi.unstubAllGlobals();
	}
});

it("keeps a second preview hidden behind the settled share being dismissed", async () => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const first = Promise.withResolvers<IncomingShare>();
	const second = Promise.withResolvers<IncomingShare>();
	mocks.take.mockImplementationOnce(() => first.promise).mockImplementationOnce((preview) => {
		preview([{ key: "next", previewUri: "content://photos/next" }]);
		return second.promise;
	});
	let screen!: ReturnType<typeof create>;
	try {
		await act(async () => { screen = create(<ShareScreen />); });
		await act(async () => { mocks.waiting(); first.resolve({ text: "seen", files: [] }); });
		const sheet = screen.root.find((node) => String(node.type) === "ShareSheet");
		expect(sheet.props.share.text).toBe("seen");
		expect(sheet.props.previews).toBeUndefined();
		act(() => { sheet.props.onDismissStart(); sheet.props.onClosed(); });
		const next = { text: "unseen", files: [] };
		await act(async () => second.resolve(next));
		expect(mocks.carry.mock.calls).toEqual([[next]]);
		await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledOnce());
	} finally {
		act(() => screen?.unmount());
		vi.unstubAllGlobals();
	}
});
