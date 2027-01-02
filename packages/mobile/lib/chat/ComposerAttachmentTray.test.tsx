import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: () => "#000000" }),
	tap: vi.fn(),
	tileAt: { x: 24, y: 760 },
	thumbnail: vi.fn(),
}));

vi.mock("../ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemedStyles: (make: (theme: object) => object) => make(fixtures.theme),
}));
vi.mock("../haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("../ImageViewer", async () => {
	const React = await import("react");
	return { ImageViewer: (props: object) => React.createElement("ImageViewer", props) };
});
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) =>
		React.createElement(name, props, children);
	// Laid out where a tray tile sits over the composer.
	const View = React.forwardRef(({ children, ...props }: { children?: React.ReactNode }, ref) => {
		React.useImperativeHandle(ref, () => ({ measureInWindow: (done: (...rect: number[]) => void) => done(fixtures.tileAt.x, fixtures.tileAt.y, 80, 80) }));
		return React.createElement("View", props, children);
	});
	return {
		Dimensions: { get: () => ({ width: 400, height: 860 }) },
		NativeModules: { AOImagePaste: { thumbnailForContent: fixtures.thumbnail } },
		ActivityIndicator: host("ActivityIndicator"),
		Image: host("Image"),
		Platform: { OS: "android" },
		Pressable: host("Pressable"),
		ScrollView: host("ScrollView"),
		StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
		Text: host("Text"),
		View,
	};
});

import { ComposerAttachmentTray, removeSlop } from "./ComposerAttachmentTray";
import { iconSize, radius, touchTarget } from "../tokens";
import { arrivePhotoLanding, endPhotoLanding, expectPhotoLanding, landingPhotoKey, landingTileRevealed } from "./photoLanding";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
	fixtures.tap.mockClear();
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const photo = { key: "photo", name: "IMG_0111.jpg", previewUri: "file:///IMG_0111.jpg" };
const notes = { key: "notes", name: "notes.pdf" };

describe("ComposerAttachmentTray", () => {
	it("shows images as thumbnails that open full screen, and files as named tiles", async () => {
		await act(async () => { renderer = create(<ComposerAttachmentTray items={[photo, notes]} onRemove={vi.fn()} />); });
		const root = renderer!.root;

		expect(root.findAll((node) => String(node.type) === "Image").map((node) => node.props.source)).toEqual([{ uri: "file:///IMG_0111.jpg" }]);
		expect(root.findAll((node) => String(node.type) === "Text").map((node) => node.props.children)).toEqual(["notes.pdf"]);
		expect(root.findAll((node) => String(node.type) === "ImageViewer")).toHaveLength(0);

		const open = root.findAll((node) => String(node.type) === "Pressable" && node.props.accessibilityLabel === "Open IMG_0111.jpg")[0];
		await act(async () => open.props.onPress());
		const viewer = root.findAll((node) => String(node.type) === "ImageViewer")[0];
		expect(viewer.props).toMatchObject({ visible: true, name: "IMG_0111.jpg", source: { uri: "file:///IMG_0111.jpg" } });
		// Opening a preview is navigation, not a moment for a haptic.
		expect(fixtures.tap).not.toHaveBeenCalled();

		await act(async () => viewer.props.onClose());
		expect(root.findAll((node) => String(node.type) === "ImageViewer")).toHaveLength(0);
	});

	// A send can land while a photo is open and take every attachment with it.
	// The tray stays mounted, so a stale selection must not reopen on the next pick.
	it("drops the open photo once its attachment is gone", async () => {
		await act(async () => { renderer = create(<ComposerAttachmentTray items={[photo]} onRemove={vi.fn()} />); });
		const open = renderer!.root.findAll((node) => String(node.type) === "Pressable" && node.props.accessibilityLabel === "Open IMG_0111.jpg")[0];
		await act(async () => open.props.onPress());
		expect(renderer!.root.findAll((node) => String(node.type) === "ImageViewer")).toHaveLength(1);

		await act(async () => renderer!.update(<ComposerAttachmentTray items={[]} onRemove={vi.fn()} />));
		expect(renderer!.toJSON()).toBeNull();

		await act(async () => renderer!.update(<ComposerAttachmentTray items={[photo]} onRemove={vi.fn()} />));
		expect(renderer!.root.findAll((node) => String(node.type) === "ImageViewer")).toHaveLength(0);
	});

	it("keeps its scroll view out of a form sheet's scroll view lookup", async () => {
		await act(async () => { renderer = create(<ComposerAttachmentTray items={[photo]} onRemove={vi.fn()} />); });
		const wrapper = renderer!.root.findAll((node) => String(node.type) === "View" && node.props.collapsable === false)[0];
		expect(wrapper?.findAll((node) => String(node.type) === "ScrollView")).toHaveLength(1);
	});

	it("removes the tapped attachment", async () => {
		const onRemove = vi.fn();
		await act(async () => { renderer = create(<ComposerAttachmentTray items={[photo, notes]} onRemove={onRemove} />); });
		const remove = renderer!.root.findAll((node) => String(node.type) === "Pressable" && node.props.accessibilityLabel === "Remove IMG_0111.jpg")[0];
		await act(async () => remove.props.onPress());
		expect(onRemove).toHaveBeenCalledWith("photo");
		expect(fixtures.tap).toHaveBeenCalledOnce();
	});

	// A tile clips touches to its own bounds (hit slop is not overflow), so the
	// disc sits far enough inside the corner that its whole target is in the tile.
	it("reaches a full touch target to remove, inside the tile", async () => {
		await act(async () => { renderer = create(<ComposerAttachmentTray items={[photo, notes]} onRemove={vi.fn()} />); });
		const root = renderer!.root;
		const removes = root.findAll((node) => String(node.type) === "Pressable" && String(node.props.accessibilityLabel).startsWith("Remove "));
		expect(removes).toHaveLength(2);
		for (const remove of removes) {
			const disc = remove.props.style({ pressed: false })[0];
			expect(remove.props.android_ripple).toMatchObject({ foreground: true, borderless: false });
			expect(remove.props.hitSlop).toBe(removeSlop);
			expect(disc.width).toBe(iconSize.xl);
			expect(disc.width + remove.props.hitSlop * 2).toBe(touchTarget);
			expect(disc.top).toBeGreaterThanOrEqual(remove.props.hitSlop);
			expect(disc.right).toBeGreaterThanOrEqual(remove.props.hitSlop);
		}
	});

	it("draws nothing without attachments", async () => {
		await act(async () => { renderer = create(<ComposerAttachmentTray items={[]} onRemove={vi.fn()} />); });
		expect(renderer!.toJSON()).toBeNull();
	});

	describe("a photo the camera is carrying here", () => {
		const frames = new Map<number, () => void>();
		const nextFrame = () => act(() => {
			const due = [...frames.values()];
			frames.clear();
			due.forEach((frame) => frame());
		});
		const hidden = () => renderer!.root.findAll((node) => String(node.type) === "View" && [node.props.style].flat().some((style) => style?.opacity === 0));
		beforeEach(() => {
			fixtures.tileAt = { x: 24, y: 760 };
			// Frames run at once; one asked for inside a frame (the tile followed
			// frame after frame) waits for the test to run it.
			let inFrame = false;
			let id = 0;
			frames.clear();
			vi.stubGlobal("requestAnimationFrame", (frame: () => void) => {
				id += 1;
				if (inFrame) {
					frames.set(id, frame);
					return id;
				}
				inFrame = true;
				try { frame(); } finally { inFrame = false; }
				return id;
			});
			vi.stubGlobal("cancelAnimationFrame", (frame: number) => { frames.delete(frame); });
		});
		afterEach(() => endPhotoLanding());

		it("hides its new tile until the photo lands, and says where the tile is", async () => {
			await act(async () => { renderer = create(<ComposerAttachmentTray items={[notes]} onRemove={vi.fn()} />); });
			const arriving = expectPhotoLanding(1000);
			await act(async () => { renderer!.update(<ComposerAttachmentTray items={[notes, photo]} onRemove={vi.fn()} />); });
			expect(landingPhotoKey()).toBe("photo");
			await expect(arriving).resolves.toEqual({ x: 24, y: 760, width: 80, height: 80, corner: radius.lg });
			expect(hidden()).toHaveLength(1);
			await act(async () => endPhotoLanding());
			expect(hidden()).toHaveLength(0);
		});

		it("follows the tile while the composer settles, for the photo to land where it ends up", async () => {
			await act(async () => { renderer = create(<ComposerAttachmentTray items={[notes]} onRemove={vi.fn()} />); });
			const follow = { value: null as object | null };
			const arriving = expectPhotoLanding(1000, follow as never);
			await act(async () => { renderer!.update(<ComposerAttachmentTray items={[notes, photo]} onRemove={vi.fn()} />); });
			await arriving;
			nextFrame();
			expect(follow.value).toEqual({ x: 24, y: 760, width: 80, height: 80, corner: radius.lg });
			fixtures.tileAt = { x: 24, y: 716 };
			nextFrame();
			expect(follow.value).toMatchObject({ y: 716 });
			await act(async () => endPhotoLanding());
			fixtures.tileAt = { x: 24, y: 700 };
			nextFrame();
			expect(follow.value).toMatchObject({ y: 716 });
		});

		it("draws the landing tile's picture only once the photo is on it", async () => {
			await act(async () => { renderer = create(<ComposerAttachmentTray items={[notes]} onRemove={vi.fn()} />); });
			const arriving = expectPhotoLanding(1000);
			await act(async () => { renderer!.update(<ComposerAttachmentTray items={[notes, photo]} onRemove={vi.fn()} />); });
			await arriving;
			const pictures = () => renderer!.root.findAll((node) => String(node.type) === "Image");
			expect(pictures()).toHaveLength(0);
			await act(async () => arrivePhotoLanding());
			expect(pictures()).toHaveLength(1);
		});

		it("says once the landed tile is drawn again, for the photo over it to go", async () => {
			await act(async () => { renderer = create(<ComposerAttachmentTray items={[notes]} onRemove={vi.fn()} />); });
			const arriving = expectPhotoLanding(1000);
			await act(async () => { renderer!.update(<ComposerAttachmentTray items={[notes, photo]} onRemove={vi.fn()} />); });
			await arriving;
			let revealed = false;
			void landingTileRevealed("photo", 60_000).then(() => { revealed = true; });
			await act(async () => {});
			expect(revealed).toBe(false);
			await act(async () => endPhotoLanding());
			expect(revealed).toBe(true);
		});

		it("leaves photos it already had, files and photos added with no camera waiting alone", async () => {
			await act(async () => { renderer = create(<ComposerAttachmentTray items={[photo]} onRemove={vi.fn()} />); });
			const arriving = expectPhotoLanding(10);
			await act(async () => { renderer!.update(<ComposerAttachmentTray items={[photo, notes]} onRemove={vi.fn()} />); });
			await expect(arriving).resolves.toBeNull();
			const later = { key: "later", name: "IMG_0112.jpg", previewUri: "file:///IMG_0112.jpg" };
			await act(async () => { renderer!.update(<ComposerAttachmentTray items={[photo, notes, later]} onRemove={vi.fn()} />); });
			expect(landingPhotoKey()).toBeNull();
			expect(hidden()).toHaveLength(0);
		});
	});
});

it("keeps file progress in the icon row and photo progress over the image", async () => {
	await act(async () => { renderer = create(<ComposerAttachmentTray items={[notes, photo].map(item => ({ ...item, pending: true }))} onRemove={vi.fn()} />); });
	const indicators = renderer!.root.findAll((node) => String(node.type) === "ActivityIndicator");
	expect(indicators.map(node => node.props.style?.position)).toEqual([undefined, "absolute"]);
});

it("never opens the provider stream in the renderer or the optional thumbnail reader", async () => {
	const item = { ...photo, pending: true, previewUri: "content://photos/one" };
	await act(async () => { renderer = create(<ComposerAttachmentTray items={[item]} onRemove={vi.fn()} />); });
	const sources = () => renderer!.root.findAll((node) => String(node.type) === "Image").map(node => node.props.source.uri);
	expect(fixtures.thumbnail).not.toHaveBeenCalled();
	expect(sources()).toEqual([]);
	await act(async () => renderer!.update(<ComposerAttachmentTray items={[photo]} onRemove={vi.fn()} />));
	expect(sources()).toEqual([photo.previewUri]);
});
