import { LoadingState } from "../../lib/LoadingState";
import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Platform, Share, StyleSheet, View } from "react-native";
import {
	ApiError,
	artifactSnapshotPartHashes,
	discardArtifactSnapshot,
	getArtifactSnapshot,
	getSession,
	prepareArtifactSnapshot,
	uploadArtifactSnapshot,
	type ArtifactSnapshot,
} from "../../lib/api";
import { cloudPageFiles, cloudPageFilesNow, cloudPageFingerprints, cloudPageText, committedShare, isSharePage, linkOutdated, pageFileHashes, publishMachineSnapshot, shareDocument, shareLinkUrl, shareVersionRows, snapshotEditedAt, verifiedShareLink, type PublishMachine } from "../../lib/artifactPublish";
import { forgetShare, invalidateShareList, loadSharePageFiles, loadShareRecords, readShareList, recordedShareId, recordShare, shareRecordsGeneration } from "../../lib/artifactShareLinks";
import { AgentLogo } from "../../lib/AgentLogo";
import { artifactTitle, artifactViewKind, canShowArtifactHistory, parseArtifacts, type SessionArtifact } from "../../lib/artifacts";
import { artifactVersionHistory } from "../../lib/artifactsBackend";
import { artifactRestores, currentVersionOf, formatVersionTime, publishedVersionOf, shareVersionList, versionAuthor, type ArtifactVersionSummary } from "../../lib/artifactVersions";
import { agentName } from "../../lib/chat/useChatModelWheel";
import { hexDigest } from "../../lib/cloud/attachments";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { cloudErrorMessage, CloudError } from "../../lib/cloud/errors";
import { useCloudSessionOrg } from "../../lib/cloud/sessionOrg";
import type { CloudArtifactShareAccess, CloudArtifactShareList, CloudSessionShareFile } from "../../lib/cloud/types";
import { userFacingError } from "../../lib/connectionError";
import { haptics } from "../../lib/haptics";
import { hostRouteMatches } from "../../lib/hostRoute";
import { SettingsButtonRow, SettingsChoiceSection, SettingsForm, SettingsLinkRow, SettingsSection, SettingsStatusRow, SettingsValueRow } from "../../lib/SettingsForm";
import { HostScope, useAppSelector } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { rowIconWidth } from "../../lib/tokens";
import { Button, EmptyState } from "../../lib/ui";
import { useArtifactsBackend } from "../../lib/useArtifactsBackend";
import { AoError } from "../../../shared/telemetry/ao-error";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/**
 * Publishing one artifact as a share link, and managing the link. Only a tap
 * on Publish here publishes. A machine's file is prepared and uploaded by its
 * daemon; the phone makes the Cloud calls with the person's sign-in, so the
 * machine never holds it. A Cloud session's file is copied by Cloud.
 */
export default function ArtifactShareScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><ArtifactShareContent /></HostScope> : <ArtifactShareContent />;
}

const ACCESS_OPTIONS = [
	{ value: "restricted", label: "Only people invited" },
	{ value: "anyone", label: "Anyone with the link" },
] as const satisfies ReadonlyArray<{ value: CloudArtifactShareAccess; label: string }>;

type Loaded = {
	/** The Cloud account it was read for: another account's links are never shown or acted on. */
	accountId: string;
	artifact: SessionArtifact;
	shares: CloudArtifactShareList;
	recordedShareId?: string;
	/** The files each page link was published with from this phone, by link id. */
	pageFiles: Record<string, Record<string, string>>;
	/** A machine's file, prepared: what Publish uploads. */
	snapshot?: ArtifactSnapshot;
	/** Why the machine couldn't prepare it. */
	prepareError?: string;
	projectId?: string;
	/** A Cloud session's file: the committed version on screen. */
	cloudSha?: string;
	/** A Cloud session's files as listed, where a page's files are found. */
	cloudListed?: ReadonlyArray<{ path: string; sha256?: string }>;
};

/** The largest page whose files are looked for, as on the desktop; a larger one is shared alone. */
const MAX_SCANNED_PAGE = 32 << 20;

const sha256Hex = async (bytes: ArrayBuffer) => hexDigest(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(bytes)));

function leftOutAlert(count: number) {
	if (count > 0) Alert.alert("Published without some files", `${count} file${count === 1 ? "" : "s"} this page uses couldn't be included.`);
}

/** Versions the Share page lists before "All versions". */
const SHOWN_VERSIONS = 4;

type Phase = { kind: "idle" } | { kind: "publishing"; sent: number; total: number } | { kind: "working" };

function snapshotError(error: unknown): string {
	if (error instanceof ApiError) {
		// A daemon that predates snapshots has no such route.
		if (error.status === 404 && error.code !== "ARTIFACT_SNAPSHOT_NOT_FOUND") return "Update Orchestrator on that machine to share its files.";
		if (error.status === 404) return "This file is no longer in the session's artifacts.";
	}
	return userFacingError(error);
}

function publishError(error: unknown): string {
	if (error instanceof CloudError && error.code === "artifact_share_user_shared") return "This file already has a link other people can open. To update that link, choose “Anyone with the link” and publish again. Who can open it stays the same.";
	return error instanceof CloudError ? cloudErrorMessage(error) : userFacingError(error);
}

function ArtifactShareContent() {
	const { sessionId: rawId, path: rawPath, hostId: routeHostId } = useLocalSearchParams<{ sessionId: string; path?: string; hostId?: string }>();
	const sessionId = String(rawId ?? "");
	const path = String(rawPath ?? "");
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const source = useArtifactsBackend(hostMatches ? sessionId : "");
	const { account } = useCloud();
	const { orgId } = useCloudSessionOrg(source.cloud && hostMatches ? sessionId : undefined);
	if (!hostMatches) return <View style={styles.center}><EmptyState icon={{ ios: "doc.text", android: "description" }} title="This artifact belongs to another machine" message="Open it from that machine's session." /></View>;
	const key = JSON.stringify([currentHostId, account?.id, sessionId, path, source.cloud && orgId, source.cloud && source.backend?.canChange]);
	return <ShareSettings key={key} source={source} sessionId={sessionId} path={path} routeHostId={routeHostId} orgId={orgId} />;
}

function ShareSettings({ source, sessionId, path, routeHostId, orgId }: {
	source: ReturnType<typeof useArtifactsBackend>;
	sessionId: string;
	path: string;
	routeHostId?: string;
	orgId?: string;
}) {
	const router = useRouter();
	const t = useTheme();
	const config = useAppSelector((state) => state.config);
	const fallbackHarness = useAppSelector((state) => state.sessions.find((session) => session.id === sessionId)?.harness);
	const { backend, cloud, unavailable } = source;
	const { client, status, account } = useCloud();
	const accountId = account?.id;
	const signedIn = status === "ready";

	const [read, setLoaded] = useState<Loaded | null>(null);
	const loaded = read && read.accountId === accountId ? read : null;
	// Between dropping a snapshot and preparing the next, Publish has nothing to send.
	const [preparing, setPreparing] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [stagedAccess, setStagedAccess] = useState<CloudArtifactShareAccess>("restricted");
	const [history, setHistory] = useState<{ path: string; versions: ArtifactVersionSummary[]; media: boolean } | null>(null);
	const [reloads, setReloads] = useState(0);
	const cancel = useRef<AbortController | null>(null);
	const snapshotRef = useRef<string | null>(null);

	const discard = useCallback((id = snapshotRef.current) => {
		if (id === snapshotRef.current) snapshotRef.current = null;
		if (id && config) void discardArtifactSnapshot(config, sessionId, id).catch(() => undefined);
	}, [config, sessionId]);

	useEffect(() => {
		if (cloud) {
			cancel.current?.abort();
			setLoaded(null);
			setHistory(null);
		}
		if (!backend || !signedIn || !path || !accountId || (cloud && !orgId)) return;
		const controller = new AbortController();
		const { signal } = controller;
		setLoadError(null);
		if (!cloud) setPreparing(true);
		void (async () => {
			try {
				const listing: Promise<{ files: readonly SessionArtifact[]; cloudListed?: Loaded["cloudListed"]; projectId?: string }> = cloud && orgId
					? client.listSessionArtifacts(orgId, sessionId, signal).then(({ artifacts }) => ({ files: parseArtifacts(artifacts), cloudListed: artifacts }))
					: config
						? getSession(config, sessionId).then(({ artifacts, projectId }) => ({ files: artifacts ?? [], projectId }))
						: backend.list(sessionId, signal).then((files) => ({ files }));
				const [result, shares, records, pageFiles] = await Promise.all([
					listing,
					readShareList(client, { fresh: true }),
					loadShareRecords(),
					loadSharePageFiles(),
				]);
				if (signal.aborted) return;
				const { files } = result;
				const artifact = files.find((file) => file.path === path);
				if (!artifact) throw new AoError("SHARE_ARTIFACT_GONE", "This file is no longer in the session's artifacts.");
				if (!shares) throw new AoError("SHARE_LIST_UNAVAILABLE", "Sharing isn't available on Orchestrator Cloud right now.");
				const next: Loaded = { accountId, artifact, shares, pageFiles, recordedShareId: recordedShareId(records, backend.key, sessionId, artifact, new Set(files.map((file) => file.path))) };
				if (result.cloudListed) {
					next.cloudListed = result.cloudListed;
					next.cloudSha = result.cloudListed.find((file) => file.path === path)?.sha256;
				} else if (config && !cloud) {
					next.projectId = result.projectId;
					// A link is named by the session's project, as on the desktop.
					if (!next.projectId) next.prepareError = "Only files in a project's sessions can be shared.";
					else try {
						discard();
						next.snapshot = await prepareArtifactSnapshot(config, sessionId, path, { signal });
						if (signal.aborted) {
							discard(next.snapshot.id);
							return;
						}
						snapshotRef.current = next.snapshot.id;
					} catch (error) {
						if (signal.aborted) return;
						next.prepareError = snapshotError(error);
					}
				}
				if (!signal.aborted) {
					setLoaded(next);
					setPreparing(false);
				}
			} catch (error) {
				if (!signal.aborted) {
					setLoadError(publishError(error));
					setPreparing(false);
				}
			}
		})();
		return () => controller.abort();
	}, [accountId, backend, client, cloud, config, discard, orgId, path, reloads, sessionId, signedIn]);

	// The file's kept versions, read once the file is: which one is current and which the link serves.
	const onScreenSha = (loaded?.snapshot?.sha256 ?? loaded?.cloudSha)?.toLowerCase();
	useEffect(() => {
		if (!backend || !loaded) return;
		const controller = new AbortController();
		const { signal } = controller;
		void (async () => {
			try {
				let next = await artifactVersionHistory(backend, sessionId, path, signal);
				// The newest edit isn't a kept version yet, or none is: record it, so Current is the file on screen.
				if (onScreenSha && next.versions[0]?.fingerprint !== onScreenSha && backend.syncVersions) next = { ...next, versions: await backend.syncVersions(sessionId, path, signal) };
				if (!signal.aborted) setHistory({ path, ...next });
			} catch {
				if (!signal.aborted) setHistory(null);
			}
		})();
		return () => controller.abort();
	}, [backend, loaded, onScreenSha, path, sessionId]);

	// The snapshot is the daemon's to drop once this page is gone.
	useEffect(() => () => {
		cancel.current?.abort();
		discard();
	}, [discard]);

	const link = loaded ? verifiedShareLink(loaded.shares.shares, { recordedShareId: loaded.recordedShareId, machineUrl: loaded.artifact.reportedShareUrl }) : undefined;
	const prepared = loaded?.snapshot;
	// Its content, its name (a machine's file), or a file the page uses: Republish updates the link.
	const published = link ? loaded?.pageFiles[link.id] : undefined;
	const changed = Boolean(link && loaded && linkOutdated(
		link,
		{
			sha256: prepared?.sha256 ?? loaded.cloudSha,
			...(prepared ? { name: prepared.name, pageFiles: prepared.files } : cloud && published ? { pageFiles: cloudPageFilesNow(path, published, loaded.cloudListed ?? []) } : {}),
		},
		published,
	));
	const privateLinks = Boolean(loaded?.shares.privateLinks);
	const access: CloudArtifactShareAccess = link ? link.access ?? "anyone" : stagedAccess;
	const canPublish = loaded ? (cloud ? Boolean(orgId && loaded.cloudSha && backend?.canChange) : Boolean(config && !preparing && loaded.snapshot && loaded.projectId)) : false;

	const refresh = useCallback(() => {
		invalidateShareList();
		setReloads((count) => count + 1);
	}, []);

	// Back from a version restored as the file's content: read the file again, which now differs from the link.
	const seenRestores = useRef(artifactRestores());
	useFocusEffect(useCallback(() => {
		if (artifactRestores() === seenRestores.current) return;
		seenRestores.current = artifactRestores();
		refresh();
	}, [refresh]));

	const publish = useCallback(async () => {
		if (!loaded || !backend || phase.kind !== "idle" || !canPublish) return;
		haptics.tap();
		const controller = new AbortController();
		cancel.current = controller;
		const since = shareRecordsGeneration();
		let submitted = false;
		const shareId = link?.id;
		// An active link keeps its own access; a new one opens for whom the person chose.
		const chosen = !link && privateLinks ? stagedAccess : undefined;
		let page = loaded.snapshot && isSharePage(loaded.snapshot.name) ? pageFileHashes(loaded.snapshot.files) : undefined;
		setPhase({ kind: "publishing", sent: 0, total: loaded.snapshot?.totalBytes ?? loaded.artifact.size });
		try {
			let shareIdNow: string;
			if (cloud) {
				const input = { path, sha256: loaded.cloudSha!, ...(shareId ? { shareId } : {}), ...(chosen ? { access: chosen } : {}), ...(chosen === "restricted" ? { privateOnly: true } : {}) };
				// A page's files go with it, found in its markup and the session's list.
				let cloudPage: { files: CloudSessionShareFile[]; skipped: number; missing: string[] } | undefined;
				if (isSharePage(path) && loaded.artifact.size <= MAX_SCANNED_PAGE && backend.bytes) {
					const html = await cloudPageText(await backend.bytes(sessionId, path, controller.signal), loaded.cloudSha!, sha256Hex);
					cloudPage = cloudPageFiles(path, html, loaded.cloudListed ?? []);
				}
				if (controller.signal.aborted) return;
				// Not cancelled once sent: Cloud may already have published, and its answer is what says which link is the file's.
				let result;
				submitted = true;
				try {
					result = await client.shareSessionArtifact(orgId!, sessionId, cloudPage ? { ...input, files: cloudPage.files } : input);
				} catch (error) {
					// A control plane that predates a page's files refuses the list before doing anything: the page goes alone.
					if (!(cloudPage && !controller.signal.aborted && error instanceof CloudError && error.status === 400 && error.code === "invalid_request")) throw error;
					cloudPage = undefined;
					result = await client.shareSessionArtifact(orgId!, sessionId, input);
				}
				shareIdNow = result.share.id;
				if (cloudPage) {
					const { missing = [], refusedVideos = [], tooLargeVideos = [] } = result.pageFiles ?? {};
					// Kept so a change to one of them, or one missing arriving, offers Republish.
					page = cloudPageFingerprints(cloudPage, missing);
					leftOutAlert(cloudPage.skipped + missing.length + refusedVideos.length + tooLargeVideos.length);
				}
			} else {
				const snapshot = loaded.snapshot!;
				const machine: PublishMachine = {
					partHashes: (file, partSize, signal) => artifactSnapshotPartHashes(config!, sessionId, snapshot.id, file, partSize, { signal }),
					upload: (file, parts, signal) => uploadArtifactSnapshot(config!, sessionId, snapshot.id, file, parts, { signal }),
					get: (signal) => getArtifactSnapshot(config!, sessionId, snapshot.id, { signal }),
				};
				const outcome = await publishMachineSnapshot(client, machine, {
					snapshot,
					document: shareDocument(loaded.projectId!, sessionId, snapshot.path),
					shareId,
					access: chosen,
					signal: controller.signal,
					onProgress: ({ sentBytes, totalBytes }) => setPhase({ kind: "publishing", sent: sentBytes, total: totalBytes }),
				});
				shareIdNow = outcome.share.id;
				leftOutAlert(outcome.pageFiles?.skipped ?? 0);
			}
			await recordShare(backend.key, sessionId, path, shareIdNow, { since, files: page });
			haptics.success();
		} catch (error) {
			// Cloud may have committed a new link whose answer was lost or cancelled too late: find it, so it can be unpublished here.
			const sent = !cloud && !shareId ? loaded.snapshot : undefined;
			const after = sent ? await readShareList(client, { fresh: true }) : null;
			const made = sent && after ? committedShare(loaded.shares.shares, after.shares, sent) : undefined;
			if (made) {
				await recordShare(backend.key, sessionId, path, made.id, { since, files: page });
			} else if (!controller.signal.aborted) {
				haptics.error();
				Alert.alert("Couldn't publish", publishError(error));
			}
		} finally {
			cancel.current = null;
			setPhase({ kind: "idle" });
			if (!cloud || submitted || !controller.signal.aborted) refresh();
		}
	}, [backend, canPublish, client, cloud, config, link, loaded, orgId, path, phase.kind, privateLinks, refresh, sessionId, stagedAccess]);

	const changeAccess = useCallback(async (next: CloudArtifactShareAccess) => {
		if (!link) {
			haptics.select();
			setStagedAccess(next);
			return;
		}
		if (next === access) return;
		setPhase({ kind: "working" });
		try {
			await client.setArtifactShareAccess(link.id, next);
			haptics.success();
		} catch (error) {
			haptics.error();
			Alert.alert("Couldn't change who can open it", publishError(error));
		} finally {
			setPhase({ kind: "idle" });
			refresh();
		}
	}, [access, client, link, refresh]);

	const unpublish = useCallback(() => {
		if (!link) return;
		haptics.warning();
		Alert.alert("Unpublish?", "The link stops working for everyone.", [
			{ text: "Cancel", style: "cancel" },
			{
				text: "Unpublish",
				style: "destructive",
				onPress: () => {
					setPhase({ kind: "working" });
					void client.deleteArtifactShare(link.id)
						.then(() => forgetShare(link.id))
						.then(() => haptics.success())
						.catch((error: unknown) => {
							haptics.error();
							Alert.alert("Couldn't unpublish", publishError(error));
						})
						.finally(() => {
							setPhase({ kind: "idle" });
							refresh();
						});
				},
			},
		]);
	}, [client, link, refresh]);

	const url = link ? shareLinkUrl(link) : undefined;
	const copyLink = useCallback(async () => {
		if (!url) return;
		await Clipboard.setStringAsync(url);
		haptics.success();
	}, [url]);
	const shareLink = useCallback(() => {
		if (!url || !loaded) return;
		void Share.share(Platform.OS === "ios" ? { url } : { message: url, title: artifactTitle(loaded.artifact.name) }).catch(() => undefined);
	}, [loaded, url]);

	const screen = (body: React.ReactNode) => (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: "Share" }} />
			{body}
		</View>
	);

	if (unavailable) return screen(<EmptyState icon="warning" title="Can't share this file" message={unavailable} />);
	if (status === "signed-out") {
		return screen(
			<EmptyState icon="warning" title="Sign in to share" message="Publishing a link uses your Orchestrator Cloud account." action={<Button title="Open Settings" onPress={() => router.push("/settings")} />} />,
		);
	}
	if (status === "error") return screen(<EmptyState icon="warning" title="Can't reach Orchestrator Cloud" message="Sharing needs your Orchestrator Cloud account." />);
	if (loadError) {
		return screen(
			<EmptyState icon="warning" title="Can't share this file" message={loadError} action={<Button title="Try again" onPress={refresh} />} />,
		);
	}
	if (!loaded) return screen(<View style={styles.center}><LoadingState label="Loading sharing settings" /></View>);

	const { artifact, snapshot } = loaded;
	const publishing = phase.kind === "publishing" ? phase : null;
	const busy = phase.kind !== "idle";
	const percent = publishing && publishing.total > 0 ? Math.min(100, Math.round((publishing.sent / publishing.total) * 100)) : 0;
	const statusValue = link ? (changed ? "Edited since publishing" : "Published") : "Not published";
	const version = shareVersionRows(link, {
		updatedAt: snapshotEditedAt(snapshot?.fingerprint) ?? artifact.updatedAt,
		size: snapshot?.size ?? artifact.size,
	}, changed);
	// Text files keep versions everywhere; media files only on a machine that says it keeps them.
	const viewKind = artifactViewKind(artifact);
	const keepsVersions = canShowArtifactHistory(artifact) || Boolean(history?.media && (viewKind === "video" || viewKind === "audio" || viewKind === "image"));
	const versions = history?.path === path && keepsVersions ? history.versions : [];
	const publishedVersion = publishedVersionOf(versions, link?.sha256);
	// Current only once the newest kept version is the file on screen.
	const currentVersion = currentVersionOf(versions, onScreenSha);
	const versionList = shareVersionList(versions, publishedVersion, currentVersion, SHOWN_VERSIONS);
	const versionParams = { sessionId, path, ...(routeHostId ? { hostId: routeHostId } : {}), ...(publishedVersion !== undefined ? { published: String(publishedVersion) } : {}), ...(currentVersion !== undefined ? { current: String(currentVersion) } : {}) };
	const openVersion = (version: number) => router.push({ pathname: "/artifact-version/[sessionId]", params: { ...versionParams, version: String(version), from: "share" } });
	const openAllVersions = () => router.push({ pathname: "/sheets/artifact-history", params: { ...versionParams, name: artifact.name, origin: "share" } });
	const pageFiles = snapshot?.files.length || snapshot?.skipped.length
		? [`${snapshot.files.length} included`, snapshot.skipped.length ? `${snapshot.skipped.length} left out` : ""].filter(Boolean).join(", ")
		: undefined;

	return screen(
		<SettingsForm testID="artifact-share">
			<SettingsSection title={artifactTitle(artifact.name)}>
				<SettingsValueRow icon={!link ? "notPublished" : changed ? "outdated" : "status"} label="Status" value={statusValue} tone={!link ? "default" : changed ? "warning" : "good"} testID="artifact-share-status" />
				{version.published ? <SettingsValueRow icon="publishedVersion" label="Published version" value={version.published} testID="artifact-share-published-version" /> : null}
				{version.current ? <SettingsValueRow icon="currentVersion" label="Current file" value={version.current} testID="artifact-share-current-version" /> : null}
				<SettingsValueRow icon="fileSize" label="Size" value={version.size} />
				{pageFiles ? <SettingsValueRow icon="pageFiles" label="Page files" value={pageFiles} /> : null}
				{/* A link is managed without preparing the file: the reason only matters while it keeps Publish off. */}
				{loaded.prepareError && !link ? <SettingsValueRow icon="cancel" label="Can't publish" value={loaded.prepareError} tone="bad" wraps /> : null}
				{cloud && !backend?.canChange ? <SettingsValueRow icon="cancel" label="Can't publish" value="Only the person who started this session can share its files." tone="bad" wraps /> : null}
			</SettingsSection>
			{/* The link serves an older version: updating it comes right under the status that says so. */}
			{changed && link && !publishing ? (
				<SettingsSection>
					<SettingsButtonRow icon="refresh" label="Republish" onPress={() => void publish()} disabled={busy || !canPublish} testID="artifact-share-republish" />
				</SettingsSection>
			) : null}
			{versionList.rows.length ? (
				<SettingsSection title="Versions">
					{versionList.rows.map((row) => {
						const author = versionAuthor(row, fallbackHarness);
						const tags = [row.current ? "Current" : "", row.published ? "Published" : ""].filter(Boolean);
						return (
							<SettingsStatusRow
								key={row.version}
								icon={author.kind === "user" ? "account" : "terminal"}
								leading={author.kind === "agent" && author.harness ? <AgentLogo harness={author.harness} size={rowIconWidth} /> : undefined}
								label={formatVersionTime(row.createdAt) || `Version ${row.version}`}
								status={[...tags, author.kind === "user" ? "You" : agentName(author.harness)].join(" · ")}
								tone={row.published ? "good" : "default"}
								onPress={() => openVersion(row.version)}
								testID={`artifact-share-version-${row.version}`}
							/>
						);
					})}
					{versionList.total > versionList.rows.length ? <SettingsLinkRow icon="publishedVersion" label={`All ${versionList.total} versions`} onPress={openAllVersions} testID="artifact-share-all-versions" /> : null}
				</SettingsSection>
			) : null}
			{privateLinks ? (
				<SettingsChoiceSection
					title="Who can open it"
					label="Who can open it"
					options={ACCESS_OPTIONS}
					selectedValue={access}
					onValueChange={(next) => { if (!busy) void changeAccess(next); }}
					testID="artifact-share-access"
				/>
			) : null}
			{publishing ? (
				<SettingsSection>
					<SettingsValueRow icon="share" label="Publishing" value={`${percent}%`} loading={percent === 0} />
					<SettingsButtonRow icon="cancel" label="Cancel" onPress={() => cancel.current?.abort()} />
				</SettingsSection>
			) : link && url ? (
				<SettingsSection>
					<SettingsButtonRow icon="copy" label="Copy link" onPress={() => void copyLink()} disabled={busy} />
					<SettingsButtonRow icon="share" label="Share link" onPress={shareLink} disabled={busy} />
					<SettingsButtonRow icon="remove" label="Unpublish" destructive onPress={unpublish} disabled={busy} loading={phase.kind === "working"} />
				</SettingsSection>
			) : (
				<SettingsSection>
					<SettingsButtonRow icon="share" label="Publish" onPress={() => void publish()} disabled={busy || !canPublish} loading={phase.kind === "working"} />
				</SettingsSection>
			)}
		</SettingsForm>,
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
	center: { flex: 1, alignItems: "center", justifyContent: "center" },
});
