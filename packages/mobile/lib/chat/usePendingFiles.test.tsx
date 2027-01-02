import { act, create } from "react-test-renderer";
import { expect, it } from "vitest";
import { usePendingFiles } from "./usePendingFiles";
import { pastedSpawnAttachments } from "../spawn-attachments";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

it("keeps a removed selection out of the final batch and drops late previews after account changes", async () => {
	let state!: ReturnType<typeof usePendingFiles>;
	function Tray({ account }: { account: string }) {
		state = usePendingFiles(account);
		return null;
	}
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Tray account="a" />); });
	let batch!: ReturnType<typeof state.begin>;
	act(() => { batch = state.begin(); });
	let show!: (uri: string) => void;
	const preview = new Promise<string>((resolve) => { show = resolve; });
	act(() => batch.preview([{ uri: "", preview }, { uri: "content://photos/b", mimeType: "image/png" }]));
	const [a, b] = state.items;
	act(() => { batch.remove(a.key); });
	await act(async () => show("file:///a.png"));
	expect(state.items).toEqual([b]);
	const files = ["a", "b"].map((name) => ({ name, previewUri: "file:///" + name, mimeType: "image/png", bytes: 1, readData: async () => "AA==" }));
	act(() => { expect(batch.files(files)).toEqual([files[1]]); });
	expect(state.items).toMatchObject([{ key: b.key, previewUri: "file:///b" }]);
	act(() => renderer.update(<Tray account="b" />));
	expect(batch.keep(files[1])).toBe(false);
	expect(state.items).toEqual([]);
	act(() => renderer.unmount());
});

it("keeps the surviving paste key through conversion, even if an earlier image fails", () => {
	let state!: ReturnType<typeof usePendingFiles>;
	function Tray() {
		state = usePendingFiles();
		return null;
	}
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Tray />); });
	let batch!: ReturnType<typeof state.begin>;
	act(() => { batch = state.begin(); });
	const assets = [{ uri: "paste-a" }, { uri: "paste-b" }];
	act(() => batch.preview(assets));
	const [a, b] = state.items;
	act(() => { batch.remove(a.key); });
	const result = pastedSpawnAttachments([{ uri: "a" }, { uri: "b", base64: "YQ==" }], 0, assets, batch.keep);
	expect(result.error).toBeUndefined();
	act(() => { batch.files(result.picks); });
	expect(state.items).toMatchObject([{ key: b.key, previewUri: "data:image/png;base64,YQ==" }]);
	act(() => renderer.unmount());
});

it("starts a pending paste after the picker releases the tray, except across accounts", async () => {
	let state!: ReturnType<typeof usePendingFiles>;
	function Tray({ account }: { account: string }) {
		state = usePendingFiles(account);
		return null;
	}
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Tray account="a" />); });
	let picker!: ReturnType<typeof state.begin>;
	act(() => { picker = state.begin(); });
	const bytes = Promise.withResolvers<string>();
	let pasted!: ReturnType<typeof state.begin>;
	const start = () => {
		pasted = state.begin();
		pasted.preview([{ uri: "", preview: bytes.promise }]);
	};
	expect(picker.queuePaste(start)).toBe(true);
	expect(picker.queuePaste(start)).toBe(false);
	expect(state.active.current).toBe(picker);
	act(() => picker.end());
	expect(state.active.current).toBe(pasted);
	await act(async () => bytes.resolve("file:///pasted.png"));
	expect(state.items).toMatchObject([{ previewUri: "file:///pasted.png" }]);
	let leaked = false;
	expect(pasted.queuePaste(() => { leaked = true; })).toBe(true);
	act(() => renderer.update(<Tray account="b" />));
	expect(leaked).toBe(false);
	expect(state.items).toEqual([]);
	act(() => renderer.unmount());
});

it("keeps the picker gate active after removing the last tile until the native dialog settles", () => {
	let tray!: ReturnType<typeof usePendingFiles>;
	function Tray() { tray = usePendingFiles(); return null; }
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Tray />); });
	act(() => tray.begin().preview([{ uri: "" }]));
	const picker = tray.active.current!;
	act(() => { picker.remove(tray.items[0].key); });
	expect(tray.items).toEqual([]);
	expect(tray.loading).toBe(true);
	act(() => {
		expect(picker.files([{ name: "removed", mimeType: "image/png", bytes: 1, readData: async () => "AA==" }])).toEqual([]);
		picker.end();
	});
	expect(tray.loading).toBe(false);
	act(() => renderer.unmount());
});

it("leaves the attach menu on under an open camera or photos panel, until something is picked", () => {
	let state!: ReturnType<typeof usePendingFiles>;
	function Tray() {
		state = usePendingFiles();
		return null;
	}
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Tray />); });
	let batch!: ReturnType<typeof state.begin>;
	act(() => { batch = state.begin(true); });
	expect(state.active.current).toBe(batch);
	expect(state.loading).toBe(false);
	act(() => { batch.files([{ name: "a", mimeType: "image/png", bytes: 1, readData: async () => "AA==" }]); });
	expect(state.loading).toBe(true);
	act(() => batch.end());
	expect(state.loading).toBe(false);
	act(() => renderer.unmount());
});
