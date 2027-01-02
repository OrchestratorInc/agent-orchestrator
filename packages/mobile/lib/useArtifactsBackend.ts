import { useEffect, useMemo } from "react";
import { readShareList, withVerifiedShareLinks } from "./artifactShareLinks";
import { daemonArtifactsBackend, type ArtifactsBackend } from "./artifactsBackend";
import { cloudArtifactListing, cloudArtifactsBackend, useCloudArtifactAccess } from "./cloud/artifacts";
import { useCloud } from "./cloud/CloudProvider";
import { useCloudSessionOrg } from "./cloud/sessionOrg";
import { isCloudHost } from "./cloud/mapping";
import { holdArtifactsBackend, useHeldBackend } from "./heldBackend";
import { useLastVerifiedConfig } from "./useLastVerifiedConfig";
import { useAppSelector } from "./store";

/**
 * The artifacts backend for one session on the host this screen is scoped to:
 * the paired machine's daemon, or Orchestrator Cloud. Null until it can be
 * reached; `unavailable` says why, for Cloud, when waiting will not help.
 */
export function useArtifactsBackend(sessionId: string, { preloadList = false } = {}): { backend: ArtifactsBackend | null; cloud: boolean; unavailable?: string } {
	const config = useAppSelector((state) => state.config);
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const machine = useAppSelector((state) => state.machine);
	const { client, org, me, status, sessions, error: cloudError } = useCloud();
	const cloud = isCloudHost(currentHostId);
	// The session's own organization: one shared from another lives there, and
	// lists its artifact count only where that organization has artifacts.
	const where = useCloudSessionOrg(sessionId);
	const orgId = where.orgId;
	const sharedSession = where.sharedProject?.sessions.find((session) => session.id === sessionId);
	const offered = where.shared
		? (sharedSession ? sharedSession.artifactCount !== undefined : true)
		: Boolean((org?.offering ?? me?.offering)?.artifacts);
	const enabled = cloud && offered && status === "ready";
	const access = useCloudArtifactAccess(client, orgId, sessionId, enabled);
	// The control plane lets only a session's creator delete or restore its files.
	const creator = sessions.find((session) => session.id === sessionId)?.createdByUserId;
	// A guest only reads a shared session's files.
	const canChange = !where.shared && (!creator || creator === me?.user.id);
	const prepareFor = preloadList && enabled && !access.error && me?.user.id;
	const listing = useMemo(
		() => prepareFor && orgId && sessionId ? cloudArtifactListing(client, orgId, sessionId, canChange, true) : undefined,
		[canChange, client, orgId, prepareFor, sessionId],
	);
	useEffect(() => listing?.prepare(), [listing]);
	const live = useMemo(() => !cloud && config ? daemonArtifactsBackend(config) : null, [cloud, config]);
	// Held for the machine, not its connection, so the viewer keeps its page through an app switch (see heldBackend).
	const held = useHeldBackend(live, cloud ? "" : machine, holdArtifactsBackend);
	// A machine's file shows a public link only when the person's own Cloud
	// list has it: the machine's word alone could be anything written there.
	const signedIn = status === "ready";
	const credential = useLastVerifiedConfig(config, machine)?.password;
	const daemon = useMemo(
		() => held && credential !== undefined ? withVerifiedShareLinks(held, () => signedIn ? readShareList(client) : Promise.resolve(null)) : null,
		[client, held, signedIn, credential],
	);
	const { root, renew } = access;
	const remote = useMemo(
		() => cloud && orgId && root ? cloudArtifactsBackend({ client, orgId, sessionId, root, canChange, renew, list: listing?.list }) : null,
		[canChange, client, cloud, listing, orgId, renew, root, sessionId],
	);
	const unavailable = !cloud ? undefined
		: status === "signed-out" ? "Sign in to Orchestrator Cloud in Settings to see these files."
			// Cloud couldn't load: waiting on the backend would spin with nothing to say.
			: status === "error" ? cloudError ?? "Couldn't reach Orchestrator Cloud. Try again in a moment."
				: status === "ready" && !offered ? "Artifacts aren't turned on for this organization."
					: access.error;
	return { backend: cloud ? remote : daemon, cloud, unavailable };
}
