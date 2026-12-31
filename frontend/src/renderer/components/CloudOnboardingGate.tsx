import { useEffect, useLayoutEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudSession } from "../lib/cloud-session";
import { cloudOrgQueryKey } from "../hooks/useCloudOrg";
import { cloudBillingQueryKey } from "../hooks/useCloudOffering";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import { cloudProjectsQueryKey, cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey } from "../hooks/useWorkspaceQuery";
import { providerConnectionsQueryKey } from "../hooks/useProviderConnections";
import { cloudTransitionQueryKey } from "../hooks/useSessionInterfaceTransition";
import { cloudAgentAccountsQueryKey } from "../hooks/useCloudAgentAccounts";
import { cloudCustomModelsQueryKey } from "../hooks/useCloudCustomModels";
import { CloudLocalSignInDialog } from "./CloudLocalSignInDialog";
import { clearCloudChatCaches } from "../lib/cloud-chat-history";
import { clearCloudFolders } from "../lib/cloud-session-folders";

// Mounted once at the app root. Clears cached cloud data on sign-out and renders
// the local sign-in dialog. Signing in never prompts for a harness login: that
// lives only on the Harness settings page.
export function CloudOnboardingGate() {
	const { cloudEnabled } = useCloudGate();
	const { session, status } = useCloudSession();
	const userId = session?.user.id ?? "";
	const queryClient = useQueryClient();

	// Sign-out must also drop the cached cloud data: the queries merely become
	// disabled, and their stale results would otherwise keep cloud projects on
	// the board (or flash another account's data on the next sign-in).
	useEffect(() => {
		if (status !== "unauthenticated") return;
		clearCloudFolders(queryClient);
		queryClient.removeQueries({ queryKey: cloudProjectsQueryKey });
		queryClient.removeQueries({ queryKey: cloudSessionsQueryKey });
		queryClient.removeQueries({ queryKey: sharedCloudWorkspacesQueryKey });
		queryClient.removeQueries({ queryKey: cloudOrgQueryKey });
		queryClient.removeQueries({ queryKey: cloudMeQueryKey });
		queryClient.removeQueries({ queryKey: cloudBillingQueryKey });
		queryClient.removeQueries({ queryKey: providerConnectionsQueryKey });
		// The person's Cloud coding-agent accounts and their plan-usage readings.
		queryClient.removeQueries({ queryKey: cloudAgentAccountsQueryKey });
		queryClient.removeQueries({ queryKey: cloudTransitionQueryKey, predicate: ({ queryKey }) => queryKey.length > 3 });
		// The person's own custom model endpoints: their URLs and model lists.
		queryClient.removeQueries({ queryKey: cloudCustomModelsQueryKey });
		// A chat's events (kept an hour after it closes) and what they hold of
		// its history: the next account must read its own, which the control
		// plane may serve differently (a guest gets Setup output stripped).
		clearCloudChatCaches(queryClient);
	}, [status, queryClient]);

	// Two accounts can be in one organization, whose lists are cached by organization.
	const lastUserId = useRef(userId);
	useLayoutEffect(() => {
		const switched = lastUserId.current !== "" && userId !== "" && lastUserId.current !== userId;
		lastUserId.current = userId;
		if (!switched) return;
		clearCloudFolders(queryClient);
		void queryClient.resetQueries({ queryKey: cloudProjectsQueryKey });
		void queryClient.resetQueries({ queryKey: cloudSessionsQueryKey });
	}, [queryClient, userId]);

	if (!cloudEnabled) return null;
	return (
		<>
			<CloudLocalSignInDialog />
		</>
	);
}
