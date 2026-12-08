import * as Clipboard from "expo-clipboard";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Platform, Share, StyleSheet, View } from "react-native";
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
import { isSharePage, linkOutdated, pageFileHashes, publishMachineSnapshot, shareDocument, shareLinkUrl, verifiedShareLink, type PublishMachine } from "../../lib/artifactPublish";
import { forgetShare, invalidateShareList, loadSharePageFiles, loadShareRecords, readShareList, recordedShareId, recordShare, shareRecordsGeneration } from "../../lib/artifactShareLinks";
import { formatArtifactSize, type SessionArtifact } from "../../lib/artifacts";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { cloudErrorMessage, CloudError } from "../../lib/cloud/errors";
import { useCloudSessionOrg } from "../../lib/cloud/sessionOrg";
import type { CloudArtifactShareAccess, CloudArtifactShareList } from "../../lib/cloud/types";
import { userFacingError } from "../../lib/connectionError";
import { haptics } from "../../lib/haptics";
import { hostRouteMatches } from "../../lib/hostRoute";
import { SettingsButtonRow, SettingsChoiceSection, SettingsForm, SettingsSection, SettingsValueRow } from "../../lib/SettingsForm";
import { HostScope, useApp } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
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
};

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
	return error instanceof CloudError ? cloudErrorMessage(error) : userFacingError(error);
}

function ArtifactShareContent() {
	const { sessionId: rawId, path: rawPath, hostId: routeHostId } = useLocalSearchParams<{ sessionId: string; path?: string; hostId?: string }>();
	const sessionId = String(rawId ?? "");
	const path = String(rawPath ?? "");
	const router = useRouter();
	const t = useTheme();
	const { config, currentHostId } = useApp();
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const { backend, cloud, unavailable } = useArtifactsBackend(hostMatches ? sessionId : "");
	const { client, status } = useCloud();
	const { orgId } = useCloudSessionOrg(cloud ? sessionId : undefined);
	const signedIn = status === "ready";

	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [stagedAccess, setStagedAccess] = useState<CloudArtifactShareAccess>("restricted");
	const [reloads, setReloads] = useState(0);
	const cancel = useRef<AbortController | null>(null);
	const snapshotRef = useRef<string | null>(null);

	const discard = useCallback(() => {
		const id = snapshotRef.current;
		snapshotRef.current = null;
		if (id && config) void discardArtifactSnapshot(config, sessionId, id).catch(() => undefined);
	}, [config, sessionId]);

	useEffect(() => {
		if (!backend || !signedIn || !path) return;
		const controller = new AbortController();
		const { signal } = controller;
		setLoadError(null);
		void (async () => {
			try {
				const [files, shares, records, pageFiles] = await Promise.all([backend.list(sessionId, signal), readShareList(client, { fresh: true }), loadShareRecords(), loadSharePageFiles()]);
				const artifact = files.find((file) => file.path === path);
				if (!artifact) throw new AoError("SHARE_ARTIFACT_GONE", "This file is no longer in the session's artifacts.");
				if (!shares) throw new AoError("SHARE_LIST_UNAVAILABLE", "Sharing isn't available on Orchestrator Cloud right now.");
				const next: Loaded = { artifact, shares, pageFiles, recordedShareId: recordedShareId(records, backend.key, sessionId, artifact) };
				if (cloud) {
					if (orgId) next.cloudSha = (await client.listSessionArtifacts(orgId, sessionId, signal)).artifacts.find((file) => file.path === path)?.sha256;
				} else if (config) {
					next.projectId = (await getSession(config, sessionId)).projectId;
					// A link is named by the session's project, as on the desktop.
					if (!next.projectId) next.prepareError = "Only files in a project's sessions can be shared.";
					else try {
						discard();
						next.snapshot = await prepareArtifactSnapshot(config, sessionId, path, { signal });
						snapshotRef.current = next.snapshot.id;
					} catch (error) {
						if (signal.aborted) return;
						next.prepareError = snapshotError(error);
					}
				}
				if (!signal.aborted) setLoaded(next);
			} catch (error) {
				if (!signal.aborted) setLoadError(publishError(error));
			}
		})();
		return () => controller.abort();
	}, [backend, client, cloud, config, discard, orgId, path, reloads, sessionId, signedIn]);

	// The snapshot is the daemon's to drop once this page is gone.
	useEffect(() => () => {
		cancel.current?.abort();
		discard();
	}, [discard]);

	// A Cloud file's link came from the person's own list, so it counts as the file's.
	const link = loaded ? verifiedShareLink(loaded.shares.shares, { recordedShareId: loaded.recordedShareId, machineUrl: loaded.artifact.reportedShareUrl ?? (cloud ? loaded.artifact.shareUrl : undefined) }) : undefined;
	const prepared = loaded?.snapshot;
	// Its content, its name (a machine's file), or a file the page uses: Republish updates the link.
	const changed = Boolean(link && loaded && linkOutdated(
		link,
		{ sha256: prepared?.sha256 ?? loaded.cloudSha, ...(prepared ? { name: prepared.name, pageFiles: prepared.files } : {}) },
		loaded.pageFiles[link.id],
	));
	const privateLinks = Boolean(loaded?.shares.privateLinks);
	const access: CloudArtifactShareAccess = link ? link.access ?? "anyone" : stagedAccess;
	const canPublish = loaded ? (cloud ? Boolean(orgId && loaded.cloudSha && backend?.canChange) : Boolean(loaded.snapshot && loaded.projectId)) : false;

	const refresh = useCallback(() => {
		invalidateShareList();
		setReloads((count) => count + 1);
	}, []);

	const publish = useCallback(async () => {
		if (!loaded || !backend || phase.kind !== "idle") return;
		haptics.tap();
		const controller = new AbortController();
		cancel.current = controller;
		const since = shareRecordsGeneration();
		const shareId = link?.id;
		// An active link keeps its own access; a new one opens for whom the person chose.
		const chosen = !link && privateLinks ? stagedAccess : undefined;
		setPhase({ kind: "publishing", sent: 0, total: loaded.snapshot?.totalBytes ?? loaded.artifact.size });
		try {
			let shareIdNow: string;
			if (cloud) {
				const result = await client.shareSessionArtifact(orgId!, sessionId, { path, sha256: loaded.cloudSha!, ...(shareId ? { shareId } : {}), ...(chosen ? { access: chosen } : {}) }, controller.signal);
				shareIdNow = result.share.id;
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
				if (outcome.pageFiles?.skipped) {
					Alert.alert("Published without some files", `${outcome.pageFiles.skipped} file${outcome.pageFiles.skipped === 1 ? "" : "s"} this page uses couldn't be included.`);
				}
			}
			const page = loaded.snapshot && isSharePage(loaded.snapshot.name) ? pageFileHashes(loaded.snapshot.files) : undefined;
			await recordShare(backend.key, sessionId, path, shareIdNow, { since, files: page });
			haptics.success();
		} catch (error) {
			if (!controller.signal.aborted) {
				haptics.error();
				Alert.alert("Couldn't publish", publishError(error));
			}
		} finally {
			cancel.current = null;
			setPhase({ kind: "idle" });
			refresh();
		}
	}, [backend, client, cloud, config, link, loaded, orgId, path, phase.kind, privateLinks, refresh, sessionId, stagedAccess]);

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
		void Share.share(Platform.OS === "ios" ? { url } : { message: url, title: loaded.artifact.name }).catch(() => undefined);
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
	if (!loaded) return screen(<View style={styles.center}><ActivityIndicator color={t.textSecondary} /></View>);

	const { artifact, snapshot } = loaded;
	const publishing = phase.kind === "publishing" ? phase : null;
	const busy = phase.kind !== "idle";
	const percent = publishing && publishing.total > 0 ? Math.min(100, Math.round((publishing.sent / publishing.total) * 100)) : 0;
	const statusValue = link ? (changed ? "Published, changed since" : "Published") : "Not published";
	const pageFiles = snapshot?.files.length || snapshot?.skipped.length
		? [`${snapshot.files.length} included`, snapshot.skipped.length ? `${snapshot.skipped.length} left out` : ""].filter(Boolean).join(", ")
		: undefined;

	return screen(
		<SettingsForm testID="artifact-share">
			<SettingsSection title={artifact.name}>
				<SettingsValueRow icon={link && !changed ? "status" : "notPublished"} label="Status" value={statusValue} tone={link && !changed ? "good" : "default"} />
				<SettingsValueRow icon="fileSize" label="Size" value={formatArtifactSize(snapshot?.size ?? artifact.size)} />
				{pageFiles ? <SettingsValueRow icon="pageFiles" label="Page files" value={pageFiles} /> : null}
				{loaded.prepareError ? <SettingsValueRow icon="cancel" label="Can't publish" value={loaded.prepareError} tone="bad" /> : null}
				{cloud && !backend?.canChange ? <SettingsValueRow icon="cancel" label="Can't publish" value="Only the person who started this session can share its files." tone="bad" /> : null}
			</SettingsSection>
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
					{changed ? <SettingsButtonRow icon="refresh" label="Republish" onPress={() => void publish()} disabled={busy || !canPublish} /> : null}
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
