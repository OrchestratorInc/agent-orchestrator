import { usePreviewItems } from "../chat/usePreviewItems";
import { Image } from "expo-image";
import { isCloudHost } from "../cloud/mapping";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Image as RNImage, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions, type ScrollViewInstance, type TextInputInstance, type ViewInstance } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, interpolate, useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import type { DashboardSession } from "../api";
import { groupSessions } from "../agentsView";
import { AppSymbol } from "../AppSymbol";
import type { AppSymbolProps } from "../AppSymbol.types";
import { getConversationPage } from "../chat/api";
import { ChatMarkdown } from "../chat/ChatMarkdown";
import { InlineBanner } from "../InlineBanner";
import { ComposerAttachmentTray } from "../chat/ComposerAttachmentTray";
import { ComposerGlass, composerGlassSupported } from "../chat/composer-glass";
import { COMPOSER_DISC, COMPOSER_FIELD_HEIGHT, COMPOSER_FONT_SCALE_CAP, COMPOSER_LINE_HEIGHT, COMPOSER_RADIUS } from "../chat/composerStyles";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { hostedProjectKey, hostedSessionKey, sessionHostId, sessionMachineIdentity, type HostedProjectRow } from "../hostedRows";
import type { IncomingShare, SharePreview } from "../incomingShare";
import type { MachineAppearance } from "../machineAppearance";
import type { ServerConfig } from "../config";
import { CupertinoChevron } from "../cupertinoChevron";
import { BAR_SEAM, Frost, type FrostStop } from "../frost";
import { HEADER_PILL_SIZE, HeaderPillButton } from "../headerPill";
import { OrchestratorSquare, projectMonogram } from "../orchestrator-strip";
import { useOrchestratorNames } from "../orchestrator/useOrchestratorPresentation";
import { pickWithPreviews } from "../chat/pickedPhotos";
import { usePendingFiles } from "../chat/usePendingFiles";
import { trayFileKey, MAX_SPAWN_ATTACHMENTS, photoPickerAttachment, type PickedSpawnAttachment } from "../spawn-attachments";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import { statusVisual, type Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { font, duration, fontScaleCap, gutter, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { useProjectAvatars } from "../useProjectAvatars";
import { WorkerRowBody, workerRowLabel } from "../worker-list-row";
import { filterWorkerSessions } from "../worker-search";
import { ListSectionHeader } from "../ui";
import { addToDraft, holdOrder, lastReplyMarkdown, shareTail, type Draft } from "./shareTargets";

/** Where the share goes: a worker's chat or a project's orchestrator. */
export type ShareTarget =
	| { kind: "worker"; session: DashboardSession; hostId: string; projectName: string; machine?: { name: string; appearance: MachineAppearance } }
	| { kind: "orchestrator"; row: HostedProjectRow; sessionId: string; hostId: string; machine?: string };

export function targetSessionId(target: ShareTarget): string {
	return target.kind === "worker" ? target.session.id : target.sessionId;
}

export function targetProjectId(target: ShareTarget): string {
	return target.kind === "worker" ? target.session.projectId : target.row.project.id;
}

type Props = {
	share: IncomingShare;
	previews?: SharePreview[];
	workers: readonly (DashboardSession & { hostId: string })[];
	orchestrators: readonly HostedProjectRow[];
	projectNameFor: (session: DashboardSession) => string;
	/** Several machines are paired: each row names its own. */
	showMachines: boolean;
	reachable: (hostId: string) => boolean;
	/** Reads the target's latest reply and whether it takes images inline. */
	loadContext: (target: ShareTarget) => Promise<{ lastReply: string; takesImages: boolean }>;
	onSend: (target: ShareTarget, text: string, files: readonly PickedSpawnAttachment[], takesImages: boolean) => Promise<void>;
	/** The send went through: open the chat it went to. `seen` is the share the sheet had taken in by then. */
	onSent: (target: ShareTarget, seen: IncomingShare) => void;
	/** `seen` is the share the sheet had taken in at the tap. */
	onNewTask: (share: IncomingShare, seen: IncomingShare) => void;
	onDismissStart?: () => void;
	onClosed: () => void;
};

const MORPH = { damping: 26, stiffness: 240, mass: 0.9 };
const FOCUS_AFTER_MS = 380;
const HEADER_TOP = space.xl;
/** The back pill and the gap after it: the header's text starts this far in. */
const BACK_WIDTH = HEADER_PILL_SIZE + space.md;
/** How far the header's frost runs down over the reply. */
const REPLY_FROST_TAIL = BAR_SEAM;

/**
 * The header sits bare over the reply (no pills), so the sheet's colour covers
 * the reply fully across it, then dissolves over this short tail.
 */
const REPLY_FROST_STOPS: readonly FrostStop[] = [[0, 0.96], [0.3, 0.7], [0.6, 0.3], [0.85, 0.08], [1, 0]];
const THUMB = 64;

/**
 * Share to: the Workers board in a sheet. Orchestrators sit in the strip with
 * New task; workers below in the board's own rows and order. Picking one turns
 * the sheet into that chat's composer: the row rises into the header, the
 * shared files grow into the preview and the keyboard comes up.
 */
export function ShareSheet({ share, previews, workers, orchestrators, projectNameFor, showMachines, reachable, loadContext, onSend, onSent, onNewTask, onDismissStart, onClosed }: Props) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const { height: screenH } = useWindowDimensions();
	const pickH = Math.round(screenH * 0.66);
	const fullH = screenH - insets.top - space.sm;
	const keyboard = useReanimatedKeyboardAnimation();

	const enter = useSharedValue(0);
	const drag = useSharedValue(0);
	const morph = useSharedValue(0);
	const fromY = useSharedValue(0);
	const rise = useSharedValue(0);

	const [query, setQuery] = useState("");
	const [searching, setSearching] = useState(false);
	const searchField = useRef<TextInputInstance>(null);
	useEffect(() => {
		rise.value = withSpring(searching ? 1 : 0, MORPH);
	}, [rise, searching]);
	const endSearch = useCallback(() => {
		setSearching(false);
		setQuery("");
		searchField.current?.blur();
		Keyboard.dismiss();
	}, []);
	const [picked, setPicked] = useState<ShareTarget | null>(null);
	const [composing, setComposing] = useState(false);
	const [opening] = useState(() => addToDraft({ text: "", files: [] }, share));
	const [text, setText] = useState(opening.text);
	const [files, setFiles] = useState<readonly PickedSpawnAttachment[]>(opening.files);
	// A photo pick can return after a share changed the files.
	const filesNow = useRef(files);
	filesNow.current = files;
	const [context, setContext] = useState<{ key: string; lastReply: string; takesImages: boolean } | null>(null);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(opening.error ?? null);
	// The header's own height: the reply, preview and composer start under it.
	const [headerH, setHeaderH] = useState(64);
	const inputRef = useRef<TextInputInstance>(null);
	const replyScroll = useRef<ScrollViewInstance>(null);
	const replyMoved = useRef(false);
	const rowRefs = useRef(new Map<string, ViewInstance>());
	const closing = useRef(false);
	// Which pick a context read belongs to: a slower read for an earlier pick is dropped.
	const pickGeneration = useRef(0);
	// Shares that arrive once a send has started wait here until that message
	// has gone: they aren't part of it, and a retry must stay the same message.
	const holdArrivals = useRef(false);
	const arrived = useRef<Draft>({ text: "", files: [] });
	const releaseArrived = useCallback((): Draft => {
		const waiting = arrived.current;
		arrived.current = { text: "", files: [] };
		holdArrivals.current = false;
		return waiting;
	}, []);

	// New files shared while the sheet is open join the ones already here.
	const seenShare = useRef(share);
	useLayoutEffect(() => {
		const previous = seenShare.current;
		if (previous === share) return;
		seenShare.current = share;
		const added = shareTail(previous, share);
		if (holdArrivals.current) {
			const waiting = arrived.current;
			arrived.current = { text: [waiting.text, added.text].filter(Boolean).join("\n\n"), files: [...waiting.files, ...added.files] };
			return;
		}
		const next = addToDraft({ text, files }, added);
		setText(next.text);
		setFiles(next.files);
		if (next.error) setError(next.error);
	}, [share, text, files]);

	useEffect(() => {
		enter.value = withSpring(1, { damping: 28, stiffness: 260, mass: 0.9 });
	}, [enter]);

	const close = useCallback((then?: () => void) => {
		if (closing.current) return;
		closing.current = true;
		Keyboard.dismiss();
		if (!then) onDismissStart?.();
		const done = then ?? onClosed;
		enter.value = withTiming(0, { duration: duration.base, easing: Easing.in(Easing.quad) }, (finished) => {
			if (finished) scheduleOnRN(done);
		});
	}, [enter, onClosed, onDismissStart]);

	// ---- the list, its order held while the sheet is open ----
	const heldWorkers = useRef<string[] | null>(null);
	const sections = useMemo(() => {
		const matches = query.trim()
			? filterWorkerSessions(workers, query, (_projectId, session) => projectNameFor(session), (status) => statusVisual(t, status).label)
			: workers;
		const grouped = groupSessions(t, [...matches]);
		const list = [
			...(grouped.pinned.length ? [{ zone: "pinned", label: "Pinned", data: grouped.pinned }] : []),
			...grouped.sections.map((section) => ({ zone: section.zone, label: section.label, data: section.data })),
		];
		if (!heldWorkers.current && workers.length) heldWorkers.current = list.flatMap((section) => section.data.map(hostedSessionKey));
		return list.map((section) => ({ ...section, data: holdOrder(section.data, hostedSessionKey, heldWorkers.current ?? []) }));
	}, [workers, query, projectNameFor, t]);
	const nameOf = useOrchestratorNames();
	const squares = useMemo(() => {
		const needle = query.trim().toLocaleLowerCase();
		return needle ? orchestrators.filter((row) => [row.project.name, nameOf(row.project)].some((name) => name.toLocaleLowerCase().includes(needle))) : orchestrators;
	}, [nameOf, orchestrators, query]);
	const pictures = useProjectAvatars(useMemo(() => squares.map((row) => row.project), [squares]), THUMB * 3);
	const twinNames = useMemo(() => {
		const counts = new Map<string, number>();
		for (const row of orchestrators) {
			const name = nameOf(row.project);
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
	}, [nameOf, orchestrators]);

	// ---- picking: the row's place on screen is where the header starts ----
	const startCompose = useCallback((target: ShareTarget, key: string) => {
		if (picked || closing.current) return;
		haptics.select();
		setPicked(target);
		setError(null);
		const begin = (rowY?: number) => {
			const sheetTop = screenH - (pickH + (fullH - pickH) * Math.max(morph.value, rise.value));
			fromY.value = rowY === undefined ? 0 : rowY - sheetTop - HEADER_TOP;
			setComposing(true);
			morph.value = withSpring(1, MORPH);
			setTimeout(() => inputRef.current?.focus(), FOCUS_AFTER_MS);
		};
		const row = rowRefs.current.get(key);
		// The check shows on the row for a beat before it lifts away.
		setTimeout(() => {
			if (row) row.measureInWindow((_x, y) => begin(y));
			else begin();
		}, 110);
		const contextKey = `${target.hostId}:${targetSessionId(target)}`;
		const generation = ++pickGeneration.current;
		const current = () => pickGeneration.current === generation;
		loadContext(target).then(
			(loaded) => { if (current()) setContext({ key: contextKey, ...loaded }); },
			() => { if (current()) setContext({ key: contextKey, lastReply: "", takesImages: false }); },
		);
	}, [picked, fromY, morph, rise, screenH, pickH, fullH, loadContext]);

	// Defined here, on the JS side: a worklet may only hand scheduleOnRN a
	// function it was given, never one it builds itself.
	const forgetPick = useCallback(() => {
		pickGeneration.current += 1;
		setPicked(null);
		setContext(null);
		replyMoved.current = false;
	}, []);
	const returnToList = useCallback(() => {
		Keyboard.dismiss();
		setComposing(false);
		morph.value = withSpring(0, MORPH, (finished) => {
			if (finished) scheduleOnRN(forgetPick);
		});
	}, [morph, forgetPick]);
	const backToList = useCallback(() => {
		if (sending) return;
		// The target is left: what was shared meanwhile joins the draft for the next one.
		const waiting = releaseArrived();
		if (waiting.text || waiting.files.length) {
			const next = addToDraft({ text, files }, waiting);
			setText(next.text);
			setFiles(next.files);
			setError(next.error ?? null);
		}
		returnToList();
	}, [sending, releaseArrived, text, files, returnToList]);

	useEffect(() => {
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			if (composing) backToList();
			else if (searching) endSearch();
			else close();
			return true;
		});
		return () => subscription.remove();
	}, [composing, searching, backToList, endSearch, close]);

	const { begin, active, loading, items: pendingFiles } = usePendingFiles();
	const send = useCallback(async () => {
		if (!picked || sending || active.current) return;
		if (!text.trim() && files.length === 0) return;
		setSending(true);
		setError(null);
		holdArrivals.current = true;
		try {
			const key = `${picked.hostId}:${targetSessionId(picked)}`;
			await onSend(picked, text, files, context?.key === key ? context.takesImages : false);
			haptics.success();
		} catch (cause) {
			// It may have gone through: the draft stays as it was, so Send again
			// retries the same message, and anything shared meanwhile keeps waiting.
			haptics.error();
			setError(userFacingError(cause, "Couldn't send this."));
			setSending(false);
			return;
		}
		const waiting = releaseArrived();
		if (!waiting.text && !waiting.files.length) {
			onSent(picked, seenShare.current);
			return;
		}
		// Sent, and something else was shared meanwhile: it is the new draft, back on the list.
		const next = addToDraft({ text: "", files: [] }, waiting);
		setText(next.text);
		setFiles(next.files);
		setError(next.error ?? null);
		setSending(false);
		returnToList();
	}, [active, picked, sending, text, files, context, onSend, onSent, releaseArrived, returnToList]);

	const addPhotos = useCallback(async () => {
		const room = MAX_SPAWN_ATTACHMENTS - files.length;
		if (room <= 0 || active.current) return;
		const batch = begin();
		setError(null);
		try {
			// As New task picks them: iOS's compatible JPEG rather than HEIC, and
			// the preview and the bytes sent both read the one file, so its type holds.
			const { picked: result } = await pickWithPreviews({
				mediaTypes: ["images"],
				quality: 0.82,
				allowsMultipleSelection: true,
				selectionLimit: room,
				preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
			}, batch.preview);
			if (result.canceled || !batch.current()) return;
			const photos = result.assets.map((asset, index) => photoPickerAttachment(asset, files.length + index, asset.uri ? new File(asset.uri) : null));
			const next = addToDraft({ text: "", files: filesNow.current }, { text: "", files: batch.files(photos) });
			setFiles(next.files);
			if (next.error) setError(next.error);
		} catch (cause) {
			if (batch.current()) setError(userFacingError(cause, "Couldn't open your photo library."));
		} finally {
			batch.end();
		}
	}, [active, begin, files.length]);

	// ---- dragging the sheet down from its top ----
	const pan = Gesture.Pan()
		.activeOffsetY(8)
		.onUpdate((event) => {
			drag.value = Math.max(0, event.translationY);
		})
		.onEnd((event) => {
			if (drag.value > 120 || event.velocityY > 900) scheduleOnRN(close);
			else drag.value = withSpring(0, { damping: 24, stiffness: 300 });
		});

	// ---- motion ----
	const backdropStyle = useAnimatedStyle(() => ({ opacity: enter.value * interpolate(drag.value, [0, pickH], [1, 0.2], "clamp") }));
	const sheetStyle = useAnimatedStyle(() => {
		const height = interpolate(Math.max(morph.value, rise.value), [0, 1], [pickH, fullH]);
		return { height, transform: [{ translateY: (1 - enter.value) * (height + insets.bottom) + drag.value }] };
	});
	const pickStyle = useAnimatedStyle(() => ({
		paddingBottom: Math.max(-keyboard.height.value, 0),
		opacity: interpolate(morph.value, [0, 0.45], [1, 0], "clamp"),
		transform: [{ translateY: morph.value * 28 }, { scale: 1 - morph.value * 0.03 }],
	}));
	const writeStyle = useAnimatedStyle(() => ({ opacity: interpolate(morph.value, [0.05, 0.4], [0, 1], "clamp") }));
	const headerStyle = useAnimatedStyle(() => ({ transform: [{ translateY: fromY.value * (1 - morph.value) }] }));
	const headerRowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: -BACK_WIDTH * (1 - morph.value) }] }));
	const backStyle = useAnimatedStyle(() => ({ opacity: interpolate(morph.value, [0.5, 1], [0, 1], "clamp") }));
	const bodyStyle = useAnimatedStyle(() => ({
		// After the header has nearly arrived, so its text never crosses the reply's.
		opacity: interpolate(morph.value, [0.55, 0.95], [0, 1], "clamp"),
		transform: [{ translateY: (1 - morph.value) * 40 }, { scale: interpolate(morph.value, [0, 1], [0.92, 1]) }],
	}));
	const keyboardRoom = useAnimatedStyle(() => ({ paddingBottom: Math.max(-keyboard.height.value, insets.bottom) + space.sm }));

	const contextKey = picked ? `${picked.hostId}:${targetSessionId(picked)}` : "";
	const lastReply = context?.key === contextKey ? context.lastReply : "";
	const canSend = !loading && Boolean(text.trim() || files.length) && !sending;
	const canAdd = !loading && files.length < MAX_SPAWN_ATTACHMENTS && !sending;
	const trayItems = useMemo(() => [...files.map((file) => ({ key: trayFileKey(file), name: file.name, previewUri: isImage(file) ? file.previewUri : undefined })), ...pendingFiles], [files, pendingFiles]);
	const rowKeyOf = (session: DashboardSession) => hostedSessionKey(session);

	return (
		<View style={StyleSheet.absoluteFill}>
			<Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]}>
				<Pressable accessibilityLabel="Close" style={StyleSheet.absoluteFill} onPress={() => (composing ? undefined : close())} />
			</Animated.View>
			<Animated.View style={[styles.sheet, sheetStyle]} pointerEvents={previews ? "none" : "auto"} accessibilityElementsHidden={!!previews} importantForAccessibility={previews ? "no-hide-descendants" : "auto"}>
				{/* ---------- pick ---------- */}
				<Animated.View style={[StyleSheet.absoluteFill, pickStyle]} pointerEvents={composing ? "none" : "auto"}>
					<GestureDetector gesture={pan}>
						<View>
							<View style={styles.grabber} />
							<View style={styles.titleBar}>
								<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.title}>Share to</Text>
								<Pressable accessibilityRole="button" accessibilityLabel="Close" hitSlop={8} onPress={() => close()} style={styles.closeButton}>
									<AppSymbol name="close" size={iconSize.sm} color={t.textSecondary} />
								</Pressable>
							</View>
						</View>
					</GestureDetector>
					<SharedStrip previews={previews} share={{ text, files }} styles={styles} t={t} />
					<View style={styles.searchBar}>
						<View style={styles.search}>
							<AppSymbol name="search" size={iconSize.sm} color={t.textFaint} />
							<TextInput
								ref={searchField}
								value={query}
								onChangeText={setQuery}
								onFocus={() => setSearching(true)}
								placeholder="Search"
								placeholderTextColor={t.textFaint}
								{...textSelectionColors(t)}
								keyboardAppearance={scheme}
								autoCapitalize="none"
								autoCorrect={false}
								spellCheck={false}
								clearButtonMode="while-editing"
								returnKeyType="search"
								accessibilityLabel="Search"
								style={styles.searchInput}
							/>
						</View>
						{searching ? (
							<Pressable onPress={endSearch} hitSlop={space.sm} accessibilityRole="button">
								<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.cancel}>Cancel</Text>
							</Pressable>
						) : null}
					</View>
					<ScrollView
						keyboardShouldPersistTaps="handled"
						keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
						contentContainerStyle={{ paddingBottom: insets.bottom + space.lg }}
					>
						<ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.sharedStrip} contentContainerStyle={styles.strip}>
							<NewTaskSquare onPress={() => {
								const draft = { text, files: [...files] };
								const seen = seenShare.current;
								close(() => onNewTask(draft, seen));
							}} styles={styles} t={t} />
							{squares.map((row) => {
								const key = hostedProjectKey(row.project);
								const sessionId = row.link?.id ?? "";
								const selected = picked?.kind === "orchestrator" && picked.sessionId === sessionId && picked.hostId === row.project.hostId;
								const machine = twinNames.has(nameOf(row.project)) ? row.project.hostName : undefined;
								return (
									<View key={key} ref={(view) => { if (view) rowRefs.current.set(`o:${key}`, view); else rowRefs.current.delete(`o:${key}`); }} collapsable={false}>
										<OrchestratorSquare
											row={row}
											machine={machine}
											picture={pictures.get(key)}
											busy={false}
											selected={selected}
											hint="Writes to this orchestrator"
											onOpen={() => startCompose({ kind: "orchestrator", row, sessionId, hostId: row.project.hostId, machine }, `o:${key}`)}
										/>
									</View>
								);
							})}
						</ScrollView>
						{sections.map((section) => (
							<View key={section.zone}>
								<ListSectionHeader label={section.label} bare icon={SECTION_ICONS[section.zone]} />
								{section.data.map((session) => {
									const key = rowKeyOf(session);
									const hostId = sessionHostId(session) ?? "";
									const live = reachable(hostId);
									const selected = picked?.kind === "worker" && hostedSessionKey(picked.session) === key;
									const projectName = projectNameFor(session);
									const machine = showMachines ? sessionMachineIdentity(session) : undefined;
									return (
										<Pressable
											key={key}
											ref={(view) => { if (view) rowRefs.current.set(`w:${key}`, view as unknown as ViewInstance); else rowRefs.current.delete(`w:${key}`); }}
											accessibilityRole="button"
											accessibilityLabel={workerRowLabel(t, session, projectName, machine, !live)}
											accessibilityState={{ selected, disabled: !live }}
											disabled={!live}
											onPress={() => startCompose({ kind: "worker", session, hostId, projectName, machine }, `w:${key}`)}
											style={({ pressed }) => [styles.row, (pressed || selected) && styles.rowSelected]}
										>
											<WorkerRowBody
												session={session}
												projectName={projectName}
												machine={machine}
												unreachable={!live}
												trailing={selected ? <Check styles={styles} t={t} /> : undefined}
											/>
										</Pressable>
									);
								})}
							</View>
						))}
						{sections.length === 0 && query.trim() ? (
							<Text style={styles.empty}>No workers match “{query.trim()}”</Text>
						) : null}
					</ScrollView>
				</Animated.View>

				{/* ---------- write ---------- */}
				{picked ? (
					<Animated.View style={[StyleSheet.absoluteFill, styles.write, writeStyle, keyboardRoom]} pointerEvents={composing ? "box-none" : "none"}>
						{/* The reply runs on under the header and dims out beneath it, as
						    the chat's does under its bar. */}
						<View pointerEvents="none" style={[styles.headerFrost, { height: HEADER_TOP + headerH + REPLY_FROST_TAIL }]}>
							<View style={[styles.headerCover, { height: HEADER_TOP + headerH }]} />
							<Frost from="top" color={t.bgSurface} stops={REPLY_FROST_STOPS} style={{ height: REPLY_FROST_TAIL }} />
						</View>
						<Animated.View style={[styles.header, headerStyle]} onLayout={(event) => {
								const height = Math.round(event.nativeEvent.layout.height);
								if (height > 0 && height !== headerH) setHeaderH(height);
							}}>
							<Animated.View style={[styles.headerRow, headerRowStyle]}>
								<Animated.View style={[styles.back, backStyle]}>
									<HeaderPillButton label="Back to the list" onPress={backToList}>
										<CupertinoChevron color={t.textPrimary} size={iconSize.lg} />
									</HeaderPillButton>
								</Animated.View>
								<View style={styles.headerBody}>
									{picked.kind === "worker" ? (
										<WorkerRowBody session={picked.session} projectName={picked.projectName} machine={picked.machine} showAge={false} />
									) : (
										<OrchestratorHeader row={picked.row} machine={picked.machine} styles={styles} t={t} />
									)}
								</View>
							</Animated.View>
						</Animated.View>
						<Animated.View style={[styles.writeBody, bodyStyle]}>
								{/* The reply as the chat draws it, under the header. */}
								<ScrollView
									ref={replyScroll}
									style={styles.replyScroll}
									contentContainerStyle={[styles.replyContent, { paddingTop: HEADER_TOP + headerH + REPLY_FROST_TAIL }]}
									keyboardShouldPersistTaps="handled"
									// Kept at its end, as the chat keeps its newest, while the room
									// changes (the keyboard), until the reader scrolls it themselves.
									onScrollBeginDrag={() => { replyMoved.current = true; }}
									onContentSizeChange={() => { if (!replyMoved.current) replyScroll.current?.scrollToEnd({ animated: false }); }}
									onLayout={() => { if (!replyMoved.current) replyScroll.current?.scrollToEnd({ animated: false }); }}
								>
									{lastReply ? <ChatMarkdown text={lastReply} /> : null}
								</ScrollView>
								{error ? <InlineBanner tone="danger" icon="error" title={error} accessibilityRole="alert" /> : null}
								{/* The chat's own composer: the rounded box, the field over a row
								    with + at one corner and the round Send at the other. */}
								<View style={styles.composer}>
									<ComposerGlass radius={COMPOSER_RADIUS} />
									{/* What goes with the message, inside the pill over the field, as in the chat. */}
									<ComposerAttachmentTray items={trayItems} onRemove={(key) => { if (!active.current?.remove(key)) setFiles((held) => held.filter((file) => trayFileKey(file) !== key)); }} />
									<TextInput
										ref={inputRef}
										value={text}
										onChangeText={setText}
										multiline
										editable={!sending}
										accessibilityLabel={picked.kind === "worker" ? "Message this worker" : "Message the orchestrator"}
										placeholder={picked.kind === "worker" ? "Message this worker…" : "Message the orchestrator…"}
										placeholderTextColor={t.textTertiary}
										maxFontSizeMultiplier={COMPOSER_FONT_SCALE_CAP}
										{...textSelectionColors(t)}
										style={styles.input}
									/>
									<View style={styles.composerControls}>
										<Pressable
											accessibilityRole="button"
											accessibilityLabel="Add photos"
											accessibilityState={{ disabled: !canAdd }}
											disabled={!canAdd}
											onPress={() => void addPhotos()}
											style={({ pressed }) => [styles.roundTarget, pressed && styles.pressed, !canAdd && styles.inactive]}
										>
											<View style={[styles.roundDisc, styles.addDisc]}>
												<AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} />
											</View>
										</Pressable>
										<Pressable
											accessibilityRole="button"
											accessibilityLabel="Send"
											accessibilityState={{ disabled: !canSend, busy: sending }}
											disabled={!canSend}
											onPress={() => void send()}
											style={({ pressed }) => [styles.roundTarget, pressed && styles.pressed, !canSend && !sending && styles.inactive]}
										>
											<View style={[styles.roundDisc, styles.sendDisc]}>
												{sending ? <Spinner size={iconSize.sm} color={t.onAccent} accessibilityLabel="Sending" /> : <AppSymbol name="send" size={iconSize.sm} color={t.onAccent} weight="bold" />}
											</View>
										</Pressable>
									</View>
								</View>
						</Animated.View>
					</Animated.View>
				) : null}
			</Animated.View>
		</View>
	);
}

const SECTION_ICONS: Record<string, AppSymbolProps["name"]> = {
	pinned: "pin",
	needs_you: "notifications",
	recent: "history",
};

function Check({ styles, t }: { styles: Styles; t: Theme }) {
	return (
		<View style={styles.check}>
			<AppSymbol name="checkmark" size={iconSize.xs} color={t.onAccent} weight="bold" />
		</View>
	);
}

function NewTaskSquare({ onPress, styles, t }: { onPress: () => void; styles: Styles; t: Theme }) {
	return (
		<Pressable accessibilityRole="button" accessibilityLabel="New task" onPress={onPress} style={styles.tile}>
			{({ pressed }) => (
				<>
					<View style={[styles.newSquare, pressed && styles.squarePressed]}>
						<AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} />
					</View>
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={styles.tileName}>New task</Text>
				</>
			)}
		</Pressable>
	);
}

function OrchestratorHeader({ row, machine, styles, t }: { row: HostedProjectRow; machine?: string; styles: Styles; t: Theme }) {
	return (
		<View style={styles.orchHeader}>
			<View style={styles.orchMark}>
				<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.orchMonogram}>{projectMonogram(row.project.name)}</Text>
			</View>
			<View style={{ flex: 1, minWidth: 0 }}>
				<Text style={styles.orchName} numberOfLines={1}>{row.project.name}</Text>
				<Text style={styles.orchMeta} numberOfLines={1}>{machine ? `Orchestrator · ${machine}` : "Orchestrator"}</Text>
			</View>
			<AppSymbol name="workers" size={iconSize.sm} color={t.textFaint} />
		</View>
	);
}

/** A picture's width over its height, once it is known. */
function useImageRatio(uri: string | undefined, fallback: number): number {
	const [ratio, setRatio] = useState(fallback);
	useEffect(() => {
		if (!uri) return;
		let live = true;
		RNImage.getSize(uri, (width, height) => { if (live && width > 0 && height > 0) setRatio(width / height); }, () => undefined);
		return () => { live = false; };
	}, [uri]);
	return ratio;
}

type ThumbSource = Pick<PickedSpawnAttachment, "mimeType" | "name" | "previewUri">;
const isImage = (file: ThumbSource) => Boolean(file.previewUri && file.mimeType.startsWith("image/"));

/** What is being shared, small, under the title: so the user sees what goes where. */
function SharedStrip({ share, previews, styles, t }: { previews?: SharePreview[]; share: { text: string; files: readonly PickedSpawnAttachment[] }; styles: Styles; t: Theme }) {
	const safe = usePreviewItems(previews ?? []);
	if (!previews && !share.files.length && !share.text) return null;
	return (
		<ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.sharedStrip} contentContainerStyle={styles.shared}>
			{(previews ? safe : share.files).map((file) => (
				<FileThumb key={"key" in file ? file.key : trayFileKey(file)} file={file} styles={styles} t={t} />
			))}
			{share.text && !share.files.length ? (
				<View style={styles.sharedText}>
					<Text style={styles.sharedTextBody} numberOfLines={2}>{share.text}</Text>
				</View>
			) : null}
		</ScrollView>
	);
}

/** A shared file at the strip's height and its own shape, so a screenshot shows whole. */
function FileThumb({ file, styles, t }: { file: ThumbSource; styles: Styles; t: Theme }) {
	const image = isImage(file);
	const ratio = useImageRatio(image ? file.previewUri : undefined, 0.5);
	if (image) {
		const width = Math.round(Math.min(Math.max(THUMB * ratio, THUMB * 0.4), THUMB * 2));
		return <Image source={{ uri: file.previewUri }} contentFit="cover" cachePolicy="none" enforceEarlyResizing style={[styles.thumb, { width, height: THUMB }]} accessibilityLabel={file.name} />;
	}
	return (
		<View style={[styles.thumb, styles.fileThumb, { width: THUMB, height: THUMB }]} accessibilityLabel={file.name}>
			<AppSymbol name="file" size={iconSize.md} color={t.textTertiary} />
			<Text style={styles.fileExt} numberOfLines={1}>{file.name.split(".").pop()?.toUpperCase() ?? "FILE"}</Text>
		</View>
	);
}

type Styles = ReturnType<typeof makeStyles>;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		backdrop: { backgroundColor: t.scrim },
		sheet: {
			position: "absolute",
			left: 0,
			right: 0,
			bottom: 0,
			backgroundColor: t.bgSurface,
			borderTopLeftRadius: radius.xxl,
			borderTopRightRadius: radius.xxl,
			borderCurve: "continuous",
			overflow: "hidden",
		},
		grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: radius.pill, backgroundColor: t.borderStrong, marginTop: space.xs, marginBottom: space.xs },
		titleBar: { height: 36, alignItems: "center", justifyContent: "center", marginBottom: space.xs },
		title: { ...type.headline, color: t.textPrimary },
		closeButton: { position: "absolute", right: gutter, width: 30, height: 30, borderRadius: radius.pill, backgroundColor: t.bgElevated, alignItems: "center", justifyContent: "center" },
		// ScrollView shrinks by default, which let the search field cut the thumbnails.
		sharedStrip: { flexGrow: 0, flexShrink: 0 },
		shared: { paddingHorizontal: gutter, gap: space.sm, paddingBottom: space.md },
		sharedText: { maxWidth: 280, minHeight: THUMB, borderRadius: radius.md, backgroundColor: t.bgElevated, paddingHorizontal: space.md, paddingVertical: space.sm, justifyContent: "center" },
		sharedTextBody: { ...type.footnote, color: t.textSecondary },
		thumb: { borderRadius: radius.sm, borderCurve: "continuous", backgroundColor: t.bgElevated },
		fileThumb: { alignItems: "center", justifyContent: "center", gap: 2 },
		fileExt: { ...type.caption2, color: t.textTertiary },
		searchBar: { flexDirection: "row", alignItems: "center", gap: space.md, marginHorizontal: gutter, marginBottom: space.sm },
		search: { flex: 1, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, height: 38, borderRadius: radius.md, backgroundColor: t.bgElevated },
		searchInput: { flex: 1, ...type.body, color: t.textPrimary, paddingVertical: 0 },
		cancel: { ...type.body, color: t.textPrimary },
		strip: { paddingHorizontal: gutter - space.sm, paddingTop: space.sm, paddingBottom: space.md },
		tile: { width: 76, paddingHorizontal: space.xxs, alignItems: "center", gap: space.xs },
		newSquare: { width: 52, height: 52, borderRadius: radius.md, borderCurve: "continuous", borderWidth: 1.5, borderStyle: "dashed", borderColor: t.borderStrong, alignItems: "center", justifyContent: "center" },
		squarePressed: { backgroundColor: t.bgElevatedHover, transform: [{ scale: 0.96 }] },
		tileName: { ...type.caption2, color: t.textSecondary },
		row: { paddingHorizontal: gutter, paddingVertical: space.md, minHeight: 64, justifyContent: "center" },
		rowSelected: { backgroundColor: t.bgElevated },
		check: { width: 20, height: 20, borderRadius: radius.pill, backgroundColor: t.accent, alignItems: "center", justifyContent: "center" },
		empty: { ...type.subheadline, color: t.textTertiary, textAlign: "center", paddingTop: space.xxl },
		write: { justifyContent: "flex-start" },
		headerFrost: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 1 },
		headerCover: { backgroundColor: t.bgSurface },
		header: { zIndex: 2, position: "absolute", top: HEADER_TOP, left: 0, right: 0, paddingHorizontal: gutter, paddingVertical: space.sm },
		// The back pill centred on the worker's two lines, as a bar centres its button on the title.
		headerRow: { flexDirection: "row", alignItems: "center" },
		back: { width: BACK_WIDTH },
		headerBody: { flex: 1, minWidth: 0 },
		orchHeader: { flexDirection: "row", alignItems: "center", gap: space.md },
		orchMark: { width: 36, height: 36, borderRadius: radius.sm, borderCurve: "continuous", backgroundColor: t.bgElevated, alignItems: "center", justifyContent: "center" },
		orchMonogram: { fontFamily: font.semibold, fontSize: type.footnote.fontSize, fontWeight: "600", color: t.textPrimary },
		orchName: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: 16, lineHeight: 22, fontWeight: "500", letterSpacing: -0.15 },
		orchMeta: { ...type.subheadline, color: t.textTertiary },
		writeBody: { flex: 1 },
		replyScroll: { flex: 1 },
		// A short reply sits right under the header; a long one opens at its end.
		replyContent: { flexGrow: 1, paddingHorizontal: gutter, paddingBottom: space.md },
		// The chat composer's pill, opened: the field on top, its controls under it.
		composer: { marginHorizontal: space.sm, padding: space.xs, borderRadius: COMPOSER_RADIUS, borderCurve: "continuous", backgroundColor: composerGlassSupported ? "transparent" : t.bgElevated },
		input: { fontFamily: "DMSans_400Regular", minHeight: COMPOSER_FIELD_HEIGHT, maxHeight: 132, color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: COMPOSER_LINE_HEIGHT, paddingTop: space.md, paddingBottom: space.xs, paddingHorizontal: space.md, textAlignVertical: "top" },
		composerControls: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
		roundTarget: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
		roundDisc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
		addDisc: { backgroundColor: t.bgElevated },
		sendDisc: { backgroundColor: t.accent },
		pressed: { opacity: stateOpacity.pressed },
		inactive: { opacity: stateOpacity.disabled },
	});

/**
 * Reads a target's newest reply and whether its harness sees images itself. A
 * Cloud session's reply comes from its own chat (images go up as files there).
 */
export function shareContextLoader(configFor: (hostId: string) => ServerConfig | null, cloudReply?: (sessionId: string) => Promise<string>) {
	return async (target: ShareTarget) => {
		if (isCloudHost(target.hostId)) return { lastReply: cloudReply ? await cloudReply(targetSessionId(target)) : "", takesImages: false };
		const cfg = configFor(target.hostId);
		if (!cfg) return { lastReply: "", takesImages: false };
		const page = await getConversationPage(cfg, targetSessionId(target));
		return { lastReply: lastReplyMarkdown(page.items), takesImages: Boolean(page.capabilities?.includes("images")) };
	};
}
