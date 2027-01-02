import * as DocumentPicker from "expo-document-picker";

import { attachmentScope, readComposerAttachments, updateComposerAttachments, type ComposerAttachment } from "./composerAttachments";
import { MAX_ATTACHMENTS, type ComposerImageAsset } from "./composerImages";

type Selection = { token: string; files: { uri?: string; mimeType?: string }[] };
type Picker = {
	addListener(name: string, callback: (selection: Selection) => void): { remove(): void };
	getDocumentAsync(options: DocumentPicker.DocumentPickerOptions & { localSelectionToken: string }): Promise<DocumentPicker.DocumentPickerResult>;
};
let sequence = 0;
/** Under the 100 MB one request through a machine's Cloudflare address may carry. */
export const MACHINE_FILE_MAX_BYTES = 95 * 1024 * 1024;
const MAX_EMBEDDED_FILE_BYTES = 500_000;
const EMBEDDABLE_TYPE = /^(text\/|application\/(json|xml|yaml)$)/;

// The public wrapper drops custom options. Pass its normalized options to the
// native picker so a result can only reach the caller that opened this dialog.
export async function pickDocuments(preview: (assets: ComposerImageAsset[]) => void) {
	const picker = (globalThis as { expo?: { modules?: { ExpoDocumentPicker?: Picker } } }).expo?.modules?.ExpoDocumentPicker;
	const options = { multiple: true, copyToCacheDirectory: true, type: ["*/*"], base64: true };
	if (!picker?.addListener) return DocumentPicker.getDocumentAsync(options);
	const token = `${Date.now()}-${++sequence}`;
	let listening = true;
	const subscription = picker.addListener("onLocalSelection", (event) => {
		if (!listening || event.token !== token) return;
		preview(event.files.map(({ mimeType }, index) => ({
			// Only the admitted cache copy may reach an image loader.
			uri: "",
			mimeType, fileName: `File ${index + 1}`,
		})));
	});
	try {
		return await picker.getDocumentAsync({ ...options, localSelectionToken: token });
	} finally {
		listening = false;
		subscription.remove();
	}
}

// Keep the provider URI out of the resource payload. Only the app-owned copy
// can become sendable, and removal while copying is final. With `embedText`, a
// small text file is read here, for an agent that takes text in the message.
export async function attachUploadFiles(key: string, maxBytes: number, embedText = false) {
	const current = attachmentScope(key);
	let slots: ComposerAttachment[] | undefined;
	let ready: (ComposerAttachment | undefined)[] = [];
	try {
		const result = await pickDocuments((assets) => {
			if (!current() || slots) return;
			updateComposerAttachments(key, (state) => {
				slots = assets.slice(0, Math.max(0, MAX_ATTACHMENTS - state.items.length)).map((asset) => ({
					kind: "preparing", id: `document-${++sequence}`, bytes: 0, name: asset.fileName ?? "File", previewUri: asset.uri || undefined,
				}));
				return { ...state, items: [...state.items, ...slots] };
			});
		});
		if (result.canceled || !current()) return;
		const live = readComposerAttachments(key).items;
		const fits = result.assets.length <= (slots?.length ?? MAX_ATTACHMENTS - live.length);
		ready = await Promise.all(result.assets.map(async (asset, index): Promise<ComposerAttachment | undefined> => {
			const slot = slots?.[index];
			if (slot && !live.includes(slot)) return undefined;
			const bytes = asset.size ?? 0;
			if (bytes > maxBytes) throw new Error(`${asset.name} is larger than ${Math.round(maxBytes / (1 << 20))} MB, the most this session takes.`);
			const text = embedText && fits && asset.size !== undefined && bytes <= MAX_EMBEDDED_FILE_BYTES && EMBEDDABLE_TYPE.test(asset.mimeType ?? "")
				? await fetch(asset.uri).then((response) => response.text())
				: undefined;
			return { id: slot?.id ?? `document-${++sequence}`, kind: "resource", name: asset.name, bytes, resource: {
				uri: text === undefined ? asset.uri : `mobile-attachment://${encodeURIComponent(asset.name)}`,
				name: asset.name, mimeType: asset.mimeType || "application/octet-stream", ...(text === undefined ? {} : { text }),
			} };
		}));
	} finally {
		if (current()) updateComposerAttachments(key, (state) => {
			const remaining = state.items.filter((item) => !slots?.includes(item));
			if ((slots && ready.length > slots.length) || (!slots && remaining.length + ready.length > MAX_ATTACHMENTS)) {
				return { items: remaining, notice: `You can attach up to ${MAX_ATTACHMENTS} items.` };
			}
			const pending = slots;
			const items = pending ? state.items.map((item) => {
				const index = pending.indexOf(item);
				return index < 0 ? item : ready[index];
			}) : [...remaining, ...ready];
			return { ...state, items: items.filter((item) => item !== undefined) };
		});
	}
}
