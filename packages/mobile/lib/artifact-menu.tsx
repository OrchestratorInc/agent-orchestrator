import * as Clipboard from "expo-clipboard";
import { useCallback, useState, type ReactNode } from "react";
import { ActionSheetIOS, Alert, Modal, Platform, Pressable, Share, StyleSheet, Text, View } from "react-native";
import { removeArtifact } from "./artifactFrames";
import type { ArtifactsBackend } from "./artifactsBackend";
import { artifactMenuActions, looksBinary, type ArtifactMenuAction, type SessionArtifact } from "./artifacts";
import { ArtifactSaveBusyError, canSaveArtifacts, saveArtifactToDevice } from "./artifactSave";
import { userFacingError } from "./connectionError";
import { haptics } from "./haptics";
import { Feather, type FeatherIconName } from "./icons";
import { useAppSnapshot } from "./store";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { space, type } from "./tokens";
import { useToast } from "./useToast";

const LABELS: Record<ArtifactMenuAction, string> = {
	open: "Open",
	"share-link": "Share link",
	"copy-link": "Copy link",
	publish: "Publish",
	ask: "Ask the agent",
	copy: "Copy contents",
	download: "Download",
	history: "Version history",
	delete: "Delete artifact",
};

const GLYPHS: Record<ArtifactMenuAction, FeatherIconName> = {
	open: "eye",
	"share-link": "share",
	"copy-link": "link",
	publish: "globe",
	ask: "message-square-plus",
	copy: "copy",
	download: "download",
	history: "clock",
	delete: "trash-2",
};

// Lets the menu's close animation finish before an action raises an alert.
const AFTER_CLOSE_MS = 180;

type OpenMenu = { artifact: SessionArtifact; actions: ArtifactMenuAction[]; run: (action: ArtifactMenuAction) => void };

/** An action's words; a published file's link is managed rather than published. */
function actionLabel(action: ArtifactMenuAction, artifact: SessionArtifact): string {
	return action === "publish" && artifact.shareUrl ? "Manage link" : LABELS[action];
}

/**
 * Open, the public link, Publish, Copy, Download, History and Delete for one session's artifacts, shared by the gallery's
 * long-press menu and the viewer's header menu. iOS shows a native action
 * sheet. Android shows `menu`, an in-app list like the worker row's options:
 * an Android alert holds at most three buttons. A published file's menu shows
 * its link under the name. Callers render `menu`.
 * `onDeleted` runs once the daemon or Orchestrator Cloud has removed the file.
 * Download reports through `toast`, which callers show with a `ToastHost`.
 */
export function useArtifactActions(sessionId: string, backend: ArtifactsBackend | null, onDeleted?: (artifact: SessionArtifact) => void) {
	const getAppState = useAppSnapshot();
	const refresh = useCallback(() => getAppState().refresh(), [getAppState]);
	const [open, setOpen] = useState<OpenMenu | null>(null);
	const toast = useToast();
	const { show: showToast, hide: hideToast } = toast;

	const copy = useCallback(async (artifact: SessionArtifact) => {
		if (!backend) return;
		try {
			const text = await backend.text(sessionId, artifact.path);
			if (looksBinary(text)) throw new Error("This file isn't text, so it can't be copied.");
			await Clipboard.setStringAsync(text);
			haptics.success();
		} catch (cause) {
			haptics.error();
			Alert.alert("Couldn't copy the artifact", userFacingError(cause));
		}
	}, [backend, sessionId]);

	// As the desktop's Download: the file comes to the phone, then the system's save screen
	// (Save to Files on iOS, Save as on Android) puts a copy where the person picks.
	const download = useCallback(async (artifact: SessionArtifact) => {
		if (!backend) return;
		try {
			const result = await saveArtifactToDevice(backend, sessionId, artifact, {
				onSlowDownload: () => showToast(`Downloading ${artifact.name}…`),
			});
			if (result === "saved") {
				haptics.success();
				showToast(`Saved ${artifact.name}.`, { tone: "success" });
			} else {
				hideToast();
			}
		} catch (cause) {
			hideToast();
			if (cause instanceof ArtifactSaveBusyError) {
				showToast(cause.message);
				return;
			}
			haptics.error();
			Alert.alert("Couldn't download the artifact", userFacingError(cause, "The file couldn't be saved."));
		}
	}, [backend, hideToast, sessionId, showToast]);

	const copyLink = useCallback(async (url: string) => {
		try {
			await Clipboard.setStringAsync(url);
			haptics.success();
		} catch (cause) {
			haptics.error();
			Alert.alert("Couldn't copy the link", userFacingError(cause));
		}
	}, []);

	const shareLink = useCallback((artifact: SessionArtifact, url: string) => {
		// iOS shares a URL as a link; Android's share sheet takes it as text.
		void Share.share(Platform.OS === "ios" ? { url } : { message: url, title: artifact.name }).catch((cause: unknown) => {
			haptics.error();
			Alert.alert("Couldn't open the share sheet", userFacingError(cause));
		});
	}, []);

	const confirmDelete = useCallback((artifact: SessionArtifact) => {
		haptics.warning();
		Alert.alert("Delete artifact?", `This permanently deletes ${artifact.name} from this session's artifacts folder.`, [
			{ text: "Cancel", style: "cancel" },
			{
				text: "Delete",
				style: "destructive",
				onPress: () => {
					if (!backend) return;
					void removeArtifact(backend, sessionId, artifact)
						.then(() => {
							haptics.success();
							onDeleted?.(artifact);
							void refresh().catch(() => {});
						})
						.catch((cause) => {
							haptics.error();
							Alert.alert("Couldn't delete the artifact", userFacingError(cause));
						});
				},
			},
		]);
	}, [backend, onDeleted, refresh, sessionId]);

	/** Opens the menu for `artifact`; Open runs `onOpen`, Publish `onPublish`, Ask the agent `onAsk`, Version history `onHistory`. */
	const openMenu = useCallback((artifact: SessionArtifact, { inViewer = false, onOpen, onPublish, onAsk, onHistory }: { inViewer?: boolean; onOpen?: () => void; onPublish?: () => void; onAsk?: () => void; onHistory?: () => void } = {}) => {
		// On Cloud only the session's creator may delete its files or take a copy, as on the desktop.
		// A build without the save module offers no Download, nor does a gallery restored
		// before its machine's connection is back (no backend to download through yet).
		const actions = artifactMenuActions(artifact, { inViewer, canPublish: Boolean(onPublish) }).filter((action) => {
			if (action === "delete") return backend?.canChange !== false;
			if (action === "download") return backend != null && backend.canChange !== false && canSaveArtifacts();
			return true;
		});
		if (!actions.length) return;
		haptics.select();
		const run = (action: ArtifactMenuAction) => {
			if (action === "open") onOpen?.();
			else if (action === "share-link") { if (artifact.shareUrl) shareLink(artifact, artifact.shareUrl); }
			else if (action === "copy-link") { if (artifact.shareUrl) void copyLink(artifact.shareUrl); }
			else if (action === "publish") onPublish?.();
			else if (action === "ask") onAsk?.();
			else if (action === "copy") void copy(artifact);
			else if (action === "download") void download(artifact);
			else if (action === "history") onHistory?.();
			else confirmDelete(artifact);
		};
		if (Platform.OS === "ios") {
			const destructiveButtonIndex = actions.indexOf("delete");
			ActionSheetIOS.showActionSheetWithOptions(
				{
					title: artifact.name,
					message: artifact.shareUrl,
					options: [...actions.map((action) => actionLabel(action, artifact)), "Cancel"],
					cancelButtonIndex: actions.length,
					destructiveButtonIndex: destructiveButtonIndex >= 0 ? destructiveButtonIndex : undefined,
				},
				(index) => {
					const action = actions[index];
					if (action) run(action);
				},
			);
			return;
		}
		setOpen({ artifact, actions, run });
	}, [backend, confirmDelete, copy, copyLink, download, shareLink]);

	const close = useCallback(() => setOpen(null), []);
	const menu: ReactNode = open ? <ArtifactActionModal menu={open} onClose={close} /> : null;

	return { copy, confirmDelete, openMenu, menu, toast };
}

/** Android's artifact menu, styled like the worker row's options. */
function ArtifactActionModal({ menu, onClose }: { menu: OpenMenu; onClose(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const choose = (action: ArtifactMenuAction) => {
		haptics.tap();
		onClose();
		setTimeout(() => menu.run(action), AFTER_CLOSE_MS);
	};
	return (
		<Modal transparent visible animationType="fade" onRequestClose={onClose}>
			<View style={styles.scrim}>
				<Pressable accessibilityLabel="Dismiss artifact actions" onPress={onClose} style={StyleSheet.absoluteFill} />
				<View accessibilityViewIsModal style={styles.menu}>
					<Text numberOfLines={2} style={styles.title}>{menu.artifact.name}</Text>
					{menu.artifact.shareUrl ? <Text numberOfLines={2} selectable style={styles.link}>{menu.artifact.shareUrl}</Text> : null}
					<View style={styles.list}>
						{menu.actions.map((action) => {
							const destructive = action === "delete";
							return (
								<Pressable
									key={action}
									accessibilityRole="button"
									accessibilityLabel={actionLabel(action, menu.artifact)}
									onPress={() => choose(action)}
									android_ripple={{ color: destructive ? t.tintRed : t.accentTint }}
									style={({ pressed }) => [styles.row, pressed && styles.pressed]}
								>
									<Feather name={GLYPHS[action]} size={18} color={destructive ? t.red : t.textSecondary} />
									<Text style={[styles.rowText, destructive && styles.destructive]}>{actionLabel(action, menu.artifact)}</Text>
								</Pressable>
							);
						})}
					</View>
					<Pressable
						accessibilityRole="button"
						accessibilityLabel="Cancel artifact actions"
						onPress={onClose}
						style={({ pressed }) => [styles.cancel, pressed && styles.pressed]}
					>
						<Text style={styles.cancelText}>Cancel</Text>
					</Pressable>
				</View>
			</View>
		</Modal>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		scrim: { flex: 1, alignItems: "center", justifyContent: "center", padding: space.xxl, backgroundColor: "rgba(0, 0, 0, 0.58)" },
		menu: { width: "100%", maxWidth: 340, padding: space.xl, gap: space.sm, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, backgroundColor: t.bgElevated, elevation: 12 },
		title: { fontFamily: "Geist_600SemiBold", color: t.textPrimary, fontSize: type.title3.fontSize, lineHeight: type.title3.lineHeight, fontWeight: "600" },
		link: { fontFamily: "Geist_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		list: { marginTop: space.xs, marginHorizontal: -8 },
		row: { minHeight: 48, paddingHorizontal: space.sm, flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: 8 },
		rowText: { fontFamily: "Geist_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight, fontWeight: "500" },
		destructive: { color: t.red },
		cancel: { minHeight: 42, paddingHorizontal: space.lg, borderRadius: 20, alignItems: "center", justifyContent: "center", marginTop: space.sm, alignSelf: "flex-end", backgroundColor: t.bgElevatedHover, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
		cancelText: { fontFamily: "Geist_600SemiBold", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "600" },
		pressed: { opacity: 0.76 },
	});
