import { attachComposerImages } from "./composerImages";
import { forgetMachineComposerAttachments, readComposerAttachments, removeComposerAttachment } from "./composerAttachments";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });
type PasteEvent = { batch?: string; pending?: boolean; index?: number; thumbnail?: string; uri?: string; tag: number; images?: { mimeType?: string; bytes?: number; data?: string }[]; overflow?: string };
const { native, listeners } = vi.hoisted(() => ({
	native: { attach: vi.fn(), detach: vi.fn(), cancelBatch: vi.fn() },
	listeners: new Set<(event: PasteEvent) => void>(),
}));
vi.mock("react-native", () => ({
	NativeModules: { AOImagePaste: native },
	findNodeHandle: (ref: { tag: number }) => ref.tag,
	NativeEventEmitter: class {
		addListener(_name: string, listener: (event: PasteEvent) => void) {
			listeners.add(listener); return { remove: () => listeners.delete(listener) };
		}
	},
}));
import { usePendingFiles } from "./usePendingFiles";
import { pastedImageAssets, useImagePaste } from "./useImagePaste";
function NativeInput(_props: { onLayout: ReturnType<typeof useImagePaste> }) { return null; }
function Composer({ onPaste }: { onPaste: Parameters<typeof useImagePaste>[0] }) {
	const onLayout = useImagePaste(onPaste);
	return <NativeInput onLayout={onLayout} />;
}

// Two distinct one-pixel PNGs.
const black = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const white = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==";

it("maps native images onto picker assets, keeping a missing body as unreadable", () => {
	expect(pastedImageAssets(7, [{ mimeType: "image/png", bytes: 67, data: black }, { mimeType: "image/jpeg", bytes: 0 }], 1)).toEqual([
		{ uri: "paste-7-1-0", fileName: "Pasted image", mimeType: "image/png", fileSize: 67, base64: black },
		{ uri: "paste-7-1-1", fileName: "Pasted image", mimeType: "image/jpeg", fileSize: undefined, base64: undefined },
	]);
});

it("attaches to the field's tag, takes only its own pastes, and detaches when paste is turned off", () => {
	const first = vi.fn(), latest = vi.fn();
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Composer onPaste={first} />); });
	act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 42 } }));
	expect(native.attach).toHaveBeenCalledWith(42);
	act(() => renderer.update(<Composer onPaste={latest} />));
	expect(native.attach).toHaveBeenCalledTimes(1);
	act(() => { for (const listener of listeners) {
		listener({ tag: 11, images: [{ mimeType: "image/png", bytes: 5, data: "b3RoZXI=" }] });
		listener({ tag: 42, images: [] });
		listener({ tag: 42, images: [{ mimeType: "image/png", bytes: 67, data: black }] });
	} });
	expect(first).not.toHaveBeenCalled();
	expect(latest).toHaveBeenCalledOnce();
	expect(latest.mock.calls[0]![0]).toMatchObject([{ mimeType: "image/png", base64: black }]);
	expect(latest.mock.calls[0]![1]).toBeUndefined();
	act(() => { for (const listener of listeners) {
		listener({ tag: 42, images: [{ mimeType: "image/png", bytes: 67, data: black }], overflow: "size" });
		listener({ tag: 42, images: [{ mimeType: "image/png", bytes: 67, data: black }], overflow: "bogus" });
	} });
	expect(latest.mock.calls[1]![1]).toBe("size");
	expect(latest.mock.calls[2]![1]).toBeUndefined();
	act(() => renderer.update(<Composer onPaste={null} />));
	expect(native.detach).toHaveBeenCalledWith(42);
	for (const listener of listeners) listener({ tag: 42, images: [{ data: "QQ==" }] });
	expect(latest).toHaveBeenCalledTimes(3);
	act(() => renderer.unmount());
	expect(listeners.size).toBe(0);
});

it("pairs out-of-order local previews with one final paste and settles detached batches", async () => {
	const paste = vi.fn();
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Composer onPaste={paste} />); });
	act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 43 } }));
	const emit = (event: Partial<PasteEvent>) => listeners.forEach((listener) => listener({ tag: 43, batch: "first", ...event }));
	const images = [{ mimeType: "image/png" }, { mimeType: "image/jpeg" }];
	emit({ pending: true, images });
	emit({ index: 1, uri: "file:///b" });
	const [, second] = paste.mock.calls[0][0];
	expect(await second.preview).toBe("file:///b");
	const prepared = second.prepare();
	emit({ images: [{ data: "A" }, { data: "B" }] });
	emit({ images: [{ data: "duplicate" }] });
	expect(await prepared).toMatchObject({ base64: "B" });
	expect(paste).toHaveBeenCalledOnce();
	emit({ batch: "next", pending: true, images });
	act(() => renderer.unmount());
	expect((await paste.mock.calls[1][0][0].prepare()).base64).toBeUndefined();
});

it("keeps a slow paste preview connected past one minute and accepts the final bytes", async () => {
	vi.useFakeTimers();
	const paste = vi.fn();
	let renderer!: ReturnType<typeof create>;
	try {
		act(() => { renderer = create(<Composer onPaste={paste} />); });
		act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 44 } }));
		const emit = (event: Partial<PasteEvent>) => listeners.forEach((listener) => listener({ tag: 44, batch: "slow", ...event }));
		emit({ pending: true, images: [{ mimeType: "image/png" }] });
		emit({ index: 0, uri: "file:///tmp/slow.png" });
		const [slot] = paste.mock.calls[0][0];
		const settled = vi.fn();
		const result = slot.prepare().then(settled);
		await vi.advanceTimersByTimeAsync(90000);
		expect(settled).not.toHaveBeenCalled();
		expect(await slot.preview).toBe("file:///tmp/slow.png");
		emit({ images: [{ data: "YQ==" }] });
		await result;
		expect(settled).toHaveBeenCalledWith(expect.objectContaining({ base64: "YQ==" }));
	} finally {
		act(() => renderer.unmount());
		vi.useRealTimers();
	}
});

it("shows Android thumbnail bytes without using them as the paste payload", async () => {
	const paste = vi.fn();
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Composer onPaste={paste} />); });
	act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 45 } }));
	const emit = (event: Partial<PasteEvent>) => listeners.forEach((listener) => listener({ tag: 45, batch: "bounded", ...event }));
	emit({ pending: true, images: [{}] });
	const [slot] = paste.mock.calls[0][0];
	emit({ index: 0, thumbnail: "content://photos/original" });
	emit({ index: 0, thumbnail: "data:image/jpeg;base64,YQ==" });
	expect(await slot.preview).toBe("data:image/jpeg;base64,YQ==");
	emit({ images: [{ data: white, mimeType: "image/png" }] });
	expect(await slot.prepare()).toMatchObject({ base64: white, mimeType: "image/png" });
	act(() => renderer.unmount());
});

it("releases a stalled paste on last removal and ignores its late terminal event", async () => {
	native.cancelBatch.mockClear();
	let tray!: ReturnType<typeof usePendingFiles>;
	const accepted = vi.fn();
	function Task() {
		tray = usePendingFiles();
		const onLayout = useImagePaste(async (assets) => {
			const batch = tray.begin();
			batch.preview(assets);
			const ready = await Promise.all(assets.map(asset => asset.prepare!()));
			ready.forEach((asset, index) => { if (batch.keep(assets[index])) accepted(asset); });
			batch.end();
		});
		return <NativeInput onLayout={onLayout} />;
	}
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Task />); });
	act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 46 } }));
	const emit = (event: Partial<PasteEvent>) => listeners.forEach(listener => listener({ tag: 46, batch: "stall", ...event }));
	act(() => emit({ pending: true, images: [{}, {}] }));
	const [a, b] = tray.items;
	await act(async () => { tray.active.current!.remove(a.key); });
	expect(tray.loading).toBe(true);
	expect(native.cancelBatch).not.toHaveBeenCalled();
	await act(async () => { tray.active.current!.remove(b.key); });
	expect(native.cancelBatch).toHaveBeenCalledExactlyOnceWith("stall");
	expect(tray.loading).toBe(false);
	expect(tray.active.current).toBeNull();
	await act(async () => emit({ images: [{ data: "QQ==" }, { data: "Qg==" }] }));
	expect(accepted).not.toHaveBeenCalled();
	expect(tray.items).toEqual([]);
	act(() => renderer.unmount());
});

it.each(["disabled", "reconnected", "detached"])("settles only the original paste when the field is %s", async (phase) => {
	native.cancelBatch.mockClear();
	const paste = vi.fn();
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Composer onPaste={paste} />); });
	const layout = (tag: number) => act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag } }));
	const emit = (event: Partial<PasteEvent>) => listeners.forEach(listener => listener({ tag: 47, batch: "original", ...event }));
	const images = [{ mimeType: "image/png", bytes: 42 }];
	try {
		layout(47);
		emit({ pending: true, images });
		const [slot] = paste.mock.calls[0][0];
		const ready = slot.prepare();
		act(() => renderer.update(<Composer onPaste={null} />));
		expect(native.detach).toHaveBeenCalledWith(47);
		emit({ pending: true, batch: "ignored", images });
		emit({ index: 0, uri: "file:///preview.png" });
		if (phase === "detached") layout(48);
		if (phase !== "disabled") act(() => renderer.update(<Composer onPaste={paste} />));
		emit({ images: [{ data: "QQ==", bytes: 1 }] });
		expect(paste).toHaveBeenCalledOnce();
		const final = await ready;
		expect(native.cancelBatch.mock.calls).toEqual(phase === "detached" ? [["ignored"], ["original"]] : [["ignored"]]);
		if (phase === "detached") {
			expect(final.base64).toBeUndefined();
			expect(final.fileSize).toBeUndefined();
		} else {
			expect(final.base64).toBe("QQ==");
			expect(await slot.preview).toBe("file:///preview.png");
		}
	} finally {
		act(() => renderer.unmount());
	}
});

it.each(["chat", "reviewer", "remove", "logout", "failure"])("routes delayed native results to the originating draft across unmount (%s)", async (mode) => {
	native.cancelBatch.mockClear();
	const origin = mode === "reviewer" ? "reviewer.host.thread" : "host.chat";
	const other = "other.chat";
	const emit = (event: Partial<PasteEvent>) => [...listeners].forEach(listener => listener({ tag: 51, batch: "origin", ...event }));
	let renderer!: ReturnType<typeof create>;
	const mount = (key: string) => {
		act(() => { renderer = create(<Composer onPaste={(assets) => { attachComposerImages(key, assets); }} />); });
		act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 51 } }));
	};
	const start = { pending: true, images: [{ mimeType: "image/png" }] };
	mount(origin);
	emit(start);
	const slot = readComposerAttachments(origin).items[0];
	act(() => renderer.unmount());
	mount(other); // Fabric may reuse the same tag for the next field.
	try {
		emit({ ...start, batch: "other" });
		if (mode === "remove") removeComposerAttachment(origin, slot.id);
		if (mode === "logout") {
			forgetMachineComposerAttachments("host");
			attachComposerImages(origin, [{ uri: "replacement", base64: "Qg==" }]);
		}
		await act(async () => {
			emit({ index: 0, thumbnail: "data:image/jpeg;base64,QQ==" });
			emit({ images: [mode === "failure" ? {} : { data: "QQ==", bytes: 1 }] });
			emit({ images: [{ data: "duplicate" }] });
		});
		expect(readComposerAttachments(other).items).toMatchObject([{ kind: "preparing" }]);
		await act(async () => emit({ batch: "other", images: [{ data: "Qw==" }] }));
		expect(readComposerAttachments(other).items).toMatchObject([{ image: { data: "Qw==" } }]);
		expect(native.cancelBatch.mock.calls).toEqual(mode === "remove" || mode === "logout" ? [["origin"]] : []);
		const result = readComposerAttachments(origin);
		if (mode === "failure") expect(result.notice).toMatch(/couldn't be read/);
		else expect(result.notice).toBeUndefined();
		if (mode === "remove" || mode === "failure") expect(result.items).toEqual([]);
		else if (mode === "logout") expect(result.items).toMatchObject([{ image: { data: "Qg==" } }]);
		else expect(result.items).toMatchObject([{ id: slot.id, kind: "image", image: { data: "QQ==" } }]);
	} finally {
		act(() => renderer.unmount());
		forgetMachineComposerAttachments("host");
		forgetMachineComposerAttachments("other");
	}
	expect(listeners.size).toBe(0);
});

it("releases a detached listener when the only reserved tile is removed without a native result", () => {
	const key = "limited.chat";
	attachComposerImages(key, Array.from({ length: 7 }, (_, index) => ({ uri: String(index), base64: "QQ==" })));
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Composer onPaste={assets => { attachComposerImages(key, assets); }} />); });
	act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 52 } }));
	for (const listener of listeners) listener({ tag: 52, batch: "slow", pending: true, images: [{}, {}] });
	act(() => renderer.unmount());
	try {
		expect(listeners.size).toBe(1);
		removeComposerAttachment(key, readComposerAttachments(key).items[7].id);
		expect(listeners.size).toBe(0);
		expect(readComposerAttachments(key).items).toHaveLength(7);
	} finally {
		forgetMachineComposerAttachments("limited");
	}
});

it.each(["bm90IGFuIGltYWdl", black.slice(0, 16)])("keeps both valid images around malformed PNG %s out of the same batch", async (invalid) => {
	const key = "mixed.chat";
	let renderer!: ReturnType<typeof create>;
	act(() => { renderer = create(<Composer onPaste={assets => { attachComposerImages(key, assets); }} />); });
	act(() => renderer.root.findByType(NativeInput).props.onLayout({ currentTarget: { tag: 53 } }));
	const emit = (event: Partial<PasteEvent>) => listeners.forEach(listener => listener({ tag: 53, batch: "mixed", ...event }));
	try {
		emit({ pending: true, images: [{}, {}, {}] });
		const [first, , last] = readComposerAttachments(key).items;
		await act(async () => emit({ images: [
			{ mimeType: "image/png", data: black, bytes: 67 },
			{ mimeType: "image/png", data: invalid, bytes: 12 },
			{ mimeType: "image/png", data: white, bytes: 67 },
		] }));
		const result = readComposerAttachments(key);
		expect(result.items).toMatchObject([
			{ id: first.id, kind: "image", image: { data: black } },
			{ id: last.id, kind: "image", image: { data: white } },
		]);
		expect(result.notice).toMatch(/couldn't be read/);
	} finally {
		act(() => renderer.unmount());
		forgetMachineComposerAttachments("mixed");
	}
});
