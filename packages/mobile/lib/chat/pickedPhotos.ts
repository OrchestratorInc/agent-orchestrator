import * as ImagePicker from "expo-image-picker";
import { checkedThumbnail } from "./usePreviewItems";
import { localPreview } from "./localPreview";
import type { ComposerImageAsset } from "./composerImages";
import { pickedVideo, type PickedVideo } from "./pickedVideo";

type Selection = { token: string; count: number; index: number; thumbnail?: string; uri?: string; mimeType?: string };
type Picker = { addListener(name: string, callback: (selection: Selection) => void): { remove(): void } };
let pick = 0;

export async function pickWithPreviews(options: ImagePicker.ImagePickerOptions, preview: (assets: ComposerImageAsset[]) => void) {
	const token = `${Date.now()}-${++pick}`;
	const picker = (globalThis as { expo?: { modules?: { ExponentImagePicker?: Picker } } }).expo?.modules?.ExponentImagePicker;
	let finish!: (assets: (ImagePicker.ImagePickerAsset | PickedVideo)[]) => void;
	const result = new Promise<(ImagePicker.ImagePickerAsset | PickedVideo)[]>((resolve) => { finish = resolve; });
	let supply: ((uri: string) => void)[] | undefined;
	let listening = true;
	const subscription = picker?.addListener?.("onLocalSelection", (event) => {
		if (!listening || event.token !== token || event.count < 1 || event.count > 8) return;
		if (!supply) {
			const sources: ((uri: string) => void)[] = [];
			supply = sources;
			preview(Array.from({ length: event.count }, (_, index) => ({
				uri: "", fileName: `Photo ${index + 1}`,
				preview: new Promise<string>((resolve) => { sources.push(resolve); }),
				prepare: async () => (await result)[index] ?? { uri: "" },
			})));
		}
		const uri = checkedThumbnail(event.thumbnail) ?? localPreview(event.uri, event.mimeType);
		if (uri) supply[event.index]?.(uri);
	});
	try {
		const request = { ...options, localSelectionToken: token };
		const picked = await ImagePicker.launchImageLibraryAsync(request);
		const assets = picked.canceled ? null : await Promise.all(picked.assets.map((asset) => asset.type === "video" ? pickedVideo(asset) : asset));
		if (assets) finish(assets);
		return { picked, assets, previewed: Boolean(supply) };
	} finally {
		listening = false;
		subscription?.remove();
		finish([]);
	}
}
