import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiClient } from "../lib/api-client";
import { useUiStore } from "../stores/ui-store";
import { ConfirmDialog } from "./ConfirmDialog";

const path = "/api/v1/agents/accounts/claude-login-notice";

export function ClaudeLoginNotice() {
	const { t } = useTranslation();
	const client = useQueryClient();
	const notice = useQuery({
		queryKey: [path],
		queryFn: async ({ signal }) => {
			const { data, error } = await apiClient.GET(path, { signal });
			if (error) throw error;
			return data.projects ?? [];
		},
		staleTime: Infinity,
	});
	const acknowledge = useMutation({
		mutationFn: async (signIn: boolean) => {
			const { error } = await apiClient.POST(path);
			if (error) throw error;
			return signIn;
		},
		onSuccess: (signIn) => {
			client.setQueryData([path], []);
			if (signIn) useUiStore.getState().openGlobalSettings("harness", { focusAgentId: "claude-code", harnessView: "local", startLogin: true, preserveProject: true });
		},
	});
	if (!notice.data?.length) return null;
	return <ConfirmDialog
		open
		title={t("settings.agentAccounts.loginTitle", { provider: "Claude Code" })}
		description={t("settings.agentAccounts.projectLoginChange")}
		confirmLabel={t("sessionImport.signIn")}
		cancelLabel={t("firstRun.notNow")}
		busy={acknowledge.isPending}
		error={acknowledge.isError ? t("settings.agentAccounts.loginChangeError") : undefined}
		onConfirm={() => acknowledge.mutate(true)}
		onOpenChange={(open) => { if (!open) acknowledge.mutate(false); }}
	>
		<ul className="max-h-48 overflow-auto text-sm text-foreground">
			{notice.data.map((project) => <li key={project} className="break-all">{project}</li>)}
		</ul>
	</ConfirmDialog>;
}
