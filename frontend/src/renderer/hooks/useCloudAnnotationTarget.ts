import { useMemo } from "react";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import { ATTACHMENTS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";

/** Where a Cloud session's browser annotations go: the local daemon does not know the session. */
export type CloudAnnotationTarget = {
	client: Pick<CloudCpClient, "sendSessionMessage"> & Partial<Pick<CloudCpClient, "listChatEvents">>;
	baseUrl: string;
	userId: string;
	orgId: string;
	attachments: boolean;
};

export function useCloudAnnotationTarget(orgId: string | undefined): CloudAnnotationTarget | undefined {
	const { client, baseUrl, userId } = useCloudCp(Boolean(orgId), { bindAccount: true });
	const attachments = useCloudOffering(Boolean(orgId), orgId).features.includes(ATTACHMENTS_FEATURE);
	return useMemo(() => (orgId ? { client, baseUrl, userId, orgId, attachments } : undefined), [attachments, baseUrl, client, orgId, userId]);
}
