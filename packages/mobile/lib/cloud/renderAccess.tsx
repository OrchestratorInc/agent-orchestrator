import { useMemo, type ReactNode } from "react";
import { CloudRenderAccessProvider, type CloudRenderAccess } from "../chat/cloudRenderSource";
import { useCloud } from "./CloudProvider";

export function CloudRenderAccessRoot({ children }: { children: ReactNode }) {
	const { client, status, account } = useCloud();
	const access = useMemo<CloudRenderAccess | undefined>(
		() => status === "ready" && account
			? (target, signal) => client.getSessionRender(target.orgId, target.sessionId, target.renderId, signal)
			: undefined,
		[client, status, account?.id],
	);
	return <CloudRenderAccessProvider value={access}>{children}</CloudRenderAccessProvider>;
}
