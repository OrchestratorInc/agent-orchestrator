import { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { launchImageLibraryAsync } from "expo-image-picker";
import { ChatAttachmentMenu } from "./ChatAttachmentMenu";
import { readComposerAttachments, forgetMachineComposerAttachments, removeComposerAttachment, rememberSubmittedAttachments } from "./composerAttachments";
import { attachComposerImages } from "./composerImages";

export function imageReceiptCases(reviewer: boolean, setup: (host: string, key: string) => {
	renderer(): ReactTestRenderer;
	render(receipt?: { id: string; draftText: string }): void;
	field(): ReactTestInstance["props"];
	onSend: (...args: never[]) => unknown;
	onAcknowledgeSend: unknown;
}) {
	it.each(["pending", "prepared", "removed", "cancelled", "switched", "both"])("isolates an image retry from a same-caption selection (%s)", async (scenario) => {
		const host = "photo-" + scenario;
		const key = reviewer ? "reviewer." + host + ".review" : host + ".chat";
		const p = setup(host, key);
		const receipt = { id: "original", draftText: "Compare" };
		const field = p.field;
		const held = () => readComposerAttachments(key).items;
		const tile = () => p.renderer().root.findAll((node) => !!node.props.recyclingKey).at(-1);
		const original = { uri: "file:///original.png", mimeType: "image/png", fileName: "Photo 1", base64: "aGVsbG8=" };
		attachComposerImages(key, [original]);
		const first = held()[0];
		if (first.kind !== "image") throw Error("missing original");
		rememberSubmittedAttachments(receipt.id, [first.image]);
		await act(async () => { p.render(); });
		act(() => field().onChangeText("Compare"));
		if (scenario !== "both") act(() => removeComposerAttachment(key, first.id));
		let selection!: (event: object) => void;
		const remove = vi.fn();
		vi.stubGlobal("expo", { modules: { ExponentImagePicker: {
			addListener: (_: string, handler: typeof selection) => { selection = handler; return { remove }; },
		} } });
		try {
			let finish!: (value: unknown) => void;
			vi.mocked(launchImageLibraryAsync).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
			act(() => { p.renderer().root.findByType(ChatAttachmentMenu).props.onChoosePhoto(); });
			const { localSelectionToken: token } = vi.mocked(launchImageLibraryAsync).mock.calls.at(-1)![0] as { localSelectionToken: string };
			const event = { token, count: 1, index: 0, thumbnail: "data:image/jpeg;base64,YQ==", mimeType: "image/png" };
			if (scenario !== "cancelled") await act(async () => selection(event));
			const id = held().at(-1)?.id;
			if (scenario === "removed") act(() => removeComposerAttachment(key, id!));
			if (scenario === "switched") act(() => {
				forgetMachineComposerAttachments(host);
				attachComposerImages(key, [{ ...original, uri: "file:///next.png", base64: "bmV4dA==" }]);
			});
			const result = { canceled: false, assets: [{ ...original, uri: "file:///new.png", base64: "bmV3" }] };
			if (scenario === "prepared") await act(async () => finish(result));
			if (scenario === "cancelled") await act(async () => finish({ canceled: true }));
			const before = tile();
			const expected = scenario === "pending" || scenario === "prepared" || scenario === "both";
			if (expected) expect(before?.props.source.uri).toBe(scenario === "prepared" ? "file:///new.png" : "data:image/jpeg;base64,YQ==");
			await act(async () => p.render(receipt));
			expect(p.onAcknowledgeSend).toHaveBeenCalledWith(receipt.id);
			const button = () => p.renderer().root.findByProps({ accessibilityLabel: reviewer ? "Send reply" : "Send message" }).props;
			if (expected) {
				expect(button().disabled).toBe(true);
				act(() => { button().onPress(); });
			}
			await act(async () => p.render());
			if (expected) {
				expect(held()).toMatchObject([{ id, kind: scenario === "prepared" ? "image" : "preparing" }]);
				expect(field().value).toBe("Compare");
				expect(tile() === before).toBe(true);
			}
			await act(async () => finish(result));
			const settled = held();
			await act(async () => {
				selection({ ...event, uri: "content://photos/stale" });
				expect(held()).toBe(settled);
			});
			expect(remove).toHaveBeenCalledOnce();
			expect(p.onSend).not.toHaveBeenCalled();
			if (expected) {
				expect(held()).toMatchObject([{ id, kind: "image", image: { data: "bmV3" } }]);
				expect(tile()?.props.source.uri).toBe("file:///new.png");
				expect(tile() === before).toBe(true);
				await act(async () => button().onPress());
				expect(p.onSend).toHaveBeenCalledOnce();
				expect(vi.mocked(p.onSend).mock.calls[0].slice(0, 2)).toEqual(["Compare", [{ mimeType: "image/png", data: "bmV3" }]]);
			} else if (scenario === "switched") {
				expect(held()).toMatchObject([{ kind: "image", image: { data: "bmV4dA==" } }]);
			} else expect(held()).toEqual([]);
		} finally { vi.unstubAllGlobals(); }
	});
}
