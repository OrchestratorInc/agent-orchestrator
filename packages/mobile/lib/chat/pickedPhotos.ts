import * as ImagePicker from "expo-image-picker";
import { localPreview } from "./localPreview";
import type { ComposerImageAsset } from "./composerImages";

type Selection = { token: string; count: number; index: number; uri?: string; mimeType?: string };
type Picker = { addListener(name: string, callback: (selection: Selection) => void): { remove(): void } };
let pick = 0;

export async function pickWithPreviews(options: ImagePicker.ImagePickerOptions, preview: (assets: ComposerImageAsset[]) => void) {
	const token = `${Date.now()}-${++pick}`;
	const picker = (globalThis as { expo?: { modules?: { ExponentImagePicker?: Picker } } }).expo?.modules?.ExponentImagePicker;
	let finish!: (assets: ImagePicker.ImagePickerAsset[]) => void;
	const result = new Promise<ImagePicker.ImagePickerAsset[]>((resolve) => { finish = resolve; });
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
		const uri = localPreview(event.uri, event.mimeType, true);
		if (uri) supply[event.index]?.(uri);
	});
	try {
		const request = { ...options, localSelectionToken: token };
		const picked = await ImagePicker.launchImageLibraryAsync(request);
		if (!picked.canceled) finish(picked.assets);
		return { picked, previewed: Boolean(supply) };
	} finally {
		listening = false;
		subscription?.remove();
		finish([]);
	}
}
