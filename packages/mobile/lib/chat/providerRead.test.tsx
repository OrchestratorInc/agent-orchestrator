import { crc32, deflateSync } from "node:zlib";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { usePreviewItems } from "./usePreviewItems";
import { sendShare } from "../share/sendShare";
import { takeIncomingShare } from "../incomingShare";
import { pickDocuments } from "./pickedDocuments";
import { pickWithPreviews } from "./pickedPhotos";
import { photoPickerAttachment } from "../spawn-attachments";

const mock = vi.hoisted(() => ({
	uri: "content://photos/single", open: vi.fn<() => string>(), copy: vi.fn(), data: "",
	stage: vi.fn(async () => ["cache/image.png"]), send: vi.fn(), launch: vi.fn(),
}));
vi.mock("react-native", () => ({
	Platform: { OS: "android" },
	NativeModules: { AOImagePaste: { thumbnailForContent: async () => {
		const bytes = mock.open();
		return bytes.length > 2796204 ? null : "data:image/jpeg;base64,YQ==";
	} } },
}));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: mock.launch }));
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-application", () => ({ applicationId: "com.example" }));
vi.mock("expo-sharing", () => ({
	getSharedPayloads: () => [{ shareType: "image", value: mock.uri, mimeType: "image/png" }],
	getResolvedSharedPayloadsAsync: mock.copy, clearSharedPayloads: vi.fn(),
}));
vi.mock("expo-file-system", () => ({
	Paths: { cache: {} },
	Directory: class { uri = "file:///cache"; create() {} list() { return []; } },
	File: class {
		uri = "file:///cache/image.png";
		get size() { return Buffer.from(mock.data, "base64").length; }
		async copy() {}
		async base64() { return mock.data; }
	},
}));
vi.mock("./api", () => ({ stageConversationAttachments: mock.stage, sendConversationMessage: mock.send }));

// Uncompressed RGB scanlines exercise both sides of the 2 MiB preview cap.
function png(side: number) {
	const uint = (n: number) => { const word = Buffer.alloc(4); word.writeUInt32BE(n); return word; };
	const chunk = (id: string, payload: Buffer) => {
		const content = Buffer.concat([Buffer.from(id), payload]);
		return Buffer.concat([uint(payload.length), content, uint(crc32(content))]);
	};
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", Buffer.concat([uint(side), uint(side), Buffer.from([8, 2, 0, 0, 0])])),
		chunk("IDAT", deflateSync(Buffer.alloc(side * (1 + 3 * side)), { level: 0 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const cases = ["share", "document", "photo"].flatMap(path => [16, 1024].map(side => ({ path, side })));
it.each(cases)("reserves the only provider open for the delayed $path copy ($side px)", async ({ path, side }) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		vi.clearAllMocks();
		const data = png(side);
		const bytes = data.length;
		mock.data = "";
		mock.open.mockImplementationOnce(() => data.toString("base64")).mockImplementation(() => { throw Error("already opened"); });
		const gate = Promise.withResolvers<void>();
		const asset = { uri: "file:///cache/image.png", mimeType: "image/png", name: "image.png" };
		let previewUri: string | undefined;
		let selection!: (value: object) => void;
		const file = { uri: mock.uri, mimeType: asset.mimeType };
		const copy = async ({ localSelectionToken: token }: { localSelectionToken: string }) => {
			selection({ token, count: 1, index: 0, ...file, files: [file] });
			await gate.promise;
			mock.data = mock.open();
			return { canceled: false, assets: [asset] };
		};
		const picker = { getDocumentAsync: copy, addListener: (_: string, handler: typeof selection) => { selection = handler; return { remove() {} }; } };
		vi.stubGlobal("expo", { modules: { ExpoDocumentPicker: picker, ExponentImagePicker: picker } });
		mock.launch.mockImplementation(copy);
		mock.copy.mockImplementation(async () => {
			await gate.promise;
			mock.data = mock.open();
			return [{ value: mock.uri, shareType: "image", contentUri: asset.uri, contentMimeType: asset.mimeType }];
		});
		const picked = async () => {
			if (path === "share") return (await takeIncomingShare(([item]) => { previewUri = item.previewUri; }))!.files;
			const result = path === "document"
				? await pickDocuments(([item]) => { previewUri = item.uri; })
				: (await pickWithPreviews({}, ([item]) => { void item.preview?.then(uri => { previewUri = uri; }); })).picked;
			if (result.canceled) throw Error("cancelled");
			return [photoPickerAttachment(result.assets[0], 0, { size: bytes, base64: async () => mock.data })];
		};
		const pending = picked();
		await Promise.resolve();
		function Tray() {
			const [item] = usePreviewItems([{ key: "one", previewUri }]);
			expect(item.previewUri).not.toBe(mock.uri);
			return null;
		}
		let renderer!: ReturnType<typeof create>;
		await act(async () => { renderer = create(<Tray />); });
		const early = mock.open.mock.calls.length;
		gate.resolve();
		const files = await pending.catch(() => []);
		act(() => renderer.unmount());
		expect({ early, opens: mock.open.mock.calls.length, copied: mock.data.length }).toEqual({ early: 0, opens: 1, copied: data.toString("base64").length });
		expect(files).toHaveLength(1);
		expect(mock.send).not.toHaveBeenCalled();
		await sendShare({} as never, { files, sessionId: "s", clientMessageId: "m", takesImages: true, text: "" }, {});
		expect(mock.stage).toHaveBeenCalledExactlyOnceWith({}, "s", [{ mimeType: "image/png", data: data.toString("base64") }]);
		expect(mock.send).toHaveBeenCalledOnce();
	} finally { vi.unstubAllGlobals(); }
});
